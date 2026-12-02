// Kommandozeile als echte Prozesse: setup (interaktiv), start, status, pair, lock,
// unlock, panic, audit, stop.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { totpAt } from '../src/auth.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'bridge.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cli-'));
const HOME = path.join(tmp, 'home');
const PROJ = path.join(tmp, 'projekt');
const env = { ...process.env, BRIDGE_HOME: HOME, BRIDGE_SECRETS: 'file' };

const run = (...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: r.stdout + r.stderr };
};

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

before(() => fs.mkdirSync(PROJ, { recursive: true }));
after(() => {
  run('stop');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('help', () => {
  const r = run('help');
  assert.equal(r.code, 0);
  assert.match(r.out, /bridge panic/);
});

test('setup interaktiv', async () => {
  const child = spawn(process.execPath, [BIN, 'setup'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let secret = null;
  const answers = [
    [/Neue Passphrase/, () => 'kurz'],
    [/Neue Passphrase/, () => 'ein sehr langes test passwort'],
    [/Wiederholen/, () => 'ein sehr langes test passwort'],
    [/Zweiten Faktor/, () => 'j'],
    [/Zur Kontrolle/, () => totpAt(secret, Math.floor(Date.now() / 30000))],
    [/Ordner hinzufügen/, () => PROJ],
    [/Weiteren Ordner/, () => 'n'],
    [/Tunnel/, () => 'none'],
    [/Schnellmodus einschalten/, () => ''],
  ];
  let i = 0;
  child.stderr.on('data', (d) => { out += d; });
  child.stdout.on('data', (d) => {
    out += d;
    const m = /Einrichtungsschlüssel: ([A-Z2-7 ]+)/.exec(out);
    if (m) secret = m[1].replace(/ /g, '');
    while (i < answers.length) {
      const tail = out.slice(out.lastIndexOf('\n') + 1);
      if (!answers[i][0].test(tail) || !tail.endsWith(': ')) break;
      child.stdin.write(answers[i][1]() + '\n');
      out += '\n';
      i++;
    }
  });
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0, out);
  assert.match(out, /Zu kurz/);
  assert.match(out, /Gespeichert/);
  const cfg = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'));
  assert.equal(cfg.projects[0].path, fs.realpathSync(PROJ));
  assert.equal(cfg.mode, 'schnell', 'Schnellmodus ist der Vorschlag im Setup');
  assert.equal(cfg.approvals.mode, 'chatgpt');
  assert.ok(cfg.claude.allowedTools.includes('Bash(npm:*)'));
  const secrets = JSON.parse(fs.readFileSync(path.join(HOME, 'secrets.json'), 'utf8'));
  assert.match(secrets.passphrase, /^scrypt\$/);
  assert.ok(!JSON.stringify(secrets).includes('ein sehr langes'));
  assert.equal((fs.statSync(path.join(HOME, 'secrets.json')).mode & 0o777), 0o600);
  assert.equal((fs.statSync(HOME).mode & 0o777), 0o700);
  cfg.port = await freePort();
  fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify(cfg));
});

test('bridge mode schaltet um', () => {
  assert.match(run('mode', 'standard').out, /Betriebsart: standard \(Freigaben im Dashboard\)/);
  let cfg = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'));
  assert.equal(cfg.approvals.mode, 'dashboard');
  assert.ok(!cfg.claude.allowedTools.includes('Bash(npm:*)'));
  assert.match(run('mode', 'schnell').out, /ChatGPT-Chat/);
  cfg = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'));
  assert.equal(cfg.approvals.mode, 'chatgpt');
  assert.match(run('mode').out, /Betriebsart: schnell/);
  assert.notEqual(run('mode', 'quatsch').code, 1, 'unbekannte Art zeigt nur den Stand');
});

test('Home-Verzeichnis darf nicht freigegeben werden', () => {
  const r = run('projects', 'add', os.homedir());
  assert.notEqual(r.code, 0);
  assert.match(r.out, /zu weit/);
});

test('start, status, pair, lock, unlock, panic, stop', async () => {
  const s = run('start');
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /Bridge gestartet/);
  assert.match(run('status').out, /Zustand:\s+aktiv/);
  assert.match(run('pair').out, /Kopplungscode: [A-Z0-9]{4}-[A-Z0-9]{4}/);
  assert.match(run('lock').out, /locked: true/);
  assert.match(run('status').out, /GESPERRT/);
  run('unlock');
  assert.match(run('status').out, /Zustand:\s+aktiv/);
  assert.match(run('panic').out, /revoked/);
  run('unlock');
  assert.match(run('audit', 'verify').out, /unverändert/);
  assert.match(run('audit', '50').out, /bridge.locked/);
  const st = run('stop');
  assert.match(st.out, /gestoppt/);
  assert.match(run('status').out, /läuft nicht/);
});
