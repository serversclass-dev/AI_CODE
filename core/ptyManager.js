/**
 * PTY Manager — real terminal sessions using node-pty
 *
 * Cross-platform: Windows uses prebuilds, Linux/Mac rebuilds from source.
 * Falls back to a "dumb" pipe-based terminal if node-pty fails to load.
 *
 * - Each terminal starts CWD = WORKSPACE
 * - Supports up to 9 named terminals (tid 1-9)
 * - Keeps full scrollback history for AI reads
 * - Emits events so WebSocket layer can push output to browser
 * - AI uses <trm>cmd</trm> tags routed through runCommand()
 */

const os           = require('os');
const fs           = require('fs');
const path         = require('path');
const EventEmitter = require('events');
const { execSync } = require('child_process');

const { WORKSPACE, LOGS_DIR, IS_WINDOWS } = require('./config');

const SCROLLBACK_LIMIT = 300_000;

// ── Safe node-pty loader ──────────────────────────────────────
let pty = null;

function _tryLoadPty() {
  try {
    pty = require('node-pty');
    console.log('[ptyManager] node-pty loaded successfully.');
    return true;
  } catch (e) {
    console.warn('[ptyManager] node-pty failed to load:', e.message);
    return false;
  }
}

function _tryRebuildPty() {
  if (IS_WINDOWS) return false; // Windows prebuilds should always work
  const ptyPath = path.join(__dirname, '..', 'node_modules', 'node-pty');
  if (!fs.existsSync(ptyPath)) return false;

  const strategies = [
    { cmd: 'npm rebuild node-pty', cwd: path.join(__dirname, '..') },
    { cmd: 'node-gyp rebuild',     cwd: ptyPath },
    { cmd: 'npx node-gyp rebuild', cwd: ptyPath },
  ];

  for (const { cmd, cwd } of strategies) {
    try {
      console.log(`[ptyManager] Trying: ${cmd}`);
      execSync(cmd, { cwd, stdio: 'pipe' });
      console.log(`[ptyManager] Rebuild succeeded with: ${cmd}`);
      return true;
    } catch (_) {
      // try next
    }
  }
  return false;
}

// Try load → rebuild → try load again
if (!_tryLoadPty()) {
  console.log('[ptyManager] Attempting to rebuild node-pty from source...');
  if (_tryRebuildPty()) {
    // Clear require cache so the freshly built binary is picked up
    const ptyModuleKey = require.resolve('node-pty');
    delete require.cache[ptyModuleKey];
    if (!_tryLoadPty()) {
      console.error('[ptyManager] node-pty still failed after rebuild. Falling back to spawn-based terminal.');
    }
  } else {
    console.error('[ptyManager] Rebuild failed. Falling back to spawn-based terminal.');
    console.error('[ptyManager] Install build tools: sudo apt-get install -y python3 make g++');
  }
}

// ── Global event bus ──────────────────────────────────────────
const ptyEvents = new EventEmitter();
ptyEvents.setMaxListeners(50);

// ── Terminal registry ─────────────────────────────────────────
const _terminals = new Map();

// ── ANSI stripper ─────────────────────────────────────────────
const _ANSI_RE = /\x1b(?:\[[0-9;]*[mGKHFJABCDPXSTsu]|\][^\x07]*\x07|[@-Z\\-_])/g;
function _stripAnsi(text) {
  return text.replace(_ANSI_RE, '');
}

// ── Log file helpers ──────────────────────────────────────────
function _logPath(tid) {
  return path.join(LOGS_DIR, `terminal_${tid}.log`);
}
function _writeLog(tid, text) {
  try { fs.writeFileSync(_logPath(tid), _stripAnsi(text), 'utf8'); } catch (_) {}
}
function _appendLog(tid, text) {
  try { fs.appendFileSync(_logPath(tid), _stripAnsi(text), 'utf8'); } catch (_) {}
}

// ═════════════════════════════════════════════════════════════
// PTY-based session (node-pty available)
// ═════════════════════════════════════════════════════════════
class PtySession {
  constructor(tid) {
    this.tid     = tid;
    this.name    = `Terminal ${tid}`;
    this.created = Date.now();
    this.history = '';
    this.logText = '';
    this._dead   = false;
    this._type   = 'pty';

    const shell = IS_WINDOWS
      ? 'powershell.exe'
      : (process.env.SHELL || '/bin/bash');

    const args = IS_WINDOWS ? [] : ['-i'];

    this.ptyProc = pty.spawn(shell, args, {
      name:  'xterm-256color',
      cols:  120,
      rows:  40,
      cwd:   WORKSPACE,
      env:   { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });

    this.ptyProc.onData(data => {
      this.history += data;
      if (this.history.length > SCROLLBACK_LIMIT)
        this.history = this.history.slice(-SCROLLBACK_LIMIT);

      this.logText += _stripAnsi(data);
      if (this.logText.length > SCROLLBACK_LIMIT)
        this.logText = this.logText.slice(-SCROLLBACK_LIMIT);

      _appendLog(tid, data);
      ptyEvents.emit('data', { tid, data });
    });

    this.ptyProc.onExit(() => {
      this._dead = true;
      ptyEvents.emit('exit', { tid });
    });

    const banner = `=== Terminal ${tid} opened at ${new Date().toLocaleTimeString()} ===\n`;
    this.logText += banner;
    _writeLog(tid, banner);
  }

  write(text) {
    if (this._dead) return;
    try { this.ptyProc.write(text); } catch (_) {}
  }

  resize(cols, rows) {
    if (this._dead) return;
    try { this.ptyProc.resize(Math.max(1, cols), Math.max(1, rows)); } catch (_) {}
  }

  snapshot()        { return { data: this.history, cursor: this.history.length }; }
  readFrom(cursor)  { return { data: this.history.slice(cursor), cursor: this.history.length }; }
  readLog()         { return this.logText || `(Terminal ${this.tid} has no output yet)`; }
  alive()           { return !this._dead; }

  kill() {
    if (this._dead) return;
    try { this.ptyProc.kill(); } catch (_) {}
    this._dead = true;
  }
}

// ═════════════════════════════════════════════════════════════
// Fallback spawn-based session (no node-pty)
// ═════════════════════════════════════════════════════════════
const { spawn } = require('child_process');

class SpawnSession {
  constructor(tid) {
    this.tid     = tid;
    this.name    = `Terminal ${tid}`;
    this.created = Date.now();
    this.history = '';
    this.logText = '';
    this._dead   = false;
    this._type   = 'spawn';
    this._cmdQueue = [];
    this._proc   = null;

    this._startShell();

    const banner = `=== Terminal ${tid} (fallback mode) opened at ${new Date().toLocaleTimeString()} ===\n`;
    this._append(banner);
    _writeLog(tid, banner);
  }

  _startShell() {
    const shell = IS_WINDOWS ? 'powershell.exe' : (process.env.SHELL || '/bin/bash');
    const args  = IS_WINDOWS ? [] : ['-i'];

    this._proc = spawn(shell, args, {
      cwd:   WORKSPACE,
      env:   { ...process.env, TERM: 'xterm-256color' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const onData = (data) => {
      const text = data.toString();
      this._append(text);
      ptyEvents.emit('data', { tid: this.tid, data: text });
    };

    this._proc.stdout.on('data', onData);
    this._proc.stderr.on('data', onData);

    this._proc.on('exit', () => {
      this._dead = true;
      ptyEvents.emit('exit', { tid: this.tid });
    });

    this._proc.on('error', (err) => {
      const msg = `\r\n[Shell error: ${err.message}]\r\n`;
      this._append(msg);
      ptyEvents.emit('data', { tid: this.tid, data: msg });
      this._dead = true;
    });
  }

  _append(text) {
    this.history += text;
    if (this.history.length > SCROLLBACK_LIMIT)
      this.history = this.history.slice(-SCROLLBACK_LIMIT);

    this.logText += _stripAnsi(text);
    if (this.logText.length > SCROLLBACK_LIMIT)
      this.logText = this.logText.slice(-SCROLLBACK_LIMIT);

    _appendLog(this.tid, text);
  }

  write(text) {
    if (this._dead || !this._proc) return;
    try { this._proc.stdin.write(text); } catch (_) {}
  }

  resize(cols, rows) { /* no-op for spawn */ }

  snapshot()        { return { data: this.history, cursor: this.history.length }; }
  readFrom(cursor)  { return { data: this.history.slice(cursor), cursor: this.history.length }; }
  readLog()         { return this.logText || `(Terminal ${this.tid} has no output yet)`; }
  alive()           { return !this._dead; }

  kill() {
    if (this._dead) return;
    try { this._proc && this._proc.kill(); } catch (_) {}
    this._dead = true;
  }
}

// ── Session factory ───────────────────────────────────────────
function _createSession(tid) {
  if (pty) {
    try {
      return new PtySession(tid);
    } catch (e) {
      console.warn(`[ptyManager] PtySession failed for tid=${tid}: ${e.message} — using fallback.`);
    }
  }
  return new SpawnSession(tid);
}

// ── Public API ────────────────────────────────────────────────

function getOrCreate(tid = 1) {
  let sess = _terminals.get(tid);
  if (sess && sess.alive()) return sess;
  sess = _createSession(tid);
  _terminals.set(tid, sess);
  ptyEvents.emit('opened', { tid, name: sess.name });
  return sess;
}

function getSession(tid = 1) {
  const sess = _terminals.get(tid);
  if (!sess || !sess.alive()) return null;
  return sess;
}

function listTerminals() {
  const result = [];
  for (const [tid, sess] of _terminals) {
    if (sess.alive()) result.push({ tid, name: sess.name, created: sess.created });
  }
  return result.sort((a, b) => a.tid - b.tid);
}

function killTerminal(tid) {
  const sess = _terminals.get(tid);
  if (sess) {
    sess.kill();
    _terminals.delete(tid);
    ptyEvents.emit('closed', { tid });
  }
}

function killAll() {
  for (const [, sess] of _terminals) {
    try { sess.kill(); } catch (_) {}
  }
  _terminals.clear();
}

function getTerminalMap() {
  const result = {};
  for (const [tid, sess] of _terminals) {
    result[tid] = sess.alive() ? 'alive' : 'dead';
  }
  return result;
}

async function runCommand(cmd, tid = 1) {
  const sess = getOrCreate(tid);

  sess.logText += `$ ${cmd}\n`;
  _appendLog(tid, `$ ${cmd}\n`);

  sess.write(cmd + (IS_WINDOWS ? '\r\n' : '\n'));

  const isInteractive = _looksInteractive(cmd);
  const waitMs = isInteractive ? 2500 : 1200;
  await _sleep(waitMs);

  const logSnapshot = sess.logText;
  const lines = logSnapshot.split('\n');
  let cmdIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes(`$ ${cmd}`)) { cmdIdx = i; break; }
  }
  let output = '';
  if (cmdIdx >= 0) {
    output = lines.slice(cmdIdx + 1).join('\n').trim();
  } else {
    output = lines.slice(-50).join('\n').trim();
  }

  if (output.length > 8000) output = output.slice(0, 8000) + '\n[OUTPUT TRUNCATED]';
  if (!output) output = isInteractive
    ? `(Program started in Terminal ${tid} — running interactively)`
    : '(no output captured)';

  return {
    terminal_id:    tid,
    command:        cmd,
    output,
    exit_code:      0,
    is_interactive: isInteractive,
    mode:           sess._type || 'unknown',
  };
}

function readTerminalLog(tid = 1) {
  const sess = _terminals.get(tid);
  if (sess) return sess.readLog();
  const logFile = _logPath(tid);
  if (fs.existsSync(logFile)) {
    const txt = fs.readFileSync(logFile, 'utf8');
    return txt || `(Terminal ${tid} log is empty)`;
  }
  return `(Terminal ${tid} has no log yet)`;
}

// ── Helpers ───────────────────────────────────────────────────
function _sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

const _INTERACTIVE_CMDS = new Set([
  'python','python3','node','npm','npx','yarn','pnpm',
  'flask','uvicorn','gunicorn','serve','http-server',
  'php -S','rails','django','next','gatsby','vite',
]);

function _looksInteractive(cmd) {
  const lower = cmd.trim().toLowerCase();
  const first = lower.split(/\s+/)[0];
  if (_INTERACTIVE_CMDS.has(first)) return true;
  if (lower.includes(' run ') || lower.includes('start')) return true;
  if (lower.startsWith('./') || lower.startsWith('.\\')) return true;
  return false;
}

module.exports = {
  ptyEvents,
  getOrCreate,
  getSession,
  listTerminals,
  killTerminal,
  killAll,
  getTerminalMap,
  runCommand,
  readTerminalLog,
};
