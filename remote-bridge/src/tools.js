// Werkzeugkatalog. Wird vom MCP-Server (ChatGPT) und vom optionalen OpenAI-Chat
// im Dashboard gleichermaßen benutzt.
import { z } from 'zod';

const project = z.string().optional().describe('Name des freigegebenen Projekts (siehe bridge_info). Ohne Angabe: erstes Projekt.');
const cwd = z.string().optional().describe('Unterordner relativ zum Projekt (Standard: Projektwurzel).');
const wait = z.number().int().min(0).max(50).optional().describe('Sekunden warten, bis der Job fertig ist (0–50, Standard 15).');

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export function buildTools(actions, cfg) {
  const tools = [
    {
      name: 'bridge_info',
      title: 'Bridge-Status',
      description: 'Zeigt den Mac, die freigegebenen Projektordner, aktive Rechte, laufende Jobs und offene Freigaben. Zuerst aufrufen, um Projektnamen zu kennen.',
      input: {},
      annotations: RO,
      handler: async () => actions.info(),
    },
    {
      name: 'run_command',
      title: 'Terminalbefehl ausführen',
      description: 'Führt einen Shell-Befehl (zsh) im Projektordner auf dem Mac aus und gibt die Ausgabe zurück. Läuft als Job: dauert er länger als wait_seconds, kommt eine job_id zurück, die mit job_status weiter abgefragt wird. Destruktive Befehle (rm, git push, …) brauchen eine Bestätigung durch den Nutzer; gesperrte Befehle (sudo, …) werden abgelehnt.',
      input: {
        command: z.string().min(1).describe('Der Befehl, z. B. "npm test" oder "ls -la"'),
        project, cwd,
        timeout_sec: z.number().int().min(1).max(14400).optional().describe('Zeitlimit in Sekunden'),
        wait_seconds: wait,
      },
      annotations: WRITE,
      handler: async (a, by) => actions.jobResponse(actions.runCommand(a, by), a.wait_seconds),
    },
    {
      name: 'run_steps',
      title: 'Mehrstufigen Ablauf ausführen',
      description: 'Führt mehrere Schritte nacheinander als einen Job aus. Schritt-Typen: {"type":"command","command":"..."} oder {"type":"claude","prompt":"..."}. Claude-Schritte setzen automatisch dieselbe Claude-Session fort. Bricht standardmäßig beim ersten Fehler ab.',
      input: {
        steps: z.array(z.object({
          type: z.enum(['command', 'claude']).optional(),
          command: z.string().optional(),
          prompt: z.string().optional(),
          cwd: z.string().optional(),
          permission_mode: z.enum(['plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']).optional(),
          timeout_sec: z.number().int().optional(),
        })).min(1).max(30),
        project,
        stop_on_error: z.boolean().optional(),
        title: z.string().optional(),
        wait_seconds: wait,
      },
      annotations: WRITE,
      handler: async (a, by) => actions.jobResponse(actions.runSteps(a, by), a.wait_seconds),
    },
    {
      name: 'claude_task',
      title: 'Claude Code beauftragen',
      description: 'Startet Claude Code (headless) im Projektordner mit einem Auftrag, oder setzt eine bestehende Session mit session_id fort. Claude kann Dateien lesen und bearbeiten (permission_mode acceptEdits) – Bash nur für freigegebene Befehle. Läuft meist mehrere Minuten: job_id mit job_status abfragen. Das Ergebnis enthält session_id für Folgeaufträge.',
      input: {
        prompt: z.string().min(1).describe('Der Auftrag an Claude Code'),
        project, cwd,
        session_id: z.string().optional().describe('Bestehende Claude-Session fortsetzen (aus claude_sessions oder einem früheren Ergebnis)'),
        permission_mode: z.enum(['plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']).optional().describe('plan = nur planen; acceptEdits = Dateien ändern (Standard); bypassPermissions braucht Bestätigung'),
        model: z.string().optional(),
        wait_seconds: wait,
      },
      annotations: WRITE,
      handler: async (a, by) => actions.jobResponse(actions.claudeTask(a, by), a.wait_seconds ?? 20),
    },
    {
      name: 'claude_sessions',
      title: 'Claude-Sessions auflisten',
      description: 'Listet die letzten lokalen Claude-Code-Sessions der Projekte (ID, Titel, Zeit), um sie mit claude_task(session_id) fortzusetzen.',
      input: { project, limit: z.number().int().min(1).max(50).optional() },
      annotations: RO,
      handler: async (a) => ({ sessions: actions.claudeSessions(a) }),
    },
    {
      name: 'claude_cloud_start',
      title: 'Claude-Cloud-Session starten',
      description: 'Startet eine Claude-Code-Cloud-Session (claude --cloud) für das Repo des Projekts. Die Session läuft auf claude.ai weiter und ist in der Claude-App sichtbar. Braucht eine Bestätigung.',
      input: { description: z.string().min(1).describe('Auftrag für die Cloud-Session'), project, cwd, wait_seconds: wait },
      annotations: { ...WRITE, openWorldHint: true },
      handler: async (a, by) => actions.jobResponse(actions.claudeCloud(a, by), a.wait_seconds),
    },
    {
      name: 'claude_background_list',
      title: 'Claude-Hintergrund-Sessions',
      description: 'Listet Claude-Code-Hintergrund-Sessions auf dem Mac (claude agents).',
      input: {},
      annotations: RO,
      handler: async () => actions.claudeBackgroundList(),
    },
    {
      name: 'list_files',
      title: 'Dateien auflisten',
      description: 'Listet Dateien und Ordner in einem freigegebenen Projekt.',
      input: { path: z.string().optional(), project, depth: z.number().int().min(1).max(4).optional(), show_hidden: z.boolean().optional() },
      annotations: RO,
      handler: async (a) => actions.listFiles(a),
    },
    {
      name: 'read_file',
      title: 'Datei lesen',
      description: 'Liest eine Textdatei (zeilenweise, mit offset_line/max_lines für große Dateien).',
      input: { path: z.string(), project, offset_line: z.number().int().min(1).optional(), max_lines: z.number().int().min(1).max(4000).optional() },
      annotations: RO,
      handler: async (a, by) => actions.readFile(a, by),
    },
    {
      name: 'search_files',
      title: 'In Dateien suchen',
      description: 'Sucht Text (oder regulären Ausdruck) in Dateinamen und Inhalten eines Projekts.',
      input: { query: z.string(), project, path: z.string().optional(), regex: z.boolean().optional(), max_results: z.number().int().min(1).max(500).optional() },
      annotations: RO,
      handler: async (a) => actions.searchFiles(a),
    },
    {
      name: 'write_file',
      title: 'Datei schreiben',
      description: 'Legt eine Datei an oder überschreibt sie. mode: create (nur neu), create_or_overwrite, append.',
      input: { path: z.string(), content: z.string(), project, mode: z.enum(['create', 'create_or_overwrite', 'append']).optional() },
      annotations: WRITE,
      handler: async (a, by) => actions.writeFile(a, by),
    },
    {
      name: 'edit_file',
      title: 'Datei bearbeiten',
      description: 'Ersetzt eine eindeutige Textstelle old_text durch new_text.',
      input: { path: z.string(), old_text: z.string(), new_text: z.string(), project, replace_all: z.boolean().optional() },
      annotations: WRITE,
      handler: async (a, by) => actions.editFile(a, by),
    },
    {
      name: 'delete_file',
      title: 'Datei löschen',
      description: 'Löscht eine Datei oder (mit recursive) einen Ordner. Braucht immer eine Bestätigung.',
      input: { path: z.string(), project, recursive: z.boolean().optional(), wait_seconds: wait },
      annotations: { ...WRITE, destructiveHint: true },
      handler: async (a, by) => actions.jobResponse(actions.deleteFile(a, by), a.wait_seconds ?? 0),
    },
    {
      name: 'git',
      title: 'Git-Befehl',
      description: 'Führt git mit einer Argumentliste aus (ohne Shell), z. B. ["status"], ["commit","-m","Text"], ["push"]. push, reset --hard, clean usw. brauchen Bestätigung.',
      input: { args: z.array(z.string()).min(1), project, cwd, wait_seconds: wait },
      annotations: WRITE,
      handler: async (a, by) => actions.jobResponse(actions.git(a, by), a.wait_seconds),
    },
    {
      name: 'github',
      title: 'GitHub-CLI',
      description: 'Führt die GitHub-CLI gh mit einer Argumentliste aus, z. B. ["pr","list"], ["pr","create","--fill"]. Lesende Befehle laufen sofort, Aktionen mit Außenwirkung brauchen Bestätigung.',
      input: { args: z.array(z.string()).min(1), project, cwd, wait_seconds: wait },
      annotations: { ...WRITE, openWorldHint: true },
      handler: async (a, by) => actions.jobResponse(actions.gh(a, by), a.wait_seconds),
    },
    {
      name: 'job_status',
      title: 'Job-Status und Ausgabe',
      description: 'Status und Ausgabe eines Jobs. Ohne offset: das Ende der Ausgabe. Mit offset (output_next_offset der letzten Antwort): nur Neues. wait_seconds wartet auf das Ende.',
      input: { job_id: z.string(), wait_seconds: wait, offset: z.number().int().min(0).optional(), max_chars: z.number().int().min(100).max(50000).optional() },
      annotations: RO,
      handler: async (a) => actions.jobStatus(a),
    },
    {
      name: 'list_jobs',
      title: 'Jobs auflisten',
      description: 'Listet die letzten Jobs mit Status (queued, pending_approval, running, succeeded, failed, cancelled, rejected, timeout).',
      input: { limit: z.number().int().min(1).max(100).optional(), status: z.string().optional() },
      annotations: RO,
      handler: async (a) => actions.listJobs(a),
    },
    {
      name: 'cancel_job',
      title: 'Job abbrechen',
      description: 'Bricht einen laufenden oder wartenden Job ab (beendet die ganze Prozessgruppe).',
      input: { job_id: z.string() },
      annotations: { ...WRITE, idempotentHint: true },
      handler: async (a, by) => actions.cancelJob(a, by),
    },
  ];
  if (cfg.approvals.mode === 'chatgpt') {
    tools.push({
      name: 'approve_action',
      title: 'Aktion bestätigen',
      description: 'Bestätigt (approve=true) oder verwirft eine Aktion, die eine Freigabe braucht. NUR aufrufen, nachdem der Nutzer im Chat ausdrücklich zugestimmt hat.',
      input: { approval_id: z.string(), approve: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      handler: async (a, by) => actions.approve(a, by),
    });
  }
  return tools;
}

export function toolsAsOpenAIFunctions(tools) {
  return tools.map((t) => {
    const schema = z.toJSONSchema(z.object(t.input), { target: 'draft-7', io: 'input' });
    delete schema.$schema;
    return { type: 'function', name: t.name, description: t.description, parameters: schema, strict: false };
  });
}
