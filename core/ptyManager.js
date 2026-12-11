/**
 * PTY Manager — real terminal sessions using node-pty
 *
 * - Each terminal starts CWD = WORKSPACE
 * - Supports up to 9 named terminals (tid 1-9)
 * - Keeps full scrollback history for AI reads
 * - Emits events so WebSocket layer can push output to browser
 * - AI uses <trm>cmd</trm> tags routed through runCommand()
 */
const pty         = require('node-pty');
const os          = require('os');
const fs          = require('fs');
const path        = require('path');
const EventEmitter = require('events');

const { WORKSPACE, LOGS_DIR, IS_WINDOWS } = require('./config');

const SCROLLBACK_LIMIT = 300_000;

// ── Global event bus — WebSocket layer subscribes to this ─────
const ptyEvents = new EventEmitter();
ptyEvents.setMaxListeners(50);

// ── Terminal registry ─────────────────────────────────────────
// Map<tid: number, PtySession>
const _terminals = new Map();

class PtySession {
  constructor(tid) {
    this.tid      = tid;
    this.name     = `Terminal ${tid}`;
    this.created  = Date.now();
    this.history  = '';   // raw output scrollback (for browser)
    this.logText  = '';   // ANSI-stripped log (for AI reads)
    this._dead    = false;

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

    // Append output to scrollback and emit to WS clients
    this.ptyProc.onData(data => {
      this.history += data;
      if (this.history.length > SCROLLBACK_LIMIT) {
        this.history = this.history.slice(-SCROLLBACK_LIMIT);
      }
      // Strip ANSI for AI log
      this.logText += _stripAnsi(data);
      if (this.logText.length > SCROLLBACK_LIMIT) {
        this.logText = this.logText.slice(-SCROLLBACK_LIMIT);
      }
      // Also append to file log
      _appendLog(tid, data);
      // Broadcast to WS subscribers
      ptyEvents.emit('data', { tid, data });
    });

    this.ptyProc.onExit(() => {
      this._dead = true;
      ptyEvents.emit('exit', { tid });
    });

    // Log session start
    const banner = `=== Terminal ${tid} opened at ${new Date().toLocaleTimeString()} ===\n`;
    this.logText += banner;
    _writeLog(tid, banner);
  }

  write(text) {
    if (this._dead) return;
    try {
      this.ptyProc.write(text);
    } catch (_) {}
  }

  resize(cols, rows) {
    if (this._dead) return;
    try {
      this.ptyProc.resize(Math.max(1, cols), Math.max(1, rows));
    } catch (_) {}
  }

  snapshot() {
    return { data: this.history, cursor: this.history.length };
  }

  readFrom(cursor) {
    return { data: this.history.slice(cursor), cursor: this.history.length };
  }

  readLog() {
    return this.logText || `(Terminal ${this.tid} has no output yet)`;
  }

  alive() {
    return !this._dead;
  }

  kill() {
    if (this._dead) return;
    try { this.ptyProc.kill(); } catch (_) {}
    this._dead = true;
  }
}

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
  try {
    fs.writeFileSync(_logPath(tid), _stripAnsi(text), { encoding: 'utf8' });
  } catch (_) {}
}
function _appendLog(tid, text) {
  try {
    fs.appendFileSync(_logPath(tid), _stripAnsi(text), { encoding: 'utf8' });
  } catch (_) {}
}

// ── Public API ────────────────────────────────────────────────

/**
 * Get or create terminal session by tid (1-9).
 */
function getOrCreate(tid = 1) {
  let sess = _terminals.get(tid);
  if (sess && sess.alive()) return sess;
  // Dead or missing — create fresh
  sess = new PtySession(tid);
  _terminals.set(tid, sess);
  ptyEvents.emit('opened', { tid, name: sess.name });
  return sess;
}

/**
 * Get existing session (null if not alive).
 */
function getSession(tid = 1) {
  const sess = _terminals.get(tid);
  if (!sess || !sess.alive()) return null;
  return sess;
}

/**
 * List all alive terminal IDs.
 */
function listTerminals() {
  const result = [];
  for (const [tid, sess] of _terminals) {
    if (sess.alive()) result.push({ tid, name: sess.name, created: sess.created });
  }
  return result.sort((a, b) => a.tid - b.tid);
}

/**
 * Kill a terminal by tid.
 */
function killTerminal(tid) {
  const sess = _terminals.get(tid);
  if (sess) {
    sess.kill();
    _terminals.delete(tid);
    ptyEvents.emit('closed', { tid });
  }
}

/**
 * Kill all terminals.
 */
function killAll() {
  for (const [tid, sess] of _terminals) {
    try { sess.kill(); } catch (_) {}
  }
  _terminals.clear();
}

/**
 * Map of tid → 'alive' | 'dead'
 */
function getTerminalMap() {
  const result = {};
  for (const [tid, sess] of _terminals) {
    result[tid] = sess.alive() ? 'alive' : 'dead';
  }
  return result;
}

/**
 * Run a command in a terminal (AI <trm> tag handler).
 * Returns a result object with output for AI feedback.
 */
async function runCommand(cmd, tid = 1) {
  const sess = getOrCreate(tid);

  // Log to AI log
  sess.logText += `$ ${cmd}\n`;
  _appendLog(tid, `$ ${cmd}\n`);

  // Send command to PTY
  sess.write(cmd + (IS_WINDOWS ? '\r\n' : '\n'));

  // Wait a bit to capture output
  const isInteractive = _looksInteractive(cmd);
  const waitMs = isInteractive ? 2500 : 1200;

  await _sleep(waitMs);

  // Read recent log output
  const logSnapshot = sess.logText;
  const lines = logSnapshot.split('\n');
  // Find the command line and grab output after it
  let cmdIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes(`$ ${cmd}`)) { cmdIdx = i; break; }
  }
  let output = '';
  if (cmdIdx >= 0) {
    output = lines.slice(cmdIdx + 1).join('\n').trim();
  } else {
    // fallback: last 50 lines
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
    exit_code:      0,       // PTY doesn't give us exit code easily; assume 0
    is_interactive: isInteractive,
  };
}

/**
 * Read full AI log for a terminal (for <trmN_read> tags).
 */
function readTerminalLog(tid = 1) {
  const sess = _terminals.get(tid);
  if (sess) return sess.readLog();
  // Try file log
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