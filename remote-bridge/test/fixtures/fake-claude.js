#!/usr/bin/env node
// Ersatz für `claude -p --output-format stream-json` in Tests.
// Gibt die empfangenen Argumente und den Prompt (stdin) als Ereignisse zurück.
import crypto from 'node:crypto';

const args = process.argv.slice(2);
if (args[0] === '--cloud') {
  console.log(`Created cloud session: https://claude.ai/code/session_TEST123 for "${args[1]}"`);
  process.exit(0);
}
if (args[0] === 'agents') {
  console.log(JSON.stringify([{ id: 'bg1', name: 'test', status: 'running' }]));
  process.exit(0);
}
let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', async () => {
  const i = args.indexOf('--resume');
  const sid = i >= 0 ? args[i + 1] : crypto.randomUUID();
  const emit = (o) => console.log(JSON.stringify({ ...o, session_id: sid }));
  emit({ type: 'system', subtype: 'init', model: 'test-model', cwd: process.cwd() });
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: `Auftrag erhalten: ${prompt}` }, { type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } }] } });
  if (prompt.includes('LANGSAM')) await new Promise((r) => setTimeout(r, 30000));
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: `Argumente: ${args.join(' ')}` }] } });
  const fail = prompt.includes('FEHLER');
  emit({ type: 'result', subtype: fail ? 'error_during_execution' : 'success', is_error: fail, result: fail ? 'ging schief' : `Erledigt in ${process.cwd()}`, num_turns: 2, total_cost_usd: 0, duration_ms: 5, permission_denials: [] });
  process.exit(fail ? 1 : 0);
});
