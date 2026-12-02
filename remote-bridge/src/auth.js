// Anmeldung und Geräteverknüpfung.
//
// - OAuth 2.1 Autorisierungsserver für ChatGPT (und andere MCP-Clients):
//   Metadaten (RFC 8414, RFC 9728), Dynamic Client Registration (RFC 7591),
//   Client ID Metadata Documents (CIMD), PKCE S256 (Pflicht), `iss` in der
//   Antwort (RFC 9207), rotierende Refresh-Token mit Wiederverwendungserkennung.
// - Zwei Faktoren beim Verknüpfen: Passphrase + TOTP-Code (Authenticator-App)
//   oder einmaliger Kopplungscode vom Mac (`bridge pair`).
// - Token werden nur als SHA-256-Hash gespeichert.
import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const now = () => Date.now();

// ---------- Passphrase ----------

export function hashPassphrase(pass) {
  const salt = crypto.randomBytes(16);
  const N = 2 ** 15, r = 8, p = 1;
  const hash = crypto.scryptSync(pass, salt, 32, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassphrase(pass, stored) {
  if (!stored || typeof pass !== 'string') return false;
  const [kind, N, r, p, salt, hash] = stored.split('$');
  if (kind !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(pass, Buffer.from(salt, 'base64'), expected.length, { N: +N, r: +r, p: +p, maxmem: 64 * 1024 * 1024 });
  return crypto.timingSafeEqual(expected, got);
}

// ---------- TOTP (RFC 6238) ----------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s) {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const c of clean) {
    value = (value << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function newTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

export function totpAt(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
  return code;
}

export function totpUri(secret, label) {
  return `otpauth://totp/${encodeURIComponent('Claude Bridge:' + label)}?secret=${secret}&issuer=${encodeURIComponent('Claude Bridge')}&algorithm=SHA1&digits=6&period=30`;
}

// ---------- Hauptklasse ----------

export class Auth {
  constructor({ cfg, state, secrets, audit, fetchImpl = globalThis.fetch }) {
    this.cfg = cfg;
    this.state = state;
    this.secrets = secrets;
    this.audit = audit;
    this.fetch = fetchImpl;
    this.codes = new Map(); // Autorisierungscodes, nur im Speicher, 60 s gültig
    this.cimdCache = new Map();
    this.index = new Map(); // tokenHash -> { grantId, type }
    this.signingKey = secrets.get('signing-key');
    if (!this.signingKey) {
      this.signingKey = rand(32);
      secrets.set('signing-key', this.signingKey);
    }
    this.#rebuildIndex();
  }

  get base() {
    return (this.cfg.publicUrl || `http://127.0.0.1:${this.cfg.port}`).replace(/\/$/, '');
  }

  #rebuildIndex() {
    this.index.clear();
    for (const g of Object.values(this.state.data.grants)) {
      if (g.access) this.index.set(g.access.hash, { grantId: g.id, type: 'access' });
      if (g.refresh) this.index.set(g.refresh.hash, { grantId: g.id, type: 'refresh' });
      for (const h of g.oldRefresh || []) this.index.set(h, { grantId: g.id, type: 'old-refresh' });
    }
  }

  // ---------- Metadaten ----------

  protectedResourceMetadata() {
    return {
      resource: `${this.base}/mcp`,
      authorization_servers: [this.base],
      scopes_supported: ['bridge'],
      bearer_methods_supported: ['header'],
      resource_name: 'Claude Remote Bridge',
    };
  }

  authorizationServerMetadata() {
    return {
      issuer: this.base,
      authorization_endpoint: `${this.base}/oauth/authorize`,
      token_endpoint: `${this.base}/oauth/token`,
      registration_endpoint: `${this.base}/oauth/register`,
      revocation_endpoint: `${this.base}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: ['bridge'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  // ---------- Redirect-URIs ----------

  redirectAllowed(uri) {
    let u;
    try { u = new URL(uri); } catch { return false; }
    if (u.hash) return false;
    if (u.protocol === 'https:') {
      return this.cfg.auth.redirectHosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
    }
    if (u.protocol === 'http:' && this.cfg.auth.allowLocalhostRedirect) {
      return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    }
    return false;
  }

  // ---------- Dynamic Client Registration ----------

  register(body) {
    const uris = body?.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10) {
      throw oauthError('invalid_redirect_uri', 'redirect_uris fehlt');
    }
    for (const u of uris) {
      if (typeof u !== 'string' || !this.redirectAllowed(u)) {
        this.audit.log('oauth.register.rejected', { redirect_uri: String(u).slice(0, 200) });
        throw oauthError('invalid_redirect_uri', `Redirect-URI nicht erlaubt: ${u} (auth.redirectHosts)`);
      }
    }
    const method = body.token_endpoint_auth_method || 'none';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
      throw oauthError('invalid_client_metadata', 'token_endpoint_auth_method nicht unterstützt');
    }
    const clients = this.state.data.clients;
    const ids = Object.keys(clients);
    if (ids.length >= 100) {
      // Älteste nie benutzte Registrierung entfernen.
      const unused = ids.map((id) => clients[id]).filter((c) => !c.usedAt).sort((a, b) => a.createdAt - b.createdAt);
      if (!unused.length) throw oauthError('invalid_client_metadata', 'Zu viele registrierte Clients');
      delete clients[unused[0].client_id];
    }
    const client = {
      client_id: 'cl_' + rand(18),
      client_name: String(body.client_name || 'Unbenannter Client').slice(0, 100),
      redirect_uris: uris,
      token_endpoint_auth_method: method,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      createdAt: now(),
    };
    let secret;
    if (method !== 'none') {
      secret = rand(32);
      client.secretHash = sha256(secret);
    }
    clients[client.client_id] = client;
    this.state.save();
    this.audit.log('oauth.register', { client_id: client.client_id, client_name: client.client_name, redirect_uris: uris });
    const { secretHash, createdAt, ...pub } = client;
    return { ...pub, client_id_issued_at: Math.floor(createdAt / 1000), ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}) };
  }

  // Client laden: registriert (DCR) oder per CIMD (client_id ist eine HTTPS-URL).
  async getClient(clientId) {
    if (typeof clientId !== 'string' || !clientId) throw oauthError('invalid_client', 'client_id fehlt');
    const reg = this.state.data.clients[clientId];
    if (reg) return reg;
    if (!/^https:\/\//.test(clientId)) throw oauthError('invalid_client', 'Unbekannter Client');
    const cached = this.cimdCache.get(clientId);
    if (cached && cached.exp > now()) return cached.client;
    const u = new URL(clientId);
    if (!this.cfg.auth.redirectHosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) {
      throw oauthError('invalid_client', `Client-Metadaten von ${u.hostname} sind nicht freigegeben (auth.redirectHosts)`);
    }
    let doc;
    try {
      const ctl = AbortSignal.timeout(5000);
      const r = await this.fetch(clientId, { signal: ctl, redirect: 'error', headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      if (text.length > 20000) throw new Error('Dokument zu groß');
      doc = JSON.parse(text);
    } catch (err) {
      throw oauthError('invalid_client', `Client-Metadaten nicht abrufbar: ${err.message}`);
    }
    if (doc.client_id !== clientId) throw oauthError('invalid_client', 'client_id im Dokument stimmt nicht');
    const uris = (doc.redirect_uris || []).filter((x) => this.redirectAllowed(x));
    if (!uris.length) throw oauthError('invalid_client', 'Keine erlaubte Redirect-URI im Client-Dokument');
    const client = {
      client_id: clientId,
      client_name: String(doc.client_name || u.hostname).slice(0, 100),
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      cimd: true,
    };
    this.cimdCache.set(clientId, { client, exp: now() + 3600_000 });
    return client;
  }

  // ---------- Autorisierung ----------

  sign(obj) {
    const body = Buffer.from(JSON.stringify(obj)).toString('base64url');
    const mac = crypto.createHmac('sha256', this.signingKey).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  unsign(token) {
    const [body, mac] = String(token || '').split('.');
    if (!body || !mac) return null;
    const expected = crypto.createHmac('sha256', this.signingKey).update(body).digest('base64url');
    if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
    const obj = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (obj.exp && obj.exp < now()) return null;
    return obj;
  }

  // Prüft die Anfrage an /oauth/authorize. Fehler vor gültiger Redirect-URI werden
  // angezeigt statt weitergeleitet (OAuth 2.1, Abschnitt 4.1.2.1).
  async validateAuthorizeRequest(q) {
    const client = await this.getClient(q.client_id);
    const redirect = q.redirect_uri || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : null);
    if (!redirect || !client.redirect_uris.includes(redirect) || !this.redirectAllowed(redirect)) {
      throw oauthError('invalid_request', 'redirect_uri passt nicht zum Client');
    }
    const fail = (error, desc) => ({ redirectError: buildRedirect(redirect, { error, error_description: desc, state: q.state, iss: this.base }) });
    if (q.response_type !== 'code') return fail('unsupported_response_type', 'nur code');
    if (!q.code_challenge || q.code_challenge_method !== 'S256') return fail('invalid_request', 'PKCE mit S256 ist Pflicht');
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge)) return fail('invalid_request', 'code_challenge ungültig');
    if (q.resource && !this.#resourceOk(q.resource)) return fail('invalid_target', 'resource gehört nicht zu dieser Bridge');
    return {
      client,
      request: {
        client_id: client.client_id,
        client_name: client.client_name,
        redirect_uri: redirect,
        state: q.state || null,
        code_challenge: q.code_challenge,
        scope: 'bridge',
        resource: q.resource || `${this.base}/mcp`,
        exp: now() + 15 * 60_000,
      },
    };
  }

  #resourceOk(resource) {
    const r = String(resource).replace(/\/$/, '');
    return [this.base, `${this.base}/mcp`, `${this.base}/sse`].includes(r);
  }

  // ---------- Anmeldung (beide Faktoren) ----------

  #throttle() {
    const fifteen = now() - 15 * 60_000;
    const recent = this.state.data.failedLogins.filter((t) => t > fifteen);
    if (recent.length >= 5) {
      const err = new Error('Zu viele Fehlversuche. Bitte 15 Minuten warten.');
      err.status = 429;
      throw err;
    }
  }

  #fail(reason, meta) {
    this.state.data.failedLogins.push(now());
    const day = now() - 24 * 3600_000;
    this.state.data.failedLogins = this.state.data.failedLogins.filter((t) => t > day);
    this.audit.log('auth.failed', { reason, ...meta });
    if (this.state.data.failedLogins.length >= 20) {
      this.state.data.locked = true;
      this.state.data.lockReason = '20 fehlgeschlagene Anmeldungen in 24 Stunden';
      this.audit.log('bridge.locked', { reason: this.state.data.lockReason });
    }
    this.state.save();
    const err = new Error('Anmeldung fehlgeschlagen. Passphrase oder Code falsch.');
    err.status = 401;
    return err;
  }

  checkCredentials({ passphrase, code }, meta = {}) {
    if (this.state.data.locked) {
      const err = new Error('Die Bridge ist gesperrt. Entsperren nur direkt am Mac: bridge unlock');
      err.status = 423;
      throw err;
    }
    this.#throttle();
    const stored = this.secrets.get('passphrase');
    if (!stored) {
      const err = new Error('Noch keine Passphrase eingerichtet (bridge setup).');
      err.status = 503;
      throw err;
    }
    const passOk = verifyPassphrase(String(passphrase || ''), stored);
    const c = String(code || '').toUpperCase().replace(/[\s-]/g, '');
    let second = null;
    if (/^\d{6}$/.test(c) && this.cfg.auth.totp) {
      const secret = this.secrets.get('totp');
      const step = Math.floor(now() / 30000);
      if (secret) {
        for (const s of [step - 1, step, step + 1]) {
          if (totpAt(secret, s) === c && !this.state.data.usedTotp.includes(s)) {
            second = { kind: 'totp', step: s };
            break;
          }
        }
      }
    } else if (/^[A-Z0-9]{8}$/.test(c)) {
      const h = sha256(c);
      const pc = this.state.data.pairingCodes.find((p) => p.hash === h && p.exp > now() && !p.used);
      if (pc) second = { kind: 'pairing', pc };
    }
    if (!passOk || !second) throw this.#fail(!passOk ? 'passphrase' : 'code', meta);
    // Codes sind einmalig.
    if (second.kind === 'totp') {
      this.state.data.usedTotp = [...this.state.data.usedTotp.filter((s) => s > second.step - 4), second.step];
    } else {
      second.pc.used = true;
    }
    this.state.data.pairingCodes = this.state.data.pairingCodes.filter((p) => !p.used && p.exp > now());
    this.state.data.failedLogins = [];
    this.state.save();
    return second.kind;
  }

  createPairingCode(ttlMin = 10) {
    let code = '';
    const bytes = crypto.randomBytes(8);
    for (const b of bytes) code += ALPHABET[b % ALPHABET.length];
    this.state.data.pairingCodes.push({ hash: sha256(code), exp: now() + ttlMin * 60_000, used: false });
    this.state.save();
    this.audit.log('auth.pairing_code', { validMinutes: ttlMin });
    return `${code.slice(0, 4)}-${code.slice(4)}`;
  }

  // Formular von /oauth/authorize verarbeiten. Liefert die Weiterleitungs-URL.
  approveAuthorization({ requestToken, passphrase, code, deviceName, decision }, meta = {}) {
    const req = this.unsign(requestToken);
    if (!req) throw Object.assign(new Error('Anfrage abgelaufen. Bitte die Verbindung in ChatGPT neu starten.'), { status: 400 });
    if (decision === 'deny') {
      this.audit.log('oauth.denied', { client_id: req.client_id, ...meta });
      return buildRedirect(req.redirect_uri, { error: 'access_denied', state: req.state, iss: this.base });
    }
    const factor = this.checkCredentials({ passphrase, code }, { client: req.client_name, ...meta });
    const authCode = rand(32);
    this.codes.set(sha256(authCode), { ...req, deviceName: String(deviceName || req.client_name).slice(0, 80), factor, exp: now() + 60_000 });
    this.audit.log('oauth.authorized', { client_id: req.client_id, client_name: req.client_name, device: deviceName, factor, ...meta });
    if (req.client_id.startsWith('cl_') && this.state.data.clients[req.client_id]) {
      this.state.data.clients[req.client_id].usedAt = now();
      this.state.save();
    }
    return buildRedirect(req.redirect_uri, { code: authCode, state: req.state, iss: this.base });
  }

  // ---------- Token-Endpunkt ----------

  #authenticateClient(client, body, headers) {
    if (client.token_endpoint_auth_method === 'none') return;
    let secret = body.client_secret;
    const basic = /^Basic\s+(.+)$/i.exec(headers.authorization || '');
    if (basic) {
      const [id, sec] = Buffer.from(basic[1], 'base64').toString().split(':');
      if (decodeURIComponent(id) !== client.client_id) throw oauthError('invalid_client', 'client_id passt nicht', 401);
      secret = decodeURIComponent(sec || '');
    }
    if (!secret || sha256(secret) !== client.secretHash) throw oauthError('invalid_client', 'Client-Authentifizierung fehlgeschlagen', 401);
  }

  async token(body, headers = {}) {
    let clientId = body.client_id;
    const basic = /^Basic\s+(.+)$/i.exec(headers.authorization || '');
    if (!clientId && basic) clientId = decodeURIComponent(Buffer.from(basic[1], 'base64').toString().split(':')[0]);
    if (body.grant_type === 'authorization_code') {
      const entry = this.codes.get(sha256(String(body.code || '')));
      if (!entry) throw oauthError('invalid_grant', 'Code ungültig oder abgelaufen');
      this.codes.delete(sha256(String(body.code)));
      if (entry.exp < now()) throw oauthError('invalid_grant', 'Code abgelaufen');
      if (entry.client_id !== clientId) throw oauthError('invalid_grant', 'Code gehört zu einem anderen Client');
      const client = await this.getClient(clientId);
      this.#authenticateClient(client, body, headers);
      if (body.redirect_uri && body.redirect_uri !== entry.redirect_uri) throw oauthError('invalid_grant', 'redirect_uri stimmt nicht');
      const verifier = String(body.code_verifier || '');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw oauthError('invalid_grant', 'code_verifier fehlt/ungültig');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      if (challenge !== entry.code_challenge) throw oauthError('invalid_grant', 'PKCE-Prüfung fehlgeschlagen');
      if (body.resource && !this.#resourceOk(body.resource)) throw oauthError('invalid_target', 'resource ungültig');
      const grant = {
        id: 'gr_' + rand(9),
        kind: 'oauth',
        name: entry.deviceName,
        clientId: client.client_id,
        clientName: client.client_name,
        resource: entry.resource,
        factor: entry.factor,
        createdAt: now(),
        lastUsedAt: now(),
        oldRefresh: [],
      };
      this.state.data.grants[grant.id] = grant;
      const tokens = this.#issue(grant);
      this.audit.log('oauth.token', { grant: grant.id, client: client.client_name, device: grant.name });
      return tokens;
    }
    if (body.grant_type === 'refresh_token') {
      const h = sha256(String(body.refresh_token || ''));
      const hit = this.index.get(h);
      if (!hit) throw oauthError('invalid_grant', 'Refresh-Token ungültig');
      const grant = this.state.data.grants[hit.grantId];
      if (!grant) throw oauthError('invalid_grant', 'Verknüpfung wurde getrennt');
      if (hit.type === 'old-refresh') {
        // Wiederverwendung eines bereits rotierten Tokens → möglicher Diebstahl.
        this.revokeGrant(grant.id, 'refresh-token-reuse');
        throw oauthError('invalid_grant', 'Token wurde bereits verwendet; Verknüpfung aus Sicherheitsgründen getrennt');
      }
      if (hit.type !== 'refresh' || grant.refresh.exp < now()) throw oauthError('invalid_grant', 'Refresh-Token abgelaufen');
      if (clientId && clientId !== grant.clientId) throw oauthError('invalid_grant', 'Falscher Client');
      const client = await this.getClient(grant.clientId).catch(() => null);
      if (client) this.#authenticateClient(client, body, headers);
      grant.oldRefresh = [...(grant.oldRefresh || []), grant.refresh.hash].slice(-20);
      return this.#issue(grant);
    }
    throw oauthError('unsupported_grant_type', 'grant_type nicht unterstützt');
  }

  #issue(grant, { refresh = true } = {}) {
    if (this.state.data.locked) throw oauthError('access_denied', 'Bridge gesperrt', 423);
    if (grant.access) this.index.delete(grant.access.hash);
    if (grant.refresh) this.index.set(grant.refresh.hash, { grantId: grant.id, type: 'old-refresh' });
    const access = 'bra_' + rand(32);
    const ttl = this.cfg.auth.accessTtlSec;
    grant.access = { hash: sha256(access), exp: now() + ttl * 1000 };
    this.index.set(grant.access.hash, { grantId: grant.id, type: 'access' });
    const out = { access_token: access, token_type: 'Bearer', expires_in: ttl, scope: 'bridge' };
    if (refresh) {
      const rt = 'brr_' + rand(32);
      grant.refresh = { hash: sha256(rt), exp: now() + this.cfg.auth.refreshTtlDays * 86400_000 };
      this.index.set(grant.refresh.hash, { grantId: grant.id, type: 'refresh' });
      out.refresh_token = rt;
    }
    this.state.save();
    return out;
  }

  // Bearer-Token prüfen; liefert die Verknüpfung oder null.
  verifyAccess(token) {
    if (!token || this.state.data.locked) return null;
    const hit = this.index.get(sha256(token));
    if (!hit || hit.type !== 'access') return null;
    const g = this.state.data.grants[hit.grantId];
    if (!g || !g.access || g.access.exp < now()) return null;
    if (now() - (g.lastUsedAt || 0) > 60_000) {
      g.lastUsedAt = now();
      this.state.save();
    }
    return g;
  }

  // Sitzung für das Web-Dashboard (Cookie), 12 Stunden, ohne Refresh.
  createWebSession({ passphrase, code, deviceName }, meta = {}) {
    const factor = this.checkCredentials({ passphrase, code }, { via: 'web', ...meta });
    const grant = {
      id: 'gr_' + rand(9), kind: 'web', name: String(deviceName || 'Browser').slice(0, 80),
      clientId: 'dashboard', clientName: 'Web-Dashboard', factor, createdAt: now(), lastUsedAt: now(), oldRefresh: [],
    };
    this.state.data.grants[grant.id] = grant;
    const saved = this.cfg.auth.accessTtlSec;
    this.cfg.auth.accessTtlSec = 12 * 3600;
    try {
      const t = this.#issue(grant, { refresh: false });
      this.audit.log('web.login', { grant: grant.id, device: grant.name, factor, ...meta });
      return { token: t.access_token, grant };
    } finally {
      this.cfg.auth.accessTtlSec = saved;
    }
  }

  revokeToken(token) {
    const hit = this.index.get(sha256(String(token || '')));
    if (hit) this.revokeGrant(hit.grantId, 'revocation-endpoint');
  }

  revokeGrant(id, reason = 'manual') {
    const g = this.state.data.grants[id];
    if (!g) return false;
    delete this.state.data.grants[id];
    this.state.save();
    this.#rebuildIndex();
    this.audit.log('grant.revoked', { grant: id, device: g.name, reason });
    return true;
  }

  revokeAll(reason = 'manual') {
    const n = Object.keys(this.state.data.grants).length;
    this.state.data.grants = {};
    this.state.save();
    this.#rebuildIndex();
    this.codes.clear();
    this.audit.log('grant.revoked_all', { count: n, reason });
    return n;
  }

  listGrants() {
    return Object.values(this.state.data.grants).map((g) => ({
      id: g.id, kind: g.kind, name: g.name, client: g.clientName, factor: g.factor,
      createdAt: new Date(g.createdAt).toISOString(), lastUsedAt: new Date(g.lastUsedAt).toISOString(),
      expiresAt: g.refresh ? new Date(g.refresh.exp).toISOString() : g.access ? new Date(g.access.exp).toISOString() : null,
    }));
  }

  // Abgelaufene Einträge aufräumen.
  sweep() {
    let changed = false;
    for (const [id, g] of Object.entries(this.state.data.grants)) {
      const end = Math.max(g.refresh?.exp || 0, g.access?.exp || 0);
      if (end < now()) {
        delete this.state.data.grants[id];
        changed = true;
      }
    }
    for (const [k, c] of this.codes) if (c.exp < now()) this.codes.delete(k);
    if (changed) {
      this.state.save();
      this.#rebuildIndex();
    }
  }
}

export function oauthError(error, description, status = 400) {
  const err = new Error(description);
  err.oauth = { error, error_description: description };
  err.status = status;
  return err;
}

function buildRedirect(uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}
