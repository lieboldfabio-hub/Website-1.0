// HTTP-Server der Bridge: OAuth, MCP, Web-Dashboard und Admin-Socket.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureHome, loadConfig, StateStore, refuseRoot, VERSION } from './config.js';
import { Secrets } from './secrets.js';
import { Audit } from './audit.js';
import { JobManager, Approvals } from './jobs.js';
import { Actions } from './actions.js';
import { Auth } from './auth.js';
import { buildTools } from './tools.js';
import { handleMcp } from './mcp.js';
import { OpenAIChat } from './openai.js';
import { Tunnel } from './tunnel.js';
import { PolicyError } from './policy.js';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const MAX_BODY = 6 * 1024 * 1024;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Anfrage zu groß'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function parseBody(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  const type = (req.headers['content-type'] || '').split(';')[0].trim();
  if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(raw));
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Ungültiges JSON');
  }
}

function send(res, status, body, headers = {}) {
  const isStr = typeof body === 'string' || Buffer.isBuffer(body);
  res.writeHead(status, {
    'content-type': isStr ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(isStr ? body : JSON.stringify(body));
}

function parseCookies(h = '') {
  return Object.fromEntries(h.split(';').map((p) => p.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}

// Einfacher Zähler pro Minute für Anmelde- und Registrierungsendpunkte.
class RateLimit {
  constructor(perMinute) {
    this.max = perMinute;
    this.hits = [];
  }
  check() {
    const cutoff = Date.now() - 60_000;
    this.hits = this.hits.filter((t) => t > cutoff);
    if (this.hits.length >= this.max) throw new HttpError(429, 'Zu viele Anfragen, bitte kurz warten.');
    this.hits.push(Date.now());
  }
}

export async function createBridge({ home, log = console.log, fetchImpl, startTunnel = true } = {}) {
  refuseRoot();
  const p = ensureHome(home);
  const cfg = loadConfig(p);
  const state = new StateStore(p.state);
  const secrets = new Secrets(p);
  const audit = new Audit(p.audit);
  const jobs = new JobManager({ dir: p.jobs, audit, maxOutputBytes: cfg.jobs.maxOutputBytes, keep: cfg.jobs.keep });
  const approvals = new Approvals({ audit, ttlSec: cfg.approvals.ttlSec });
  const actions = new Actions({ cfg, jobs, approvals, audit, state });
  const auth = new Auth({ cfg, state, secrets, audit, fetchImpl });
  const tools = buildTools(actions, cfg);
  const chat = new OpenAIChat({ cfg, secrets, tools, audit, fetchImpl });
  const tunnel = new Tunnel({ cfg, secrets, audit, log });
  const limits = { login: new RateLimit(20), register: new RateLimit(20), token: new RateLimit(120) };

  const configuredUrl = cfg.publicUrl;

  function allowedHosts() {
    const hosts = new Set([`127.0.0.1:${cfg.port}`, `localhost:${cfg.port}`]);
    if (cfg.publicUrl) hosts.add(new URL(cfg.publicUrl).host);
    return hosts;
  }

  const isHttps = () => cfg.publicUrl.startsWith('https://');

  function lock(reason, { revoke = false, by = null } = {}) {
    state.data.locked = true;
    state.data.lockReason = reason;
    state.save();
    const cancelled = jobs.cancelAll(by || 'lock');
    approvals.rejectAll('lock');
    const revoked = revoke ? auth.revokeAll(reason) : 0;
    tunnel.stop();
    audit.log('bridge.locked', { reason, revoked, cancelled, by });
    return { locked: true, revoked, cancelled };
  }

  async function unlock() {
    state.data.locked = false;
    state.data.lockReason = '';
    state.data.failedLogins = [];
    state.save();
    audit.log('bridge.unlocked', {});
    if (startTunnel && cfg.tunnel.provider !== 'none') await startTunnelSafe();
    return { locked: false, publicUrl: cfg.publicUrl };
  }

  async function startTunnelSafe() {
    try {
      const url = await tunnel.start();
      if (url && url !== cfg.publicUrl) {
        if (configuredUrl && configuredUrl !== url) log(`[tunnel] Hinweis: publicUrl in der Konfiguration (${configuredUrl}) weicht ab, verwende ${url}`);
        cfg.publicUrl = url;
      }
      if (url) log(`[tunnel] Öffentlich erreichbar unter ${url}`);
    } catch (err) {
      log(`[tunnel] ${err.message}`);
      audit.log('tunnel.error', { error: err.message });
    }
  }

  // ---------- Anmeldung pro Anfrage ----------

  function authenticate(req, { cookieAllowed = false } = {}) {
    const h = req.headers.authorization || '';
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    if (m) return auth.verifyAccess(m[1]);
    if (cookieAllowed) {
      const c = parseCookies(req.headers.cookie).bridge_session;
      // CSRF-Schutz: nur mit eigenem Header (Cross-Site-Formulare können ihn nicht setzen,
      // und CORS ist für /api nicht freigegeben).
      if (c && req.headers['x-requested-with'] === 'bridge') return auth.verifyAccess(c);
    }
    return null;
  }

  const who = (g, req) => g && { grant: g.id, device: g.name, via: g.kind, ip: clientIp(req) };

  function clientIp(req) {
    return req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  }

  function securityHeaders(res, html = false) {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    if (isHttps()) res.setHeader('strict-transport-security', 'max-age=31536000');
    if (html) {
      res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'");
    }
  }

  function cors(req, res) {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type, mcp-protocol-version, mcp-session-id');
    res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('access-control-expose-headers', 'www-authenticate, mcp-session-id');
  }

  // ---------- Autorisierungsseite ----------

  function authorizePage({ request, error }) {
    const token = auth.sign(request);
    const redirectHost = new URL(request.redirect_uri).host;
    return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Gerät verknüpfen</title><link rel="stylesheet" href="/style.css"></head><body class="auth">
<main class="card">
<h1>Zugriff auf deinen Mac erlauben?</h1>
<p><strong>${esc(request.client_name)}</strong> möchte die Claude Bridge auf diesem Mac steuern:
Terminalbefehle, Dateien in freigegebenen Projekten, Git und Claude Code.</p>
<p class="muted">Rückleitung an <code>${esc(redirectHost)}</code>. Erlaube das nur, wenn du die Verbindung gerade selbst gestartet hast.</p>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<form method="post" action="/oauth/authorize" autocomplete="off">
<input type="hidden" name="request" value="${esc(token)}">
<label>Passphrase<input type="password" name="passphrase" required autocomplete="current-password"></label>
<label>Code aus der Authenticator-App oder Kopplungscode<input name="code" required inputmode="text" autocapitalize="characters" placeholder="123456 oder ABCD-EFGH"></label>
<label>Name für dieses Gerät<input name="device" value="${esc(request.client_name)}" maxlength="80"></label>
<div class="row"><button name="decision" value="allow" class="primary">Erlauben</button>
<button name="decision" value="deny" formnovalidate>Ablehnen</button></div>
</form></main></body></html>`;
  }

  // ---------- Router ----------

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const method = req.method;

    const host = req.headers.host || '';
    if (!allowedHosts().has(host)) {
      // Schutz gegen DNS-Rebinding und fremde Hostnamen.
      throw new HttpError(421, `Unbekannter Host: ${host}`);
    }

    if (method === 'OPTIONS') {
      cors(req, res);
      res.writeHead(204);
      return res.end();
    }

    if (p === '/healthz') return send(res, 200, { ok: true, version: VERSION, locked: state.data.locked });

    // OAuth-Metadaten
    if (p.startsWith('/.well-known/oauth-protected-resource')) {
      cors(req, res);
      return send(res, 200, auth.protectedResourceMetadata());
    }
    if (p.startsWith('/.well-known/oauth-authorization-server') || p.startsWith('/.well-known/openid-configuration')) {
      cors(req, res);
      return send(res, 200, auth.authorizationServerMetadata());
    }

    if (STATIC[p] && method === 'GET') {
      const [file, type] = STATIC[p];
      securityHeaders(res, true);
      return send(res, 200, fs.readFileSync(path.join(WEB, file)), { 'content-type': type, 'cache-control': 'no-cache' });
    }

    if (state.data.locked && p !== '/api/state') {
      throw new HttpError(423, `Bridge gesperrt (${state.data.lockReason || 'manuell'}). Entsperren nur am Mac: bridge unlock`);
    }

    // ---- OAuth ----
    if (p === '/oauth/register' && method === 'POST') {
      cors(req, res);
      limits.register.check();
      return send(res, 201, auth.register(await parseBody(req)));
    }
    if (p === '/oauth/authorize' && method === 'GET') {
      securityHeaders(res, true);
      const q = Object.fromEntries(url.searchParams);
      let v;
      try {
        v = await auth.validateAuthorizeRequest(q);
      } catch (err) {
        return send(res, 400, `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><body class="auth"><main class="card"><h1>Verknüpfung nicht möglich</h1><p class="error">${esc(err.message)}</p></main>`, { 'content-type': 'text/html; charset=utf-8' });
      }
      if (v.redirectError) return send(res, 302, '', { location: v.redirectError });
      return send(res, 200, authorizePage({ request: v.request }), { 'content-type': 'text/html; charset=utf-8' });
    }
    if (p === '/oauth/authorize' && method === 'POST') {
      securityHeaders(res, true);
      limits.login.check();
      const b = await parseBody(req);
      try {
        const location = auth.approveAuthorization({
          requestToken: b.request, passphrase: b.passphrase, code: b.code, deviceName: b.device, decision: b.decision,
        }, { ip: clientIp(req) });
        return send(res, 302, '', { location });
      } catch (err) {
        const request = auth.unsign(b.request);
        if (!request || err.status === 423) {
          return send(res, err.status || 400, `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><body class="auth"><main class="card"><h1>Nicht möglich</h1><p class="error">${esc(err.message)}</p></main>`, { 'content-type': 'text/html; charset=utf-8' });
        }
        return send(res, err.status || 400, authorizePage({ request, error: err.message }), { 'content-type': 'text/html; charset=utf-8' });
      }
    }
    if (p === '/oauth/token' && method === 'POST') {
      cors(req, res);
      limits.token.check();
      return send(res, 200, await auth.token(await parseBody(req), req.headers));
    }
    if (p === '/oauth/revoke' && method === 'POST') {
      cors(req, res);
      const b = await parseBody(req);
      auth.revokeToken(b.token);
      return send(res, 200, {});
    }

    // ---- MCP ----
    if (p === '/mcp' || p === '/mcp/') {
      cors(req, res);
      const g = authenticate(req);
      if (!g) {
        const hadToken = /^Bearer\s/i.test(req.headers.authorization || '');
        return send(res, 401, { error: 'invalid_token', error_description: 'Anmeldung erforderlich' }, {
          'www-authenticate': `Bearer resource_metadata="${auth.base}/.well-known/oauth-protected-resource/mcp"${hadToken ? ', error="invalid_token"' : ''}, scope="bridge"`,
        });
      }
      if (method !== 'POST') {
        return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Nur POST (zustandsloser Modus)' }, id: null }, { allow: 'POST' });
      }
      const body = await parseBody(req);
      return handleMcp(req, res, body, { tools, by: who(g, req), audit });
    }

    // ---- Dashboard-API ----
    if (p === '/api/login' && method === 'POST') {
      limits.login.check();
      const b = await parseBody(req);
      const { token, grant } = auth.createWebSession({ passphrase: b.passphrase, code: b.code, deviceName: b.device }, { ip: clientIp(req) });
      const secure = isHttps() && host === new URL(cfg.publicUrl).host ? '; Secure' : '';
      return send(res, 200, { ok: true, device: grant.name }, {
        'set-cookie': `bridge_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${12 * 3600}${secure}`,
      });
    }

    if (p.startsWith('/api/')) {
      const g = authenticate(req, { cookieAllowed: true });
      if (p === '/api/state' && state.data.locked) {
        return send(res, 423, { locked: true, reason: state.data.lockReason });
      }
      if (!g) throw new HttpError(401, 'Nicht angemeldet');
      const by = who(g, req);
      const b = method === 'POST' ? await parseBody(req) : {};
      let m;
      if (p === '/api/logout' && method === 'POST') {
        auth.revokeGrant(g.id, 'logout');
        return send(res, 200, { ok: true }, { 'set-cookie': 'bridge_session=; Path=/; Max-Age=0' });
      }
      if (p === '/api/state' && method === 'GET') {
        return send(res, 200, {
          me: { grant: g.id, device: g.name },
          info: actions.info(),
          publicUrl: cfg.publicUrl,
          jobs: jobs.list({ limit: 40 }),
          approvals: approvals.recent(20).map(({ details, ...a }) => a),
          pending: approvals.pending().map((a) => ({ ...a })),
          grants: auth.listGrants(),
          openai: chat.enabled(),
          tunnel: { provider: cfg.tunnel.provider, active: tunnel.active },
        });
      }
      if ((m = /^\/api\/jobs\/(job_[a-f0-9]+)$/.exec(p)) && method === 'GET') {
        const off = url.searchParams.get('offset');
        return send(res, 200, await actions.jobStatus({ job_id: m[1], offset: off == null ? undefined : Number(off), max_chars: 50000 }));
      }
      if ((m = /^\/api\/jobs\/(job_[a-f0-9]+)\/cancel$/.exec(p)) && method === 'POST') {
        return send(res, 200, actions.cancelJob({ job_id: m[1] }, by));
      }
      if ((m = /^\/api\/approvals\/(appr_[a-f0-9]+)$/.exec(p)) && method === 'POST') {
        return send(res, 200, actions.approve({ approval_id: m[1], approve: !!b.approve }, by));
      }
      if (p === '/api/run' && method === 'POST') {
        return send(res, 200, await actions.jobResponse(actions.runCommand(b, by), 2));
      }
      if (p === '/api/claude' && method === 'POST') {
        return send(res, 200, await actions.jobResponse(actions.claudeTask(b, by), 2));
      }
      if (p === '/api/sessions' && method === 'GET') {
        return send(res, 200, { sessions: actions.claudeSessions({ project: url.searchParams.get('project') || undefined, limit: 30 }) });
      }
      if (p === '/api/audit' && method === 'GET') {
        return send(res, 200, { entries: audit.tail(Math.min(Number(url.searchParams.get('n')) || 100, 500)).reverse() });
      }
      if ((m = /^\/api\/grants\/(gr_[A-Za-z0-9_-]+)\/revoke$/.exec(p)) && method === 'POST') {
        return send(res, 200, { revoked: auth.revokeGrant(m[1], `dashboard:${g.name}`) });
      }
      if (p === '/api/panic' && method === 'POST') {
        // Notaus: alles stoppen, alle Verknüpfungen trennen, Tunnel schließen.
        const r = lock(`Notaus über Dashboard (${g.name})`, { revoke: true, by });
        return send(res, 200, r, { 'set-cookie': 'bridge_session=; Path=/; Max-Age=0' });
      }
      if (p === '/api/chat' && method === 'POST') {
        return send(res, 200, await chat.send({ message: String(b.message || ''), previousResponseId: b.previous_response_id }, by));
      }
      throw new HttpError(404, 'Nicht gefunden');
    }

    throw new HttpError(404, 'Nicht gefunden');
  }

  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      if (res.headersSent) return res.end();
      if (err.oauth) return send(res, err.status || 400, err.oauth);
      const status = err instanceof HttpError ? err.status : err instanceof PolicyError ? 403 : err.status || 500;
      if (status >= 500) log(`[fehler] ${req.method} ${req.url}: ${err.stack || err.message}`);
      send(res, status, { error: err.message });
    }
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 30_000;

  // ---------- Admin-Socket (nur lokal, Dateirechte 0600) ----------

  const admin = http.createServer(async (req, res) => {
    try {
      const b = req.method === 'POST' ? await parseBody(req) : {};
      const r = {
        'GET /status': () => ({
          version: VERSION, pid: process.pid, locked: state.data.locked, lockReason: state.data.lockReason,
          publicUrl: cfg.publicUrl, port: cfg.port, tunnel: { provider: cfg.tunnel.provider, active: tunnel.active },
          mcpUrl: cfg.publicUrl ? `${cfg.publicUrl}/mcp` : null,
          grants: auth.listGrants(), running: jobs.running().map((j) => jobs.summary(j)),
          pendingApprovals: approvals.pending().map(({ details, ...a }) => a),
          secrets: secrets.backend(),
        }),
        'POST /pair': () => ({ code: auth.createPairingCode(Number(b.minutes) || 10), validMinutes: Number(b.minutes) || 10 }),
        'POST /lock': () => lock(b.reason || 'bridge lock', { revoke: !!b.revoke, by: 'admin' }),
        'POST /unlock': () => unlock(),
        'POST /revoke': () => ({ revoked: b.id === 'all' ? auth.revokeAll('admin') : auth.revokeGrant(b.id, 'admin') }),
        'POST /approve': () => actions.approve({ approval_id: b.id, approve: b.approve !== false }, 'admin'),
        'POST /cancel': () => actions.cancelJob({ job_id: b.id }, 'admin'),
        'POST /shutdown': () => {
          setTimeout(() => shutdown('admin'), 50);
          return { stopping: true };
        },
      }[`${req.method} ${req.url}`];
      if (!r) return send(res, 404, { error: 'unbekannt' });
      send(res, 200, await r());
    } catch (err) {
      send(res, err.status || 500, { error: err.message });
    }
  });

  let sweepTimer;
  async function start() {
    if (!secrets.get('passphrase')) throw new Error('Noch nicht eingerichtet. Zuerst: bridge setup');
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(cfg.port, cfg.host, resolve);
    });
    if (cfg.port === 0) cfg.port = server.address().port;
    try { fs.unlinkSync(p.socket); } catch { /* gab es nicht */ }
    await new Promise((resolve) => admin.listen(p.socket, resolve));
    fs.chmodSync(p.socket, 0o600);
    fs.writeFileSync(p.pid, String(process.pid), { mode: 0o600 });
    sweepTimer = setInterval(() => auth.sweep(), 10 * 60_000);
    sweepTimer.unref();
    audit.log('bridge.start', { version: VERSION, port: cfg.port, pid: process.pid });
    log(`[bridge] lauscht auf http://${cfg.host}:${cfg.port} (nur lokal)`);
    if (state.data.locked) log(`[bridge] GESPERRT: ${state.data.lockReason}. Entsperren: bridge unlock`);
    else if (startTunnel) await startTunnelSafe();
    if (cfg.publicUrl) log(`[bridge] MCP-Adresse für ChatGPT: ${cfg.publicUrl}/mcp`);
  }

  let stopping = false;
  async function shutdown(reason = 'signal') {
    if (stopping) return;
    stopping = true;
    audit.log('bridge.stop', { reason });
    const active = jobs.running().map((j) => j.runner).filter(Boolean);
    jobs.cancelAll('shutdown');
    tunnel.stop();
    await Promise.race([Promise.allSettled(active), new Promise((r) => setTimeout(r, 6000))]);
    clearInterval(sweepTimer);
    const closed = new Promise((r) => server.close(() => r()));
    server.closeAllConnections?.();
    await closed;
    await new Promise((r) => admin.close(() => r()));
    try { fs.unlinkSync(p.socket); } catch { /* egal */ }
    try { fs.unlinkSync(p.pid); } catch { /* egal */ }
    log('[bridge] beendet');
  }

  return { cfg, state, auth, actions, jobs, approvals, audit, tunnel, server, admin, paths: p, start, shutdown, lock, unlock, secrets, chat };
}
