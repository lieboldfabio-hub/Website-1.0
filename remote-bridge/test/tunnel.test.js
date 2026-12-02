// Tunnel-Steuerung mit nachgebauten tailscale/cloudflared-Programmen.
// Der echte Tunnelaufbau braucht Netz und Konto und wird auf dem Mac geprüft.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Tunnel } from '../src/tunnel.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-tunnel-'));
const log = path.join(tmp, 'calls.log');
const oldPath = process.env.PATH;

before(() => {
  fs.writeFileSync(path.join(tmp, 'tailscale'), `#!/bin/sh
echo "$@" >> "${log}"
if [ "$1" = "status" ]; then echo '{"Self":{"DNSName":"mac-mini.tail1234.ts.net."}}'; fi
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, 'cloudflared'), `#!/bin/sh
echo "$@" >> "${log}"
echo "INF Requesting new quick Tunnel on trycloudflare.com..." >&2
sleep 0.2
echo "INF |  https://frei-test-wort.trycloudflare.com  |" >&2
exec sleep 30
`, { mode: 0o755 });
  process.env.PATH = `${tmp}:${oldPath}`;
});
after(() => {
  process.env.PATH = oldPath;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const audit = { log: () => {} };

test('Tailscale Funnel: Adresse aus MagicDNS, Freigabe und Abbau', async () => {
  const t = new Tunnel({ cfg: { port: 8787, tunnel: { provider: 'tailscale' } }, secrets: {}, audit, log: () => {} });
  assert.equal(await t.start(), 'https://mac-mini.tail1234.ts.net');
  t.stop();
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /funnel --bg http:\/\/127\.0\.0\.1:8787/);
  assert.match(calls, /funnel --https=443 off/);
});

test('Cloudflare Quick Tunnel: Adresse aus der Ausgabe, Prozess wird beendet', async () => {
  const t = new Tunnel({ cfg: { port: 9999, tunnel: { provider: 'cloudflared' } }, secrets: {}, audit, log: () => {} });
  assert.equal(await t.start(), 'https://frei-test-wort.trycloudflare.com');
  const child = t.child;
  assert.ok(child && child.exitCode === null);
  t.stop();
  await new Promise((r) => child.on('exit', r));
  assert.match(fs.readFileSync(log, 'utf8'), /tunnel --no-autoupdate --url http:\/\/127\.0\.0\.1:9999/);
});

test('Named Tunnel ohne Token: klare Fehlermeldung', async () => {
  const t = new Tunnel({ cfg: { port: 1, publicUrl: 'https://bridge.example.de', tunnel: { provider: 'cloudflared-named' } }, secrets: { get: () => null }, audit, log: () => {} });
  await assert.rejects(t.start(), /Token/);
});
