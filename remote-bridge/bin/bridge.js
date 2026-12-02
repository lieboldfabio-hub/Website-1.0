#!/usr/bin/env node
// Kommandozeile der Claude Remote Bridge. `bridge help` zeigt alle Befehle.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureHome, loadConfig, saveConfig, paths, DEFAULT_CONFIG, refuseRoot, VERSION, applyMode, MODES } from '../src/config.js';
import { Secrets } from '../src/secrets.js';
import { Audit } from '../src/audit.js';
import { hashPassphrase, newTotpSecret, totpUri, totpAt } from '../src/auth.js';
import { tailscaleBin, cloudflaredBin } from '../src/tunnel.js';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const LABEL = 'de.sf-webseiten.claude-bridge';
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);

const out = (...a) => console.log(...a);
const die = (msg, code = 1) => {
  console.error(`Fehler: ${msg}`);
  process.exit(code);
};

// ---------- Eingabe ----------

// Eine gemeinsame readline-Instanz, damit auch per Pipe gelieferte Eingaben
// (mehrere Zeilen auf einmal) nicht verloren gehen.
let rl = null;
const lines = [];
const waiting = [];
let muted = false;

function input() {
  if (rl) return;
  const tty = !!process.stdin.isTTY;
  rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: tty });
  if (tty) {
    const write = rl._writeToOutput.bind(rl);
    rl._writeToOutput = (str) => { if (!muted || str === '\r\n' || str === '\n') write(str); };
  }
  rl.on('line', (l) => (waiting.length ? waiting.shift()(l) : lines.push(l)));
  rl.on('close', () => { while (waiting.length) waiting.shift()(null); });
}

function closeInput() {
  rl?.close();
  rl = null;
}

async function ask(question, { hidden = false, def } = {}) {
  input();
  process.stdout.write(`${question}${def != null && def !== '' ? ` [${def}]` : ''}: `);
  muted = hidden;
  let a = lines.length ? lines.shift() : await new Promise((r) => waiting.push(r));
  muted = false;
  if (hidden && !process.stdin.isTTY) process.stdout.write('\n');
  if (a === null) die('Eingabe beendet.');
  a = a.trim();
  return a === '' && def != null ? String(def) : a;
}

async function yesNo(q, def = true) {
  const a = (await ask(`${q} (j/n)`, { def: def ? 'j' : 'n' })).toLowerCase();
  return a.startsWith('j') || a.startsWith('y');
}

// ---------- Admin-Socket ----------

function admin(method, url, body) {
  const p = paths();
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: p.socket, method, path: url, headers: { 'content-type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => {
        let j;
        try { j = JSON.parse(data); } catch { j = { raw: data }; }
        if (res.statusCode >= 400) reject(new Error(j.error || data));
        else resolve(j);
      });
    });
    req.on('error', (err) => reject(Object.assign(new Error('Bridge läuft nicht (bridge start)'), { cause: err, notRunning: true })));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function running() {
  try {
    return await admin('GET', '/status');
  } catch {
    return null;
  }
}

// ---------- Befehle ----------

async function setup() {
  refuseRoot();
  const p = ensureHome();
  const secrets = new Secrets(p);
  const existing = fs.existsSync(p.config);
  const cfg = loadConfig(p);
  out(`\nClaude Remote Bridge ${VERSION} – Einrichtung`);
  out(`Daten: ${p.home}`);
  out(`Geheimnisse: ${secrets.backend()}\n`);

  if (!secrets.get('passphrase') || await yesNo('Passphrase neu setzen?', false)) {
    for (;;) {
      const a = await ask('Neue Passphrase (mind. 12 Zeichen, am besten 4+ Wörter)', { hidden: true });
      if (a.length < 12) { out('Zu kurz.'); continue; }
      const b = await ask('Wiederholen', { hidden: true });
      if (a !== b) { out('Stimmt nicht überein.'); continue; }
      secrets.set('passphrase', hashPassphrase(a));
      out('Passphrase gespeichert (nur als scrypt-Hash).');
      break;
    }
  }

  cfg.auth.totp = await yesNo('Zweiten Faktor per Authenticator-App (TOTP) nutzen? Empfohlen – sonst brauchst du für jede neue Verknüpfung einen Kopplungscode vom Mac', cfg.auth.totp);
  if (cfg.auth.totp && (!secrets.get('totp') || await yesNo('TOTP-Schlüssel neu erzeugen?', false))) {
    const secret = newTotpSecret();
    out('\nIn der Authenticator-App (z. B. iOS „Passwörter" → Code einrichten, Google Authenticator, 1Password) eintragen:');
    out(`  Einrichtungsschlüssel: ${secret.match(/.{1,4}/g).join(' ')}`);
    out(`  oder als Link:         ${totpUri(secret, os.hostname())}\n`);
    for (;;) {
      const code = await ask('Zur Kontrolle den aktuellen 6-stelligen Code eingeben');
      const step = Math.floor(Date.now() / 30000);
      if ([step - 1, step, step + 1].some((s) => totpAt(secret, s) === code.replace(/\s/g, ''))) break;
      out('Code passt nicht. Uhrzeit auf beiden Geräten prüfen und erneut versuchen.');
    }
    secrets.set('totp', secret);
    out('TOTP eingerichtet.');
  }

  out('\nFreigegebene Projektordner – nur dort darf die Bridge lesen, schreiben und Befehle ausführen.');
  if (cfg.projects.length) out(cfg.projects.map((x) => `  ${x.name}: ${x.path}`).join('\n'));
  for (;;) {
    const a = await ask('Ordner hinzufügen (leer = fertig)', { def: cfg.projects.length ? '' : path.join(os.homedir(), 'Projekte') });
    if (!a) break;
    try { addProject(cfg, a); } catch (err) { out(err.message); }
    if (!(await yesNo('Weiteren Ordner hinzufügen?', false))) break;
  }

  const ts = tailscaleBin();
  const cf = cloudflaredBin();
  out(`\nTunnel für den Zugriff von unterwegs:`);
  out(`  tailscale   – feste HTTPS-Adresse, kostenlos, Konto nötig ${ts ? '(gefunden)' : '(nicht installiert)'}`);
  out(`  cloudflared – ohne Konto, aber neue Adresse bei jedem Start ${cf ? '(gefunden)' : '(nicht installiert)'}`);
  out('  none        – nur lokal (Tests)');
  const def = cfg.tunnel.provider !== 'none' ? cfg.tunnel.provider : ts ? 'tailscale' : cf ? 'cloudflared' : 'tailscale';
  for (;;) {
    const t = await ask('Tunnel', { def });
    if (['tailscale', 'cloudflared', 'cloudflared-named', 'none'].includes(t)) { cfg.tunnel.provider = t; break; }
  }
  if (cfg.tunnel.provider === 'cloudflared-named') {
    cfg.publicUrl = await ask('Öffentliche Adresse (https://…)', { def: cfg.publicUrl || '' });
    const tok = await ask('Cloudflare-Tunnel-Token', { hidden: true });
    if (tok) secrets.set('cloudflared-token', tok);
  } else if (cfg.tunnel.provider !== 'none') {
    cfg.publicUrl = ''; // kommt beim Start vom Tunnel
  }

  out('\nBetriebsart:');
  out('  Schnellmodus – für jemanden, der selbst am Mac sitzt und über ChatGPT arbeitet:');
  out('                 Bestätigungen direkt im ChatGPT-Chat, Claude Code darf npm, node,');
  out('                 git add/commit und Branches ohne Rückfrage. git push, Löschen usw.');
  out('                 fragt ChatGPT weiterhin nach.');
  out('  Standard     – Bestätigungen nur im Bridge-Dashboard, Claude Code mit kleiner Befehlsliste.');
  const fast = await yesNo('Schnellmodus einschalten?', cfg.mode ? cfg.mode === 'schnell' : true);
  applyMode(cfg, fast ? 'schnell' : 'standard');
  out(`Betriebsart: ${cfg.mode}. Später umschalten: bridge mode schnell|standard`);

  saveConfig(cfg, p);
  new Audit(p.audit).log('setup', { existing, projects: cfg.projects.map((x) => x.path), tunnel: cfg.tunnel.provider });
  out(`\nGespeichert: ${p.config}`);
  out('Weiter mit:  bridge start   (danach zeigt `bridge status` die Adresse für ChatGPT)');
}

function addProject(cfg, dir, name) {
  const full = path.resolve(dir.replace(/^~(?=$|\/)/, os.homedir()));
  if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) throw new Error(`Kein Ordner: ${full}`);
  const real = fs.realpathSync(full);
  if (real === os.homedir() || real === '/' || real === path.parse(real).root) throw new Error('Das ganze Home-Verzeichnis oder / freizugeben ist zu weit. Bitte einen Projektordner wählen.');
  if (real.startsWith(paths().home)) throw new Error('Das Bridge-Verzeichnis selbst kann nicht freigegeben werden.');
  const n = name || path.basename(real);
  if (cfg.projects.some((x) => x.name === n)) throw new Error(`Name schon vergeben: ${n}`);
  cfg.projects.push({ name: n, path: real });
  out(`  + ${n}: ${real}`);
}

async function start({ foreground = false } = {}) {
  refuseRoot();
  if (await running()) return out('Bridge läuft bereits. `bridge status` zeigt Details.');
  const p = ensureHome();
  if (foreground) return runServer();
  if (fs.existsSync(PLIST)) {
    spawnSync('launchctl', ['kickstart', `gui/${process.getuid()}/${LABEL}`], { stdio: 'inherit' });
  } else {
    const log = fs.openSync(p.log, 'a', 0o600);
    const child = spawn(process.execPath, [SELF, 'run'], { detached: true, stdio: ['ignore', log, log], env: process.env });
    child.unref();
  }
  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const st = await running();
    if (st && (st.publicUrl || st.tunnel.provider === 'none' || i > 70)) {
      out('Bridge gestartet.');
      return printStatus(st);
    }
  }
  die(`Start fehlgeschlagen. Log: ${p.log}\n${tail(p.log, 20)}`);
}

function tail(file, n) {
  try { return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n'); } catch { return ''; }
}

async function runServer() {
  const { createBridge } = await import('../src/server.js');
  const bridge = await createBridge({ log: (m) => console.log(`${new Date().toISOString()} ${m}`) });
  const stop = async (sig) => {
    await bridge.shutdown(sig);
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  try {
    await bridge.start();
  } catch (err) {
    console.error(`Fehler: ${err.message}`);
    process.exit(1);
  }
}

async function stop() {
  try {
    await admin('POST', '/shutdown');
  } catch (err) {
    const pidFile = paths().pid;
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      try { process.kill(pid, 'SIGTERM'); out(`Prozess ${pid} beendet.`); } catch { out('Kein laufender Prozess.'); }
      try { fs.unlinkSync(pidFile); } catch { /* egal */ }
      return;
    }
    return out('Bridge läuft nicht.');
  }
  for (let i = 0; i < 20 && await running(); i++) await new Promise((r) => setTimeout(r, 250));
  out('Bridge gestoppt. Tunnel ist geschlossen.');
}

function printStatus(st) {
  out(`Version:     ${st.version} (PID ${st.pid})`);
  out(`Zustand:     ${st.locked ? `GESPERRT – ${st.lockReason}` : 'aktiv'}`);
  out(`Lokal:       http://127.0.0.1:${st.port}/`);
  out(`Tunnel:      ${st.tunnel.provider}${st.tunnel.active ? ' (aktiv)' : st.tunnel.provider === 'none' ? '' : ' (NICHT aktiv – siehe bridge logs)'}`);
  if (st.publicUrl) {
    out(`Dashboard:   ${st.publicUrl}/`);
    out(`ChatGPT-MCP: ${st.mcpUrl}`);
  }
  out(`Geräte:      ${st.grants.length ? st.grants.map((g) => `${g.name} (${g.kind})`).join(', ') : 'keine'}`);
  out(`Läuft:       ${st.running.length ? st.running.map((j) => `${j.id} ${j.status} ${j.title}`).join('\n             ') : 'nichts'}`);
  if (st.pendingApprovals.length) {
    out('Freigaben:');
    for (const a of st.pendingApprovals) out(`  ${a.id}: ${a.summary.split('\n')[0]}  → bridge approve ${a.id}`);
  }
  out(`Geheimnisse: ${st.secrets}`);
}

function launchdPlist() {
  const p = paths();
  const pathEnv = [...new Set([
    path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin'),
    ...(process.env.PATH || '').split(':'), '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  ].filter(Boolean))].join(':');
  const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${x(process.execPath)}</string><string>${x(SELF)}</string><string>run</string></array>
  <key>WorkingDirectory</key><string>${x(ROOT)}</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${x(pathEnv)}</string><key>HOME</key><string>${x(os.homedir())}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${x(p.log)}</string>
  <key>StandardErrorPath</key><string>${x(p.log)}</string>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
`;
}

async function autostart(sub) {
  if (sub === 'show') return out(launchdPlist());
  if (process.platform !== 'darwin') die('Autostart gibt es nur auf macOS (launchd).');
  const domain = `gui/${process.getuid()}`;
  if (sub === 'enable') {
    const ok = await yesNo('Bridge bei jeder Anmeldung am Mac automatisch starten (inkl. Tunnel)?', false);
    closeInput();
    if (!ok) return out('Abgebrochen.');
    if (await running()) await stop();
    fs.mkdirSync(path.dirname(PLIST), { recursive: true });
    fs.writeFileSync(PLIST, launchdPlist(), { mode: 0o644 });
    spawnSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'ignore' });
    const r = spawnSync('launchctl', ['bootstrap', domain, PLIST], { stdio: 'inherit' });
    if (r.status !== 0) die('launchctl bootstrap fehlgeschlagen');
    out(`Autostart aktiv (${PLIST}). Abschalten: bridge autostart disable`);
  } else if (sub === 'disable') {
    spawnSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'ignore' });
    if (fs.existsSync(PLIST)) fs.unlinkSync(PLIST);
    out('Autostart abgeschaltet. Die Bridge läuft nicht mehr (bridge start zum manuellen Start).');
  } else {
    out(fs.existsSync(PLIST) ? `Autostart aktiv: ${PLIST}` : 'Autostart ist aus.');
  }
}

function help() {
  out(`Claude Remote Bridge ${VERSION}

Einrichtung
  bridge setup                 Passphrase, Authenticator, Projektordner, Tunnel
  bridge projects [add <pfad> [name] | remove <name>]
  bridge tunnel <tailscale|cloudflared|cloudflared-named|none>
  bridge mode <schnell|standard>         Schnellmodus: Bestätigung im Chat, Claude darf mehr
  bridge approvals <dashboard|chatgpt>   nur den Ort der Bestätigung ändern
  bridge openai <enable|disable>         optionaler Chat über die OpenAI-API (kostet)
  bridge autostart <enable|disable|status|show>

Betrieb
  bridge start | stop | restart | status
  bridge run                   im Vordergrund (für launchd/Fehlersuche)
  bridge pair [minuten]        einmaligen Kopplungscode für ein neues Gerät erzeugen
  bridge devices               verknüpfte Geräte
  bridge revoke <id|all>       Gerät trennen
  bridge approve <id> | reject <id>
  bridge cancel <job_id>

Notfall
  bridge lock                  sofort sperren: Jobs stoppen, Tunnel schließen
  bridge panic                 wie lock, zusätzlich alle Geräte trennen
  bridge unlock                wieder freigeben (nur hier am Mac möglich)

Protokoll
  bridge audit [anzahl] | bridge audit verify
  bridge logs`);
}

async function main() {
  const [cmd = 'help', ...args] = process.argv.slice(2);
  const p = paths();
  switch (cmd) {
    case 'setup': await setup(); return closeInput();
    case 'run': refuseRoot(); ensureHome(); return runServer();
    case 'start': return start({ foreground: args.includes('--foreground') });
    case 'stop': return stop();
    case 'restart': await stop(); return start();
    case 'status': {
      const st = await running();
      if (!st) return out('Bridge läuft nicht. Starten: bridge start');
      return printStatus(st);
    }
    case 'pair': {
      const r = await admin('POST', '/pair', { minutes: Number(args[0]) || 10 });
      out(`Kopplungscode: ${r.code}  (einmalig, ${r.validMinutes} Minuten gültig)`);
      return out('Auf dem anderen Gerät zusammen mit der Passphrase eingeben.');
    }
    case 'lock': return out(await admin('POST', '/lock', { reason: args.join(' ') || 'bridge lock' }));
    case 'panic': return out(await admin('POST', '/lock', { reason: 'bridge panic', revoke: true }));
    case 'unlock': return out(await admin('POST', '/unlock'));
    case 'devices': {
      const st = await admin('GET', '/status');
      if (!st.grants.length) return out('Keine Geräte verknüpft.');
      for (const g of st.grants) out(`${g.id}  ${g.name}  (${g.kind}, ${g.client})  zuletzt ${g.lastUsedAt}`);
      return;
    }
    case 'revoke': if (!args[0]) die('bridge revoke <id|all>'); return out(await admin('POST', '/revoke', { id: args[0] }));
    case 'approve': return out(await admin('POST', '/approve', { id: args[0], approve: true }));
    case 'reject': return out(await admin('POST', '/approve', { id: args[0], approve: false }));
    case 'cancel': return out(await admin('POST', '/cancel', { id: args[0] }));
    case 'projects': {
      ensureHome();
      const cfg = loadConfig(p);
      if (args[0] === 'add') { addProject(cfg, args[1] || die('Pfad fehlt'), args[2]); saveConfig(cfg, p); }
      else if (args[0] === 'remove') { cfg.projects = cfg.projects.filter((x) => x.name !== args[1]); saveConfig(cfg, p); }
      else for (const x of cfg.projects) out(`${x.name}: ${x.path}`);
      if (args[0] && await running()) out('Hinweis: Änderung gilt nach `bridge restart`.');
      return;
    }
    case 'tunnel': {
      ensureHome();
      const cfg = loadConfig(p);
      if (!['tailscale', 'cloudflared', 'cloudflared-named', 'none'].includes(args[0])) return out(`Aktuell: ${cfg.tunnel.provider}`);
      cfg.tunnel.provider = args[0];
      if (args[0] !== 'cloudflared-named') cfg.publicUrl = '';
      saveConfig(cfg, p);
      return out(`Tunnel: ${args[0]}. Gilt nach bridge restart.`);
    }
    case 'mode': {
      const cfg = loadConfig(p);
      if (!MODES[args[0]]) {
        return out(`Betriebsart: ${cfg.mode || 'standard'} (Freigaben: ${cfg.approvals.mode}, Claude-Werkzeuge: ${cfg.claude.allowedTools.length})\nUmschalten: bridge mode schnell | bridge mode standard`);
      }
      applyMode(cfg, args[0]);
      saveConfig(cfg, p);
      new Audit(p.audit).log('mode', { mode: args[0] });
      out(`Betriebsart: ${args[0]} (Freigaben im ${cfg.approvals.mode === 'chatgpt' ? 'ChatGPT-Chat' : 'Dashboard'}).`);
      if (await running()) out('Gilt nach: bridge restart');
      return;
    }
    case 'approvals': {
      const cfg = loadConfig(p);
      if (!['dashboard', 'chatgpt'].includes(args[0])) return out(`Aktuell: ${cfg.approvals.mode}`);
      cfg.approvals.mode = args[0];
      saveConfig(cfg, p);
      return out(`Freigabe-Modus: ${args[0]}. Gilt nach bridge restart.`);
    }
    case 'openai': {
      const cfg = loadConfig(p);
      const secrets = new Secrets(p);
      if (args[0] === 'enable') {
        const key = await ask('OpenAI-API-Schlüssel (sk-…)', { hidden: true });
        if (!key.startsWith('sk-')) die('Sieht nicht nach einem OpenAI-Schlüssel aus.');
        secrets.set('openai-api-key', key);
        cfg.openai.enabled = true;
        cfg.openai.model = await ask('Modell', { def: cfg.openai.model });
        closeInput();
      } else if (args[0] === 'disable') {
        cfg.openai.enabled = false;
        secrets.delete('openai-api-key');
      } else return out(`OpenAI-Chat: ${cfg.openai.enabled ? `an (${cfg.openai.model})` : 'aus'}`);
      saveConfig(cfg, p);
      return out(`OpenAI-Chat ${cfg.openai.enabled ? 'aktiviert' : 'deaktiviert'}. Gilt nach bridge restart.`);
    }
    case 'autostart': return autostart(args[0]);
    case 'audit': {
      const audit = new Audit(p.audit);
      if (args[0] === 'verify') {
        const r = audit.verify();
        return out(r.ok ? `Protokoll unverändert (${r.count} Einträge).` : `WARNUNG: Protokoll ab Zeile ${r.brokenAt} verändert!`);
      }
      for (const e of audit.tail(Number(args[0]) || 40)) {
        const { ts, event, prev, hash, ...rest } = e;
        out(`${ts}  ${event}  ${JSON.stringify(rest)}`);
      }
      return;
    }
    case 'logs': return out(tail(p.log, Number(args[0]) || 60));
    case 'config': return out(p.config);
    case 'version': case '--version': return out(VERSION);
    case 'help': case '--help': case '-h': return help();
    default: help(); process.exit(1);
  }
}

main().catch((err) => die(err.message));
export { DEFAULT_CONFIG };
