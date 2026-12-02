// Aufträge (Jobs) und Freigaben.
// Jeder Befehl, jeder Claude-Auftrag und jede Abfolge läuft als Job in einer eigenen
// Prozessgruppe. Dadurch lässt sich ein Job samt aller Kindprozesse jederzeit abbrechen.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

const FINAL = new Set(['succeeded', 'failed', 'cancelled', 'rejected', 'timeout', 'expired']);

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export class JobManager extends EventEmitter {
  constructor({ dir, audit, maxOutputBytes = 2 * 1024 * 1024, keep = 200 }) {
    super();
    this.dir = dir;
    this.audit = audit;
    this.maxOutput = maxOutputBytes;
    this.keep = keep;
    this.jobs = new Map();
    this.#loadFinished();
  }

  #loadFinished() {
    let files = [];
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }
    const loaded = [];
    for (const f of files) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        if (!FINAL.has(j.status)) {
          j.status = 'failed';
          j.error = 'Bridge wurde neu gestartet, während der Job lief';
        }
        j.output = '';
        j.restored = true;
        loaded.push(j);
      } catch { /* kaputte Datei überspringen */ }
    }
    loaded.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const j of loaded.slice(-this.keep)) this.jobs.set(j.id, this.#hydrate(j));
  }

  #hydrate(j) {
    Object.defineProperty(j, 'proc', { value: null, writable: true, enumerable: false });
    Object.defineProperty(j, 'cancelRequested', { value: false, writable: true, enumerable: false });
    Object.defineProperty(j, 'runner', { value: null, writable: true, enumerable: false });
    return j;
  }

  create({ kind, title, project, cwd, meta = {}, by = null }) {
    const job = this.#hydrate({
      id: newId('job'),
      kind,
      title: String(title).slice(0, 300),
      project: project || null,
      cwd: cwd || null,
      status: 'queued',
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
      exitCode: null,
      error: null,
      output: '',
      outputOffset: 0, // so viele Zeichen wurden vorne verworfen
      result: null,
      meta,
      by,
    });
    this.jobs.set(job.id, job);
    this.#prune();
    this.#persist(job);
    return job;
  }

  #prune() {
    if (this.jobs.size <= this.keep) return;
    for (const [id, j] of this.jobs) {
      if (this.jobs.size <= this.keep) break;
      if (FINAL.has(j.status)) {
        this.jobs.delete(id);
        for (const ext of ['.json', '.log']) fs.rm(path.join(this.dir, id + ext), { force: true }, () => {});
      }
    }
  }

  #persist(job) {
    const { output, ...rest } = job;
    try {
      fs.writeFileSync(path.join(this.dir, job.id + '.json'), JSON.stringify(rest), { mode: 0o600 });
    } catch { /* Persistenz ist Komfort, kein Muss */ }
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  list({ limit = 30, status } = {}) {
    let all = [...this.jobs.values()];
    if (status) all = all.filter((j) => j.status === status);
    return all.slice(-limit).reverse().map((j) => this.summary(j));
  }

  summary(j) {
    return {
      id: j.id, kind: j.kind, title: j.title, status: j.status, project: j.project,
      createdAt: j.createdAt, startedAt: j.startedAt, endedAt: j.endedAt,
      exitCode: j.exitCode, error: j.error, approvalId: j.meta.approvalId || null,
      sessionId: j.meta.sessionId || null,
    };
  }

  append(job, text) {
    if (!text) return;
    job.output += text;
    if (job.output.length > this.maxOutput) {
      const cut = job.output.length - this.maxOutput;
      job.output = job.output.slice(cut);
      job.outputOffset += cut;
    }
    fs.appendFile(path.join(this.dir, job.id + '.log'), text, { mode: 0o600 }, () => {});
    this.emit('output', job, text);
  }

  // Ausgabe ab einer absoluten Position lesen (für fortlaufendes Abholen).
  read(job, { offset = 0, maxChars = 20000, tail = false } = {}) {
    const total = job.outputOffset + job.output.length;
    let start;
    if (tail || offset == null) start = Math.max(job.outputOffset, total - maxChars);
    else start = Math.max(offset, job.outputOffset);
    const rel = start - job.outputOffset;
    const text = job.output.slice(rel, rel + maxChars);
    const truncatedBefore = offset != null && !tail && offset < job.outputOffset;
    return { text, from: start, next: start + text.length, total, more: start + text.length < total, truncatedBefore };
  }

  setStatus(job, status, extra = {}) {
    Object.assign(job, extra);
    job.status = status;
    if (status === 'running' && !job.startedAt) job.startedAt = new Date().toISOString();
    if (FINAL.has(status)) job.endedAt = new Date().toISOString();
    this.#persist(job);
    this.emit('status', job);
    if (FINAL.has(status)) {
      this.audit?.log('job.end', { job: job.id, kind: job.kind, status, exitCode: job.exitCode, error: job.error });
    }
  }

  isFinal(job) {
    return FINAL.has(job.status);
  }

  // Wartet, bis der Job fertig ist oder die Zeit abläuft.
  waitFor(job, ms) {
    if (FINAL.has(job.status) || ms <= 0) return Promise.resolve(job);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.off('status', onStatus);
        resolve(job);
      };
      const onStatus = (j) => {
        if (j.id === job.id && (FINAL.has(j.status) || j.status === 'pending_approval')) done();
      };
      const timer = setTimeout(done, ms);
      this.on('status', onStatus);
    });
  }

  // Startet einen Prozess in eigener Prozessgruppe. Löst mit dem Exit-Code auf.
  spawnProcess(job, cmd, args, { cwd, env, timeoutSec = 900, onStdoutLine, input } = {}) {
    return new Promise((resolve) => {
      if (job.cancelRequested) return resolve({ code: null, cancelled: true });
      let child;
      try {
        child = spawn(cmd, args, { cwd, env, detached: true, stdio: [input != null ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        if (input != null) {
          child.stdin.on('error', () => {});
          child.stdin.end(input);
        }
      } catch (err) {
        this.append(job, `\n[bridge] Start fehlgeschlagen: ${err.message}\n`);
        return resolve({ code: null, error: err.message });
      }
      job.proc = child;
      let timedOut = false;
      let lineBuf = '';
      const timer = setTimeout(() => {
        timedOut = true;
        this.append(job, `\n[bridge] Zeitlimit von ${timeoutSec}s erreicht, Prozess wird beendet.\n`);
        killGroup(child);
      }, timeoutSec * 1000);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        if (onStdoutLine) {
          lineBuf += d;
          let i;
          while ((i = lineBuf.indexOf('\n')) >= 0) {
            const line = lineBuf.slice(0, i);
            lineBuf = lineBuf.slice(i + 1);
            onStdoutLine(line);
          }
        } else {
          this.append(job, d);
        }
      });
      child.stderr.on('data', (d) => this.append(job, d));
      child.on('error', (err) => {
        clearTimeout(timer);
        this.append(job, `\n[bridge] Fehler: ${err.message}\n`);
        job.proc = null;
        resolve({ code: null, error: err.message });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (onStdoutLine && lineBuf) onStdoutLine(lineBuf);
        job.proc = null;
        resolve({ code, signal, timedOut, cancelled: job.cancelRequested });
      });
    });
  }

  // Führt eine asynchrone Arbeit als Job aus und setzt Status entsprechend.
  run(job, work) {
    this.setStatus(job, 'running');
    this.audit?.log('job.start', { job: job.id, kind: job.kind, title: job.title, cwd: job.cwd, by: job.by });
    job.runner = (async () => {
      try {
        const r = await work(job);
        if (job.cancelRequested) return this.setStatus(job, 'cancelled', { exitCode: r?.code ?? null });
        if (r?.timedOut) return this.setStatus(job, 'timeout', { exitCode: r.code ?? null, error: 'Zeitlimit erreicht' });
        const ok = r?.ok ?? (r?.code === 0);
        this.setStatus(job, ok ? 'succeeded' : 'failed', { exitCode: r?.code ?? null, error: ok ? null : (r?.error || job.error || `Exit-Code ${r?.code}`) });
      } catch (err) {
        this.append(job, `\n[bridge] ${err.message}\n`);
        this.setStatus(job, job.cancelRequested ? 'cancelled' : 'failed', { error: err.message });
      }
    })();
    return job;
  }

  cancel(job, by = null) {
    if (FINAL.has(job.status)) return false;
    job.cancelRequested = true;
    this.audit?.log('job.cancel', { job: job.id, by });
    if (job.proc) {
      killGroup(job.proc);
    } else if (job.status === 'pending_approval' || job.status === 'queued') {
      this.setStatus(job, 'cancelled');
    }
    this.emit('cancel', job);
    return true;
  }

  cancelAll(by = null) {
    let n = 0;
    for (const j of this.jobs.values()) if (this.cancel(j, by)) n++;
    return n;
  }

  running() {
    return [...this.jobs.values()].filter((j) => !FINAL.has(j.status));
  }
}

export function killGroup(child) {
  if (!child || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* schon weg */ }
  }
  setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* schon weg */ }
  }, 4000).unref();
}

// ---------- Freigaben ----------

export class Approvals extends EventEmitter {
  constructor({ audit, ttlSec = 900 }) {
    super();
    this.audit = audit;
    this.ttl = ttlSec * 1000;
    this.items = new Map();
  }

  create({ jobId, kind, summary, details, reasons, by }) {
    const a = {
      id: newId('appr'),
      jobId,
      kind,
      summary: String(summary).slice(0, 500),
      details: details ?? null,
      reasons,
      by,
      status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + this.ttl).toISOString(),
      decidedAt: null,
      decidedBy: null,
    };
    Object.defineProperty(a, 'onDecision', { value: null, writable: true, enumerable: false });
    this.items.set(a.id, a);
    a.timer = setTimeout(() => this.#expire(a), this.ttl);
    a.timer.unref?.();
    Object.defineProperty(a, 'timer', { enumerable: false });
    this.audit?.log('approval.request', { approval: a.id, job: jobId, kind, summary: a.summary, reasons });
    this.emit('change', a);
    return a;
  }

  #expire(a) {
    if (a.status !== 'pending') return;
    a.status = 'expired';
    a.decidedAt = new Date().toISOString();
    this.audit?.log('approval.expired', { approval: a.id, job: a.jobId });
    a.onDecision?.(false, 'expired');
    this.emit('change', a);
  }

  get(id) {
    return this.items.get(id) || null;
  }

  pending() {
    return [...this.items.values()].filter((a) => a.status === 'pending');
  }

  recent(n = 30) {
    return [...this.items.values()].slice(-n).reverse();
  }

  decide(id, approve, by) {
    const a = this.items.get(id);
    if (!a) throw new Error('Freigabe nicht gefunden');
    if (a.status !== 'pending') throw new Error(`Freigabe ist bereits ${a.status}`);
    clearTimeout(a.timer);
    a.status = approve ? 'approved' : 'rejected';
    a.decidedAt = new Date().toISOString();
    a.decidedBy = by;
    this.audit?.log(approve ? 'approval.approved' : 'approval.rejected', { approval: a.id, job: a.jobId, by });
    a.onDecision?.(approve, a.status);
    this.emit('change', a);
    return a;
  }

  cancelForJob(jobId) {
    for (const a of this.items.values()) {
      if (a.jobId === jobId && a.status === 'pending') {
        clearTimeout(a.timer);
        a.status = 'cancelled';
        a.decidedAt = new Date().toISOString();
        a.onDecision?.(false, 'cancelled');
        this.emit('change', a);
      }
    }
  }

  rejectAll(by) {
    for (const a of this.pending()) this.decide(a.id, false, by);
  }
}
