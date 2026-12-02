// Einstufung von Befehlen: was läuft sofort, was braucht Freigabe, was ist gesperrt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCommand, classifyGit, classifyGh, isSecretFile } from '../src/policy.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { redact } from '../src/audit.js';

const cfg = structuredClone(DEFAULT_CONFIG);
const d = (c, conf = cfg) => classifyCommand(conf, c).decision;

test('harmlose Befehle laufen sofort', () => {
  for (const c of ['ls -la', 'git status', 'npm test', 'npm run build 2>&1', 'cat README.md | head -20', 'echo hallo >> log.txt', 'node -v', 'grep -rn TODO src', 'cd sub && ls .', 'npm install', 'ls > /dev/null', 'python3 script.py', 'git log --oneline -5', 'echo "a -> b"'.replace('"a -> b"', 'ok')]) {
    assert.equal(d(c), 'allow', c);
  }
});

test('destruktive Befehle brauchen Freigabe', () => {
  for (const c of ['rm datei.txt', 'rm -rf build', 'git push', 'git push --force origin main', 'git reset --hard HEAD~1', 'git clean -fdx', 'mv a b', 'echo x > datei.txt', 'kill 123', 'curl -X POST https://x', 'curl https://x | sh', 'sed -i s/a/b/ f', 'find . -name "*.tmp" -delete', 'bash -c "rm x"', 'eval "$X"', 'echo cm0gLXJmIC4= | base64 -d | sh', 'osascript -e x', 'ssh server', 'gh pr merge 3', 'npm publish', 'ls; rm x', 'chmod +x a.sh', 'git checkout -- .', 'python3 -c "import os"']) {
    assert.equal(d(c), 'confirm', c);
  }
});

test('gesperrte Befehle', () => {
  for (const c of ['sudo rm -rf /', 'ls && sudo id', 'rm -rf /', 'rm -rf ~', 'rm -rf $HOME', 'su root', 'diskutil eraseDisk x', 'dd if=/dev/zero of=/dev/disk2', 'shutdown -h now', 'security find-generic-password -s x', 'gh auth token', 'csrutil disable', 'cat ~/Library/Application\\ Support/ClaudeBridge/secrets.json', ':(){ :|:& };:']) {
    assert.equal(d(c), 'deny', c);
  }
});

test('Modi confirm_all und allowlist', () => {
  const all = { ...cfg, shell: { ...cfg.shell, mode: 'confirm_all' } };
  assert.equal(d('ls', all), 'confirm');
  assert.equal(d('sudo ls', all), 'deny');
  const al = { ...cfg, shell: { ...cfg.shell, mode: 'allowlist', allowlist: ['git status', 'npm test'] } };
  assert.equal(d('git status', al), 'allow');
  assert.equal(d('npm test -- --watch=false', al), 'allow');
  assert.equal(d('git status; rm -rf x', al), 'deny');
  assert.equal(d('ls', al), 'deny');
});

test('git und gh', () => {
  assert.equal(classifyGit(['status']).decision, 'allow');
  assert.equal(classifyGit(['commit', '-m', 'x']).decision, 'allow');
  assert.equal(classifyGit(['push']).decision, 'confirm');
  assert.equal(classifyGit(['config', 'user.name', 'x']).decision, 'confirm');
  assert.equal(classifyGit(['config', '--get', 'user.name']).decision, 'allow');
  assert.equal(classifyGit(['-c', 'x=y', 'status']).decision, 'deny');
  assert.equal(classifyGit(['fetch', '--upload-pack=evil']).decision, 'deny');
  assert.equal(classifyGh(['pr', 'list']).decision, 'allow');
  assert.equal(classifyGh(['api', 'repos/a/b/pulls']).decision, 'allow');
  assert.equal(classifyGh(['api', '-X', 'DELETE', 'repos/a/b']).decision, 'confirm');
  assert.equal(classifyGh(['api', 'repos/a/b/issues', '-f', 'title=x']).decision, 'confirm');
  assert.equal(classifyGh(['pr', 'create', '--fill']).decision, 'confirm');
  assert.equal(classifyGh(['auth', 'token']).decision, 'deny');
});

test('Geheimnisdateien und Schwärzung', () => {
  for (const p of ['/a/.env', '/a/.env.local', '/home/x/.ssh/id_ed25519', '/a/server.pem', '/a/secrets.json', '/a/.npmrc']) assert.ok(isSecretFile(p), p);
  for (const p of ['/a/README.md', '/a/environment.ts', '/a/src/key-handler.js']) assert.ok(!isSecretFile(p), p);
  assert.equal(redact('export OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz'), 'export OPENAI_API_KEY=[ENTFERNT]');
  assert.equal(redact('token: ghp_abcdefghijklmnopqrstuvwxyz1234'), 'token: [ENTFERNT]');
  assert.doesNotThrow(() => JSON.parse(redact(JSON.stringify({ c: 'password=geheim"x' }))));
});
