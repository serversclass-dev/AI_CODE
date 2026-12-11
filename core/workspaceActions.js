/**
 * Sandboxed workspace actions + fuzzy-match edit cascade.
 * Ported from Python workspace_actions.py to Node.js.
 */
const fs   = require('fs');
const path = require('path');

const { WORKSPACE, FUZZY_ACCEPT, FUZZY_MARGIN } = require('./config');

// ── Sandbox error ─────────────────────────────────────────────
class SandboxError extends Error {}

/**
 * Resolve a relative path safely inside WORKSPACE.
 * Throws SandboxError if path escapes sandbox.
 */
function safePath(relPath) {
  if (!relPath || !relPath.trim()) throw new SandboxError('Empty path');
  const rel  = relPath.trim().replace(/^[/\\]+/, '');
  if (rel.split(path.sep).includes('..') || rel.includes('..')) {
    throw new SandboxError(`Path traversal blocked: ${relPath}`);
  }
  const full = path.resolve(WORKSPACE, rel);
  if (!full.startsWith(WORKSPACE + path.sep) && full !== WORKSPACE) {
    throw new SandboxError(`Path escapes workspace: ${relPath}`);
  }
  return full;
}

// ── Text normalisation helpers ────────────────────────────────
function leadingWs(line) {
  const m = line.match(/^[ \t]*/);
  return m ? m[0] : '';
}

function detectBaseIndent(lines) {
  const indents = lines.filter(l => l.trim()).map(l => leadingWs(l).length);
  return indents.length ? Math.min(...indents) : 0;
}

function collapseWs(line) {
  return line.trim().replace(/\s+/g, ' ');
}

function canonChars(s) {
  return s
    .replace(/\u201c|\u201d/g, '"')
    .replace(/\u2018|\u2019/g, "'")
    .replace(/\u2013|\u2014/g, '-')
    .replace(/\u00a0/g, ' ');
}

function normLine(line) {
  return collapseWs(canonChars(line));
}

function expandTabs(s, w = 4) {
  return s.split('\n').map(l => l.replace(/\t/g, ' '.repeat(w))).join('\n');
}

// ── Sequence similarity (like difflib.SequenceMatcher) ────────
function similarity(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const la = a.length, lb = b.length;
  // Build LCS length table
  const dp = Array.from({ length: la + 1 }, () => new Array(lb + 1).fill(0));
  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      if (a[i - 1] === b[j - 1]) dp[i][j] = dp[i-1][j-1] + 1;
      else dp[i][j] = Math.max(dp[i-1][j], dp[i][j-1]);
    }
  }
  return (2 * dp[la][lb]) / (la + lb);
}

function windowScore(windowLines, findLines) {
  const a = windowLines.map(normLine).join('\n');
  const b = findLines.map(normLine).join('\n');
  return similarity(a, b);
}

// ── Reindent replacement block ────────────────────────────────
function reindentReplace(replaceText, targetBaseIndent) {
  const rLines = replaceText.split('\n');
  const rBase  = detectBaseIndent(rLines);
  return rLines.map(ln => {
    if (!ln.trim()) return '';
    const rel = Math.max(0, leadingWs(ln).length - rBase);
    return ' '.repeat(targetBaseIndent + rel) + ln.trimStart();
  }).join('\n');
}

function applyWindowReplace(origLines, i, n, replaceText, reindent = true) {
  const window = origLines.slice(i, i + n);
  let replLines;
  if (reindent) {
    const targetBase = detectBaseIndent(window);
    replLines = reindentReplace(replaceText, targetBase).split('\n');
  } else {
    replLines = replaceText.split('\n');
  }
  return [...origLines.slice(0, i), ...replLines, ...origLines.slice(i + n)].join('\n');
}

function findAllWindows(origLines, findLines, lineFn) {
  const n = findLines.length;
  if (n === 0 || n > origLines.length) return [];
  const target = findLines.map(lineFn);
  const hits = [];
  for (let i = 0; i <= origLines.length - n; i++) {
    const window = origLines.slice(i, i + n).map(lineFn);
    if (JSON.stringify(window) === JSON.stringify(target)) hits.push(i);
  }
  return hits;
}

function fuzzyBestWindow(origLines, findLines) {
  const n = findLines.length;
  if (n === 0 || n > origLines.length) return null;
  let best = null;
  for (let i = 0; i <= origLines.length - n; i++) {
    const score = windowScore(origLines.slice(i, i + n), findLines);
    if (!best || score > best.score) best = { i, score };
  }
  if (!best) return null;
  // Find second best
  let second = 0;
  for (let i = 0; i <= origLines.length - n; i++) {
    if (i === best.i) continue;
    const score = windowScore(origLines.slice(i, i + n), findLines);
    if (score > second) second = score;
  }
  return { i: best.i, n, score: best.score, second };
}

/**
 * Smart edit with confidence-graded cascade.
 * Returns { newText, strategy, note } or { newText: null, strategy: null, note: errorMsg }
 */
function smartEdit(original, find, replace) {
  // 1. Exact match
  const idx = original.indexOf(find);
  if (idx !== -1) {
    const count = original.split(find).length - 1;
    if (count > 1) {
      return { newText: null, strategy: null, note: `<find> matches ${count} places exactly; add more context.` };
    }
    return {
      newText:  original.slice(0, idx) + replace + original.slice(idx + find.length),
      strategy: 'exact',
      note:     '',
    };
  }

  const origLines = original.split('\n');
  const findLines = find.split('\n');
  if (!findLines.length || !find.trim()) {
    return { newText: null, strategy: null, note: 'empty find block' };
  }

  // 2. Line-mode cascade
  const lineModes = [
    ['rstrip',      l => l.trimEnd()],
    ['tabnorm',     l => expandTabs(l).trimEnd()],
    ['strip',       l => l.trim()],
    ['collapse-ws', l => collapseWs(l)],
    ['cosmetic',    l => normLine(l)],
  ];

  for (const [modeName, fn] of lineModes) {
    const hits = findAllWindows(origLines, findLines, fn);
    if (hits.length === 1) {
      const i = hits[0], n = findLines.length;
      const newText = applyWindowReplace(origLines, i, n, replace, true);
      return { newText, strategy: modeName, note: `matched via ${modeName}` };
    }
    if (hits.length > 1) {
      return { newText: null, strategy: null, note: `<find> matches ${hits.length} places via ${modeName}; add more context.` };
    }
  }

  // 3. Anchor match (first+last non-blank lines)
  const nb = findLines.map((l, i) => [i, l]).filter(([, l]) => l.trim());
  if (nb.length >= 2) {
    const firstNorm = normLine(nb[0][1]);
    const lastNorm  = normLine(nb[nb.length - 1][1]);
    const starts = origLines.map((l, i) => [i, l]).filter(([, l]) => normLine(l) === firstNorm).map(([i]) => i);
    const ends   = origLines.map((l, i) => [i, l]).filter(([, l]) => normLine(l) === lastNorm).map(([i]) => i);
    const pairs  = starts.flatMap(s => ends.filter(e => e >= s).map(e => [s, e]));
    if (starts.length === 1 && ends.length === 1 && pairs.length === 1) {
      const [s, e] = pairs[0];
      const n = e - s + 1;
      const newText = applyWindowReplace(origLines, s, n, replace, true);
      return { newText, strategy: 'anchor', note: `matched via unique first/last anchors (lines ${s}-${e})` };
    }
  }

  // 4. Fuzzy match
  const best = fuzzyBestWindow(origLines, findLines);
  if (best) {
    if (best.score >= FUZZY_ACCEPT && (best.score - best.second) >= FUZZY_MARGIN) {
      const newText = applyWindowReplace(origLines, best.i, best.n, replace, true);
      return {
        newText,
        strategy: `fuzzy(${best.score.toFixed(2)})`,
        note:     `fuzzy match at line ${best.i}, score ${best.score.toFixed(2)}`,
      };
    }
    return {
      newText:  null,
      strategy: null,
      note:     `no confident match (best similarity ${best.score.toFixed(2)}). Read the file and copy exact lines, or resend with <write>.`,
    };
  }

  return { newText: null, strategy: null, note: 'no fuzzy strategy matched' };
}

function syntaxOk(filePath, text) {
  // Basic JSON validation
  if (filePath.endsWith('.json')) {
    try { JSON.parse(text); return { ok: true, msg: '' }; }
    catch (e) { return { ok: false, msg: e.message }; }
  }
  return { ok: true, msg: '' };
}

// ── XML tag parsers ───────────────────────────────────────────
function cleanPayload(text) {
  let t = text.replace(/^\n+/, '').replace(/\n+$/, '');
  const m = t.match(/^```[a-zA-Z0-9_+-]*\n([\s\S]*)\n```$/);
  if (m) t = m[1];
  // unescape HTML entities
  return t.replace(/&/g, '&').replace(/</g, '<').replace(/>/g, '>').replace(/&quot;/g, '"').replace(/&#039;/g, "'");
}

const PATTERNS = [
  ['structure', /<structure>([\s\S]*?)<\/structure>/g],
  ['mkdir',     /<mkdir>\s*([\s\S]*?)\s*<\/mkdir>/g],
  ['file',      /<file>\s*([\s\S]*?)\s*<\/file>/g],
  ['delete',    /<delete>\s*([\s\S]*?)\s*<\/delete>/g],
  ['read',      /<read>\s*([\s\S]*?)\s*<\/read>/g],
  ['write',     /<write\s+path="([^"]+)"\s*>([\s\S]*?)<\/write>/g],
  ['edit',      /<edit\s+path="([^"]+)"\s*>([\s\S]*?)<\/edit>/g],
];

function findCompleteActions(text) {
  const items = [];

  for (const [kind, pat] of PATTERNS) {
    // Reset lastIndex for global regex
    pat.lastIndex = 0;
    let m;
    while ((m = pat.exec(text)) !== null) {
      let action = null;
      if (kind === 'structure') {
        action = { kind, content: m[1].trim() };
      } else if (['mkdir','file','delete','read'].includes(kind)) {
        action = { kind, path: m[1].trim() };
      } else if (kind === 'write') {
        action = { kind, path: m[1].trim(), content: cleanPayload(m[2]) };
      } else if (kind === 'edit') {
        const inner = m[2];
        const fMatch = /<find>([\s\S]*?)<\/find>/.exec(inner);
        const rMatch = /<replace>([\s\S]*?)<\/replace>/.exec(inner);
        if (fMatch && rMatch) {
          const unescape = s => s.replace(/&/g,'&').replace(/</g,'<').replace(/>/g,'>').replace(/&quot;/g,'"');
          action = { kind, path: m[1].trim(), find: unescape(fMatch[1]), replace: unescape(rMatch[1]) };
        }
      }
      if (action) items.push({ start: m.index, end: pat.lastIndex, action });
    }
  }

  items.sort((a, b) => a.start - b.start);
  return items;
}

/**
 * Execute a single action.
 * Returns { status: 'ok'|'error'|'read', message, event }
 */
function executeSingle(action) {
  try {
    const { kind } = action;

    if (kind === 'structure') {
      return {
        status: 'ok',
        message: 'structure-noted',
        event: { kind: 'plan', path: '', detail: action.content, level: 'info' },
      };
    }

    if (kind === 'mkdir') {
      const full = safePath(action.path);
      fs.mkdirSync(full, { recursive: true });
      return {
        status: 'ok',
        message: `mkdir ${action.path}`,
        event: { kind: 'mkdir', path: action.path, detail: '', level: 'ok' },
      };
    }

    if (kind === 'file') {
      const full = safePath(action.path);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (!fs.existsSync(full)) fs.writeFileSync(full, '', 'utf8');
      return {
        status: 'ok',
        message: `file ${action.path}`,
        event: { kind: 'file', path: action.path, detail: '', level: 'ok' },
      };
    }

    if (kind === 'write') {
      const full = safePath(action.path);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, action.content, 'utf8');
      return {
        status: 'ok',
        message: `write ${action.path}`,
        event: { kind: 'write', path: action.path, detail: `${action.content.length} chars`, level: 'ok' },
      };
    }

    if (kind === 'edit') {
      const full = safePath(action.path);
      if (!fs.existsSync(full)) throw new SandboxError(`File not found: ${action.path}`);
      const original = fs.readFileSync(full, 'utf8');
      const { newText, strategy, note } = smartEdit(original, action.find, action.replace);
      if (newText === null) {
        const firstLine = action.find.trim().split('\n')[0].slice(0, 60);
        const detail = note || '';
        const msg = `edit ${action.path}: <find> not located. Anchor: '${firstLine}'. ${detail} Fix: <read> the file and copy exact lines, or resend with <write>.`;
        return {
          status: 'error',
          message: msg,
          event: { kind: 'edit', path: action.path, detail: 'find not located', level: 'error' },
        };
      }
      const { ok: synOk, msg: synMsg } = syntaxOk(action.path, newText);
      if (!synOk) {
        return {
          status: 'error',
          message: `edit ${action.path}: content invalid after edit (${synMsg}). Re-send full file with <write>.`,
          event: { kind: 'edit', path: action.path, detail: `validation failed: ${synMsg}`, level: 'error' },
        };
      }
      fs.writeFileSync(full, newText, 'utf8');
      return {
        status: 'ok',
        message: `edit ${action.path} (${strategy})`,
        event: { kind: 'edit', path: action.path, detail: `[${strategy}] ${note}`.trim(), level: 'ok' },
      };
    }

    if (kind === 'delete') {
      const full = safePath(action.path);
      if (!fs.existsSync(full)) throw new SandboxError(`Not found: ${action.path}`);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        fs.rmSync(full, { recursive: true, force: true });
      } else {
        fs.unlinkSync(full);
      }
      return {
        status: 'ok',
        message: `delete ${action.path}`,
        event: { kind: 'delete', path: action.path, detail: '', level: 'ok' },
      };
    }

    if (kind === 'read') {
      const full = safePath(action.path);
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        throw new SandboxError(`File not found: ${action.path}`);
      }
      const content = fs.readFileSync(full, 'utf8');
      return {
        status: 'read',
        message: `=== ${action.path} ===\n${content}`,
        event: { kind: 'read', path: action.path, detail: `${content.length} chars`, level: 'info' },
      };
    }

    return {
      status: 'error',
      message: `Unknown action kind: ${kind}`,
      event: { kind: 'error', path: '', detail: `Unknown kind: ${kind}`, level: 'error' },
    };

  } catch (e) {
    return {
      status: 'error',
      message: `${action.kind}: ${e.message}`,
      event: { kind: action.kind, path: action.path || '', detail: e.message, level: 'error' },
    };
  }
}

module.exports = {
  SandboxError,
  safePath,
  smartEdit,
  findCompleteActions,
  executeSingle,
};