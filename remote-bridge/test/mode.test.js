// Schnellmodus: Bestätigung über das Werkzeug approve_action im ChatGPT-Chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, applyMode, SCHNELL_TOOLS } from '../src/config.js';
import { JobManager, Approvals } from '../src/jobs.js';
import { Actions } from '../src/actions.js';
import { Audit } from '../src/audit.js';
import { buildTools } from '../src/tools.js';

function setup(mode) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mode-'));
  const proj = path.join(tmp, 'p');
  fs.mkdirSync(proj);
  fs.mkdirSync(path.join(tmp, 'jobs'));
  const cfg = applyMode(structuredClone(DEFAULT_CONFIG), mode);
  cfg.projects = [{ name: 'p', path: proj }];
  const audit = new Audit(path.join(tmp, 'a.log'));
  const jobs = new JobManager({ dir: path.join(tmp, 'jobs'), audit });
  const actions = new Actions({ cfg, jobs, approvals: new Approvals({ audit }), audit });
  const tools = Object.fromEntries(buildTools(actions, cfg).map((t) => [t.name, t]));
  return { tmp, proj, cfg, tools };
}

test('Standard: kein approve_action, Hinweis aufs Dashboard', async () => {
  const { tmp, tools } = setup('standard');
  assert.equal(tools.approve_action, undefined);
  const r = await tools.run_command.handler({ command: 'rm x', wait_seconds: 0 }, 'test');
  assert.match(r.hint, /Dashboard/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Schnell: Bestätigung im Chat über approve_action', async () => {
  const { tmp, proj, cfg, tools } = setup('schnell');
  assert.deepEqual(cfg.claude.allowedTools, SCHNELL_TOOLS);
  assert.equal(tools.approve_action.annotations.destructiveHint, true, 'ChatGPT soll vor dem Aufruf nachfragen');
  fs.writeFileSync(path.join(proj, 'weg.txt'), 'x');
  const r = await tools.run_command.handler({ command: 'rm weg.txt', wait_seconds: 0 }, 'test');
  assert.equal(r.job.status, 'pending_approval');
  assert.match(r.hint, /approve_action/);
  await tools.approve_action.handler({ approval_id: r.approval.id, approve: true }, 'test');
  const done = await tools.job_status.handler({ job_id: r.job.id, wait_seconds: 10 });
  assert.equal(done.job.status, 'succeeded');
  assert.ok(!fs.existsSync(path.join(proj, 'weg.txt')));
  // Gesperrtes bleibt gesperrt, auch im Schnellmodus.
  await assert.rejects(tools.run_command.handler({ command: 'sudo ls' }, 'test'), /sudo/);
  fs.rmSync(tmp, { recursive: true, force: true });
});
