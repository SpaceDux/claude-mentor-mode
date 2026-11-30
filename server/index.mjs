#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openInEditor, openPanel } from './desktop.mjs';
import { HOME_DIR, register, unregister } from './registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', '.turbo', 'dist', 'build', 'coverage', '.venv', '__pycache__', '.cache']);
// A watcher event this soon after the agent announced an edit to the same file is the agent's own write.
const AGENT_EDIT_WINDOW_MS = 5000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_DIFF_CHARS = 12_000;
const FEED_LIMIT = 500;
const JOURNAL = path.join(HOME_DIR, 'journal.md');

const log = (...a) => process.stderr.write(`[mentor] ${a.join(' ')}\n`);

let session = null;

// ---------- state ----------

function emptyState(root) {
  return {
    goal: '',
    root,
    startedAt: new Date().toISOString(),
    tasks: [],
    activeTaskId: null,
    autoReview: true,
    quietSeconds: 45,
    feed: [],
    seq: 0,
    claudeSeen: 0,
    waitSeen: 0,
    learnerFiles: [],
    testRuns: 0,
    questions: 0,
    finalChecks: [],
    completion: null,
  };
}

function normaliseTask(t, i) {
  return {
    id: String(t.id ?? `t${i + 1}`),
    title: t.title ?? `Task ${i + 1}`,
    detail: t.detail ?? '',
    owner: t.owner === 'agent' ? 'agent' : 'learner',
    status: t.status ?? 'todo',
    acceptance: t.acceptance ?? [],
    tests: t.tests ?? [],
    files: t.files ?? [],
    testCommand: t.testCommand ?? '',
    hints: t.hints ?? [],
    hintsShown: t.hintsShown ?? 0,
    lastTest: t.lastTest ?? null,
    handedOver: t.handedOver ?? false,
  };
}

function publicState() {
  const s = session.state;
  return {
    goal: s.goal,
    root: s.root,
    activeTaskId: s.activeTaskId,
    autoReview: s.autoReview,
    quietSeconds: s.quietSeconds,
    finalChecks: s.finalChecks,
    completion: s.completion,
    tasks: s.tasks.map(({ hints, ...t }) => ({
      ...t,
      hints: hints.slice(0, t.hintsShown),
      hintsLeft: Math.max(0, hints.length - t.hintsShown),
    })),
  };
}

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!session) return;
    fs.mkdirSync(session.dir, { recursive: true });
    fs.writeFileSync(path.join(session.dir, 'state.json'), JSON.stringify({ ...session.state, feed: session.state.feed.slice(-200) }, null, 2));
  }, 200);
}

function stateChanged() {
  persist();
  broadcast({ type: 'state', state: publicState() });
}

function addFeed(item) {
  const s = session.state;
  const entry = { seq: ++s.seq, at: new Date().toISOString(), ...item };
  s.feed.push(entry);
  if (s.feed.length > FEED_LIMIT) s.feed.splice(0, s.feed.length - FEED_LIMIT);
  fs.appendFile(path.join(session.dir, 'events.jsonl'), JSON.stringify(entry) + '\n', () => {});
  persist();
  broadcast({ type: 'feed', item: entry });
  if (isWake(entry)) flushWaiters();
  return entry;
}

function findTask(id) {
  return session.state.tasks.find((t) => t.id === id);
}

// ---------- wake logic ----------

function isWake(item) {
  if (item.kind === 'learner') return item.action !== 'hint' && item.action !== 'start';
  if (item.kind === 'tests') return item.by === 'learner';
  return item.kind === 'pause';
}

function describe(item) {
  const task = item.taskId ? findTask(item.taskId) : null;
  const on = task ? ` on ${task.id} "${task.title}"` : '';
  switch (item.kind) {
    case 'learner':
      if (item.action === 'question') return `Learner asked${on}: "${item.text}"`;
      if (item.action === 'stuck') return `Learner is stuck${on}${item.text ? `: "${item.text}"` : ''}`;
      if (item.action === 'review') return `Learner marked${on} ready for review`;
      if (item.action === 'hint') return `Learner revealed a hint${on}`;
      if (item.action === 'start') return `Learner started${on}`;
      if (item.action === 'handover') return `Learner handed ${task ? `${task.id} "${task.title}"` : 'a step'} to you: it is now yours. Build it from where they left off, then explain what you did with mentor_say and mark it done`;
      if (item.action === 'finish') return FINISH_CHOICES[item.text] ?? `Learner finished with "${item.text}"`;
      if (item.action === 'handback') return `Learner handed the rest back to you${item.text ? `: "${item.text}"` : ''}. Every unfinished step is now yours. Post a short wrap-up with mentor_say, call mentor_stop, and carry on with the original flow (e.g. resume subagents)`;
      return `Learner ${item.action}${on}`;
    case 'tests':
      return `${item.by === 'learner' ? 'Learner' : 'Agent'} ran tests${on}: ${item.passed ? 'PASSED' : `FAILED (exit ${item.exitCode})`}`;
    case 'pause':
      return `Learner paused after editing ${item.files.join(', ')}`;
    case 'change':
      return `${item.author === 'you' ? 'Learner' : 'Agent'} edited ${item.file} (+${item.added} -${item.removed})`;
    case 'mentor':
      return `Mentor said: ${item.message.slice(0, 80)}`;
    default:
      return item.kind;
  }
}

const FINISH_CHOICES = {
  commit: 'Learner chose "Commit my work". Commit the files from this session in the user\'s usual commit style (check their memory and the repo\'s rules first), call mentor_stop, then carry on with the original flow if there was one',
  leave: 'Learner chose "Leave it uncommitted". Call mentor_stop, list in the terminal what changed, and do nothing more until they say',
  plan: 'Learner chose "Back to the plan". Call mentor_stop and carry on with the original flow (the next task, or resume subagents), without committing',
};

function pendingWakes(since) {
  return session.state.feed.filter((i) => i.seq > since && isWake(i));
}

function flushWaiters() {
  if (!session.waiters.length) return;
  const s = session.state;
  const items = pendingWakes(Math.max(s.claudeSeen, s.waitSeen));
  if (!items.length) return;
  s.waitSeen = s.seq;
  const summary = [
    'Mentor mode wake-up:',
    ...items.map((i) => `- ${describe(i)}`),
    '',
    items.some((i) => i.action === 'handback' || i.action === 'finish')
      ? 'Call mentor_activity for the details, then act as above. Do not start the wait command again.'
      : 'Call mentor_activity for the details and diffs, reply with mentor_say, then start the wait command again in the background.',
  ].join('\n');
  for (const w of session.waiters.splice(0)) w({ wake: true, summary });
  setThinking(true);
}

function presence() {
  broadcast({ type: 'presence', listening: session.waiters.length > 0, thinking: session.thinking });
}

// Cleared by a reply or by the agent waiting again; the timer covers a turn that ends without either.
function setThinking(on) {
  clearTimeout(session.thinkingTimer);
  session.thinking = on;
  if (on) session.thinkingTimer = setTimeout(() => setThinking(false), 3 * 60_000);
  presence();
}

function scheduleQuietReview() {
  clearTimeout(session.quietTimer);
  if (!session.state.autoReview || !session.changedSinceWake.size) return;
  session.quietTimer = setTimeout(() => {
    const files = [...session.changedSinceWake];
    session.changedSinceWake.clear();
    addFeed({ kind: 'pause', files, taskId: session.state.activeTaskId });
  }, session.state.quietSeconds * 1000);
}

// ---------- git and diffs ----------

function git(args, opts = {}) {
  return spawnSync('git', args, { cwd: session.state.root, encoding: 'utf8', maxBuffer: 20e6, ...opts });
}

function headContent(rel) {
  const r = git(['show', `HEAD:${rel}`]);
  return r.status === 0 ? r.stdout : '';
}

function capDiff(text) {
  return text.length > MAX_DIFF_CHARS ? text.slice(0, MAX_DIFF_CHARS) + '\n... (diff cut short)' : text;
}

function stripHeader(diff, rel) {
  const lines = diff.split('\n');
  const start = lines.findIndex((l) => l.startsWith('@@'));
  return start === -1 ? '' : [`--- a/${rel}`, `+++ b/${rel}`, ...lines.slice(start)].join('\n');
}

function incrementalDiff(rel, before, after) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mentor-'));
  try {
    fs.writeFileSync(path.join(tmp, 'a'), before);
    fs.writeFileSync(path.join(tmp, 'b'), after);
    const r = spawnSync('git', ['diff', '--no-index', '--no-color', '-U2', 'a', 'b'], { cwd: tmp, encoding: 'utf8', maxBuffer: 20e6 });
    return stripHeader(r.stdout ?? '', rel);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function cumulativeDiff(rel) {
  const tracked = git(['ls-files', '--error-unmatch', '--', rel]).status === 0;
  const r = tracked
    ? git(['diff', '--no-color', '--no-ext-diff', 'HEAD', '--', rel])
    : git(['diff', '--no-color', '--no-index', '--', '/dev/null', rel]);
  return capDiff(r.stdout ?? '');
}

function countLines(diff) {
  let added = 0;
  let removed = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) added++;
    else if (l.startsWith('-') && !l.startsWith('---')) removed++;
  }
  return { added, removed };
}

// ---------- file watching ----------

function onFsEvent(name) {
  if (!name) return;
  const rel = name.split(path.sep).join('/');
  if (rel.split('/').some((p) => IGNORED_DIRS.has(p))) return;
  clearTimeout(session.debounce.get(rel));
  session.debounce.set(rel, setTimeout(() => {
    session.debounce.delete(rel);
    handleChange(rel);
  }, 400));
}

function handleChange(rel) {
  if (!session) return;
  const abs = path.join(session.state.root, rel);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return; // deletions are rare in this flow and show up in the cumulative diff anyway
  }
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return;
  if (git(['check-ignore', '-q', '--', rel]).status === 0) return;

  const after = fs.readFileSync(abs, 'utf8');
  if (after.includes('\0')) return;
  const before = session.snapshots.has(rel) ? session.snapshots.get(rel) : headContent(rel);
  if (before === after) return;
  session.snapshots.set(rel, after);

  const diff = capDiff(incrementalDiff(rel, before, after));
  const agentAt = session.agentEdits.get(rel) ?? 0;
  const author = Date.now() - agentAt < AGENT_EDIT_WINDOW_MS ? 'agent' : 'you';
  addFeed({ kind: 'change', file: rel, author, diff, ...countLines(diff), taskId: session.state.activeTaskId });

  if (author === 'you') {
    const owner = session.state.tasks.find((t) => t.owner === 'learner' && t.status === 'todo' && t.files.includes(rel));
    if (owner) {
      owner.status = 'in_progress';
      session.state.activeTaskId = owner.id;
      stateChanged();
    }
    session.changedSinceWake.add(rel);
    if (!session.state.learnerFiles.includes(rel)) session.state.learnerFiles.push(rel);
    scheduleQuietReview();
  }
}

// ---------- tests ----------

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

function runCommand(command, timeoutMs = 5 * 60_000) {
  const shell = process.env.SHELL || '/bin/sh';
  return new Promise((resolve) => {
    const child = spawn(shell, ['-lc', command], { cwd: session.state.root, env: { ...process.env, CI: '1', FORCE_COLOR: '0' } });
    let out = '';
    const take = (d) => {
      out += d.toString();
      if (out.length > 200_000) out = out.slice(-100_000);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const killer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, output: stripAnsi(out).slice(-8000) });
    });
  });
}

async function runTests(task, by) {
  if (!task.testCommand) throw new Error(`Task ${task.id} has no testCommand`);
  if (session.running.has(task.id)) throw new Error('Tests are already running for this task');
  session.running.add(task.id);
  broadcast({ type: 'running', taskId: task.id, running: true });
  const { code, output } = await runCommand(task.testCommand);
  session.running.delete(task.id);
  task.lastTest = { passed: code === 0, exitCode: code, at: new Date().toISOString() };
  if (by === 'learner') session.state.testRuns++;
  broadcast({ type: 'running', taskId: task.id, running: false });
  const item = addFeed({ kind: 'tests', by, taskId: task.id, passed: code === 0, exitCode: code, output });
  stateChanged();
  return item;
}

// ---------- wrap-up and journal ----------

function sessionStats() {
  const s = session.state;
  const yours = s.tasks.filter((t) => !t.handedOver && t.owner === 'learner');
  return {
    built: yours.filter((t) => t.status === 'done').length,
    total: s.tasks.filter((t) => t.owner === 'learner' || t.handedOver).length,
    handedOver: s.tasks.filter((t) => t.handedOver).length,
    hints: s.tasks.reduce((n, t) => n + t.hintsShown, 0),
    testRuns: s.testRuns,
    questions: s.questions,
    minutes: Math.max(1, Math.round((Date.now() - Date.parse(s.startedAt)) / 60_000)),
  };
}

function learnerDiff() {
  const files = [...new Set([...session.state.learnerFiles, ...session.state.tasks.filter((t) => !t.handedOver).flatMap((t) => t.files)])];
  let out = '';
  for (const f of files) {
    if (!fs.existsSync(path.join(session.state.root, f))) continue;
    const d = cumulativeDiff(f);
    if (!d) continue;
    if (out.length + d.length > 60_000) {
      out += `\n... ${f} and later files left out, too large to show\n`;
      break;
    }
    out += d + '\n';
  }
  return { files, diff: out };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function appendJournal(c) {
  const st = c.stats;
  const entry = [
    `## ${c.at.slice(0, 10)} · ${session.state.goal || 'Mentor session'}`,
    '',
    `Repo: ${path.basename(session.state.root)}`,
    '',
    `Built: ${c.summary}`,
    '',
    'Learned:',
    ...c.learned.map((l) => `- ${l}`),
    '',
    `Practise next: ${c.practise}`,
    '',
    `Stats: built ${st.built} of ${st.total} steps, handed over ${st.handedOver}, ${plural(st.hints, 'hint')}, ${plural(st.testRuns, 'test run')}, ${plural(st.questions, 'question')}, ${st.minutes} min`,
    '',
    '',
  ].join('\n');
  fs.mkdirSync(HOME_DIR, { recursive: true });
  if (!fs.existsSync(JOURNAL)) fs.writeFileSync(JOURNAL, '# Mentor journal\n\n');
  fs.appendFileSync(JOURNAL, entry);
}

// ---------- HTTP ----------

const sseClients = new Set();

function broadcast(msg) {
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of sseClients) res.write(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
      if (body.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// Host check blocks DNS rebinding; the token blocks other local pages from driving the session.
function authorised(req, url) {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  if (host !== '127.0.0.1' && host !== 'localhost') return false;
  const token = req.headers['x-mentor-token'] ?? url.searchParams.get('t') ?? '';
  const a = Buffer.from(String(token));
  const b = Buffer.from(session.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function route(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (!authorised(req, url)) return json(res, 403, { error: 'forbidden' });
  const s = session.state;

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(HERE, 'ui.html')));
  }
  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(
      `data: ${JSON.stringify({ type: 'hello', state: publicState(), feed: s.feed.slice(-200), running: [...session.running], listening: session.waiters.length > 0, thinking: session.thinking })}\n\n`,
    );
    sseClients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(ping);
      sseClients.delete(res);
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/wait') {
    const timeout = Math.min(Number(url.searchParams.get('timeout') ?? 600), 1800) * 1000;
    const done = (payload) => {
      clearTimeout(timer);
      if (!res.writableEnded) json(res, 200, payload);
    };
    const drop = () => {
      session.waiters = session.waiters.filter((w) => w !== done);
      presence();
    };
    const timer = setTimeout(() => {
      drop();
      done({ timeout: true });
    }, timeout);
    req.on('close', drop);
    session.waiters.push(done);
    setThinking(false);
    return flushWaiters();
  }
  if (req.method === 'GET' && url.pathname === '/api/pending') {
    const items = pendingWakes(s.claudeSeen);
    return json(res, 200, { count: items.length, lines: items.map(describe), goal: s.goal });
  }
  if (req.method === 'GET' && url.pathname === '/api/guard') {
    const rel = path.relative(s.root, url.searchParams.get('file') ?? '').split(path.sep).join('/');
    const owner = s.tasks.find((t) => t.owner === 'learner' && t.status !== 'done' && t.files.includes(rel));
    if (!owner) return json(res, 200, { deny: false });
    return json(res, 200, {
      deny: true,
      reason: `Mentor mode: ${rel} belongs to the learner's task ${owner.id} "${owner.title}". Coach with mentor_say instead of editing it. If the learner asks you to take over, call mentor_update_task with owner "agent" first.`,
    });
  }

  if (req.method !== 'POST') return json(res, 404, { error: 'not found' });
  const body = await readBody(req);

  if (url.pathname === '/api/agent-edit') {
    const rel = path.relative(s.root, body.file ?? '').split(path.sep).join('/');
    session.agentEdits.set(rel, Date.now());
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/learner') {
    const task = body.taskId ? findTask(body.taskId) : null;
    if (body.action === 'hint' && task) {
      if (task.hintsShown < task.hints.length) task.hintsShown++;
      stateChanged();
    }
    if (body.action === 'review' && task) {
      task.status = 'review';
      stateChanged();
    }
    if (body.action === 'handover' && task) {
      task.owner = 'agent';
      task.handedOver = true;
      if (task.status === 'review') task.status = 'in_progress';
      stateChanged();
    }
    if (body.action === 'handback') {
      for (const t of s.tasks) {
        if (t.owner === 'learner' && t.status !== 'done') Object.assign(t, { owner: 'agent', handedOver: true });
      }
      stateChanged();
    }
    if (body.action === 'start' && task) {
      s.activeTaskId = task.id;
      if (task.status === 'todo') task.status = 'in_progress';
      stateChanged();
    }
    if (body.action === 'question' || body.action === 'stuck') s.questions++;
    if (body.action === 'finish') {
      if (!s.completion || s.completion.choice || !FINISH_CHOICES[body.text]) return json(res, 409, { error: 'Nothing to finish' });
      s.completion.choice = body.text;
      stateChanged();
    }
    addFeed({ kind: 'learner', action: body.action, text: (body.text ?? '').slice(0, 4000), taskId: task?.id ?? s.activeTaskId });
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/open') {
    const abs = path.resolve(s.root, String(body.file ?? ''));
    if (abs !== s.root && !abs.startsWith(s.root + path.sep)) return json(res, 400, { error: 'outside the repo' });
    if (!fs.existsSync(abs)) return json(res, 404, { error: 'no such file' });
    const line = Number.isInteger(body.line) && body.line > 0 ? body.line : undefined;
    openInEditor(abs, line);
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/settings') {
    if (typeof body.autoReview === 'boolean') s.autoReview = body.autoReview;
    if (Number.isFinite(body.quietSeconds)) s.quietSeconds = Math.max(10, Math.min(600, body.quietSeconds));
    scheduleQuietReview();
    stateChanged();
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/run-tests') {
    const task = findTask(body.taskId);
    if (!task) return json(res, 404, { error: 'no such task' });
    if (!task.testCommand) return json(res, 409, { error: 'This task has no test command' });
    if (session.running.has(task.id)) return json(res, 409, { error: 'Tests are already running for this task' });
    runTests(task, 'learner').catch((e) => log('test run failed:', e.message));
    return json(res, 202, { ok: true });
  }
  return json(res, 404, { error: 'not found' });
}

// ---------- session lifecycle ----------

function resolveRoot(given) {
  const base = path.resolve(given || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: base, encoding: 'utf8' });
  return fs.realpathSync(r.status === 0 ? r.stdout.trim() : base);
}

async function startSession(root) {
  const dir = path.join(HOME_DIR, 'sessions', crypto.createHash('sha1').update(root).digest('hex').slice(0, 12));
  let state = emptyState(root);
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), root };
  } catch {}
  session = {
    root,
    dir,
    state,
    token: crypto.randomBytes(18).toString('base64url'),
    waiters: [],
    snapshots: new Map(),
    agentEdits: new Map(),
    debounce: new Map(),
    changedSinceWake: new Set(),
    running: new Set(),
    quietTimer: null,
    thinking: false,
    thinkingTimer: null,
  };
  fs.mkdirSync(dir, { recursive: true });
  const server = http.createServer((req, res) => route(req, res).catch((e) => json(res, 500, { error: e.message })));
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  session.server = server;
  session.port = server.address().port;
  session.url = `http://127.0.0.1:${session.port}/?t=${session.token}`;
  session.watcher = fs.watch(root, { recursive: true }, (_evt, name) => onFsEvent(name));
  register({ root, port: session.port, token: session.token, pid: process.pid });
  log(`watching ${root} on port ${session.port}`);
}

function stopSession() {
  if (!session) return;
  clearTimeout(session.quietTimer);
  clearTimeout(session.thinkingTimer);
  session.watcher?.close();
  broadcast({ type: 'ended' });
  for (const res of sseClients) res.end();
  sseClients.clear();
  for (const w of session.waiters.splice(0)) w({ ended: true, summary: 'Mentor mode has ended.' });
  session.server?.close();
  unregister(process.pid);
  persist();
  session = null;
}

function waitCommand() {
  return `node '${path.join(PLUGIN_ROOT, 'bin', 'mentor-wait.mjs')}' --root '${session.state.root}'`;
}

function requireSession() {
  if (!session) throw new Error('Mentor mode is not running. Call mentor_start first.');
}

// ---------- MCP tools ----------

const taskSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Short stable id, e.g. "t1".' },
    title: { type: 'string' },
    detail: { type: 'string', description: 'What to build and why, written for the learner. Plain text or light markdown.' },
    owner: { type: 'string', enum: ['learner', 'agent'], description: 'Who writes the code. Defaults to learner.' },
    acceptance: { type: 'array', items: { type: 'string' }, description: 'Checklist the learner can tick off in their head.' },
    tests: { type: 'array', items: { type: 'string' }, description: 'Repo-relative paths of the tests the agent wrote for this task.' },
    files: { type: 'array', items: { type: 'string' }, description: 'Repo-relative paths the learner will edit. The agent is blocked from editing these while the task is open.' },
    testCommand: { type: 'string', description: 'Shell command run from the repo root that checks this task, ideally scoped to its tests.' },
    hints: { type: 'array', items: { type: 'string' }, description: 'Graded hints, gentlest first. The learner reveals them one at a time.' },
  },
  required: ['title'],
};

const TOOLS = [
  {
    name: 'mentor_start',
    description: 'Start (or update) mentor mode: opens the mentor window in the browser, watches the repo for the learner\'s changes and shows them the task list. Call after the tests for the learner\'s tasks are written. Returns the wait command to run in the background.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'One line on what the learner is building.' },
        root: { type: 'string', description: 'Directory to watch (a worktree, say). Defaults to the project\'s git root.' },
        tasks: { type: 'array', items: taskSchema, description: 'Replaces the task list. Leave out to resume the last session for this root.' },
        open: { type: 'boolean', description: 'Open the mentor panel. By default it opens only when no panel is already connected; true forces a new one.' },
      },
    },
    async handler(args) {
      const root = resolveRoot(args.root);
      if (session && session.state.root !== root) stopSession();
      if (!session) await startSession(root);
      const s = session.state;
      if (args.goal) s.goal = args.goal;
      if (args.tasks) {
        Object.assign(s, { startedAt: new Date().toISOString(), learnerFiles: [], testRuns: 0, questions: 0, finalChecks: [], completion: null });
        s.tasks = args.tasks.map(normaliseTask);
        s.activeTaskId = s.tasks.find((t) => t.owner === 'learner')?.id ?? null;
        addFeed({ kind: 'system', text: `Mentor mode started: ${s.goal || 'new session'}` });
        s.claudeSeen = s.seq;
        s.waitSeen = s.seq;
      }
      stateChanged();
      if (args.open === true || (args.open !== false && sseClients.size === 0)) openPanel(session.url);
      return [
        `Mentor window: ${session.url}`,
        `Watching: ${root}`,
        `Tasks: ${s.tasks.map((t) => `${t.id} [${t.owner}] ${t.title}`).join('; ') || 'none'}`,
        '',
        'Now run this with Bash, run_in_background: true, so you are woken when the learner needs you:',
        waitCommand(),
      ].join('\n');
    },
  },
  {
    name: 'mentor_activity',
    description: 'What the learner has done since you last checked: questions, review requests, test runs, and the current diff of every file they touched. Call this every time the wait command wakes you.',
    inputSchema: { type: 'object', properties: {} },
    async handler() {
      requireSession();
      const s = session.state;
      const items = s.feed.filter(
        (i) => i.seq > s.claudeSeen && (i.kind === 'learner' || i.kind === 'tests' || i.kind === 'pause' || (i.kind === 'change' && i.author === 'you')),
      );
      s.claudeSeen = s.seq;
      s.waitSeen = Math.max(s.waitSeen, s.seq);
      session.changedSinceWake.clear();
      clearTimeout(session.quietTimer);
      persist();

      const active = s.activeTaskId ? findTask(s.activeTaskId) : null;
      const out = [
        `Goal: ${s.goal}`,
        `Active task: ${active ? `${active.id} "${active.title}" (${active.status})` : 'none'}`,
        `Tasks: ${s.tasks.map((t) => `${t.id}=${t.status}${t.owner === 'agent' ? '(agent)' : ''}, hints ${t.hintsShown}/${t.hints.length}`).join(' | ')}`,
        '',
      ];
      if (!items.length) return [...out, 'Nothing new from the learner.'].join('\n');

      const edited = new Map();
      out.push(`New since last check (${items.length}):`);
      for (const i of items) {
        if (i.kind === 'change') {
          edited.set(i.file, (edited.get(i.file) ?? 0) + 1);
          continue;
        }
        out.push(`- ${i.at.slice(11, 19)} ${describe(i)}`);
        if (i.kind === 'tests' && !i.passed) out.push('  Output (tail):', ...i.output.slice(-2500).split('\n').map((l) => `  ${l}`));
      }
      if (edited.size) {
        out.push(`- Learner edited: ${[...edited].map(([f, n]) => `${f} (${n} save${n > 1 ? 's' : ''})`).join(', ')}`);
        out.push('', 'Current diff against HEAD for each of those files:');
        let budget = 30_000;
        for (const f of edited.keys()) {
          const d = cumulativeDiff(f);
          if (budget - d.length < 0) {
            out.push(`### ${f}`, '(left out, too large; read the file directly)');
            continue;
          }
          budget -= d.length;
          out.push(`### ${f}`, '```diff', d || '(no difference from HEAD)', '```');
        }
      }
      return out.join('\n');
    },
  },
  {
    name: 'mentor_say',
    description: 'Post a message to the learner in the mentor window. Use it for review comments, nudges, answers and praise. Keep it short and specific, and ask a guiding question rather than giving the answer away.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Markdown. Code fences and inline code render.' },
        tone: { type: 'string', enum: ['info', 'praise', 'hint', 'issue', 'question'] },
        taskId: { type: 'string' },
        file: { type: 'string', description: 'Repo-relative file the comment is about.' },
        line: { type: 'number' },
      },
      required: ['message'],
    },
    async handler(args) {
      requireSession();
      addFeed({ kind: 'mentor', message: args.message, tone: args.tone ?? 'info', taskId: args.taskId ?? session.state.activeTaskId, file: args.file, line: args.line });
      setThinking(false);
      return 'Shown to the learner.';
    },
  },
  {
    name: 'mentor_update_task',
    description: 'Change a task: status (todo, in_progress, review, done), owner, extra hints, or any other field. Passing an unknown id with a title adds a new task.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['todo', 'in_progress', 'review', 'done'] },
        addHints: { type: 'array', items: { type: 'string' } },
        ...Object.fromEntries(Object.entries(taskSchema.properties).filter(([k]) => k !== 'id' && k !== 'hints')),
      },
      required: ['id'],
    },
    async handler(args) {
      requireSession();
      const s = session.state;
      let task = findTask(args.id);
      if (!task) {
        if (!args.title) throw new Error(`No task ${args.id}; pass a title to add it`);
        task = normaliseTask(args, s.tasks.length);
        s.tasks.push(task);
      }
      for (const k of ['title', 'detail', 'owner', 'status', 'acceptance', 'tests', 'files', 'testCommand']) {
        if (args[k] !== undefined) task[k] = args[k];
      }
      if (args.addHints) task.hints.push(...args.addHints);
      if (args.status === 'done' && s.activeTaskId === task.id) {
        const next = s.tasks.find((t) => t.owner === 'learner' && t.status !== 'done');
        s.activeTaskId = next?.id ?? null;
      }
      addFeed({ kind: 'task', taskId: task.id, status: task.status, owner: task.owner });
      stateChanged();
      return `Task ${task.id}: ${task.status}, owner ${task.owner}.`;
    },
  },
  {
    name: 'mentor_run_tests',
    description: 'Run a task\'s testCommand and show the result to the learner too.',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
    async handler(args) {
      requireSession();
      const task = findTask(args.taskId);
      if (!task) throw new Error(`No task ${args.taskId}`);
      const item = await runTests(task, 'agent');
      return `${item.passed ? 'PASSED' : `FAILED (exit ${item.exitCode})`}\n${item.output.slice(-4000)}`;
    },
  },
  {
    name: 'mentor_journal',
    description: 'Read the learner\'s recent mentor journal: what they built, learned and were told to practise in past sessions. Read it before writing steps and hints, so you pitch them at the learner\'s level.',
    inputSchema: { type: 'object', properties: { entries: { type: 'number', description: 'How many recent entries. Defaults to 5.' } } },
    async handler(args) {
      if (!fs.existsSync(JOURNAL)) return 'No journal yet: this is their first mentor session.';
      const entries = fs.readFileSync(JOURNAL, 'utf8').split(/\n(?=## )/).slice(1);
      return entries.slice(-(args.entries ?? 5)).join('\n').trim() || 'The journal is empty.';
    },
  },
  {
    name: 'mentor_final_checks',
    description: 'Once every step is done, run the finishing checks: the full test suite plus lint and typecheck scoped to the files touched. Each result shows live in the window. If any fail, reopen the relevant step with mentor_update_task and explain with mentor_say rather than fixing it yourself.',
    inputSchema: {
      type: 'object',
      properties: {
        checks: {
          type: 'array',
          items: { type: 'object', properties: { name: { type: 'string', description: 'Short label, e.g. "Tests".' }, command: { type: 'string' } }, required: ['name', 'command'] },
        },
      },
      required: ['checks'],
    },
    async handler(args) {
      requireSession();
      const s = session.state;
      s.finalChecks = args.checks.map((c) => ({ name: c.name, command: c.command, status: 'pending', output: '' }));
      stateChanged();
      for (const c of s.finalChecks) {
        c.status = 'running';
        stateChanged();
        const { code, output } = await runCommand(c.command, 10 * 60_000);
        Object.assign(c, { status: code === 0 ? 'passed' : 'failed', output });
        stateChanged();
      }
      return s.finalChecks.map((c) => `${c.name}: ${c.status.toUpperCase()}${c.status === 'failed' ? `\n${c.output.slice(-3000)}` : ''}`).join('\n\n');
    },
  },
  {
    name: 'mentor_complete',
    description: 'Show the wrap-up screen once the final checks pass and you have reviewed the whole change: summary, stats, the full diff, and buttons for the learner to commit, leave it uncommitted, or go back to the plan. Also adds the session to the learner\'s journal. Then start the wait command again to hear their choice.',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'One or two sentences on what the learner built.' },
        learned: { type: 'array', items: { type: 'string' }, description: 'Two or three specific things they learned or got better at.' },
        practise: { type: 'string', description: 'One thing to practise next time.' },
      },
      required: ['summary', 'learned', 'practise'],
    },
    async handler(args) {
      requireSession();
      const s = session.state;
      const { files, diff } = learnerDiff();
      s.completion = {
        at: new Date().toISOString(),
        summary: args.summary,
        learned: args.learned,
        practise: args.practise,
        stats: sessionStats(),
        files,
        diff,
        choice: null,
      };
      appendJournal(s.completion);
      addFeed({ kind: 'system', text: 'Wrap-up ready' });
      s.claudeSeen = s.seq;
      s.waitSeen = s.seq;
      stateChanged();
      return `Wrap-up shown and saved to ${JOURNAL}. Start the wait command again in the background to hear what the learner wants to do next:\n${waitCommand()}`;
    },
  },
  {
    name: 'mentor_stop',
    description: 'End mentor mode: stops watching and tells the window the session has ended (it stays open and readable). The session is saved and can be resumed with mentor_start.',
    inputSchema: { type: 'object', properties: {} },
    async handler() {
      if (!session) return 'Mentor mode was not running.';
      addFeed({ kind: 'system', text: 'Mentor mode ended.' });
      stopSession();
      return 'Mentor mode stopped.';
    },
  },
];

// ---------- MCP stdio transport ----------

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;
  let result;
  switch (method) {
    case 'initialize':
      result = {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mentor', version: '0.1.0' },
      };
      break;
    case 'ping':
      result = {};
      break;
    case 'tools/list':
      result = { tools: TOOLS.map(({ handler, ...t }) => t) };
      break;
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${params?.name}` } });
      try {
        result = { content: [{ type: 'text', text: await tool.handler(params.arguments ?? {}) }] };
      } catch (e) {
        result = { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
      }
      break;
    }
    default:
      return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
  send({ jsonrpc: '2.0', id, result });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  handle(msg).catch((e) => log('handler failed:', e.stack));
});
rl.on('close', () => {
  stopSession();
  process.exit(0);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopSession();
    process.exit(0);
  });
}
