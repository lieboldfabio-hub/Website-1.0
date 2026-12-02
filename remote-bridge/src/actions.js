// Alle Fähigkeiten der Bridge an einer Stelle. MCP-Server, Weboberfläche und der
// optionale OpenAI-Chat rufen ausschließlich diese Funktionen auf, damit Regeln,
// Freigaben und Protokoll überall gleich greifen.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  PolicyError, resolveInProjects, checkFileAccess, classifyCommand, classifyGit, classifyGh,
  sanitizedEnv, projectByName, isSecretFile,
} from './policy.js';
import { VERSION } from './config.js';

const MAX_WAIT = 50;

export class Actions {
  constructor({ cfg, jobs, approvals, audit, state }) {
    this.cfg = cfg;
    this.jobs = jobs;
    this.approvals = approvals;
    this.audit = audit;
    this.state = state;
  }

  #need(perm) {
    if (!this.cfg.permissions[perm]) {
      throw new PolicyError(`Die Fähigkeit „${perm}" ist in der Konfiguration abgeschaltet.`);
    }
  }

  #cwd(project, cwd) {
    const r = resolveInProjects(this.cfg, cwd || '.', { project });
    if (!fs.existsSync(r.path) || !fs.statSync(r.path).isDirectory()) {
      throw new PolicyError(`Arbeitsordner existiert nicht: ${cwd || r.project.path}`);
    }
    return r;
  }

  // Prüfergebnis anwenden: sperren, Freigabe anfordern oder sofort starten.
  #gate(job, verdict, { summary, details, by }, start) {
    if (verdict.decision === 'deny') {
      this.jobs.setStatus(job, 'rejected', { error: verdict.reasons.join('; ') });
      this.audit.log('policy.deny', { job: job.id, kind: job.kind, summary, reasons: verdict.reasons, by });
      throw new PolicyError(`Abgelehnt: ${verdict.reasons.join('; ')}`);
    }
    if (verdict.decision === 'confirm') {
      const a = this.approvals.create({ jobId: job.id, kind: job.kind, summary, details, reasons: verdict.reasons, by });
      job.meta.approvalId = a.id;
      this.jobs.setStatus(job, 'pending_approval');
      a.onDecision = (ok, status) => {
        if (ok) start();
        else if (!this.jobs.isFinal(job)) {
          this.jobs.setStatus(job, status === 'cancelled' ? 'cancelled' : 'rejected', { error: `Freigabe ${status}` });
        }
      };
      return job;
    }
    start();
    return job;
  }

  // Einheitliche Antwort für Job-basierte Werkzeuge.
  async jobResponse(job, waitSeconds = 15, maxChars = 12000) {
    const wait = Math.max(0, Math.min(Number(waitSeconds ?? 15), MAX_WAIT));
    if (job.status !== 'pending_approval') await this.jobs.waitFor(job, wait * 1000);
    const out = this.jobs.read(job, { tail: true, maxChars });
    const res = { job: this.jobs.summary(job), output: out.text, output_next_offset: out.next, output_total: out.total };
    if (job.result) res.result = job.result;
    if (job.status === 'pending_approval') {
      const a = this.approvals.get(job.meta.approvalId);
      res.approval = a && { id: a.id, reasons: a.reasons, expiresAt: a.expiresAt };
      res.hint = this.cfg.approvals.mode === 'chatgpt'
        ? 'Diese Aktion braucht eine Bestätigung. Frag den Nutzer und rufe bei Zustimmung approve_action mit der approval id auf.'
        : `Diese Aktion braucht eine Bestätigung im Bridge-Dashboard (${this.cfg.publicUrl || 'lokal'}/). Danach job_status abfragen.`;
    } else if (!this.jobs.isFinal(job)) {
      res.hint = 'Läuft noch. Mit job_status (wait_seconds) weiter abfragen oder mit cancel_job abbrechen.';
    }
    return res;
  }

  // ---------- Info ----------

  info() {
    return {
      version: VERSION,
      host: os.hostname(),
      platform: `${os.platform()} ${os.release()}`,
      user: os.userInfo().username,
      projects: this.cfg.projects.map((p) => ({ name: p.name, path: p.path })),
      permissions: this.cfg.permissions,
      shellMode: this.cfg.shell.mode,
      approvalMode: this.cfg.approvals.mode,
      runningJobs: this.jobs.running().map((j) => this.jobs.summary(j)),
      pendingApprovals: this.approvals.pending().length,
    };
  }

  // ---------- Shell ----------

  runCommand({ command, project, cwd, timeout_sec }, by) {
    this.#need('shell');
    const dir = this.#cwd(project, cwd);
    const verdict = classifyCommand(this.cfg, command);
    const timeout = Math.min(Math.max(Number(timeout_sec) || this.cfg.shell.timeoutSec, 1), 4 * 3600);
    const job = this.jobs.create({ kind: 'shell', title: command, project: dir.project.name, cwd: dir.path, by, meta: { command } });
    this.audit.log('shell.request', { job: job.id, command, cwd: dir.path, decision: verdict.decision, by });
    return this.#gate(job, verdict, { summary: `Befehl in ${dir.project.name}/${dir.relative}: ${command}`, details: { command, cwd: dir.path }, by }, () => {
      this.jobs.run(job, () => this.#shell(job, command, dir.path, timeout));
    });
  }

  #shellInvocation(command, cwd) {
    const sh = this.cfg.shell.shell;
    if (this.cfg.shell.sandbox && process.platform === 'darwin') {
      const roots = this.cfg.projects.map((p) => p.path);
      const profile = sandboxProfile(roots);
      return ['/usr/bin/sandbox-exec', ['-p', profile, sh, '-lc', command]];
    }
    return [sh, ['-lc', command]];
  }

  #shell(job, command, cwd, timeoutSec) {
    const [cmd, args] = this.#shellInvocation(command, cwd);
    return this.jobs.spawnProcess(job, cmd, args, { cwd, env: sanitizedEnv(this.cfg), timeoutSec });
  }

  // ---------- Mehrschrittige Abläufe ----------

  runSteps({ steps, project, stop_on_error = true, title }, by) {
    this.#need('shell');
    if (!Array.isArray(steps) || !steps.length || steps.length > 30) throw new PolicyError('steps: 1 bis 30 Schritte');
    const checked = steps.map((s, i) => {
      const type = s.type || (s.prompt ? 'claude' : 'command');
      if (type === 'claude') {
        this.#need('claude');
        const verdict = s.permission_mode === 'bypassPermissions'
          ? { decision: 'confirm', reasons: ['Claude ohne Rückfragen (bypassPermissions)'] }
          : { decision: 'allow', reasons: [] };
        return { ...s, type, verdict, dir: this.#cwd(s.project || project, s.cwd), label: `Claude: ${String(s.prompt).slice(0, 120)}` };
      }
      if (type !== 'command') throw new PolicyError(`Schritt ${i + 1}: unbekannter Typ ${type}`);
      return { ...s, type, verdict: classifyCommand(this.cfg, s.command), dir: this.#cwd(s.project || project, s.cwd), label: s.command };
    });
    const denied = checked.find((s) => s.verdict.decision === 'deny');
    const reasons = [...new Set(checked.flatMap((s) => s.verdict.reasons))];
    const verdict = denied ? { decision: 'deny', reasons: denied.verdict.reasons }
      : checked.some((s) => s.verdict.decision === 'confirm') ? { decision: 'confirm', reasons } : { decision: 'allow', reasons: [] };
    const job = this.jobs.create({
      kind: 'workflow', title: title || `${steps.length} Schritte`, project: checked[0].dir.project.name, cwd: checked[0].dir.path, by,
      meta: { steps: checked.map((s) => ({ type: s.type, label: s.label })) },
    });
    this.audit.log('workflow.request', { job: job.id, steps: checked.map((s) => s.label), decision: verdict.decision, by });
    return this.#gate(job, verdict, { summary: `Ablauf mit ${steps.length} Schritten:\n` + checked.map((s, i) => `${i + 1}. ${s.label}`).join('\n'), details: { steps: checked.map((s) => s.label) }, by }, () => {
      this.jobs.run(job, async () => {
        let failed = 0;
        for (let i = 0; i < checked.length; i++) {
          if (job.cancelRequested) return { code: null };
          const s = checked[i];
          this.jobs.append(job, `\n===== Schritt ${i + 1}/${checked.length}: ${s.label} =====\n`);
          const r = s.type === 'claude'
            ? await this.#claudeRun(job, { prompt: s.prompt, cwd: s.dir.path, session_id: s.session_id || job.meta.sessionId, permission_mode: s.permission_mode, model: s.model })
            : await this.#shell(job, s.command, s.dir.path, Math.min(Number(s.timeout_sec) || this.cfg.shell.timeoutSec, 4 * 3600));
          const ok = r.ok ?? r.code === 0;
          this.jobs.append(job, `\n----- Schritt ${i + 1} ${ok ? 'erfolgreich' : `fehlgeschlagen (Exit ${r.code})`} -----\n`);
          if (!ok) {
            failed++;
            if (stop_on_error) return { code: r.code ?? 1, error: `Schritt ${i + 1} fehlgeschlagen` };
          }
        }
        return { code: failed ? 1 : 0 };
      });
    });
  }

  // ---------- Git / GitHub ----------

  git({ args, project, cwd }, by) {
    this.#need('git');
    const dir = this.#cwd(project, cwd);
    const verdict = classifyGit(args);
    const job = this.jobs.create({ kind: 'git', title: 'git ' + args.join(' '), project: dir.project.name, cwd: dir.path, by });
    this.audit.log('git.request', { job: job.id, args, cwd: dir.path, decision: verdict.decision, by });
    return this.#gate(job, verdict, { summary: `git ${args.join(' ')} in ${dir.project.name}`, details: { args, cwd: dir.path }, by }, () => {
      this.jobs.run(job, () => this.jobs.spawnProcess(job, 'git', ['-c', 'core.pager=cat', '-c', 'color.ui=false', ...args], { cwd: dir.path, env: sanitizedEnv(this.cfg), timeoutSec: 600 }));
    });
  }

  gh({ args, project, cwd }, by) {
    this.#need('github');
    const dir = this.#cwd(project, cwd);
    const verdict = classifyGh(args);
    const job = this.jobs.create({ kind: 'gh', title: 'gh ' + args.join(' '), project: dir.project.name, cwd: dir.path, by });
    this.audit.log('gh.request', { job: job.id, args, cwd: dir.path, decision: verdict.decision, by });
    const env = sanitizedEnv(this.cfg, pick(process.env, ['GH_TOKEN', 'GITHUB_TOKEN']));
    env.GH_PROMPT_DISABLED = '1';
    return this.#gate(job, verdict, { summary: `gh ${args.join(' ')}`, details: { args, cwd: dir.path }, by }, () => {
      this.jobs.run(job, () => this.jobs.spawnProcess(job, 'gh', args, { cwd: dir.path, env, timeoutSec: 600 }));
    });
  }

  // ---------- Claude Code ----------

  claudeTask({ prompt, project, cwd, session_id, permission_mode, model, title }, by) {
    this.#need('claude');
    if (!prompt || typeof prompt !== 'string') throw new PolicyError('prompt fehlt');
    const dir = this.#cwd(project, cwd);
    const mode = permission_mode || this.cfg.claude.defaultPermissionMode;
    const allowedModes = ['plan', 'acceptEdits', 'auto', 'dontAsk', 'manual', 'default', 'bypassPermissions'];
    if (!allowedModes.includes(mode)) throw new PolicyError(`Unbekannter permission_mode: ${mode}`);
    if (session_id && !/^[0-9a-f-]{8,64}$/i.test(session_id)) throw new PolicyError('Ungültige session_id');
    if (session_id && this.jobs.running().some((j) => j.kind === 'claude' && j.meta.sessionId === session_id)) {
      throw new PolicyError('Diese Claude-Session läuft gerade schon. Erst warten oder abbrechen.');
    }
    const verdict = mode === 'bypassPermissions'
      ? { decision: 'confirm', reasons: ['Claude ohne jede Rückfrage (bypassPermissions)'] }
      : { decision: 'allow', reasons: [] };
    const job = this.jobs.create({
      kind: 'claude', title: title || prompt.slice(0, 120), project: dir.project.name, cwd: dir.path, by,
      meta: { sessionId: session_id || null, permissionMode: mode, resumed: !!session_id },
    });
    this.audit.log('claude.request', { job: job.id, prompt: prompt.slice(0, 2000), cwd: dir.path, session_id, mode, by });
    return this.#gate(job, verdict, { summary: `Claude-Auftrag (${mode}) in ${dir.project.name}: ${prompt.slice(0, 300)}`, details: { prompt, cwd: dir.path }, by }, () => {
      this.jobs.run(job, () => this.#claudeRun(job, { prompt, cwd: dir.path, session_id, permission_mode: mode, model }));
    });
  }

  #claudeEnv() {
    return sanitizedEnv(this.cfg, pick(process.env, ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL']));
  }

  async #claudeRun(job, { prompt, cwd, session_id, permission_mode, model }) {
    const c = this.cfg.claude;
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', permission_mode || c.defaultPermissionMode];
    if (session_id) args.push('--resume', session_id);
    if (c.allowedTools?.length && permission_mode !== 'bypassPermissions') args.push('--allowedTools', c.allowedTools.join(','));
    if (model || c.model) args.push('--model', model || c.model);
    if (c.maxBudgetUsd > 0) args.push('--max-budget-usd', String(c.maxBudgetUsd));
    let result = null;
    const r = await this.jobs.spawnProcess(job, c.bin, args, {
      cwd,
      env: this.#claudeEnv(),
      input: prompt,
      timeoutSec: this.cfg.shell.timeoutSec * 2,
      onStdoutLine: (line) => {
        if (!line.trim()) return;
        let ev;
        try { ev = JSON.parse(line); } catch { return this.jobs.append(job, line + '\n'); }
        const sid = ev.session_id;
        if (sid && job.meta.sessionId !== sid) job.meta.sessionId = sid;
        if (ev.type === 'system' && ev.subtype === 'init') {
          this.jobs.append(job, `[Claude] Session ${sid} gestartet (Modell ${ev.model || '?'})\n`);
        } else if (ev.type === 'assistant') {
          for (const b of ev.message?.content || []) {
            if (b.type === 'text' && b.text) this.jobs.append(job, b.text + '\n');
            if (b.type === 'tool_use') this.jobs.append(job, `→ ${b.name} ${toolHint(b.input)}\n`);
          }
        } else if (ev.type === 'user') {
          for (const b of ev.message?.content || []) {
            if (b.type === 'tool_result' && b.is_error) this.jobs.append(job, `  ✗ ${String(flatten(b.content)).slice(0, 300)}\n`);
          }
        } else if (ev.type === 'result') {
          result = {
            text: ev.result ?? null, isError: !!ev.is_error, subtype: ev.subtype, turns: ev.num_turns,
            durationMs: ev.duration_ms, costUsd: ev.total_cost_usd ?? null, sessionId: sid,
            permissionDenials: (ev.permission_denials || []).map((d) => d.tool_name),
          };
          this.jobs.append(job, `\n[Claude] fertig: ${ev.subtype}${ev.is_error ? ' (Fehler)' : ''}, ${ev.num_turns ?? '?'} Schritte\n`);
        }
      },
    });
    if (result) {
      job.result = result;
      if (result.permissionDenials.length) {
        this.jobs.append(job, `[Claude] Nicht erlaubte Werkzeuge: ${[...new Set(result.permissionDenials)].join(', ')} — erweitern über claude.allowedTools oder permission_mode.\n`);
      }
    }
    if (r.error && /ENOENT/.test(r.error)) {
      return { code: null, error: `Claude Code nicht gefunden (${c.bin}). Installieren: npm i -g @anthropic-ai/claude-code` };
    }
    return { ...r, ok: r.code === 0 && !!result && !result.isError };
  }

  claudeCloud({ description, project, cwd }, by) {
    this.#need('claudeCloud');
    if (!description) throw new PolicyError('description fehlt');
    const dir = this.#cwd(project, cwd);
    // Eine Cloud-Session läuft auf Anthropic-Servern mit dem Repo-Stand von GitHub.
    // Außenwirkung → Bestätigung.
    const verdict = { decision: 'confirm', reasons: ['startet eine Cloud-Session auf claude.ai (lädt ggf. das Repo hoch)'] };
    const job = this.jobs.create({ kind: 'cloud', title: `Cloud: ${description.slice(0, 100)}`, project: dir.project.name, cwd: dir.path, by });
    this.audit.log('claude.cloud.request', { job: job.id, description: description.slice(0, 2000), cwd: dir.path, by });
    return this.#gate(job, verdict, { summary: `Cloud-Session starten in ${dir.project.name}: ${description.slice(0, 300)}`, details: { description }, by }, () => {
      this.jobs.run(job, async () => {
        const r = await this.jobs.spawnProcess(job, this.cfg.claude.bin, ['--cloud', description], { cwd: dir.path, env: this.#claudeEnv(), timeoutSec: 180 });
        const m = this.jobs.read(job, { offset: 0, maxChars: 1e6 }).text.match(/https:\/\/claude\.ai\/code\/[^\s"')]+/);
        if (m) job.result = { url: m[0] };
        return { ...r, ok: r.code === 0 || !!m };
      });
    });
  }

  claudeBackgroundList() {
    this.#need('claude');
    return runCapture(this.cfg.claude.bin, ['agents', '--json', '--all'], { env: this.#claudeEnv() });
  }

  // Lokale Claude-Code-Sessions eines Projekts aus ~/.claude/projects.
  claudeSessions({ project, limit = 15 }) {
    this.#need('claude');
    const projects = project ? [projectByName(this.cfg, project)].filter(Boolean) : this.cfg.projects;
    const out = [];
    for (const p of projects) {
      const dir = path.join(os.homedir(), '.claude', 'projects', p.path.replace(/[^a-zA-Z0-9]/g, '-'));
      let files = [];
      try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
      for (const f of files) {
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        out.push({ project: p.name, sessionId: f.replace(/\.jsonl$/, ''), updatedAt: st.mtime.toISOString(), title: sessionTitle(full) });
      }
    }
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out.slice(0, limit);
  }

  // ---------- Dateien ----------

  listFiles({ path: p = '.', project, depth = 1, show_hidden = false }) {
    this.#need('files');
    const r = resolveInProjects(this.cfg, p, { project });
    const maxDepth = Math.min(Math.max(Number(depth) || 1, 1), 4);
    const entries = [];
    const walk = (dir, d) => {
      let list;
      try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { throw new PolicyError(err.message); }
      list.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of list) {
        if (entries.length >= 1000) return;
        if (!show_hidden && e.name.startsWith('.')) continue;
        if (['node_modules', '.git'].includes(e.name) && d > 0) continue;
        const full = path.join(dir, e.name);
        const rel = path.relative(r.root, full);
        const item = { path: rel, type: e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'link' : 'file' };
        if (item.type === 'file') { try { item.size = fs.statSync(full).size; } catch { /* egal */ } }
        entries.push(item);
        if (e.isDirectory() && d + 1 < maxDepth && !['node_modules', '.git'].includes(e.name)) walk(full, d + 1);
      }
    };
    walk(r.path, 0);
    return { project: r.project.name, root: r.root, path: r.relative, entries, truncated: entries.length >= 1000 };
  }

  readFile({ path: p, project, offset_line = 1, max_lines = 400 }, by) {
    this.#need('files');
    const r = resolveInProjects(this.cfg, p, { project });
    checkFileAccess(this.cfg, r);
    const st = fs.statSync(r.path);
    if (!st.isFile()) throw new PolicyError('Keine Datei');
    if (st.size > this.cfg.files.maxReadBytes * 8) throw new PolicyError(`Datei zu groß (${st.size} Bytes)`);
    const buf = fs.readFileSync(r.path);
    if (buf.subarray(0, 8000).includes(0)) return { path: r.relative, binary: true, size: st.size };
    const lines = buf.toString('utf8').split('\n');
    const start = Math.max(1, Number(offset_line) || 1);
    const count = Math.min(Math.max(Number(max_lines) || 400, 1), 4000);
    let text = lines.slice(start - 1, start - 1 + count).join('\n');
    if (text.length > this.cfg.files.maxReadBytes) text = text.slice(0, this.cfg.files.maxReadBytes);
    this.audit.log('file.read', { path: r.path, by });
    return { project: r.project.name, path: r.relative, size: st.size, totalLines: lines.length, fromLine: start, toLine: Math.min(lines.length, start - 1 + count), content: text };
  }

  writeFile({ path: p, project, content, mode = 'create_or_overwrite' }, by) {
    this.#need('files');
    const r = resolveInProjects(this.cfg, p, { project });
    checkFileAccess(this.cfg, r);
    if (typeof content !== 'string') throw new PolicyError('content fehlt');
    if (content.length > 5 * 1024 * 1024) throw new PolicyError('Inhalt zu groß (max. 5 MB)');
    const exists = fs.existsSync(r.path);
    if (exists && fs.statSync(r.path).isDirectory()) throw new PolicyError('Pfad ist ein Ordner');
    if (mode === 'create' && exists) throw new PolicyError('Datei existiert bereits (mode=create)');
    const doWrite = () => {
      fs.mkdirSync(path.dirname(r.path), { recursive: true });
      if (mode === 'append') fs.appendFileSync(r.path, content);
      else fs.writeFileSync(r.path, content);
      this.audit.log('file.write', { path: r.path, mode, bytes: Buffer.byteLength(content), by });
    };
    if (exists && mode !== 'append' && this.cfg.files.confirmOverwrite) {
      const job = this.jobs.create({ kind: 'file', title: `Überschreiben: ${r.relative}`, project: r.project.name, cwd: r.root, by });
      this.#gate(job, { decision: 'confirm', reasons: ['überschreibt eine bestehende Datei'] }, { summary: `Datei überschreiben: ${r.project.name}/${r.relative} (${content.length} Zeichen)`, by }, () => {
        this.jobs.run(job, async () => { doWrite(); return { code: 0 }; });
      });
      return { pending: true, job: this.jobs.summary(job), approval: job.meta.approvalId };
    }
    doWrite();
    return { ok: true, project: r.project.name, path: r.relative, created: !exists, bytes: Buffer.byteLength(content) };
  }

  editFile({ path: p, project, old_text, new_text, replace_all = false }, by) {
    this.#need('files');
    const r = resolveInProjects(this.cfg, p, { project });
    checkFileAccess(this.cfg, r);
    const text = fs.readFileSync(r.path, 'utf8');
    if (!old_text) throw new PolicyError('old_text fehlt');
    const count = text.split(old_text).length - 1;
    if (count === 0) throw new PolicyError('old_text kommt in der Datei nicht vor');
    if (count > 1 && !replace_all) throw new PolicyError(`old_text kommt ${count}-mal vor; eindeutiger wählen oder replace_all setzen`);
    const updated = replace_all ? text.split(old_text).join(new_text) : text.replace(old_text, () => new_text);
    fs.writeFileSync(r.path, updated);
    this.audit.log('file.edit', { path: r.path, replacements: replace_all ? count : 1, by });
    return { ok: true, project: r.project.name, path: r.relative, replacements: replace_all ? count : 1 };
  }

  deleteFile({ path: p, project, recursive = false }, by) {
    this.#need('files');
    const r = resolveInProjects(this.cfg, p, { project });
    checkFileAccess(this.cfg, r);
    if (r.path === r.root) throw new PolicyError('Der Projektordner selbst kann nicht gelöscht werden');
    if (!fs.existsSync(r.path)) throw new PolicyError('Existiert nicht');
    const isDir = fs.statSync(r.path).isDirectory();
    if (isDir && !recursive) throw new PolicyError('Ordner: recursive=true setzen');
    const job = this.jobs.create({ kind: 'file', title: `Löschen: ${r.relative}`, project: r.project.name, cwd: r.root, by });
    this.#gate(job, { decision: 'confirm', reasons: [isDir ? 'löscht einen Ordner samt Inhalt' : 'löscht eine Datei'] }, { summary: `Löschen: ${r.project.name}/${r.relative}${isDir ? ' (Ordner)' : ''}`, by }, () => {
      this.jobs.run(job, async () => {
        fs.rmSync(r.path, { recursive: isDir, force: false });
        this.audit.log('file.delete', { path: r.path, by });
        this.jobs.append(job, `Gelöscht: ${r.relative}\n`);
        return { code: 0 };
      });
    });
    return job;
  }

  searchFiles({ query, project, path: p = '.', regex = false, max_results = 100 }) {
    this.#need('files');
    if (!query) throw new PolicyError('query fehlt');
    const r = resolveInProjects(this.cfg, p, { project });
    let re;
    try { re = regex ? new RegExp(query, 'i') : null; } catch (err) { throw new PolicyError(`Ungültiger regulärer Ausdruck: ${err.message}`); }
    const q = query.toLowerCase();
    const limit = Math.min(Number(max_results) || 100, 500);
    const hits = [];
    let scanned = 0;
    const walk = (dir) => {
      let list;
      try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of list) {
        if (hits.length >= limit || scanned > 20000) return;
        if (['node_modules', '.git', 'dist', 'build', '.next'].includes(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { walk(full); continue; }
        if (!e.isFile() || (!this.cfg.files.allowSecretFiles && isSecretFile(full))) continue;
        scanned++;
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.size > 1024 * 1024) continue;
        const rel = path.relative(r.root, full);
        if ((re ? re.test(e.name) : e.name.toLowerCase().includes(q))) hits.push({ path: rel, line: 0, text: '(Dateiname)' });
        const buf = fs.readFileSync(full);
        if (buf.subarray(0, 4000).includes(0)) continue;
        const lines = buf.toString('utf8').split('\n');
        for (let i = 0; i < lines.length && hits.length < limit; i++) {
          if (re ? re.test(lines[i]) : lines[i].toLowerCase().includes(q)) hits.push({ path: rel, line: i + 1, text: lines[i].slice(0, 240) });
        }
      }
    };
    walk(r.path);
    return { project: r.project.name, hits, truncated: hits.length >= limit };
  }

  // ---------- Jobs ----------

  async jobStatus({ job_id, wait_seconds = 0, offset, max_chars = 12000 }) {
    const job = this.jobs.get(job_id);
    if (!job) throw new PolicyError('Job nicht gefunden');
    const wait = Math.max(0, Math.min(Number(wait_seconds) || 0, MAX_WAIT));
    if (wait) await this.jobs.waitFor(job, wait * 1000);
    const out = offset == null ? this.jobs.read(job, { tail: true, maxChars: max_chars }) : this.jobs.read(job, { offset: Number(offset), maxChars: max_chars });
    const res = { job: this.jobs.summary(job), output: out.text, output_from: out.from, output_next_offset: out.next, output_total: out.total, more: out.more };
    if (job.result) res.result = job.result;
    if (job.restored) res.note = 'Ausgabe vor einem Neustart der Bridge ist nur noch in der Logdatei.';
    return res;
  }

  cancelJob({ job_id }, by) {
    const job = this.jobs.get(job_id);
    if (!job) throw new PolicyError('Job nicht gefunden');
    this.approvals.cancelForJob(job.id);
    const ok = this.jobs.cancel(job, by);
    return { cancelled: ok, job: this.jobs.summary(job) };
  }

  listJobs({ limit = 20, status } = {}) {
    return { jobs: this.jobs.list({ limit: Math.min(Number(limit) || 20, 100), status }) };
  }

  approve({ approval_id, approve = true }, by) {
    const a = this.approvals.decide(approval_id, approve, by);
    return { approval: a.id, status: a.status, job: a.jobId };
  }
}

// ---------- Hilfsfunktionen ----------

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k]) out[k] = obj[k];
  return out;
}

function flatten(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => c.text || '').join(' ');
  return JSON.stringify(content);
}

function toolHint(input = {}) {
  const v = input.command || input.file_path || input.path || input.pattern || input.url || input.description || '';
  return String(v).replace(/\s+/g, ' ').slice(0, 160);
}

function sessionTitle(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const lines = buf.subarray(0, n).toString('utf8').split('\n');
    let firstUser = null;
    for (const l of lines) {
      let ev;
      try { ev = JSON.parse(l); } catch { continue; }
      if (ev.type === 'summary' && ev.summary) return ev.summary.slice(0, 160);
      if (ev.type === 'custom-title' && ev.customTitle) return ev.customTitle.slice(0, 160);
      if (!firstUser && ev.type === 'user' && ev.message) {
        const c = ev.message.content;
        const t = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((x) => x.type === 'text')?.text || '') : '';
        if (t && !t.startsWith('<')) firstUser = t;
      }
    }
    return (firstUser || '(ohne Titel)').replace(/\s+/g, ' ').slice(0, 160);
  } catch {
    return '(nicht lesbar)';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}


function runCapture(cmd, args, { env, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ ok: false, error: e.message });
    }
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(t); resolve({ ok: false, error: e.message }); });
    child.on('close', (code) => {
      clearTimeout(t);
      let data = out;
      try { data = JSON.parse(out); } catch { /* Text */ }
      resolve({ ok: code === 0, data, stderr: err.slice(0, 2000) });
    });
  });
}

// Sandbox-Profil für macOS: Schreiben nur in Projektordnern, temporären Ordnern und Caches.
export function sandboxProfile(roots) {
  const home = os.homedir();
  const q = (s) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const writable = [
    ...roots, '/private/tmp', '/private/var/folders', '/dev',
    path.join(home, 'Library', 'Caches'), path.join(home, '.npm'), path.join(home, '.cache'),
    path.join(home, '.claude'), path.join(home, '.config', 'gh'),
  ];
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${writable.map((w) => `(subpath ${q(w)})`).join(' ')})`,
    `(allow file-write* (literal "/dev/null"))`,
  ].join('\n');
}
