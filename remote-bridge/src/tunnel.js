// HTTPS-Zugang von außen, ohne den Mac direkt ins Internet zu stellen.
// Die Bridge lauscht nur auf 127.0.0.1; der Tunnel-Dienst baut eine ausgehende
// Verbindung auf und liefert TLS.
//
// tailscale        Tailscale Funnel, feste Adresse https://<mac>.<tailnet>.ts.net (empfohlen, kostenlos)
// cloudflared      Cloudflare Quick Tunnel, ohne Konto, aber neue Adresse bei jedem Start
// cloudflared-named Cloudflare Named Tunnel mit eigener Domain (Token im Schlüsselbund)
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';

function findBinary(names, extra = []) {
  for (const n of names) {
    const r = spawnSync('/usr/bin/env', ['which', n], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  for (const p of extra) if (fs.existsSync(p)) return p;
  return null;
}

export function tailscaleBin() {
  return findBinary(['tailscale'], ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']);
}

export function cloudflaredBin() {
  return findBinary(['cloudflared'], ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']);
}

export class Tunnel {
  constructor({ cfg, secrets, audit, log = console.log }) {
    this.cfg = cfg;
    this.secrets = secrets;
    this.audit = audit;
    this.log = log;
    this.child = null;
    this.active = false;
    this.url = null;
  }

  get provider() {
    return this.cfg.tunnel?.provider || 'none';
  }

  async start() {
    const port = this.cfg.port;
    if (this.provider === 'none') return null;
    if (this.provider === 'tailscale') {
      const bin = tailscaleBin();
      if (!bin) throw new Error('Tailscale nicht gefunden. Installieren: https://tailscale.com/download/mac');
      const st = spawnSync(bin, ['status', '--json'], { encoding: 'utf8' });
      if (st.status !== 0) throw new Error(`Tailscale läuft nicht oder ist nicht angemeldet: ${(st.stderr || '').trim()}`);
      const dns = JSON.parse(st.stdout).Self?.DNSName?.replace(/\.$/, '');
      if (!dns) throw new Error('Tailscale: kein DNS-Name (MagicDNS und HTTPS-Zertifikate in der Admin-Konsole aktivieren)');
      const r = spawnSync(bin, ['funnel', '--bg', `http://127.0.0.1:${port}`], { encoding: 'utf8', timeout: 60_000 });
      if (r.status !== 0) {
        throw new Error(`tailscale funnel fehlgeschlagen: ${(r.stderr || r.stdout || '').trim()}\nBeim ersten Mal muss Funnel im Browser freigegeben werden (Link oben).`);
      }
      this.active = true;
      this.url = `https://${dns}`;
    } else if (this.provider === 'cloudflared' || this.provider === 'cloudflared-named') {
      const bin = cloudflaredBin();
      if (!bin) throw new Error('cloudflared nicht gefunden. Installieren: brew install cloudflared');
      const named = this.provider === 'cloudflared-named';
      const args = named
        ? ['tunnel', '--no-autoupdate', 'run']
        : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];
      const env = { ...process.env };
      if (named) {
        const token = this.secrets.get('cloudflared-token');
        if (!token) throw new Error('Kein Cloudflare-Tunnel-Token (bridge tunnel token)');
        env.TUNNEL_TOKEN = token; // über die Umgebung statt argv
        if (!this.cfg.publicUrl) throw new Error('Für cloudflared-named muss publicUrl gesetzt sein');
      }
      this.child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child.on('exit', (code) => {
        if (this.active) this.log(`[tunnel] cloudflared beendet (Code ${code})`);
        this.active = false;
        this.child = null;
      });
      this.url = named ? this.cfg.publicUrl : await new Promise((resolve, reject) => {
        let buf = '';
        const t = setTimeout(() => reject(new Error('cloudflared hat nach 45 s keine Adresse geliefert')), 45_000);
        const onData = (d) => {
          buf += d;
          const m = buf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
          if (m) {
            clearTimeout(t);
            resolve(m[0]);
          }
        };
        this.child.stderr.on('data', onData);
        this.child.stdout.on('data', onData);
        this.child.on('exit', () => { clearTimeout(t); reject(new Error(`cloudflared beendet: ${buf.slice(-400)}`)); });
      });
      // Ausgabe weiter lesen, damit der Puffer nicht volläuft.
      this.child?.stderr.resume();
      this.child?.stdout.resume();
      this.active = true;
    } else {
      throw new Error(`Unbekannter Tunnel: ${this.provider}`);
    }
    this.audit.log('tunnel.start', { provider: this.provider, url: this.url });
    return this.url;
  }

  stop() {
    if (!this.active && !this.child) return;
    if (this.provider === 'tailscale') {
      const bin = tailscaleBin();
      if (bin) spawnSync(bin, ['funnel', '--https=443', 'off'], { encoding: 'utf8', timeout: 20_000 });
    }
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
    this.active = false;
    this.audit.log('tunnel.stop', { provider: this.provider });
  }
}
