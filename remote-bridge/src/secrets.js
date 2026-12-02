// Geschützte Ablage für Zugangsdaten.
// macOS: Schlüsselbund (security-Werkzeug). Werte gehen über stdin an `security -i`,
// damit sie nie in der Prozessliste (argv) auftauchen.
// Andere Systeme (und Tests): Datei mit Rechten 0600 im Bridge-Verzeichnis.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { writeJsonAtomic } from './config.js';

const SERVICE = 'claude-remote-bridge';

function useKeychain() {
  if (process.env.BRIDGE_SECRETS === 'file') return false;
  return process.platform === 'darwin';
}

function quote(v) {
  // security -i zerlegt Zeilen wie eine Shell; doppelte Anführungszeichen mit Escapes.
  return '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

export class Secrets {
  constructor(p) {
    this.file = p.secrets;
    this.keychain = useKeychain();
  }

  backend() {
    return this.keychain ? 'macOS-Schlüsselbund' : `Datei ${this.file} (0600)`;
  }

  get(name) {
    if (this.keychain) {
      const r = spawnSync('security', ['find-generic-password', '-s', SERVICE, '-a', name, '-w'], { encoding: 'utf8' });
      if (r.status !== 0) return null;
      return r.stdout.replace(/\n$/, '');
    }
    return this.#readFile()[name] ?? null;
  }

  set(name, value) {
    if (/[\n\r]/.test(value)) throw new Error('Geheimnis darf keinen Zeilenumbruch enthalten');
    if (this.keychain) {
      const cmd = `add-generic-password -U -s ${quote(SERVICE)} -a ${quote(name)} -w ${quote(value)}\n`;
      const r = spawnSync('security', ['-i'], { input: cmd, encoding: 'utf8' });
      if (r.status !== 0 || /error/i.test(r.stderr || '')) {
        throw new Error(`Schlüsselbund-Fehler: ${(r.stderr || '').trim()}`);
      }
      return;
    }
    const data = this.#readFile();
    data[name] = value;
    writeJsonAtomic(this.file, data);
  }

  delete(name) {
    if (this.keychain) {
      spawnSync('security', ['delete-generic-password', '-s', SERVICE, '-a', name], { encoding: 'utf8' });
      return;
    }
    const data = this.#readFile();
    delete data[name];
    writeJsonAtomic(this.file, data);
  }

  #readFile() {
    try {
      const st = fs.statSync(this.file);
      if ((st.mode & 0o077) !== 0) fs.chmodSync(this.file, 0o600);
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw err;
    }
  }
}
