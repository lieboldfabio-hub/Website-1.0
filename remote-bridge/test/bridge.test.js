// Ende-zu-Ende-Tests: echte HTTP-Anfragen gegen eine laufende Bridge.
// Muss als normaler Benutzer laufen (die Bridge verweigert root).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.env.BRIDGE_SECRETS = 'file';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
const HOME = path.join(tmp, 'home');
const PROJ = path.join(tmp, 'projekt');
const OUTSIDE = path.join(tmp, 'draussen');
const PASS = 'richtig-langes-test-passwort';

const { hashPassphrase, newTotpSecret, totpAt } = await import('../src/auth.js');
const { createBridge } = await import('../src/server.js');
const { Audit } = await import('../src/audit.js');

let bridge, base, totp, openaiMock, openaiCalls = [];
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';

const step = () => Math.floor(Date.now() / 30000);
let usedSteps = new Set();
// Jeder TOTP-Schritt darf nur einmal verwendet werden; Tests nehmen den nächsten freien.
// Sind alle drei gültigen Schritte verbraucht, holt der Test einen Kopplungscode vom Admin-Socket.
async function nextTotp() {
  for (const s of [step() - 1, step(), step() + 1]) {
    if (!usedSteps.has(s)) { usedSteps.add(s); return totpAt(totp, s); }
  }
  return (await adminReq('POST', '/pair', { minutes: 2 })).json.code;
}

async function req(p, { method = 'GET', headers = {}, body, form, json, host } = {}) {
  const h = { host: host || new URL(base).host, ...headers };
  let payload = body;
  if (form) { payload = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
  if (json) { payload = JSON.stringify(json); h['content-type'] = 'application/json'; }
  return new Promise((resolve, reject) => {
    const r = http.request(base + p, { method, headers: h }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch { /* html/text */ }
        resolve({ status: res.statusCode, headers: res.headers, text: data, json: parsed });
      });
    });
    r.on('error', reject);
    r.end(payload);
  });
}

function adminReq(method, url, body) {
  return new Promise((resolve, reject) => {
    const r = http.request({ socketPath: bridge.paths.socket, method, path: url, headers: { 'content-type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(d) }));
    });
    r.on('error', reject);
    r.end(body ? JSON.stringify(body) : undefined);
  });
}

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function register() {
  const r = await req('/oauth/register', { method: 'POST', json: { client_name: 'ChatGPT', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' } });
  assert.equal(r.status, 201, r.text);
  return r.json.client_id;
}

// Vollständige OAuth-Verknüpfung wie ChatGPT sie durchführt.
async function link({ code = () => nextTotp(), device = 'Test-iPad' } = {}) {
  const clientId = await register();
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256', scope: 'bridge', resource: `${base}/mcp` });
  const page = await req(`/oauth/authorize?${q}`);
  assert.equal(page.status, 200, page.text);
  const requestToken = /name="request" value="([^"]+)"/.exec(page.text)[1];
  const post = await req('/oauth/authorize', { method: 'POST', form: { request: requestToken.replace(/&quot;/g, '"'), passphrase: PASS, code: await code(), device, decision: 'allow' } });
  assert.equal(post.status, 302, post.text);
  const loc = new URL(post.headers.location);
  assert.equal(loc.origin + loc.pathname, REDIRECT);
  assert.equal(loc.searchParams.get('state'), 'xyz');
  assert.equal(loc.searchParams.get('iss'), base);
  const tok = await req('/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code: loc.searchParams.get('code'), client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier, resource: `${base}/mcp` } });
  assert.equal(tok.status, 200, tok.text);
  return { ...tok.json, clientId };
}

async function mcpClient(token) {
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return client;
}

const call = async (client, name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { ...r, data: r.structuredContent, text: r.content?.[0]?.text };
};

before(async () => {
  process.env.OPENAI_API_KEY = 'sk-darf-nicht-durchsickern-12345';
  fs.mkdirSync(PROJ, { recursive: true });
  fs.mkdirSync(OUTSIDE, { recursive: true });
  fs.writeFileSync(path.join(OUTSIDE, 'geheim.txt'), 'nicht lesen');
  fs.writeFileSync(path.join(PROJ, 'README.md'), '# Testprojekt\nZeile zwei\n');
  fs.writeFileSync(path.join(PROJ, '.env'), 'OPENAI_API_KEY=sk-geheim');
  fs.symlinkSync(OUTSIDE, path.join(PROJ, 'link-raus'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: PROJ });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', 'README.md'], { cwd: PROJ });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'start'], { cwd: PROJ });

  // OpenAI-Responses-API-Attrappe
  openaiMock = http.createServer((rq, rs) => {
    let b = '';
    rq.on('data', (d) => { b += d; });
    rq.on('end', () => {
      const body = JSON.parse(b);
      openaiCalls.push({ body, auth: rq.headers.authorization });
      rs.setHeader('content-type', 'application/json');
      const hasOutput = Array.isArray(body.input) && body.input.some((i) => i.type === 'function_call_output');
      if (!hasOutput) {
        rs.end(JSON.stringify({ id: 'resp_1', output: [{ type: 'function_call', name: 'run_command', call_id: 'c1', arguments: JSON.stringify({ command: 'echo aus-dem-chat', wait_seconds: 5 }) }] }));
      } else {
        rs.end(JSON.stringify({ id: 'resp_2', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Fertig: aus-dem-chat' }] }] }));
      }
    });
  });
  await new Promise((r) => openaiMock.listen(0, '127.0.0.1', r));
  process.env.BRIDGE_OPENAI_BASE = `http://127.0.0.1:${openaiMock.address().port}`;

  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({
    port: 0,
    projects: [{ name: 'projekt', path: PROJ }],
    tunnel: { provider: 'none' },
    claude: { bin: path.join(HERE, 'fixtures', 'fake-claude.js') },
    openai: { enabled: true, model: 'test-model' },
    shell: { timeoutSec: 60 },
  }));
  totp = newTotpSecret();
  fs.writeFileSync(path.join(HOME, 'secrets.json'), JSON.stringify({ passphrase: hashPassphrase(PASS), totp, 'openai-api-key': 'sk-test-schluessel-123456789' }), { mode: 0o600 });

  const fetchImpl = async (url, opts) => {
    if (String(url).startsWith('https://chatgpt.com/oauth/client.json')) {
      return new Response(JSON.stringify({ client_id: 'https://chatgpt.com/oauth/client.json', client_name: 'ChatGPT (CIMD)', redirect_uris: [REDIRECT] }), { status: 200 });
    }
    return fetch(url, opts);
  };
  bridge = await createBridge({ home: HOME, log: () => {}, fetchImpl, startTunnel: false });
  await bridge.start();
  base = `http://127.0.0.1:${bridge.cfg.port}`;
  bridge.cfg.publicUrl = ''; // lokal
});

after(async () => {
  await bridge?.shutdown('test');
  openaiMock?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('verweigert root', async () => {
  const { refuseRoot } = await import('../src/config.js');
  if (process.getuid() === 0) assert.throws(refuseRoot, /root/);
  else assert.doesNotThrow(refuseRoot);
});

test('Metadaten und Host-Prüfung', async () => {
  const h = await req('/healthz');
  assert.equal(h.json.ok, true);
  const prm = await req('/.well-known/oauth-protected-resource/mcp');
  assert.equal(prm.json.resource, `${base}/mcp`);
  assert.deepEqual(prm.json.authorization_servers, [base]);
  const as = await req('/.well-known/oauth-authorization-server');
  assert.deepEqual(as.json.code_challenge_methods_supported, ['S256']);
  assert.equal(as.json.client_id_metadata_document_supported, true);
  assert.equal(as.json.authorization_response_iss_parameter_supported, true);
  const evil = await req('/healthz', { host: 'angreifer.example' });
  assert.equal(evil.status, 421);
});

test('MCP ohne Token: 401 mit resource_metadata', async () => {
  const r = await req('/mcp', { method: 'POST', json: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(r.status, 401);
  assert.match(r.headers['www-authenticate'], /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
  const bad = await req('/mcp', { method: 'POST', headers: { authorization: 'Bearer falsch' }, json: {} });
  assert.equal(bad.status, 401);
  assert.match(bad.headers['www-authenticate'], /invalid_token/);
});

test('Registrierung: fremde Redirect-URIs werden abgelehnt', async () => {
  const r = await req('/oauth/register', { method: 'POST', json: { redirect_uris: ['https://angreifer.example/cb'] } });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'invalid_redirect_uri');
  const r2 = await req('/oauth/register', { method: 'POST', json: { redirect_uris: ['http://chatgpt.com/cb'] } });
  assert.equal(r2.status, 400);
});

test('Autorisierung ohne PKCE wird per Redirect abgelehnt', async () => {
  const id = await register();
  const r = await req(`/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: REDIRECT, state: 's' })}`);
  assert.equal(r.status, 302);
  assert.match(r.headers.location, /error=invalid_request/);
  const wrong = await req(`/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: 'https://chatgpt.com/anderer', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' })}`);
  assert.equal(wrong.status, 400, 'falsche redirect_uri darf nicht weiterleiten');
});

test('OAuth-Verknüpfung, Refresh-Rotation und Erkennung von Token-Diebstahl', async () => {
  const t = await link();
  assert.match(t.access_token, /^bra_/);
  assert.match(t.refresh_token, /^brr_/);
  const r1 = await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.clientId } });
  assert.equal(r1.status, 200, r1.text);
  assert.notEqual(r1.json.refresh_token, t.refresh_token);
  // altes Token erneut verwenden → Verknüpfung wird getrennt
  const reuse = await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.clientId } });
  assert.equal(reuse.status, 400);
  const after = await req('/mcp', { method: 'POST', headers: { authorization: `Bearer ${r1.json.access_token}` }, json: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(after.status, 401, 'nach Diebstahlerkennung ist auch das neue Token ungültig');
});

test('PKCE: falscher Verifier wird abgelehnt; Code ist einmalig', async () => {
  const clientId = await register();
  const { challenge } = pkce();
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' });
  const page = await req(`/oauth/authorize?${q}`);
  const rt = /name="request" value="([^"]+)"/.exec(page.text)[1];
  const post = await req('/oauth/authorize', { method: 'POST', form: { request: rt, passphrase: PASS, code: await nextTotp(), decision: 'allow' } });
  const code = new URL(post.headers.location).searchParams.get('code');
  const bad = await req('/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: pkce().verifier } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'invalid_grant');
});

test('TOTP-Code ist nicht wiederverwendbar; Kopplungscode vom Mac funktioniert einmal', async () => {
  const s = [step() - 1, step(), step() + 1].find((x) => !usedSteps.has(x));
  usedSteps.add(s);
  const code = totpAt(totp, s);
  await link({ code: () => code });
  await assert.rejects(link({ code: () => code }));
  const pc = await adminReq('POST', '/pair', { minutes: 5 });
  assert.match(pc.json.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  await link({ code: () => pc.json.code.toLowerCase() });
  await assert.rejects(link({ code: () => pc.json.code }));
  bridge.state.data.failedLogins = [];
});

test('CIMD: client_id als HTTPS-URL', async () => {
  const { challenge } = pkce();
  const q = new URLSearchParams({ response_type: 'code', client_id: 'https://chatgpt.com/oauth/client.json', redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' });
  const page = await req(`/oauth/authorize?${q}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /ChatGPT \(CIMD\)/);
  const evil = await req(`/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: 'https://evil.example/c.json', redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })}`);
  assert.equal(evil.status, 400);
});

let client, token;

test('MCP: Werkzeuge auflisten und bridge_info', async () => {
  token = (await link()).access_token;
  client = await mcpClient(token);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ['bridge_info', 'run_command', 'claude_task', 'read_file', 'git', 'job_status', 'cancel_job', 'run_steps']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('approve_action'), 'approve_action nur im Modus chatgpt');
  const del = tools.find((t) => t.name === 'delete_file');
  assert.equal(del.annotations.destructiveHint, true);
  const info = await call(client, 'bridge_info');
  assert.equal(info.data.projects[0].name, 'projekt');
});

test('Terminal: Befehl ausführen, Ausgabe zurück', async () => {
  const r = await call(client, 'run_command', { command: 'echo hallo && pwd && echo $OPENAI_API_KEY-leer', wait_seconds: 10 });
  assert.equal(r.data.job.status, 'succeeded', r.text);
  assert.match(r.data.output, /hallo/);
  assert.ok(r.data.output.includes(fs.realpathSync(PROJ)));
  assert.match(r.data.output, /^-leer$/m, 'Geheimnisse aus der Umgebung werden nicht weitergegeben');
  const fail = await call(client, 'run_command', { command: 'exit 3', wait_seconds: 10 });
  assert.equal(fail.data.job.status, 'failed');
  assert.equal(fail.data.job.exitCode, 3);
});

test('Terminal: gesperrte Befehle und Ordner außerhalb', async () => {
  const s = await call(client, 'run_command', { command: 'sudo ls' });
  assert.equal(s.isError, true);
  assert.match(s.text, /sudo/);
  const out = await call(client, 'run_command', { command: 'ls', cwd: '../draussen' });
  assert.equal(out.isError, true);
  assert.match(out.text, /außerhalb/);
  const sec = await call(client, 'run_command', { command: 'security find-generic-password -s x' });
  assert.equal(sec.isError, true);
});

test('Freigabe: destruktiver Befehl wartet, Dashboard bestätigt, dann läuft er', async () => {
  fs.writeFileSync(path.join(PROJ, 'weg.txt'), 'x');
  const r = await call(client, 'run_command', { command: 'rm weg.txt', wait_seconds: 2 });
  assert.equal(r.data.job.status, 'pending_approval');
  assert.ok(fs.existsSync(path.join(PROJ, 'weg.txt')));
  // Dashboard-Login
  const login = await req('/api/login', { method: 'POST', json: { passphrase: PASS, code: await nextTotp(), device: 'iPhone' } });
  assert.equal(login.status, 200, login.text);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const noCsrf = await req('/api/state', { headers: { cookie } });
  assert.equal(noCsrf.status, 401, 'ohne X-Requested-With kein Zugriff (CSRF)');
  const st = await req('/api/state', { headers: { cookie, 'x-requested-with': 'bridge' } });
  assert.equal(st.json.pending.length, 1);
  const ok = await req(`/api/approvals/${st.json.pending[0].id}`, { method: 'POST', headers: { cookie, 'x-requested-with': 'bridge' }, json: { approve: true } });
  assert.equal(ok.status, 200, ok.text);
  const done = await call(client, 'job_status', { job_id: r.data.job.id, wait_seconds: 10 });
  assert.equal(done.data.job.status, 'succeeded');
  assert.ok(!fs.existsSync(path.join(PROJ, 'weg.txt')));
  // Ablehnen
  const r2 = await call(client, 'git', { args: ['push'], wait_seconds: 0 });
  assert.equal(r2.data.job.status, 'pending_approval');
  const appr = await adminReq('POST', '/approve', { id: r2.data.approval.id, approve: false });
  assert.equal(appr.json.status, 'rejected');
  const st2 = await call(client, 'job_status', { job_id: r2.data.job.id });
  assert.equal(st2.data.job.status, 'rejected');
});

test('Abbrechen: langer Job wird samt Kindprozessen beendet', async () => {
  const marker = path.join(PROJ, 'nicht-erreicht.txt');
  const r = await call(client, 'run_command', { command: `sleep 20; touch ${marker}`, wait_seconds: 1 });
  assert.equal(r.data.job.status, 'running');
  const t0 = Date.now();
  const c = await call(client, 'cancel_job', { job_id: r.data.job.id });
  assert.equal(c.data.cancelled, true);
  const s = await call(client, 'job_status', { job_id: r.data.job.id, wait_seconds: 10 });
  assert.equal(s.data.job.status, 'cancelled');
  assert.ok(Date.now() - t0 < 6000);
  await new Promise((res) => setTimeout(res, 300));
  assert.ok(!fs.existsSync(marker));
});

test('Zeitlimit', async () => {
  const r = await call(client, 'run_command', { command: 'sleep 10', timeout_sec: 1, wait_seconds: 8 });
  assert.equal(r.data.job.status, 'timeout');
});

test('Ausgabe fortlaufend abholen (offset)', async () => {
  const r = await call(client, 'run_command', { command: 'for i in 1 2 3; do echo zeile$i; sleep 0.4; done', wait_seconds: 0 });
  const first = await call(client, 'job_status', { job_id: r.data.job.id, offset: 0 });
  const end = await call(client, 'job_status', { job_id: r.data.job.id, offset: first.data.output_next_offset, wait_seconds: 10 });
  assert.equal(end.data.job.status, 'succeeded');
  assert.equal((first.data.output + end.data.output).match(/zeile\d/g).join(','), 'zeile1,zeile2,zeile3');
});

test('Dateien: lesen, schreiben, bearbeiten, suchen, Schutz', async () => {
  const rd = await call(client, 'read_file', { path: 'README.md' });
  assert.match(rd.data.content, /Testprojekt/);
  const env = await call(client, 'read_file', { path: '.env' });
  assert.equal(env.isError, true);
  const trav = await call(client, 'read_file', { path: '../draussen/geheim.txt' });
  assert.equal(trav.isError, true);
  const link = await call(client, 'read_file', { path: 'link-raus/geheim.txt' });
  assert.equal(link.isError, true, 'Symlink nach außen wird erkannt');
  const abs = await call(client, 'read_file', { path: '/etc/passwd' });
  assert.equal(abs.isError, true);
  const w = await call(client, 'write_file', { path: 'neu/datei.txt', content: 'eins\nzwei\n' });
  assert.equal(w.data.created, true);
  const e = await call(client, 'edit_file', { path: 'neu/datei.txt', old_text: 'zwei', new_text: 'drei' });
  assert.equal(e.data.replacements, 1);
  assert.equal(fs.readFileSync(path.join(PROJ, 'neu/datei.txt'), 'utf8'), 'eins\ndrei\n');
  const s = await call(client, 'search_files', { query: 'drei' });
  assert.ok(s.data.hits.some((h) => h.path === path.join('neu', 'datei.txt') && h.line === 2));
  assert.ok(!s.data.hits.some((h) => h.path === '.env'));
  const l = await call(client, 'list_files', { depth: 2 });
  assert.ok(l.data.entries.some((x) => x.path === 'README.md'));
  const d = await call(client, 'delete_file', { path: 'neu/datei.txt' });
  assert.equal(d.data.job.status, 'pending_approval');
});

test('Git: lesend sofort, gefährliche Optionen gesperrt', async () => {
  const st = await call(client, 'git', { args: ['log', '--oneline'], wait_seconds: 10 });
  assert.equal(st.data.job.status, 'succeeded');
  assert.match(st.data.output, /start/);
  const c = await call(client, 'git', { args: ['-c', 'core.sshCommand=evil', 'fetch'] });
  assert.equal(c.isError, true);
  const reset = await call(client, 'git', { args: ['reset', '--hard'], wait_seconds: 0 });
  assert.equal(reset.data.job.status, 'pending_approval');
});

test('GitHub-CLI: auth gesperrt, Schreibaktionen brauchen Freigabe', async () => {
  const a = await call(client, 'github', { args: ['auth', 'token'] });
  assert.equal(a.isError, true);
  const pr = await call(client, 'github', { args: ['pr', 'create', '--fill'], wait_seconds: 0 });
  assert.equal(pr.data.job.status, 'pending_approval');
});

test('Claude Code: Auftrag, Ergebnis, Session fortsetzen', async () => {
  const r = await call(client, 'claude_task', { prompt: 'Bitte README prüfen', wait_seconds: 15 });
  assert.equal(r.data.job.status, 'succeeded', r.text);
  assert.match(r.data.output, /Auftrag erhalten: Bitte README prüfen/);
  assert.match(r.data.output, /→ Read README\.md/);
  assert.match(r.data.output, /--permission-mode acceptEdits/);
  assert.match(r.data.output, /--allowedTools Read,Edit/);
  const sid = r.data.result.sessionId;
  assert.match(sid, /^[0-9a-f-]{36}$/);
  const r2 = await call(client, 'claude_task', { prompt: 'weiter', session_id: sid, wait_seconds: 15 });
  assert.equal(r2.data.result.sessionId, sid);
  assert.match(r2.data.output, new RegExp(`--resume ${sid}`));
  const f = await call(client, 'claude_task', { prompt: 'FEHLER bitte', wait_seconds: 15 });
  assert.equal(f.data.job.status, 'failed');
  const by = await call(client, 'claude_task', { prompt: 'x', permission_mode: 'bypassPermissions', wait_seconds: 0 });
  assert.equal(by.data.job.status, 'pending_approval');
});

test('Claude Code: langen Auftrag abbrechen', async () => {
  const r = await call(client, 'claude_task', { prompt: 'LANGSAM', wait_seconds: 1 });
  assert.equal(r.data.job.status, 'running');
  await call(client, 'cancel_job', { job_id: r.data.job.id });
  const s = await call(client, 'job_status', { job_id: r.data.job.id, wait_seconds: 8 });
  assert.equal(s.data.job.status, 'cancelled');
});

test('Claude Cloud-Session (mit Freigabe) und Hintergrund-Liste', async () => {
  const r = await call(client, 'claude_cloud_start', { description: 'Tests reparieren', wait_seconds: 0 });
  assert.equal(r.data.job.status, 'pending_approval');
  await adminReq('POST', '/approve', { id: r.data.approval.id });
  const s = await call(client, 'job_status', { job_id: r.data.job.id, wait_seconds: 10 });
  assert.equal(s.data.result.url, 'https://claude.ai/code/session_TEST123');
  const bg = await call(client, 'claude_background_list');
  assert.equal(bg.data.ok, true);
});

test('Mehrstufiger Ablauf', async () => {
  const r = await call(client, 'run_steps', { steps: [{ command: 'echo eins' }, { type: 'claude', prompt: 'zwei' }, { prompt: 'drei' }, { command: 'echo vier' }], wait_seconds: 20 });
  assert.equal(r.data.job.status, 'succeeded', r.text);
  const out = (await call(client, 'job_status', { job_id: r.data.job.id, offset: 0, max_chars: 50000 })).data.output;
  assert.match(out, /Schritt 4\/4/);
  const sids = [...out.matchAll(/--resume ([0-9a-f-]{36})/g)].map((m) => m[1]);
  assert.equal(sids.length, 1, 'der zweite Claude-Schritt setzt die Session des ersten fort');
  const stop = await call(client, 'run_steps', { steps: [{ command: 'false' }, { command: 'echo nie' }], wait_seconds: 10 });
  assert.equal(stop.data.job.status, 'failed');
  const den = await call(client, 'run_steps', { steps: [{ command: 'echo ok' }, { command: 'sudo id' }] });
  assert.equal(den.isError, true);
});

test('OpenAI-Responses-Chat (Attrappe) nutzt dieselben Werkzeuge', async () => {
  const login = await req('/api/login', { method: 'POST', json: { passphrase: PASS, code: await nextTotp(), device: 'Browser' } });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const r = await req('/api/chat', { method: 'POST', headers: { cookie, 'x-requested-with': 'bridge' }, json: { message: 'sag hallo' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.text, 'Fertig: aus-dem-chat');
  assert.deepEqual(r.json.toolCalls.map((c) => c.tool), ['run_command']);
  assert.equal(openaiCalls[0].auth, 'Bearer sk-test-schluessel-123456789');
  assert.ok(openaiCalls[0].body.tools.some((t) => t.name === 'claude_task' && t.parameters.properties.prompt));
  const second = JSON.stringify(openaiCalls[1].body.input);
  assert.match(second, /aus-dem-chat/);
});

test('Protokoll: Hash-Kette und Schwärzung', async () => {
  const audit = new Audit(bridge.paths.audit);
  assert.equal(audit.verify().ok, true);
  const raw = fs.readFileSync(bridge.paths.audit, 'utf8');
  assert.ok(!raw.includes('sk-test-schluessel'), 'Schlüssel nicht im Protokoll');
  assert.match(raw, /"event":"shell.request"/);
  const copy = path.join(tmp, 'audit-kopie.log');
  fs.writeFileSync(copy, raw.replace('echo hallo', 'echo HALLO'));
  assert.equal(new Audit(copy).verify().ok, false);
});

test('Fehlversuche: Drosselung nach 5 falschen Anmeldungen', async () => {
  bridge.state.data.failedLogins = [];
  for (let i = 0; i < 5; i++) {
    const r = await req('/api/login', { method: 'POST', json: { passphrase: 'falsch', code: '000000' } });
    assert.equal(r.status, 401);
  }
  const r = await req('/api/login', { method: 'POST', json: { passphrase: PASS, code: await nextTotp() } });
  assert.equal(r.status, 429);
  bridge.state.data.failedLogins = [];
});

test('Notaus: alles gesperrt, Geräte getrennt, Entsperren nur lokal', async () => {
  const running = await call(client, 'run_command', { command: 'sleep 20', wait_seconds: 0 });
  const login = await req('/api/login', { method: 'POST', json: { passphrase: PASS, code: await nextTotp(), device: 'Panik' } });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const p = await req('/api/panic', { method: 'POST', headers: { cookie, 'x-requested-with': 'bridge' } });
  assert.equal(p.status, 200, p.text);
  const killed = await bridge.jobs.waitFor(bridge.jobs.get(running.data.job.id), 6000);
  assert.equal(killed.status, 'cancelled');
  const m = await req('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}` }, json: {} });
  assert.equal(m.status, 423);
  const l = await req('/api/login', { method: 'POST', json: { passphrase: PASS, code: await nextTotp() } });
  assert.equal(l.status, 423);
  const st = await adminReq('GET', '/status');
  assert.equal(st.json.locked, true);
  assert.equal(st.json.grants.length, 0);
  await adminReq('POST', '/unlock');
  const h = await req('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}` }, json: {} });
  assert.equal(h.status, 401, 'altes Token bleibt nach dem Entsperren ungültig');
});
