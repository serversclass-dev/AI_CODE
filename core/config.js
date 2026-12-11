/**
 * Central configuration for Forge Studio Node.js Edition
 */
const path = require('path');
const fs   = require('fs');
const os   = require('os');

// ── Paths ────────────────────────────────────────────────────
const PROJECT_ROOT = path.resolve(__dirname, '..');
const WORKSPACE    = path.join(PROJECT_ROOT, 'workspace');
const UPLOAD_DIR   = path.join(PROJECT_ROOT, 'uploads');
const LOGS_DIR     = path.join(PROJECT_ROOT, 'term_logs');

// Ensure directories exist
[WORKSPACE, UPLOAD_DIR, LOGS_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// ── MindStudio API ───────────────────────────────────────────
const CDN_UPLOAD_URL = 'https://v1.mindstudio-api.com/v1/cdn/upload';
const TOKEN_URL      = 'http://localhost:8001/token';
const APP_ID         = '75a42c47-67b3-4c9d-a23f-65998823d266';
const THREAD_URL     = `https://v1.mindstudio-api.com/v1/apps/load/${APP_ID}/threads/create`;
const CHAT_URL       = 'http://localhost:8002/chat';
const ORGANIZATION_ID = '8d3cad75-efc3-4f73-915b-41323ac749ee';

// ── Tuning knobs ─────────────────────────────────────────────
const MAX_AUTO_READ_ROUNDS  = 10;
const MAX_NEXT_CHAIN_ROUNDS = 60;
const MAX_TRM_ROUNDS        = 20;
const FUZZY_ACCEPT          = 0.90;
const FUZZY_MARGIN          = 0.05;

// ── Tree settings ─────────────────────────────────────────────
const AUTO_INJECT_TREE       = true;
const AUTO_INJECT_TREE_DEPTH = 4;
const MAX_FILES_IN_TREE      = 200;

// ── Skip dirs ────────────────────────────────────────────────
const SKIP_DIRS = new Set([
  '__pycache__', 'node_modules', '.git', '.venv', 'venv',
  'dist', 'build', '.next', '.idea', '.vscode',
]);

// ── OS detection ─────────────────────────────────────────────
function getOsDetail() {
  const p = os.platform();
  if (p === 'win32')  return `Windows ${os.release()}`;
  if (p === 'darwin') return `macOS ${os.release()}`;
  // Linux — try /etc/os-release
  try {
    const txt = fs.readFileSync('/etc/os-release', 'utf8');
    for (const line of txt.split('\n')) {
      if (line.startsWith('PRETTY_NAME=')) {
        return line.split('=')[1].replace(/"/g, '').trim();
      }
    }
  } catch (_) {}
  return `Linux ${os.release()}`;
}

const IS_WINDOWS  = os.platform() === 'win32';
const OS_DETAIL   = getOsDetail();
const OS_SHELL    = IS_WINDOWS ? 'powershell' : 'bash';
const NODE_VERSION = process.version;
const OS_ARCH     = os.arch();

const OS_BANNER = `OS: ${OS_DETAIL} | Shell: ${OS_SHELL} | Node: ${NODE_VERSION} | Arch: ${OS_ARCH}`;

// ── System prompts ────────────────────────────────────────────
function readFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch (_) {
    return '';
  }
}

const _mainPriming    = readFile(path.join(PROJECT_ROOT, 'main_sysem.txt'));
const _terminalSystem = readFile(path.join(PROJECT_ROOT, 'terminal_access_system.txt'));
const _imageGenPrompt = readFile(path.join(PROJECT_ROOT, 'image_gen_system.txt'));
const _frontDesign    = readFile(path.join(PROJECT_ROOT, 'front.txt'));

const PRIMING_MESSAGE = [
  _mainPriming,
  _terminalSystem,
  `=== CURRENT SYSTEM INFO ===\n${OS_BANNER}\n=== END SYSTEM INFO ===`,
].filter(Boolean).join('\n\n');

// ── Skills ───────────────────────────────────────────────────
const SKILLS = [
  {
    id:          'image_gen',
    name:        'Image Gen',
    description: 'Generate AI images from a text description',
    icon:        '🎨',
    prompt:      _imageGenPrompt,
  },
  {
    id:          'FRONT_DESIGN',
    name:        'FRONT DESIGN',
    description: 'Create best front UI for your app',
    icon:        '🧑‍🎨',
    prompt:      _frontDesign,
  },
];

const SKILLS_BY_ID = Object.fromEntries(SKILLS.map(s => [s.id, s]));

// ── Text preview extensions ───────────────────────────────────
const TEXT_PREVIEW_EXT = new Set([
  '.py','.js','.ts','.jsx','.tsx','.html','.htm','.css','.scss',
  '.json','.md','.txt','.php','.rb','.go','.rs','.java','.c','.cpp',
  '.h','.hpp','.sh','.bat','.yml','.yaml','.toml','.ini','.cfg',
  '.xml','.sql','.env','.gitignore','.vue','.svelte','.kt','.swift',
]);

module.exports = {
  PROJECT_ROOT,
  WORKSPACE,
  UPLOAD_DIR,
  LOGS_DIR,
  CDN_UPLOAD_URL,
  TOKEN_URL,
  THREAD_URL,
  CHAT_URL,
  ORGANIZATION_ID,
  MAX_AUTO_READ_ROUNDS,
  MAX_NEXT_CHAIN_ROUNDS,
  MAX_TRM_ROUNDS,
  FUZZY_ACCEPT,
  FUZZY_MARGIN,
  AUTO_INJECT_TREE,
  AUTO_INJECT_TREE_DEPTH,
  MAX_FILES_IN_TREE,
  SKIP_DIRS,
  IS_WINDOWS,
  OS_DETAIL,
  OS_SHELL,
  OS_BANNER,
  PRIMING_MESSAGE,
  SKILLS,
  SKILLS_BY_ID,
  TEXT_PREVIEW_EXT,
};