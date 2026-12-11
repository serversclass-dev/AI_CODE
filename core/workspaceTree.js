/**
 * Workspace scanning:
 *  - buildTreeString()  → plain text tree injected into AI context
 *  - buildTreeJson()    → nested JSON for the file explorer UI
 *  - buildContextPrefix() → full context block prepended to user messages
 */
const fs   = require('fs');
const path = require('path');

const {
  WORKSPACE,
  SKIP_DIRS,
  AUTO_INJECT_TREE,
  AUTO_INJECT_TREE_DEPTH,
  MAX_FILES_IN_TREE,
  OS_BANNER,
} = require('./config');

// ── String tree ───────────────────────────────────────────────

function buildTreeString(root = WORKSPACE, maxDepth = AUTO_INJECT_TREE_DEPTH, maxFiles = MAX_FILES_IN_TREE) {
  if (!fs.existsSync(root)) return '(workspace does not exist)';

  const lines = [];
  let count = 0;

  function walk(dirPath, prefix, depth) {
    if (depth > maxDepth || count >= maxFiles) return;

    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (_) {
      return;
    }

    // dirs first, then files, alphabetical
    entries = entries
      .filter(e => !SKIP_DIRS.has(e.name))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    entries.forEach((entry, i) => {
      if (count >= maxFiles) {
        lines.push(prefix + '\\-- ... (truncated)');
        return;
      }
      const last   = i === entries.length - 1;
      const branch = last ? '\\-- ' : '|-- ';

      if (entry.isDirectory()) {
        lines.push(prefix + branch + entry.name + '/');
        count++;
        walk(path.join(dirPath, entry.name), prefix + (last ? '    ' : '|   '), depth + 1);
      } else {
        let size = 0;
        try { size = fs.statSync(path.join(dirPath, entry.name)).size; } catch (_) {}
        lines.push(prefix + branch + entry.name + `  (${size}b)`);
        count++;
      }
    });
  }

  try {
    const top = fs.readdirSync(root);
    if (top.length === 0) return '(empty workspace)';
  } catch (_) {
    return '(workspace does not exist)';
  }

  lines.push('workspace/');
  walk(root, '', 1);
  return lines.join('\n');
}

// ── JSON tree ─────────────────────────────────────────────────

function buildTreeJson(root = WORKSPACE, maxDepth = 12) {
  function node(fullPath, depth) {
    const name    = path.basename(fullPath);
    const relPath = path.relative(WORKSPACE, fullPath).replace(/\\/g, '/');

    let stat;
    try { stat = fs.statSync(fullPath); } catch (_) {
      return { name, type: 'file', path: relPath, size: 0 };
    }

    if (stat.isDirectory()) {
      let children = [];
      if (depth < maxDepth) {
        try {
          let entries = fs.readdirSync(fullPath, { withFileTypes: true })
            .filter(e => !SKIP_DIRS.has(e.name))
            .sort((a, b) => {
              if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
              return a.name.localeCompare(b.name);
            });
          children = entries.map(e => node(path.join(fullPath, e.name), depth + 1));
        } catch (_) {}
      }
      return { name, type: 'dir', path: relPath, children };
    }

    return { name, type: 'file', path: relPath, size: stat.size };
  }

  if (!fs.existsSync(root)) {
    return { name: 'workspace', type: 'dir', path: '', children: [] };
  }

  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
      .filter(e => !SKIP_DIRS.has(e.name))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  } catch (_) {}

  return {
    name:     'workspace',
    type:     'dir',
    path:     '',
    children: entries.map(e => node(path.join(root, e.name), 1)),
  };
}

// ── Terminal map string ───────────────────────────────────────

function getTerminalMapString() {
  try {
    const { getTerminalMap } = require('./ptyManager');
    const map = getTerminalMap();
    const entries = Object.entries(map);
    if (entries.length === 0) return 'No terminals open yet.';
    return entries
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([tid, status]) => `${status === 'alive' ? '🟢' : '🔴'} Terminal ${tid} — ${status}`)
      .join('\n');
  } catch (_) {
    return 'No terminals open yet.';
  }
}

// ── Context prefix injected before every user message ─────────

function buildContextPrefix(userText = '') {
  if (!AUTO_INJECT_TREE) return '';

  const tree    = buildTreeString();
  const termMap = getTerminalMapString();

  const open  = t => `<${t}>`;
  const close = t => `</${t}>`;

  const noteLines = [
    'NOTE: This is ONE continuous thread. Files you already created or edited',
    'here are ALREADY in your memory - do NOT read them again (it wastes tokens).',
    `Only ${open('read')} a file you have NOT seen yet in this thread. If you need several`,
    'unseen files, request them ALL in one reply; more reads are fetched',
    'automatically with no user action needed.',
    '',
    `BIG PROJECTS: write ONE file per reply, then end with ${open('next')}path${close('next')} for`,
    'the next file. The system auto-continues the chain for you until you emit',
    `${open('next')}done${close('next')} or omit the tag.`,
  ];

  const parts = [
    '=== WORKSPACE STATE (auto-injected, do not echo back) ===',
    tree,
    '',
    '=== SYSTEM INFO ===',
    OS_BANNER,
    '=== END SYSTEM INFO ===',
    '',
    '=== TERMINAL MAP ===',
    termMap,
    'Use <trm>cmd</trm> for Terminal 1 (default).',
    'Use <trm2>cmd</trm2> for Terminal 2, <trm3>cmd</trm3> for Terminal 3, etc.',
    'Send input to a running interactive program the same way:',
    "  e.g. if calc.py is running in Terminal 1, send <trm1>10</trm1> to type '10'.",
    '=== END TERMINAL MAP ===',
    '',
    ...noteLines,
    '=== END WORKSPACE STATE ===',
    '',
    'USER REQUEST:',
  ];

  return parts.join('\n') + '\n\nDONT USE DEEP THINK BE FAST\n';
}

module.exports = {
  buildTreeString,
  buildTreeJson,
  buildContextPrefix,
  getTerminalMapString,
};