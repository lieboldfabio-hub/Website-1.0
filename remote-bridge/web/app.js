// Web-Dashboard der Claude Bridge. Ohne Abhängigkeiten, ohne Inline-Skripte (CSP).
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const STATUS = {
  queued: 'wartet', pending_approval: 'Freigabe nötig', running: 'läuft', succeeded: 'fertig',
  failed: 'fehlgeschlagen', cancelled: 'abgebrochen', rejected: 'abgelehnt', timeout: 'Zeitlimit', expired: 'abgelaufen',
};

let state = null;
let currentJob = null;
let jobOffset = 0;
let pollTimer = null;
let chatPrev = null;
let resultShown = false;

async function api(path, { method = 'GET', body } = {}) {
  const r = await fetch(path, {
    method,
    headers: { 'x-requested-with': 'bridge', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { show('login'); throw new Error(data.error || 'Nicht angemeldet'); }
  if (r.status === 423) { showLocked(data.reason || data.error); throw new Error('gesperrt'); }
  if (!r.ok) throw new Error(data.error || `Fehler ${r.status}`);
  return data;
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}

function show(which) {
  $('#login').hidden = which !== 'login';
  $('#locked').hidden = which !== 'locked';
  $('#app').hidden = which !== 'app';
}

function showLocked(reason) {
  $('#locked-reason').textContent = reason || '';
  show('locked');
}

const time = (iso) => iso ? new Date(iso).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '';

function tab(name) {
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== name; });
  if (name !== 'job') currentJob = null;
  if (name === 'log') loadAudit();
  if (name === 'new') loadSessions();
}

async function refresh() {
  try {
    state = await api('/api/state');
  } catch { return; }
  show('app');
  $('#host').textContent = state.info.host;
  $('#me').textContent = ` · ${state.me.device}`;
  $('#tab-chat').hidden = !state.openai;
  renderPending();
  renderJobs();
  renderGrants();
  const opts = state.info.projects.map((p) => el('option', { value: p.name }, p.name));
  $$('select.projects').forEach((s) => {
    const v = s.value;
    s.replaceChildren(...opts.map((o) => o.cloneNode(true)));
    if (v) s.value = v;
  });
}

function renderPending() {
  const box = $('#pending-box');
  box.hidden = !state.pending.length;
  $('#pending').replaceChildren(...state.pending.map((a) => el('li', { class: 'item' },
    el('pre', { class: 'summary' }, a.summary),
    el('p', { class: 'muted' }, `Grund: ${a.reasons.join(', ')} · läuft ab ${time(a.expiresAt)}`),
    el('div', { class: 'row' },
      el('button', { class: 'primary', onclick: () => decide(a.id, true) }, 'Erlauben'),
      el('button', { onclick: () => decide(a.id, false) }, 'Ablehnen')),
  )));
}

async function decide(id, approve) {
  if (approve && !confirm('Diese Aktion wirklich auf dem Mac ausführen?')) return;
  try { await api(`/api/approvals/${id}`, { method: 'POST', body: { approve } }); } catch (e) { alert(e.message); }
  refresh();
}

function renderJobs() {
  const list = state.jobs.length ? state.jobs.map((j) => el('li', { class: `item job s-${j.status}`, onclick: () => openJob(j.id) },
    el('div', { class: 'row between' }, el('span', { class: 'badge' }, STATUS[j.status] || j.status), el('span', { class: 'muted' }, `${j.kind} · ${time(j.createdAt)}`)),
    el('div', { class: 'title' }, j.title),
    j.project ? el('div', { class: 'muted' }, j.project) : null,
  )) : [el('li', { class: 'muted' }, 'Noch keine Aufträge.')];
  $('#jobs').replaceChildren(...list);
}

function renderGrants() {
  $('#grants').replaceChildren(...state.grants.map((g) => el('li', { class: 'item' },
    el('div', { class: 'row between' }, el('strong', {}, g.name), el('span', { class: 'badge' }, g.kind === 'web' ? 'Browser' : g.client)),
    el('p', { class: 'muted' }, `verknüpft ${time(g.createdAt)} · zuletzt ${time(g.lastUsedAt)} · ${g.factor}`),
    el('button', { class: 'danger small', onclick: () => revoke(g) }, g.id === state.me.grant ? 'Dieses Gerät trennen' : 'Trennen'),
  )));
  $('#conn').textContent = state.publicUrl
    ? `ChatGPT-MCP-Adresse: ${state.publicUrl}/mcp · Tunnel: ${state.tunnel.provider}${state.tunnel.active ? ' (aktiv)' : ''}`
    : 'Kein öffentlicher Tunnel aktiv.';
}

async function revoke(g) {
  if (!confirm(`„${g.name}" trennen? Das Gerät muss sich danach neu verknüpfen.`)) return;
  await api(`/api/grants/${g.id}/revoke`, { method: 'POST' });
  refresh();
}

async function openJob(id) {
  currentJob = id;
  jobOffset = 0;
  resultShown = false;
  $('#job-output').textContent = '';
  $$('.tabs button').forEach((b) => b.classList.remove('active'));
  $$('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== 'job'; });
  await pollJob(true);
}

async function pollJob(first = false) {
  if (!currentJob) return;
  const id = currentJob;
  let d;
  try {
    d = await api(`/api/jobs/${id}?offset=${first ? 0 : jobOffset}`);
  } catch { return; }
  if (id !== currentJob) return;
  const j = d.job;
  $('#job-title').textContent = j.title;
  $('#job-meta').textContent = `${STATUS[j.status] || j.status} · ${j.kind} · ${j.project || ''} · ${time(j.createdAt)}${j.exitCode != null ? ` · Exit ${j.exitCode}` : ''}${j.error ? ` · ${j.error}` : ''}`;
  const out = $('#job-output');
  const atBottom = out.scrollTop + out.clientHeight >= out.scrollHeight - 20;
  if (first) out.textContent = d.output; else out.textContent += d.output;
  jobOffset = d.output_next_offset;
  if (d.result?.text && !resultShown && !d.more) {
    resultShown = true;
    out.textContent += `\n\n── Ergebnis ──\n${d.result.text}\n`;
  }
  if (atBottom) out.scrollTop = out.scrollHeight;
  const active = ['queued', 'running', 'pending_approval'].includes(j.status);
  $('#job-cancel').hidden = !active;
  $('#job-continue').hidden = !(j.kind === 'claude' && j.sessionId && !active);
  $('#job-continue').dataset.session = j.sessionId || '';
  $('#job-continue').dataset.project = j.project || '';
  if (d.more) return pollJob();
}

async function loadSessions() {
  try {
    const { sessions } = await api('/api/sessions');
    const sel = $('#sessions');
    const v = sel.value;
    sel.replaceChildren(el('option', { value: '' }, 'Neue Session'), ...sessions.map((s) => el('option', { value: s.sessionId }, `${s.project}: ${s.title} (${time(s.updatedAt)})`)));
    sel.value = v;
  } catch { /* egal */ }
}

async function loadAudit() {
  const { entries } = await api('/api/audit?n=150');
  $('#audit').replaceChildren(...entries.map((e) => {
    const { ts, event, prev, hash, ...rest } = e;
    return el('li', {}, el('span', { class: 'muted' }, time(ts)), ' ', el('strong', {}, event), ' ', JSON.stringify(rest));
  }));
}

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function setup() {
  $('#login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const err = $('#login-error');
    err.hidden = true;
    const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(formData(ev.target)) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { err.textContent = d.error || 'Fehler'; err.hidden = false; return; }
    ev.target.reset();
    refresh();
  });
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => tab(b.dataset.tab)));
  $('#job-back').addEventListener('click', () => tab('jobs'));
  $('#job-cancel').addEventListener('click', async () => {
    if (!confirm('Auftrag abbrechen?')) return;
    await api(`/api/jobs/${currentJob}/cancel`, { method: 'POST' });
    pollJob();
  });
  $('#job-continue').addEventListener('click', (ev) => {
    tab('new');
    const f = $('#claude-form');
    f.project.value = ev.target.dataset.project;
    loadSessions().then(() => { $('#sessions').value = ev.target.dataset.session; });
    f.prompt.focus();
  });
  const submitJob = (url) => async (ev) => {
    ev.preventDefault();
    const err = $('#new-error');
    err.hidden = true;
    try {
      const data = formData(ev.target);
      if (!data.session_id) delete data.session_id;
      const d = await api(url, { method: 'POST', body: data });
      ev.target.querySelector('textarea, input[name=command]').value = '';
      await refresh();
      openJob(d.job.id);
    } catch (e) { err.textContent = e.message; err.hidden = false; }
  };
  $('#claude-form').addEventListener('submit', submitJob('/api/claude'));
  $('#run-form').addEventListener('submit', submitJob('/api/run'));
  $('#chat-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const msg = ev.target.message.value.trim();
    if (!msg) return;
    ev.target.message.value = '';
    const log = $('#chat-log');
    log.append(el('div', { class: 'msg me' }, msg));
    const wait = el('div', { class: 'msg muted' }, '…');
    log.append(wait);
    try {
      const d = await api('/api/chat', { method: 'POST', body: { message: msg, previous_response_id: chatPrev } });
      chatPrev = d.responseId;
      wait.remove();
      if (d.toolCalls.length) log.append(el('div', { class: 'msg tools' }, d.toolCalls.map((c) => `${c.ok ? '✓' : '✗'} ${c.tool}`).join('  ')));
      log.append(el('div', { class: 'msg ai' }, d.text));
    } catch (e) {
      wait.textContent = e.message;
    }
    refresh();
  });
  $('#logout').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' }).catch(() => {});
    show('login');
  });
  $('#panic').addEventListener('click', async () => {
    if (!confirm('NOTAUS: Alle Aufträge stoppen, alle Geräte trennen, Tunnel schließen und die Bridge sperren?\nEntsperren geht danach nur am Mac.')) return;
    try { await api('/api/panic', { method: 'POST' }); } catch { /* danach gesperrt */ }
    showLocked('Notaus ausgelöst.');
  });

  refresh();
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    if ($('#app').hidden) return;
    refresh();
    if (currentJob) pollJob();
  }, 2500);
}

document.addEventListener('DOMContentLoaded', setup);
