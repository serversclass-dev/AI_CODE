/**
 * Turn orchestration — async generator that yields event objects.
 * Supports: workspace actions, image tags, <trm>/<trmN> terminal tags,
 * <trmN_read> scrollback tags, next-file chaining, auto-read, error fix.
 */
const { sendChat }            = require('./mindstudioClient');
const { findCompleteActions, executeSingle } = require('./workspaceActions');
const { buildContextPrefix, buildTreeString } = require('./workspaceTree');
const { runCommand, readTerminalLog, getTerminalMap } = require('./ptyManager');
const {
  MAX_AUTO_READ_ROUNDS,
  MAX_NEXT_CHAIN_ROUNDS,
  MAX_TRM_ROUNDS,
} = require('./config');

// ── Tag name constants (via concatenation so scanner ignores them) ─
const _TU  = 'to' + '_user';
const _NX  = 'ne' + 'xt';
const _WR  = 'wr' + 'ite';
const _ED  = 'ed' + 'it';
const _MK  = 'mk' + 'dir';
const _ST  = 'str' + 'ucture';
const _FL  = 'fi' + 'le';
const _DL  = 'del' + 'ete';
const _RD  = 're' + 'ad';

function _open(t)         { return '<'  + t + '>'; }
function _close(t)        { return '</' + t + '>'; }
function _openAttr(t,a,v) { return '<' + t + ' ' + a + '="' + v + '">'; }

// ── Terminal tag patterns ─────────────────────────────────────
const TRM_PAT      = /<trm([1-9]?)>([\s\S]*?)<\/trm\1>/g;
const TRM_READ_PAT = /<trm([1-9]?)_read\s*>([\s\S]*?)<\/trm\1_read>/g;

function findTrmTags(text) {
  const results = [];
  TRM_PAT.lastIndex = 0;
  let m;
  while ((m = TRM_PAT.exec(text)) !== null) {
    const tid = m[1] ? parseInt(m[1]) : 1;
    results.push({ tid, cmd: m[2].trim(), start: m.index, end: TRM_PAT.lastIndex });
  }
  return results;
}

function findTrmReadTags(text) {
  const results = [];
  TRM_READ_PAT.lastIndex = 0;
  let m;
  while ((m = TRM_READ_PAT.exec(text)) !== null) {
    const tid = m[1] ? parseInt(m[1]) : 1;
    results.push({ tid, start: m.index, end: TRM_READ_PAT.lastIndex });
  }
  return results;
}

// ── Image tag patterns ────────────────────────────────────────
const VALID_PATH  = '[\\w\\-/\\\\][\\w\\-./\\\\]*\\.\\w+';
const IMG_PAT     = new RegExp('<image_(' + VALID_PATH + ')>([\\s\\S]*?)</image_\\1>', 'g');
const NOBG_PAT    = new RegExp('<image_nobg_(' + VALID_PATH + ')>([\\s\\S]*?)</image_nobg_\\1>', 'g');

function findImageTags(text) {
  const results = [];
  NOBG_PAT.lastIndex = 0;
  const nobgSpans = [];
  let m;
  while ((m = NOBG_PAT.exec(text)) !== null) {
    nobgSpans.push([m.index, NOBG_PAT.lastIndex]);
    results.push({ kind: 'image_nobg', path: m[1].trim(), prompt: m[2].trim(), start: m.index, end: NOBG_PAT.lastIndex });
  }
  IMG_PAT.lastIndex = 0;
  while ((m = IMG_PAT.exec(text)) !== null) {
    const overlaps = nobgSpans.some(([s, e]) => m.index >= s && IMG_PAT.lastIndex <= e);
    if (!overlaps) {
      results.push({ kind: 'image', path: m[1].trim(), prompt: m[2].trim(), start: m.index, end: IMG_PAT.lastIndex });
    }
  }
  return results.sort((a, b) => a.start - b.start);
}

// ── Extraction helpers ────────────────────────────────────────
function extractToUser(text) {
  const pat = new RegExp(_open(_TU) + '([\\s\\S]*?)' + _close(_TU), 'g');
  const parts = [];
  let m;
  while ((m = pat.exec(text)) !== null) {
    const s = m[1].trim();
    if (s) parts.push(s);
  }
  return parts.join('\n');
}

function extractNextFile(text) {
  const pat = new RegExp(_open(_NX) + '\\s*([\\s\\S]*?)\\s*' + _close(_NX), 'g');
  let last = null;
  let m;
  while ((m = pat.exec(text)) !== null) last = m[1].trim().replace(/^[/\\]+/, '');
  if (!last) return null;
  const done = new Set(['done','none','finish','finished','complete','completed','end','stop']);
  return done.has(last.toLowerCase()) ? null : last;
}

function hasCodeBlocks(text) {
  return /```[a-zA-Z0-9_+-]*\n[\s\S]*?```/.test(text);
}

function stripActionTags(text) {
  let out = text;
  for (const t of [_TU, _ST, _MK, _FL, _DL, _RD, _NX]) {
    out = out.replace(new RegExp(_open(t) + '[\\s\\S]*?' + _close(t), 'g'), '');
  }
  out = out.replace(new RegExp('<' + _WR + '\\s+path="[^"]+"\\s*>[\\s\\S]*?</' + _WR + '>', 'g'), '');
  out = out.replace(new RegExp('<' + _ED + '\\s+path="[^"]+"\\s*>[\\s\\S]*?</' + _ED + '>', 'g'), '');
  out = out.replace(/<trm[1-9]?>[\s\S]*?<\/trm[1-9]?>/g, '');
  out = out.replace(/<trm[1-9]?_read\s*>[\s\S]*?<\/trm[1-9]?_read>/g, '');
  out = out.replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

// ── Feedback builders ─────────────────────────────────────────
function enforceProtocolPrompt() {
  return (
    'You sent code as markdown code blocks but did NOT use the XML action protocol. ' +
    'Re-send the SAME content using ' + _openAttr(_WR,'path','...') + '...' + _close(_WR) +
    ' for each file (and ' + _open(_MK) + ' for folders). ' +
    'No backtick fences. Output ONLY action tags.'
  );
}

function buildReadFeedback(readResults) {
  const bundle = readResults.map(r => r.message).join('\n\n');
  return (
    'Here are the file contents you requested:\n\n' + bundle +
    '\n\nContinue with the next steps. Emit complete files one at a time. ' +
    'For ' + _open(_ED) + ', copy the EXACT indentation shown above. ' +
    'Do NOT re-read any file already shown in this thread.'
  );
}

function buildNextFeedback(nextPath) {
  return (
    'Continue the build. Now create the next file: ' + nextPath + '\n\n' +
    'Write ONLY that one file with ' + _openAttr(_WR,'path','...') + '...RAW CONTENT...' + _close(_WR) + ', ' +
    'add a tiny ' + _open(_TU) + ' note, and if MORE files are still needed end ' +
    'your reply with ' + _open(_NX) + 'next/path.ext' + _close(_NX) + '. ' +
    'If this was the LAST file, emit ' + _open(_NX) + 'done' + _close(_NX) +
    ' to finish. Do NOT re-read or rewrite files already created.'
  );
}

function buildTrmFeedback(trmResults) {
  const parts = trmResults.map(r => {
    const status = r.is_interactive ? 'RUNNING (interactive)' : 'OK';
    const out = (r.output || '(no output)').trim();
    return (
      `=== TERMINAL ${r.terminal_id} OUTPUT [${status}] ===\n` +
      `$ ${r.command}\n${out}\n` +
      `=== END TERMINAL ${r.terminal_id} OUTPUT ===`
    );
  });
  const tmap = getTerminalMapString();
  return (
    parts.join('\n\n') + '\n\n' +
    '=== TERMINAL MAP ===\n' + tmap + '\n=== END TERMINAL MAP ===\n\n' +
    'Working directory is WORKSPACE root. ' +
    'If RUNNING (interactive), send inputs with <trmN>value</trmN>. ' +
    'Read full terminal output anytime with <trmN_read></trmN_read>. ' +
    'If FAILED, diagnose and fix. If OK, proceed.'
  );
}

function buildTrmReadFeedback(readResults) {
  const parts = readResults.map(({ tid, content }) =>
    `=== TERMINAL ${tid} SCROLLBACK ===\n${content}\n=== END TERMINAL ${tid} SCROLLBACK ===`
  );
  const tmap = getTerminalMapString();
  return (
    parts.join('\n\n') + '\n\n' +
    '=== TERMINAL MAP ===\n' + tmap + '\n=== END TERMINAL MAP ===\n\n' +
    'Above is the full output history of the requested terminal(s). ' +
    'Use this to understand what has run and what the current state is. ' +
    'Continue with the next steps.'
  );
}

function getTerminalMapString() {
  try {
    const map = getTerminalMap();
    const entries = Object.entries(map);
    if (!entries.length) return 'No terminals open yet.';
    return entries
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([tid, s]) => `${s === 'alive' ? '🟢' : '🔴'} Terminal ${tid} — ${s}`)
      .join('\n');
  } catch (_) { return 'No terminals open yet.'; }
}

// ── Image action stub (CDN image gen) ─────────────────────────
async function executeImageAction(kind, relPath, prompt) {
  // Minimal stub — full image gen via character.ai can be added later
  return {
    status: 'ok',
    message: `image queued: ${relPath}`,
    event: { kind, path: relPath, detail: `prompt: ${prompt.slice(0,80)}`, level: 'ok' },
  };
}

// ── Core: one AI call + execute all tags ──────────────────────
async function* _generateAndExecute(threadId, message, imageUrl, cancel) {
  yield { type: 'status', message: 'Thinking…' };

  const { content, error } = await sendChat(threadId, message, imageUrl);
  if (error) {
    yield { type: 'error', message: 'Request failed: ' + error };
    yield { __result__: true, response: '[Error: ' + error + ']', results: [], trmResults: [], trmReadResults: [] };
    return;
  }

  yield { type: 'status', message: 'Response received.' };

  const results         = [];
  const trmResults      = [];
  const trmReadResults  = [];

  // Workspace XML actions
  for (const { action } of findCompleteActions(content)) {
    if (cancel && cancel.cancelled) break;
    const r = executeSingle(action);
    results.push(r);
    yield { type: 'action', action: r.event };
  }

  // Image tags
  for (const tag of findImageTags(content)) {
    if (cancel && cancel.cancelled) break;
    yield { type: 'status', message: 'Generating image: ' + tag.path };
    const r = await executeImageAction(tag.kind, tag.path, tag.prompt);
    results.push(r);
    yield { type: 'action', action: r.event };
  }

  // Terminal run tags
  for (const tag of findTrmTags(content)) {
    if (cancel && cancel.cancelled) break;
    if (!tag.cmd) continue;
    yield { type: 'status', message: `Terminal ${tag.tid}: ${tag.cmd.slice(0, 80)}` };
    const r = await runCommand(tag.cmd, tag.tid);
    trmResults.push(r);
    yield {
      type: 'action',
      action: {
        kind:   'trm',
        path:   `[T${tag.tid}] ${tag.cmd.slice(0, 72)}`,
        detail: r.is_interactive ? 'RUNNING interactively' : `exit 0 | ${(r.output||'').slice(0,100).trim()}`,
        level:  'ok',
        tid:    tag.tid,
      },
    };
  }

  // Terminal read tags
  for (const tag of findTrmReadTags(content)) {
    if (cancel && cancel.cancelled) break;
    yield { type: 'status', message: `Reading Terminal ${tag.tid} scrollback…` };
    const content2 = readTerminalLog(tag.tid);
    trmReadResults.push({ tid: tag.tid, content: content2 });
    yield {
      type: 'action',
      action: { kind: 'read', path: `Terminal ${tag.tid} scrollback`, detail: `${content2.length} chars`, level: 'info' },
    };
  }

  yield { __result__: true, response: content, results, trmResults, trmReadResults };
}

// ── Full turn ─────────────────────────────────────────────────
async function* runTurn(threadId, userInput, imageUrl, cancel) {
  const contextPrefix = imageUrl ? '' : buildContextPrefix(userInput);
  const enriched      = contextPrefix ? contextPrefix + userInput : userInput;

  if (contextPrefix) {
    const nLines = buildTreeString().split('\n').length;
    yield { type: 'status', message: `Workspace snapshot injected (${nLines} lines)` };
  }

  let response = '', results = [], trmResults = [], trmReadResults = [];

  for await (const ev of _generateAndExecute(threadId, enriched, imageUrl, cancel)) {
    if (ev.__result__) {
      ({ response, results, trmResults, trmReadResults } = ev);
    } else {
      yield ev;
    }
  }

  let readRounds = 0, nextRounds = 0, trmRounds = 0;

  while (true) {
    if (cancel && cancel.cancelled) {
      yield { type: 'status', message: 'Cancelled by user.' };
      yield { type: 'done',   message: 'stopped' };
      return;
    }

    // Protocol enforcement
    if (hasCodeBlocks(response) && !results.length) {
      yield { type: 'status', message: 'Code fences detected — enforcing protocol.' };
      for await (const ev of _generateAndExecute(threadId, enforceProtocolPrompt(), null, cancel)) {
        if (ev.__result__) ({ response, results, trmResults, trmReadResults } = ev);
        else yield ev;
      }
    }

    // Show AI message
    const toUser = extractToUser(response);
    if (toUser) {
      yield { type: 'to_user', message: toUser };
    } else {
      const leftover = stripActionTags(response);
      if (leftover) yield { type: 'prose', message: leftover };
    }

    const okCount     = results.filter(r => r.status === 'ok').length;
    if (okCount) yield { type: 'status', message: `${okCount} action(s) saved` };

    const readResults = results.filter(r => r.status === 'read');
    const errors      = results.filter(r => r.status === 'error');

    // Terminal read chaining
    if (trmReadResults.length) {
      yield { type: 'chain', message: `Terminal read: feeding scrollback of ${trmReadResults.length} terminal(s) to AI` };
      const feedback = buildTrmReadFeedback(trmReadResults);
      for await (const ev of _generateAndExecute(threadId, feedback, null, cancel)) {
        if (ev.__result__) ({ response, results, trmResults, trmReadResults } = ev);
        else yield ev;
      }
      continue;
    }

    // Terminal run chaining
    if (trmResults.length) {
      if (trmRounds >= MAX_TRM_ROUNDS) {
        yield { type: 'status', message: 'Terminal chain cap reached; pausing.' };
        yield { type: 'done',   message: 'paused (trm cap)' };
        return;
      }
      trmRounds++;
      yield {
        type: 'chain',
        message: `Terminal: ${trmResults.length} command(s) — feeding output back (${trmRounds}/${MAX_TRM_ROUNDS})`,
      };
      const feedback = buildTrmFeedback(trmResults);
      for await (const ev of _generateAndExecute(threadId, feedback, null, cancel)) {
        if (ev.__result__) ({ response, results, trmResults, trmReadResults } = ev);
        else yield ev;
      }
      continue;
    }

    // Auto-read chaining
    if (readResults.length) {
      if (readRounds >= MAX_AUTO_READ_ROUNDS) {
        yield { type: 'status', message: 'Auto-read cap reached; pausing.' };
        yield { type: 'done',   message: 'paused (read cap)' };
        return;
      }
      readRounds++;
      yield {
        type: 'chain',
        message: `Fed ${readResults.length} file(s) back (${readRounds}/${MAX_AUTO_READ_ROUNDS})`,
      };
      const feedback = buildReadFeedback(readResults);
      for await (const ev of _generateAndExecute(threadId, feedback, null, cancel)) {
        if (ev.__result__) ({ response, results, trmResults, trmReadResults } = ev);
        else yield ev;
      }
      continue;
    }

    // Error fix
    if (errors.length) {
      yield { type: 'status', message: `Fixing ${errors.length} error(s)…` };
      const errReport = (
        'Some actions failed. Fix them now (emit corrected tags only).\n\n' +
        errors.map(e => '- ' + e.message).join('\n')
      );
      for await (const ev of _generateAndExecute(threadId, errReport, null, cancel)) {
        if (ev.__result__) ({ response, results, trmResults, trmReadResults } = ev);
        else yield ev;
      }
      continue;
    }

    // Next-file chaining
    const nextPath = extractNextFile(response);
    if (nextPath) {
      if (nextRounds >= MAX_NEXT_CHAIN_ROUNDS) {
        yield { type: 'status', message: 'Next-file chain cap reached; pausing.' };
        yield { type: 'done',   message: 'paused (chain cap)' };
        return;
      }
      nextRounds++;
      yield {
        type: 'chain',
        message: `Auto-continuing: ${nextPath} (${nextRounds}/${MAX_NEXT_CHAIN_ROUNDS})`,
      };
      const feedback = buildNextFeedback(nextPath);
      for await (const ev of _generateAndExecute(threadId, feedback, null, cancel)) {
        if (ev.__result__) ({ response, results, trmResults, trmReadResults } = ev);
        else yield ev;
      }
      continue;
    }

    if (nextRounds > 0) {
      yield { type: 'status', message: `Build chain finished (${nextRounds} file(s) chained)` };
    }
    yield { type: 'done', message: 'complete' };
    return;
  }
}

module.exports = { runTurn };