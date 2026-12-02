// Protokoll aller Aktionen als JSON-Zeilen mit Hash-Kette.
// Jede Zeile enthält den Hash der vorherigen; nachträgliches Ändern oder Löschen
// einzelner Zeilen fällt bei `bridge audit verify` auf.
import fs from 'node:fs';
import crypto from 'node:crypto';

const SECRET_PATTERNS = [
  /(sk-[A-Za-z0-9_-]{16,})/g,
  /(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,})/g,
  /(xox[abp]-[A-Za-z0-9-]{10,})/g,
  /((?:password|passwort|token|secret|api[_-]?key)\s*[=:]\s*)([^\s"\\]+)/gi,
];

export function redact(text) {
  let out = String(text);
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m, a, b) => (b !== undefined && typeof b === 'string' && a !== m ? `${a}[ENTFERNT]` : '[ENTFERNT]'));
  }
  return out;
}

function hashLine(prev, body) {
  return crypto.createHash('sha256').update(prev + body).digest('hex');
}

export class Audit {
  constructor(file) {
    this.file = file;
    this.last = this.#lastHash();
  }

  #lastHash() {
    try {
      const data = fs.readFileSync(this.file, 'utf8').trimEnd().split('\n');
      const lastLine = data[data.length - 1];
      return lastLine ? JSON.parse(lastLine).hash : 'genesis';
    } catch {
      return 'genesis';
    }
  }

  log(event, details = {}) {
    const entry = { ts: new Date().toISOString(), event, ...JSON.parse(redact(JSON.stringify(details))) };
    const body = JSON.stringify(entry);
    const hash = hashLine(this.last, body);
    const line = JSON.stringify({ ...entry, prev: this.last, hash });
    fs.appendFileSync(this.file, line + '\n', { mode: 0o600 });
    this.last = hash;
    return entry;
  }

  tail(n = 100) {
    try {
      const lines = fs.readFileSync(this.file, 'utf8').trimEnd().split('\n').filter(Boolean);
      return lines.slice(-n).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }

  verify() {
    let prev = 'genesis';
    let lines;
    try {
      lines = fs.readFileSync(this.file, 'utf8').trimEnd().split('\n').filter(Boolean);
    } catch {
      return { ok: true, count: 0 };
    }
    for (let i = 0; i < lines.length; i++) {
      const { prev: p, hash, ...entry } = JSON.parse(lines[i]);
      if (p !== prev || hashLine(prev, JSON.stringify(entry)) !== hash) {
        return { ok: false, count: lines.length, brokenAt: i + 1 };
      }
      prev = hash;
    }
    return { ok: true, count: lines.length };
  }
}
