// Remote-MCP-Server (Streamable HTTP, zustandslos) für ChatGPT.
// Pro Anfrage entstehen Server und Transport neu; Zustand liegt in Jobs und Freigaben.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { VERSION } from './config.js';

const INSTRUCTIONS = `Diese Bridge steuert einen Mac: Terminalbefehle, Dateien, Git/GitHub und Claude Code in freigegebenen Projektordnern.
Ablauf: zuerst bridge_info (Projektnamen). Längere Arbeiten laufen als Job – mit job_status(job_id, wait_seconds, offset) Fortschritt abholen, mit cancel_job abbrechen.
Für Programmieraufgaben bevorzugt claude_task verwenden und die zurückgegebene session_id für Folgeaufträge weitergeben.
Wenn ein Job den Status pending_approval hat, muss der Nutzer zustimmen; nicht versuchen, die Sperre zu umgehen.`;

export function buildMcpServer(tools, by, audit) {
  const server = new McpServer({ name: 'claude-remote-bridge', version: VERSION }, { instructions: INSTRUCTIONS });
  for (const t of tools) {
    server.registerTool(t.name, {
      title: t.title,
      description: t.description,
      inputSchema: t.input,
      annotations: { title: t.title, ...t.annotations },
    }, async (args) => {
      audit.log('mcp.call', { tool: t.name, by });
      try {
        const result = await t.handler(args || {}, by);
        const obj = result && typeof result === 'object' && !Array.isArray(result) ? result : { result };
        return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], structuredContent: obj };
      } catch (err) {
        audit.log('mcp.error', { tool: t.name, error: err.message, by });
        return { isError: true, content: [{ type: 'text', text: `Fehler: ${err.message}` }] };
      }
    });
  }
  return server;
}

export async function handleMcp(req, res, body, { tools, by, audit }) {
  const server = buildMcpServer(tools, by, audit);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
