// Zugriffsregeln: freigegebene Ordner, geschützte Dateien, Einstufung von Befehlen.
//
// Wichtig: Die Einstufung von Shell-Befehlen per Muster ist ein Sicherheitsnetz,
// keine Sandbox. Die eigentlichen Schutzschichten sind Anmeldung, Bestätigungspflicht,
// Ausführung ohne Root-Rechte und das Protokoll. Im Modus `confirm_all` muss jeder
// Befehl bestätigt werden, im Modus `allowlist` laufen nur freigegebene Präfixe.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class PolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PolicyError';
  }
}

// ---------- Pfade ----------

function realpathLoose(p) {
  // Wie realpath, aber auch für noch nicht existierende Dateien: der nächste
  // existierende Elternordner wird aufgelöst, der Rest angehängt.
  let cur = p;
  const rest = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return path.join(real, ...rest.reverse());
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function projectByName(cfg, name) {
  if (!name) return cfg.projects[0] || null;
  return cfg.projects.find((p) => p.name === name) || null;
}

// Liefert den echten, geprüften Pfad innerhalb eines freigegebenen Projekts.
export function resolveInProjects(cfg, input, { project } = {}) {
  if (!cfg.projects.length) {
    throw new PolicyError('Es sind keine Projektordner freigegeben (bridge projects add <pfad>).');
  }
  if (typeof input !== 'string' || input.includes('\0')) throw new PolicyError('Ungültiger Pfad');
  let base = projectByName(cfg, project);
  if (project && !base) throw new PolicyError(`Unbekanntes Projekt: ${project}`);
  let raw = input.replace(/^~(?=$|\/)/, os.homedir());
  const candidate = path.isAbsolute(raw) ? raw : path.join(base.path, raw || '.');
  const real = realpathLoose(path.resolve(candidate));
  for (const p of cfg.projects) {
    const root = realpathLoose(p.path);
    if (real === root || real.startsWith(root + path.sep)) {
      return { path: real, project: p, root, relative: path.relative(root, real) || '.' };
    }
  }
  throw new PolicyError(`Pfad liegt außerhalb der freigegebenen Projektordner: ${input}`);
}

const SECRET_FILE = [
  /(^|\/)\.env(\..*)?$/i,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.netrc$/,
  /(^|\/)\.npmrc$/,
  /(^|\/)\.git-credentials$/,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/,
  /\.(pem|key|p12|pfx|keychain|keychain-db)$/i,
  /(^|\/)secrets?\.(json|ya?ml|toml)$/i,
];

export function isSecretFile(p) {
  return SECRET_FILE.some((re) => re.test(p));
}

export function checkFileAccess(cfg, resolved) {
  if (!cfg.files.allowSecretFiles && isSecretFile(resolved.path)) {
    throw new PolicyError(`Zugriff auf mögliche Geheimnisdatei gesperrt: ${resolved.relative} (files.allowSecretFiles)`);
  }
}

// ---------- Shell ----------

// Immer gesperrt, auch mit Bestätigung.
const DENY = [
  [/(^|[\s;&|(`])(sudo|su|doas|pkexec)(\s|$)/, 'Rechteausweitung (sudo/su) ist nicht erlaubt'],
  [/\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+(-[a-zA-Z]+\s+)*(\/|~|\$HOME|\/\*|~\/\*)(\s|$)/, 'Löschen von / oder ~ ist nicht erlaubt'],
  [/\b(mkfs|fdisk|diskutil\s+(erase|zero|secure|partition|apfs\s+delete))/, 'Datenträgerbefehle sind nicht erlaubt'],
  [/\bdd\b[^|;&]*\bof=\/dev\//, 'Schreiben auf Geräte ist nicht erlaubt'],
  [/(^|[\s;&|])(shutdown|reboot|halt|poweroff)(\s|$)/, 'Herunterfahren ist nicht erlaubt'],
  [/\b(csrutil|spctl\s+--master-disable|nvram)\b/, 'Systemschutz-Befehle sind nicht erlaubt'],
  [/\bsecurity\s+(find|dump|export|delete|unlock|add)-?/, 'Zugriff auf den Schlüsselbund ist nicht erlaubt'],
  [/\b(gh\s+auth\s+(token|status\s+--show-token)|claude\s+setup-token)\b/, 'Ausgabe von Zugangstoken ist nicht erlaubt'],
  [/:\(\)\s*\{\s*:\|:&\s*\}\s*;?\s*:/, 'Fork-Bombe'],
  [/ClaudeBridge|claude-bridge|admin\.sock/, 'Die Bridge darf sich nicht selbst verändern'],
  [/\blaunchctl\s+(unload|bootout|remove|disable)\b/, 'Dienste abschalten ist nicht erlaubt'],
  [/\bchmod\s+(-R\s+)?[0-7]*777\s+\/(\s|$)/, 'chmod 777 auf / ist nicht erlaubt'],
];

// Brauchen eine Bestätigung.
const CONFIRM = [
  [/(^|[\s;&|(`])(rm|rmdir|unlink|shred|srm)(\s|$)/, 'löscht Dateien'],
  [/(^|[\s;&|(`])mv(\s|$)/, 'verschiebt/überschreibt Dateien'],
  [/\bfind\b[^|;&]*\s-(delete|exec)\b/, 'find mit -delete/-exec'],
  [/\bxargs\b/, 'xargs kann beliebige Befehle ausführen'],
  [/\btruncate\b/, 'kürzt Dateien'],
  [/\bgit\s+push\b/, 'git push veröffentlicht Änderungen'],
  [/\bgit\s+reset\s+--hard\b/, 'git reset --hard verwirft Änderungen'],
  [/\bgit\s+clean\b/, 'git clean löscht unversionierte Dateien'],
  [/\bgit\s+(checkout|restore)\s+(--\s|\.|-f)/, 'verwirft lokale Änderungen'],
  [/\bgit\s+branch\s+-(D|d|-delete)\b/, 'löscht Branches'],
  [/\bgit\s+(rebase|filter-branch|filter-repo|reflog\s+expire|gc\s+--prune|stash\s+(drop|clear)|tag\s+-d)\b/, 'schreibt Git-Verlauf um'],
  [/\bgit\s+commit\b[^;&|]*--amend\b/, 'ändert einen bestehenden Commit'],
  [/\bgh\s+(pr\s+(merge|close)|repo\s+(delete|archive|edit|rename|create)|release|secret|variable|workflow\s+run|run\s+(cancel|rerun|delete)|issue\s+(close|delete))\b/, 'GitHub-Schreibaktion'],
  [/\bgh\s+api\b[^;&|]*(-X|--method)\s*(POST|PUT|PATCH|DELETE)/i, 'GitHub-API-Schreibzugriff'],
  [/\b(npm|pnpm|yarn)\s+(publish|unpublish|deprecate)\b/, 'veröffentlicht Pakete'],
  [/(^|[\s;&|])(kill|pkill|killall)(\s|$)/, 'beendet Prozesse'],
  [/\b(chmod|chown|chgrp|chflags|xattr)\b/, 'ändert Rechte'],
  [/\b(brew\s+(uninstall|remove|rm|cleanup)|pip\s+uninstall|npm\s+(uninstall|rm)\s+-g)\b/, 'deinstalliert Software'],
  [/\b(docker|podman)\s+(rm|rmi|system\s+prune|volume\s+rm)\b/, 'löscht Container/Daten'],
  [/\b(ssh|scp|sftp|rsync|ftp|telnet|nc|ncat)(\s|$)/, 'Netzwerkverbindung zu anderen Rechnern'],
  [/\bcurl\b[^;&|]*(-X\s*(POST|PUT|PATCH|DELETE)|--data|-d\s|-F\s|--upload-file|-T\s)/i, 'sendet Daten ins Netz'],
  [/\b(curl|wget)\b[^;&]*\|\s*(sh|bash|zsh|python3?|node|perl|ruby)\b/, 'lädt Code aus dem Netz und führt ihn aus'],
  [/\b(osascript|open|defaults\s+write|launchctl|crontab|systemsetup|networksetup|pmset|scutil)\b/, 'steuert macOS-Systemfunktionen'],
  [/\b(eval|exec|source)\s/, 'führt erzeugten Code aus'],
  [/(^|[;&|]\s*)\.\s/, 'führt eine Skriptdatei in der aktuellen Shell aus'],
  [/\b(sh|bash|zsh|fish)\s+-c\b/, 'verschachtelte Shell'],
  [/\b(python3?|node|perl|ruby|php)\s+(-c|-e|--eval)\b/, 'Inline-Code'],
  [/\bbase64\s+(-d|--decode|-D)\b/, 'dekodiert Inhalte (mögliche Verschleierung)'],
  [/(^|[^<>&0-9-])>(?![>&]|\s*\/dev\/null)\s*[^\s&|]/, 'überschreibt eine Datei per Umleitung'],
  [/\bsed\s+(-[a-zA-Z]*i|--in-place)/, 'ändert Dateien direkt'],
  [/\b(dropdb|DROP\s+(TABLE|DATABASE)|TRUNCATE\s+TABLE)\b/i, 'löscht Datenbankinhalte'],
];

export function classifyCommand(cfg, command) {
  const cmd = String(command || '').trim();
  if (!cmd) throw new PolicyError('Leerer Befehl');
  if (cmd.length > 8000) throw new PolicyError('Befehl zu lang');
  if (cmd.includes('\0')) throw new PolicyError('Ungültiges Zeichen im Befehl');
  for (const [re, why] of DENY) {
    if (re.test(cmd)) return { decision: 'deny', reasons: [why] };
  }
  const mode = cfg.shell.mode;
  if (mode === 'allowlist') {
    const ok = !/[;&|`$<>]/.test(cmd) && cfg.shell.allowlist.some((pre) => cmd === pre || cmd.startsWith(pre + ' '));
    return ok ? { decision: 'allow', reasons: [] } : { decision: 'deny', reasons: ['nicht in shell.allowlist (Modus allowlist)'] };
  }
  const reasons = CONFIRM.filter(([re]) => re.test(cmd)).map(([, why]) => why);
  if (mode === 'confirm_all') return { decision: 'confirm', reasons: reasons.length ? reasons : ['Modus confirm_all'] };
  return reasons.length ? { decision: 'confirm', reasons } : { decision: 'allow', reasons: [] };
}

// ---------- Git (argumentweise, ohne Shell) ----------

const GIT_DENY_OPTS = /^(-c|--config-env|--exec-path|--upload-pack|--receive-pack|-u|--git-dir|--work-tree|-C)(=|$)/;

export function classifyGit(args) {
  if (!Array.isArray(args) || !args.length) throw new PolicyError('git braucht Argumente');
  for (const a of args) {
    if (typeof a !== 'string' || a.includes('\0')) throw new PolicyError('Ungültiges Argument');
    if (GIT_DENY_OPTS.test(a)) return { decision: 'deny', reasons: [`Option ${a} ist gesperrt`] };
    if (/^--(upload-pack|receive-pack|exec)=/.test(a)) return { decision: 'deny', reasons: [`Option ${a} ist gesperrt`] };
  }
  const line = 'git ' + args.join(' ');
  if (/\bgit\s+config\b/.test(line) && !/--(get|list|get-all)\b|\s-l\b/.test(line)) {
    return { decision: 'confirm', reasons: ['ändert Git-Konfiguration'] };
  }
  const reasons = CONFIRM.filter(([re]) => re.test(line)).map(([, why]) => why);
  return reasons.length ? { decision: 'confirm', reasons } : { decision: 'allow', reasons: [] };
}

const GH_READ = /^(pr\s+(list|view|status|diff|checks)|issue\s+(list|view|status)|repo\s+(view|list)|run\s+(list|view|watch)|workflow\s+(list|view)|release\s+(list|view)|search\s|browse\s+--no-browser|api\s)/;

export function classifyGh(args) {
  if (!Array.isArray(args) || !args.length) throw new PolicyError('gh braucht Argumente');
  for (const a of args) {
    if (typeof a !== 'string' || a.includes('\0')) throw new PolicyError('Ungültiges Argument');
  }
  const line = args.join(' ');
  if (/^(auth|config|extension|alias|codespace|ssh-key|gpg-key|secret)\b/.test(line)) {
    return { decision: 'deny', reasons: [`gh ${args[0]} ist über die Bridge gesperrt`] };
  }
  if (/^api\b/.test(line)) {
    const writes = /(-X|--method)(\s+|=)(POST|PUT|PATCH|DELETE)/i.test(line) || /\s(-f|-F|--field|--raw-field|--input)(\s|=)/.test(line);
    return writes ? { decision: 'confirm', reasons: ['GitHub-API-Schreibzugriff'] } : { decision: 'allow', reasons: [] };
  }
  if (GH_READ.test(line)) return { decision: 'allow', reasons: [] };
  const reasons = CONFIRM.filter(([re]) => re.test('gh ' + line)).map(([, why]) => why);
  // Anlegen von PRs, Issues, Kommentaren: sichtbar für andere, daher ebenfalls bestätigen.
  return { decision: 'confirm', reasons: reasons.length ? reasons : ['GitHub-Aktion mit Außenwirkung'] };
}

// ---------- Umgebung ----------

const ENV_SECRET = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|SESSION|COOKIE|^BRIDGE_|^AWS_|^OPENAI_)/i;

export function sanitizedEnv(cfg, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (ENV_SECRET.test(k) && !cfg.shell.passEnv.includes(k)) continue;
    env[k] = v;
  }
  env.BRIDGE_REMOTE = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.PAGER = 'cat';
  env.GIT_PAGER = 'cat';
  env.NO_COLOR = '1';
  return { ...env, ...extra };
}
