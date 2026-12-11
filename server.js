/**
 * Forge Studio — Node.js Edition
 * Express + WebSocket server
 * Replaces Python Flask app entirely.
 */
const express    = require('express');
const http       = require('http');
const WebSocket  = require('ws');
const path       = require('path');
const fs         = require('fs');
const os         = require('os');
const chokidar   = require('chokidar');
const multer     = require('multer');
const { v4: uuidv4 } = require('uuid');

const { WORKSPACE, UPLOAD_DIR, SKIP_DIRS, TEXT_PREVIEW_EXT, SKILLS, SKILLS_BY_ID, PROJECT_ROOT } = require('./core/config');
const { createThread, sendPrimingMessage, sendChat, uploadImageToCdn } = require('./core/mindstudioClient');
const { buildTreeJson, buildContextPrefix, buildTreeString } = require('./core/workspaceTree');
const { safePath, SandboxError, findCompleteActions, executeSingle } = require('./core/workspaceActions');
const { runTurn } = require('./core/orchestrator');
const {
  ptyEvents, getOrCreate, getSession, listTerminals,
  killTerminal, getTerminalMap, runCommand,
} = require('./core/ptyManager');
const {
  getAllChats, getActiveChatId, newChat, switchChat, deleteChat,
  getMessages, getThreadId, saveThreadId, appendMessage,
  deleteMessage, clearActiveChatMessages, clearHistory,
} = require('./web/history');
const { STATE } = require('./web/state');

const app    = express();
const server = http.createServer(app);

// ── Multer upload ─────────────────────────────────────────────
const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 64 * 1024 * 1024 } });

app.use(express.json({ limit: '64mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ══════════════════════════════════════════════════════════════
// WebSocket server — handles BOTH PTY terminals AND tree updates
// ══════════════════════════════════════════════════════════════
const wss = new WebSocket.Server({ server });

// Set of all connected WS clients (for broadcast)
const wsClients = new Set();

function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const ws of wsClients) {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}

wss.on('connection', (ws, req) => {
  wsClients.add(ws);

  // Send initial tree
  try { ws.send(JSON.stringify({ type: 'tree_update', data: buildTreeJson() })); } catch (_) {}

  // Track which PTY tid this socket is attached to (if any)
  let attachedTid = null;

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }

    switch (msg.type) {
      case 'pty_attach': {
        // Client wants to attach/create a terminal
        const tid = parseInt(msg.tid) || 1;
        attachedTid = tid;
        const sess = getOrCreate(tid);
        // Send snapshot
        const { data, cursor } = sess.snapshot();
        ws.send(JSON.stringify({ type: 'pty_snapshot', tid, data, cursor }));
        break;
      }
      case 'pty_input': {
        const tid  = msg.tid || attachedTid || 1;
        const sess = getSession(tid);
        if (sess) sess.write(msg.data);
        break;
      }
      case 'pty_resize': {
        const tid  = msg.tid || attachedTid || 1;
        const sess = getSession(tid);
        if (sess) sess.resize(parseInt(msg.cols) || 80, parseInt(msg.rows) || 24);
        break;
      }
      case 'pty_new': {
        const tid  = msg.tid || _nextFreeTid();
        attachedTid = tid;
        const sess = getOrCreate(tid);
        ws.send(JSON.stringify({ type: 'pty_opened', tid, name: sess.name }));
        // Send snapshot
        const { data, cursor } = sess.snapshot();
        ws.send(JSON.stringify({ type: 'pty_snapshot', tid, data, cursor }));
        break;
      }
      case 'pty_close': {
        const tid = parseInt(msg.tid) || attachedTid || 1;
        killTerminal(tid);
        broadcast({ type: 'pty_closed', tid });
        break;
      }
    }
  });

  ws.on('close', () => wsClients.delete(ws));
  ws.on('error', () => wsClients.delete(ws));
});

// Forward PTY output to ALL clients (they filter by tid)
ptyEvents.on('data', ({ tid, data }) => {
  broadcast({ type: 'pty_data', tid, data });
});
ptyEvents.on('opened', ({ tid, name }) => {
  broadcast({ type: 'pty_opened', tid, name });
});
ptyEvents.on('closed', ({ tid }) => {
  broadcast({ type: 'pty_closed', tid });
});
ptyEvents.on('exit', ({ tid }) => {
  broadcast({ type: 'pty_exit', tid });
});

function _nextFreeTid() {
  const used = new Set(listTerminals().map(t => t.tid));
  for (let i = 1; i <= 9; i++) if (!used.has(i)) return i;
  return 1;
}

// ══════════════════════════════════════════════════════════════
// Chokidar file watcher → broadcast tree updates
// ══════════════════════════════════════════════════════════════
let _debounceTimer = null;
function _debouncedTreeUpdate() {
  clearTimeout(_debounceTimer);
  _debounceTimer = setTimeout(() => {
    try { broadcast({ type: 'tree_update', data: buildTreeJson() }); } catch (_) {}
  }, 250);
}

const watcher = chokidar.watch(WORKSPACE, {
  ignored:        (p) => [...SKIP_DIRS].some(d => p.includes(path.sep + d + path.sep) || p.endsWith(path.sep + d)),
  ignoreInitial:  true,
  depth:          8,
  awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
});
watcher.on('all', _debouncedTreeUpdate);

// ══════════════════════════════════════════════════════════════
// Bootstrap helpers
// ══════════════════════════════════════════════════════════════
function _primeInBackground(tid) {
  const done = STATE.startPriming();
  sendPrimingMessage(tid)
    .then(() => done())
    .catch(() => done());
}

function _ensureThread() {
  return new Promise(async (resolve) => {
    let tid = STATE.getThread();
    if (tid) return resolve({ threadId: tid, error: null });
    const { threadId, error } = await createThread();
    if (error || !threadId) return resolve({ threadId: null, error: error || 'unknown thread error' });
    STATE.setThread(threadId);
    saveThreadId(threadId);
    _primeInBackground(threadId);
    resolve({ threadId, error: null });
  });
}

// Restore thread from history on startup
(function _restoreThread() {
  const saved = getThreadId();
  if (saved) {
    STATE.setThread(saved);
    _primeInBackground(saved);
  } else {
    STATE.setPrimingDone();
  }
})();

// ══════════════════════════════════════════════════════════════
// ROUTES
// ══════════════════════════════════════════════════════════════

// ── Page ──────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Thread ────────────────────────────────────────────────────
app.get('/api/thread', (req, res) => {
  res.json({ thread_id: STATE.getThread() });
});

app.post('/api/newthread', async (req, res) => {
  const { threadId, error } = await createThread();
  if (error || !threadId) return res.status(500).json({ ok: false, error: error || 'failed' });
  STATE.setThread(threadId);
  const chatId = newChat(threadId);
  _primeInBackground(threadId);
  res.json({ ok: true, thread_id: threadId, chat_id: chatId });
});

// ── Skills ────────────────────────────────────────────────────
app.get('/api/skills', (req, res) => {
  res.json({ ok: true, skills: SKILLS.map(s => ({ id: s.id, name: s.name, description: s.description, icon: s.icon })) });
});

app.post('/api/skills/install', async (req, res) => {
  const { skill_id } = req.body || {};
  if (!skill_id) return res.status(400).json({ ok: false, error: 'skill_id required' });
  const skill = SKILLS_BY_ID[skill_id];
  if (!skill) return res.status(404).json({ ok: false, error: `Unknown skill: ${skill_id}` });
  const ready = await STATE.waitForPriming(60000);
  if (!ready) return res.status(500).json({ ok: false, error: 'Thread not ready' });
  const { threadId, error } = await _ensureThread();
  if (error) return res.status(500).json({ ok: false, error });
  const { error: chatErr } = await sendChat(threadId, skill.prompt);
  if (chatErr) return res.status(500).json({ ok: false, error: chatErr });
  res.json({ ok: true, skill_id: skill.id, skill_name: skill.name, icon: skill.icon });
});

// ── Chats ─────────────────────────────────────────────────────
app.get('/api/chats', (req, res) => {
  res.json({ ok: true, chats: getAllChats(), active_chat_id: getActiveChatId() });
});

app.post('/api/chats/new', async (req, res) => {
  const { threadId, error } = await createThread();
  if (error || !threadId) return res.status(500).json({ ok: false, error: error || 'failed' });
  STATE.setThread(threadId);
  const chatId = newChat(threadId);
  _primeInBackground(threadId);
  res.json({ ok: true, chat_id: chatId, thread_id: threadId });
});

app.post('/api/chats/switch', async (req, res) => {
  const { chat_id } = req.body || {};
  if (!chat_id) return res.status(400).json({ ok: false, error: 'chat_id required' });
  const found = switchChat(chat_id);
  if (!found) return res.status(404).json({ ok: false, error: 'Chat not found' });
  const tid = getThreadId(chat_id);
  if (tid) { STATE.setThread(tid); _primeInBackground(tid); }
  res.json({ ok: true, thread_id: tid, messages: getMessages(chat_id) });
});

app.post('/api/chats/delete', async (req, res) => {
  const { chat_id } = req.body || {};
  if (!chat_id) return res.status(400).json({ ok: false, error: 'chat_id required' });
  const wasActive = getActiveChatId() === chat_id;
  const found     = deleteChat(chat_id);
  if (!found) return res.status(404).json({ ok: false, error: 'Chat not found' });
  let newActiveId = null;
  if (wasActive) {
    newActiveId = getActiveChatId();
    if (newActiveId) {
      const newTid = getThreadId(newActiveId);
      if (newTid) { STATE.setThread(newTid); _primeInBackground(newTid); }
    } else {
      STATE.setThread(null); STATE.setPrimingDone();
    }
  }
  res.json({ ok: true, new_active_chat_id: newActiveId });
});

// ── History ───────────────────────────────────────────────────
app.get('/api/history', (req, res) => {
  res.json({ ok: true, messages: getMessages(), thread_id: getThreadId() });
});

app.post('/api/history/clear', (req, res) => {
  clearActiveChatMessages();
  res.json({ ok: true });
});

app.post('/api/history/delete', (req, res) => {
  const { id } = req.body || {};
  if (!id) return res.status(400).json({ ok: false, error: 'id required' });
  const found = deleteMessage(id);
  res.json(found ? { ok: true } : { ok: false, error: 'Message not found' });
});

// ── Workspace tree ────────────────────────────────────────────
app.get('/api/tree', (req, res) => {
  res.json(buildTreeJson());
});

// ── File CRUD ─────────────────────────────────────────────────
app.get('/api/file', (req, res) => {
  const rel = req.query.path || '';
  let full;
  try { full = safePath(rel); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return res.status(404).json({ ok: false, error: 'File not found' });
  const ext  = path.extname(full).toLowerCase();
  const size = fs.statSync(full).size;
  if (ext && !TEXT_PREVIEW_EXT.has(ext)) {
    return res.json({ ok: true, binary: true, path: rel, size, content: `(binary or unsupported file: ${ext || 'no ext'})` });
  }
  try {
    const content = fs.readFileSync(full, 'utf8');
    res.json({ ok: true, binary: false, path: rel, size, content });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/file', (req, res) => {
  const { path: rel, content = '' } = req.body || {};
  let full;
  try { full = safePath(rel); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    res.json({ ok: true, path: rel, size: Buffer.byteLength(content, 'utf8') });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Workspace CRUD ────────────────────────────────────────────
app.post('/api/workspace/newfile', (req, res) => {
  const { path: rel } = req.body || {};
  if (!rel) return res.status(400).json({ ok: false, error: 'path required' });
  let full;
  try { full = safePath(rel); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
  if (fs.existsSync(full)) return res.status(409).json({ ok: false, error: 'Already exists' });
  try { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, '', 'utf8'); res.json({ ok: true, path: rel }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/workspace/newfolder', (req, res) => {
  const { path: rel } = req.body || {};
  if (!rel) return res.status(400).json({ ok: false, error: 'path required' });
  let full;
  try { full = safePath(rel); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
  try { fs.mkdirSync(full, { recursive: true }); res.json({ ok: true, path: rel }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/workspace/delete', (req, res) => {
  const { path: rel } = req.body || {};
  if (!rel) return res.status(400).json({ ok: false, error: 'path required' });
  let full;
  try { full = safePath(rel); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
  if (!fs.existsSync(full)) return res.status(404).json({ ok: false, error: 'Not found' });
  try {
    const stat = fs.statSync(full);
    if (stat.isDirectory()) fs.rmSync(full, { recursive: true, force: true });
    else fs.unlinkSync(full);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/workspace/rename', (req, res) => {
  const { old_path, new_path } = req.body || {};
  if (!old_path || !new_path) return res.status(400).json({ ok: false, error: 'old_path and new_path required' });
  let oldFull, newFull;
  try { oldFull = safePath(old_path); newFull = safePath(new_path); }
  catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
  if (!fs.existsSync(oldFull)) return res.status(404).json({ ok: false, error: 'Source not found' });
  if (fs.existsSync(newFull)) return res.status(409).json({ ok: false, error: 'Destination already exists' });
  try { fs.mkdirSync(path.dirname(newFull), { recursive: true }); fs.renameSync(oldFull, newFull); res.json({ ok: true, old_path, new_path }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Reset workspace ───────────────────────────────────────────
app.post('/api/reset', (req, res) => {
  try {
    for (const entry of fs.readdirSync(WORKSPACE)) {
      const full = path.join(WORKSPACE, entry);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) fs.rmSync(full, { recursive: true, force: true });
      else fs.unlinkSync(full);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Open folder ───────────────────────────────────────────────
app.post('/api/open-folder', (req, res) => {
  try {
    const p = os.platform();
    if (p === 'win32') require('child_process').exec(`explorer "${WORKSPACE}"`);
    else if (p === 'darwin') require('child_process').exec(`open "${WORKSPACE}"`);
    else require('child_process').exec(`xdg-open "${WORKSPACE}"`);
    res.json({ ok: true, path: WORKSPACE });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Terminal REST (for polling fallback) ──────────────────────
app.get('/api/term/list', (req, res) => {
  res.json({ sessions: listTerminals() });
});

app.post('/api/term/new', (req, res) => {
  const tid  = _nextFreeTid();
  const sess = getOrCreate(tid);
  res.json({ tid, name: sess.name });
});

app.post('/api/term/close', (req, res) => {
  const { tid } = req.body || {};
  killTerminal(parseInt(tid) || 1);
  res.json({ ok: true });
});

app.get('/api/term/snapshot', (req, res) => {
  const tid  = parseInt(req.query.tid) || 1;
  const sess = getSession(tid);
  if (!sess) return res.json({ data: '', cursor: 0, gone: true });
  const { data, cursor } = sess.snapshot();
  res.json({ data, cursor, gone: false });
});

app.post('/api/term/input', (req, res) => {
  const { tid, data } = req.body || {};
  const sess = getSession(parseInt(tid) || 1);
  if (sess) sess.write(data || '');
  res.json({ ok: !!sess });
});

app.get('/api/term/out', (req, res) => {
  const tid    = parseInt(req.query.tid) || 1;
  const cursor = parseInt(req.query.cursor) || 0;
  const sess   = getSession(tid);
  if (!sess) return res.json({ gone: true });
  const { data, cursor: newCursor } = sess.readFrom(cursor);
  res.json({ data, cursor: newCursor, gone: false });
});

app.post('/api/term/resize', (req, res) => {
  const { tid, rows, cols } = req.body || {};
  const sess = getSession(parseInt(tid) || 1);
  if (sess) sess.resize(parseInt(cols) || 80, parseInt(rows) || 24);
  res.json({ ok: true });
});

// ── Uploads ───────────────────────────────────────────────────
app.post('/api/upload/image', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: 'no file' });
  const { publicUrl, error } = await uploadImageToCdn(req.file.path);
  try { fs.unlinkSync(req.file.path); } catch (_) {}
  if (error) return res.status(500).json({ ok: false, error });
  res.json({ ok: true, image_url: publicUrl });
});

app.post('/api/upload/code', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: 'no file' });
  try {
    const raw      = fs.readFileSync(req.file.path, 'utf8');
    const comment  = req.body.comment || '';
    const composed = `File name: ${req.file.originalname}\nFile content:\n${raw}\n\n${comment}`;
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    res.json({ ok: true, message: composed, filename: req.file.originalname });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Context preview ───────────────────────────────────────────
app.get('/api/context/preview', (req, res) => {
  const text = req.query.text || '';
  res.json({ context: buildContextPrefix(text) });
});

// ══════════════════════════════════════════════════════════════
// TURN — SSE streaming
// ══════════════════════════════════════════════════════════════
app.post('/api/turn', async (req, res) => {
  const { message = '', image_url } = req.body || {};
  const userInput = message.trim();
  if (!userInput && !image_url) return res.status(400).json({ ok: false, error: 'empty message' });
  if (!STATE.tryAcquireBusy()) return res.status(409).json({ ok: false, error: 'A turn is already running.' });

  appendMessage('user', userInput, image_url || null);

  const ready = await STATE.waitForPriming(60000);
  if (!ready) { STATE.releaseBusy(); return res.status(500).json({ ok: false, error: 'Thread initialisation timed out.' }); }

  const { threadId, error } = await _ensureThread();
  if (error || !threadId) { STATE.releaseBusy(); return res.status(500).json({ ok: false, error: error || 'no thread' }); }

  const job = STATE.newJob();

  // Run orchestrator in background, pushing events to job queue
  (async () => {
    const aiChunks = [];
    try {
      for await (const ev of runTurn(threadId, userInput, image_url || null, job.cancel)) {
        if (job.cancel.cancelled) break;
        job.push(ev);
        if (ev.type === 'to_user' || ev.type === 'prose') {
          const txt = (ev.message || '').trim();
          if (txt) aiChunks.push(txt);
        }
      }
    } catch (e) {
      job.push({ type: 'error', message: `worker crash: ${e.message}` });
      job.push({ type: 'done',  message: 'crashed' });
    } finally {
      if (aiChunks.length) appendMessage('ai', aiChunks.join('\n\n'));
      STATE.releaseBusy();
      job.finish();
    }
  })();

  res.json({ ok: true, job_id: job.id, thread_id: threadId });
});

app.get('/api/turn/stream', async (req, res) => {
  const job = STATE.getJob(req.query.job_id || '');
  if (!job) return res.status(404).json({ ok: false, error: 'unknown job' });

  res.setHeader('Content-Type',      'text/event-stream');
  res.setHeader('Cache-Control',     'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Connection',        'keep-alive');
  res.flushHeaders();

  res.write('retry: 3000\n\n');

  // Keep-alive ping every 15s
  const ping = setInterval(() => { try { res.write(': keepalive\n\n'); } catch (_) {} }, 15000);

  for await (const ev of job) {
    if (!ev) break;
    try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch (_) { break; }
  }

  clearInterval(ping);
  STATE.dropJob(job.id);
  try { res.write('event: close\ndata: {}\n\n'); res.end(); } catch (_) {}
});

app.post('/api/turn/cancel', (req, res) => {
  const job = STATE.getJob((req.body || {}).job_id || '');
  if (job) { job.cancel.cancel(); job.finish(); }
  STATE.releaseBusy();
  res.json({ ok: true });
});

// ══════════════════════════════════════════════════════════════
// START
// ══════════════════════════════════════════════════════════════
const PORT = process.env.PORT || 5005;
server.listen(PORT, '127.0.0.1', async () => {
  console.log(`\n🚀 Forge Studio running at http://127.0.0.1:${PORT}\n`);
  try {
    const open = require('open');
    await open(`http://127.0.0.1:${PORT}`);
  } catch (_) {
    console.log(`Open http://127.0.0.1:${PORT} in your browser`);
  }
});

module.exports = { app, server };