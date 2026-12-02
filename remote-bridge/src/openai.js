// Optionaler Chat über die OpenAI Responses API im Web-Dashboard.
// Nur für den Fall, dass die direkte ChatGPT-Anbindung (eigener MCP-Server) im
// Tarif nicht verfügbar ist. Kostet API-Guthaben; standardmäßig aus.
// Die Werkzeuge sind dieselben wie im MCP-Server, inklusive Freigabepflicht.
import { toolsAsOpenAIFunctions } from './tools.js';

const SYSTEM = `Du steuerst über Werkzeuge einen Mac des Nutzers (Terminal, Dateien, Git, Claude Code) in freigegebenen Projektordnern.
Antworte auf Deutsch, knapp. Rufe zuerst bridge_info auf, wenn du die Projekte nicht kennst.
Programmieraufgaben gibst du bevorzugt mit claude_task an Claude Code weiter. Lange Jobs fragst du mit job_status ab.
Steht ein Job auf pending_approval, sag dem Nutzer, dass er im Dashboard unter „Freigaben" bestätigen muss.`;

export class OpenAIChat {
  constructor({ cfg, secrets, tools, audit, fetchImpl = globalThis.fetch, apiBase = 'https://api.openai.com/v1' }) {
    this.cfg = cfg;
    this.secrets = secrets;
    this.tools = tools;
    this.byName = new Map(tools.map((t) => [t.name, t]));
    this.functions = toolsAsOpenAIFunctions(tools);
    this.audit = audit;
    this.fetch = fetchImpl;
    this.apiBase = process.env.BRIDGE_OPENAI_BASE || apiBase;
  }

  enabled() {
    return !!this.cfg.openai.enabled && !!this.secrets.get('openai-api-key');
  }

  async #call(body) {
    const key = this.secrets.get('openai-api-key');
    const r = await this.fetch(`${this.apiBase}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`OpenAI-Fehler ${r.status}: ${data?.error?.message || 'unbekannt'}`);
    return data;
  }

  // Ein Nutzerbeitrag; führt Werkzeugaufrufe aus, bis eine Textantwort vorliegt.
  async send({ message, previousResponseId }, by) {
    if (!this.enabled()) throw new Error('OpenAI-Chat ist nicht eingerichtet (bridge openai enable).');
    this.audit.log('openai.message', { by, message: String(message).slice(0, 2000) });
    let input = [{ role: 'user', content: message }];
    let prev = previousResponseId || undefined;
    const calls = [];
    for (let round = 0; round < 12; round++) {
      const resp = await this.#call({
        model: this.cfg.openai.model,
        instructions: SYSTEM,
        input,
        tools: this.functions,
        previous_response_id: prev,
        store: true,
      });
      prev = resp.id;
      const fnCalls = (resp.output || []).filter((o) => o.type === 'function_call');
      if (!fnCalls.length) {
        const text = resp.output_text ?? (resp.output || [])
          .filter((o) => o.type === 'message')
          .flatMap((o) => o.content || [])
          .filter((c) => c.type === 'output_text')
          .map((c) => c.text)
          .join('\n');
        return { responseId: resp.id, text, toolCalls: calls };
      }
      input = [];
      for (const fc of fnCalls) {
        const tool = this.byName.get(fc.name);
        let output;
        try {
          if (!tool) throw new Error(`Unbekanntes Werkzeug ${fc.name}`);
          const args = fc.arguments ? JSON.parse(fc.arguments) : {};
          output = await tool.handler(args, by);
          calls.push({ tool: fc.name, args, ok: true });
        } catch (err) {
          output = { error: err.message };
          calls.push({ tool: fc.name, ok: false, error: err.message });
        }
        input.push({ type: 'function_call_output', call_id: fc.call_id, output: JSON.stringify(output).slice(0, 60000) });
      }
    }
    return { responseId: prev, text: '(Abgebrochen: zu viele Werkzeugrunden)', toolCalls: calls };
  }
}
