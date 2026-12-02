// Pfade, Konfiguration und Zustand der Bridge.
// Alles liegt in einem Verzeichnis mit Rechten 0700; Dateien mit 0600.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const VERSION = '1.0.0';

export function bridgeHome() {
  if (process.env.BRIDGE_HOME) return path.resolve(process.env.BRIDGE_HOME);
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'ClaudeBridge');
  }
  return path.join(os.homedir(), '.config', 'claude-bridge');
}

export function paths(home = bridgeHome()) {
  return {
    home,
    config: path.join(home, 'config.json'),
    state: path.join(home, 'state.json'),
    secrets: path.join(home, 'secrets.json'), // nur ohne macOS-Schlüsselbund
    audit: path.join(home, 'audit.log'),
    jobs: path.join(home, 'jobs'),
    log: path.join(home, 'bridge.log'),
    pid: path.join(home, 'bridge.pid'),
    socket: path.join(home, 'admin.sock'),
  };
}

export function ensureHome(home = bridgeHome()) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  fs.mkdirSync(path.join(home, 'jobs'), { recursive: true, mode: 0o700 });
  return paths(home);
}

export const DEFAULT_CONFIG = {
  port: 8787,
  host: '127.0.0.1',
  // Öffentliche HTTPS-Adresse (Tailscale Funnel oder Cloudflare). Wird beim Start
  // vom Tunnel gesetzt, wenn leer.
  publicUrl: '',
  tunnel: { provider: 'none' }, // tailscale | cloudflared | none
  projects: [], // [{ name, path }] — nur hier darf gearbeitet werden
  permissions: {
    shell: true,
    files: true,
    git: true,
    github: true,
    claude: true,
    claudeCloud: true,
  },
  shell: {
    mode: 'standard', // standard | confirm_all | allowlist
    allowlist: ['ls', 'cat', 'pwd', 'git status', 'git log', 'git diff', 'npm test', 'npm run'],
    timeoutSec: 900,
    shell: process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash',
    passEnv: [], // zusätzliche Umgebungsvariablen, die trotz Filter durchgereicht werden
    sandbox: false, // macOS sandbox-exec: Schreibzugriffe nur in Projektordnern (experimentell)
  },
  files: {
    maxReadBytes: 512 * 1024,
    allowSecretFiles: false,
    confirmOverwrite: false,
  },
  claude: {
    bin: 'claude',
    defaultPermissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(ls:*)'],
    model: '',
    maxBudgetUsd: 0, // 0 = keine Grenze; nur für API-Schlüssel relevant
  },
  approvals: {
    mode: 'dashboard', // dashboard | chatgpt
    ttlSec: 900,
  },
  auth: {
    totp: true,
    accessTtlSec: 3600,
    refreshTtlDays: 30,
    redirectHosts: ['chatgpt.com', 'chat.openai.com', 'claude.ai', 'claude.com'],
    allowLocalhostRedirect: true,
  },
  jobs: { keep: 200, maxOutputBytes: 2 * 1024 * 1024 },
  openai: { enabled: false, model: 'gpt-5-mini' },
};

function deepMerge(base, extra) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) {
    return extra === undefined ? base : extra;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    out[k] = (k in base && typeof base[k] === 'object' && !Array.isArray(base[k]) && base[k] !== null)
      ? deepMerge(base[k], v)
      : v;
  }
  return out;
}

export function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`${file} ist kein gültiges JSON: ${err.message}`);
  }
}

export function loadConfig(p = paths()) {
  const cfg = deepMerge(DEFAULT_CONFIG, readJson(p.config, {}));
  cfg.projects = (cfg.projects || []).map((pr) => ({
    name: pr.name || path.basename(pr.path),
    path: path.resolve(pr.path.replace(/^~(?=$|\/)/, os.homedir())),
  }));
  return cfg;
}

export function saveConfig(cfg, p = paths()) {
  writeJsonAtomic(p.config, cfg);
}

// Zustand: Sperre, registrierte Clients, verknüpfte Geräte (Token-Hashes),
// Fehlversuche. Wird nur vom laufenden Server geschrieben.
export class StateStore {
  constructor(file) {
    this.file = file;
    this.data = readJson(file, null) || {
      locked: false,
      lockReason: '',
      clients: {},
      grants: {},
      pairingCodes: [],
      failedLogins: [],
      usedTotp: [],
    };
    this.data.clients ||= {};
    this.data.grants ||= {};
    this.data.pairingCodes ||= [];
    this.data.failedLogins ||= [];
    this.data.usedTotp ||= [];
  }
  reload() {
    const fresh = readJson(this.file, null);
    if (fresh) this.data = { ...this.data, ...fresh };
  }
  save() {
    writeJsonAtomic(this.file, this.data);
  }
}

export function refuseRoot() {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new Error('Die Bridge läuft absichtlich nicht als root. Bitte als normaler Benutzer starten.');
  }
}

// ---------- Betriebsarten ----------
// schnell:  für jemanden, der selbst am Mac sitzt und über ChatGPT arbeitet.
//           Bestätigungen im Chat statt im Dashboard; Claude Code darf typische
//           Entwicklungsbefehle (npm, node, git add/commit, Branches) ohne Rückfrage
//           ausführen. git push, Löschen usw. über die Bridge brauchen weiter eine
//           Bestätigung – nur eben im Chat.
// standard: Bestätigungen im Dashboard, Claude Code nur mit kleiner Befehlsliste.
export const SCHNELL_TOOLS = [
  'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite', 'WebSearch', 'WebFetch',
  'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(wc:*)', 'Bash(find:*)', 'Bash(grep:*)',
  'Bash(mkdir:*)', 'Bash(touch:*)', 'Bash(cp:*)',
  'Bash(npm:*)', 'Bash(npx:*)', 'Bash(pnpm:*)', 'Bash(yarn:*)', 'Bash(node:*)', 'Bash(python3:*)',
  'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git add:*)',
  'Bash(git commit:*)', 'Bash(git switch:*)', 'Bash(git checkout -b:*)', 'Bash(git branch:*)',
  'Bash(git stash:*)', 'Bash(git fetch:*)', 'Bash(git pull:*)',
];

export const MODES = {
  schnell: {
    approvals: { mode: 'chatgpt' },
    claude: { defaultPermissionMode: 'acceptEdits', allowedTools: SCHNELL_TOOLS },
  },
  standard: {
    approvals: { mode: DEFAULT_CONFIG.approvals.mode },
    claude: { defaultPermissionMode: DEFAULT_CONFIG.claude.defaultPermissionMode, allowedTools: DEFAULT_CONFIG.claude.allowedTools },
  },
};

export function applyMode(cfg, name) {
  const m = MODES[name];
  if (!m) throw new Error(`Unbekannte Betriebsart: ${name} (schnell | standard)`);
  cfg.mode = name;
  cfg.approvals.mode = m.approvals.mode;
  cfg.claude.defaultPermissionMode = m.claude.defaultPermissionMode;
  cfg.claude.allowedTools = [...m.claude.allowedTools];
  return cfg;
}
