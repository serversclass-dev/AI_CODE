// ============================================================
//  Forge Studio · Node Edition — app.js
//  WebSocket PTY + multi-terminal tabs + animations
// ============================================================

if (typeof marked !== 'undefined') marked.setOptions({ breaks: true, gfm: true });

/* ── DOM refs ──────────────────────────────────────────────── */
const conversationEl   = document.getElementById('conversation');
const promptEl         = document.getElementById('prompt');
const btnSend          = document.getElementById('btn-send');
const btnCancel        = document.getElementById('btn-cancel');
const typingBar        = document.getElementById('typing-bar');
const treeEl           = document.getElementById('tree');
const attachBarEl      = document.getElementById('attach-bar');
const activityLogEl    = document.getElementById('activity-log');
const threadDisplayEl  = document.getElementById('threadDisplay');
const agentDotEl       = document.getElementById('agentDot');
const agentLabelEl     = document.getElementById('agentLabel');
const activeFileEl     = document.getElementById('activeFile');
const editorStateEl    = document.getElementById('editorState');
const cursorStateEl    = document.getElementById('cursorState');
const languageStateEl  = document.getElementById('languageState');
const ctxMenuEl        = document.getElementById('ctx-menu');
const explorerEl       = document.getElementById('explorer');
const codePanelEl      = document.getElementById('code-panel');
const chatSidebarEl    = document.getElementById('chat-sidebar');
const chatListEl       = document.getElementById('chat-list');
const btnNewChat       = document.getElementById('btn-new-chat');
const btnNewChatFooter = document.getElementById('btn-new-chat-footer');
const codeTabsEl       = document.getElementById('code-tabs');
const termViewsEl      = document.getElementById('terminal-views-container');
const btnAddTerminal   = document.getElementById('btn-add-terminal');
const modalReset       = document.getElementById('modal-reset');
const modalResetCancel = document.getElementById('modal-reset-cancel');
const modalResetConfirm= document.getElementById('modal-reset-confirm');
const modalNewThread   = document.getElementById('modal-newthread');
const modalNewThreadCancel  = document.getElementById('modal-newthread-cancel');
const modalNewThreadConfirm = document.getElementById('modal-newthread-confirm');

/* ── Runtime state ─────────────────────────────────────────── */
let monacoEditor    = null;
let monacoModels    = {};
let activeFilePath  = null;
let welcomeGone     = false;
let welcomeHtml     = '';
let currentJob      = null;
let evtSource       = null;
let pendingImageUrl = null;
let pendingCodeMsg  = null;
let typingTween     = null;
let treeDebounce    = null;
let activeChatId    = null;

/* ── Skills state ──────────────────────────────────────────── */
let skillsCache        = [];
let pendingSkill       = null;
let skillPickerVisible = false;

/* ── WebSocket (tree + PTY) ────────────────────────────────── */
let ws            = null;
let wsReconnTimer = null;

/* ══════════════════════════════════════════════════════════
   MULTI-TERMINAL MANAGER
══════════════════════════════════════════════════════════ */
// Map<tid, { xterm, fitAddon, tab, view, cursor }>
const terms = new Map();
let activeTermTid = null;

function _termTheme() {
  return {
    background:    '#0d0e0a', foreground:    '#e6e6df', cursor:        '#dfb45c',
    cursorAccent:  '#000000', selectionBackground: '#574520',
    black:'#1a1b16', red:'#e06c75', green:'#81c784', yellow:'#dfb45c',
    blue:'#64b5f6', magenta:'#c678dd', cyan:'#56b6c2', white:'#d4d5cc',
    brightBlack:'#505448', brightRed:'#e57373', brightGreen:'#a5d6a7',
    brightYellow:'#f0c060', brightBlue:'#90caf9', brightMagenta:'#d48fd6',
    brightCyan:'#80cbc4', brightWhite:'#eeefe7',
  };
}

function createTerminalTab(tid, animate = false) {
  if (terms.has(tid)) return terms.get(tid);

  // ── Tab button ──
  const tab = document.createElement('button');
  tab.className = 'code-tab' + (animate ? ' term-tab-new' : '');
  tab.dataset.tid = String(tid);
  tab.innerHTML = `
    <svg class="tab-icon" viewBox="0 0 16 16" fill="none">
      <rect x="1" y="1" width="14" height="14" rx="2" stroke="currentColor" stroke-width="1.2" fill="none"/>
      <path d="M4 5l3 3-3 3M9 11h3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
    <span class="term-tid-badge">${tid}</span>
    <span style="margin-left:3px">Term ${tid}</span>
    <button class="tab-close" data-tid="${tid}" title="Close terminal">✕</button>`;

  // Insert before the Activity tab and + button
  const activityTab = codeTabsEl.querySelector('[data-view="activityView"]');
  codeTabsEl.insertBefore(tab, activityTab);

  // ── Terminal view ──
  const view = document.createElement('section');
  view.className = 'code-view terminal-view' + (animate ? ' terminal-view-born' : '');
  view.id = `termView_${tid}`;
  view.innerHTML = `
    <div class="xterm-container" id="xtermContainer_${tid}"></div>
    <div class="term-toolbar">
      <span class="term-status" id="termStatus_${tid}">● connecting…</span>
      <button class="term-btn" data-reconnect="${tid}">↺ Reconnect</button>
      <button class="term-btn" data-clear="${tid}">Clear</button>
    </div>`;
  termViewsEl.appendChild(view);

  // ── xterm instance ──
  const xterm = new Terminal({
    fontFamily:  "'IBM Plex Mono','Cascadia Code','Fira Code',monospace",
    fontSize:    13, lineHeight: 1.5,
    cursorBlink: true, cursorStyle: 'block',
    scrollback:  5000, convertEol: false,
    theme: _termTheme(),
  });
  const fitAddon = new FitAddon.FitAddon();
  xterm.loadAddon(fitAddon);
  if (typeof WebLinksAddon !== 'undefined') xterm.loadAddon(new WebLinksAddon.WebLinksAddon());

  const container = view.querySelector(`#xtermContainer_${tid}`);
  xterm.open(container);
  setTimeout(() => { try { fitAddon.fit(); } catch (_) {} }, 60);

  new ResizeObserver(() => {
    try { fitAddon.fit(); } catch (_) {}
    wsSend({ type: 'pty_resize', tid, cols: xterm.cols, rows: xterm.rows });
  }).observe(container);

  xterm.onData(data => wsSend({ type: 'pty_input', tid, data }));
  xterm.attachCustomKeyEventHandler(e => {
    const mod = e.ctrlKey || e.metaKey;
    if (e.type === 'keydown' && mod && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      navigator.clipboard.readText().then(t => { if (t) wsSend({ type: 'pty_input', tid, data: t }); }).catch(() => {
        const t = prompt('Paste text:', '');
        if (t) wsSend({ type: 'pty_input', tid, data: t });
      });
      return false;
    }
    if (e.type === 'keydown' && mod && e.key.toLowerCase() === 'c' && xterm.hasSelection()) {
      e.preventDefault();
      navigator.clipboard.writeText(xterm.getSelection()).catch(() => {});
      return false;
    }
    return true;
  });
  container.addEventListener('contextmenu', e => {
    e.preventDefault();
    navigator.clipboard.readText().then(t => { if (t) wsSend({ type: 'pty_input', tid, data: t }); }).catch(() => {});
  });
  container.addEventListener('paste', e => {
    e.preventDefault();
    const t = (e.clipboardData || window.clipboardData).getData('text');
    if (t) wsSend({ type: 'pty_input', tid, data: t });
  });

  // Reconnect / clear buttons
  view.querySelector(`[data-reconnect="${tid}"]`).addEventListener('click', () => {
    wsSend({ type: 'pty_new', tid });
  });
  view.querySelector(`[data-clear="${tid}"]`).addEventListener('click', () => xterm.clear());

  // Tab close button
  tab.querySelector('.tab-close').addEventListener('click', e => {
    e.stopPropagation();
    closeTerminal(tid);
  });

  // Tab click
  tab.addEventListener('click', e => {
    if (e.target.classList.contains('tab-close')) return;
    switchToTermTab(tid);
  });

  const entry = { xterm, fitAddon, tab, view, cursor: 0 };
  terms.set(tid, entry);

  if (animate && window.gsap) {
    gsap.from(tab, { opacity: 0, scaleX: 0.7, duration: 0.28, ease: 'back.out(1.7)' });
  }

  return entry;
}

function switchToTermTab(tid) {
  // Deactivate all tabs/views
  document.querySelectorAll('.code-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.code-view').forEach(v => v.classList.remove('active'));

  const entry = terms.get(tid);
  if (!entry) return;
  entry.tab.classList.add('active');
  entry.view.classList.add('active');
  activeTermTid = tid;

  setTimeout(() => {
    try { entry.fitAddon.fit(); } catch (_) {}
    entry.xterm.focus();
  }, 50);
}

function closeTerminal(tid) {
  const entry = terms.get(tid);
  if (!entry) return;
  wsSend({ type: 'pty_close', tid });
  entry.xterm.dispose();
  entry.tab.remove();
  entry.view.remove();
  terms.delete(tid);
  if (activeTermTid === tid) {
    // Switch to editor
    document.querySelector('.code-tab[data-view="editorView"]')?.click();
    activeTermTid = null;
  }
}

function getOrOpenTermTab(tid, animate = false) {
  if (!terms.has(tid)) {
    createTerminalTab(tid, animate);
    // Request attach
    wsSend({ type: 'pty_attach', tid });
  }
  return terms.get(tid);
}

function flashTermTab(tid) {
  const entry = terms.get(tid);
  if (!entry) return;
  entry.tab.classList.add('term-tab-ai-active');
  setTimeout(() => entry.tab.classList.remove('term-tab-ai-active'), 3100);
}

function setTermStatus(tid, text, cls = '') {
  const el = document.getElementById(`termStatus_${tid}`);
  if (!el) return;
  el.textContent = (cls === 'connected' ? '● ' : '○ ') + text;
  el.className = 'term-status ' + cls;
}

/* ── Open terminal and switch to it ────────────────────────── */
function openAndFocusTerminal(tid = 1, animate = true) {
  getOrOpenTermTab(tid, animate);
  switchToTermTab(tid);
}

/* ══════════════════════════════════════════════════════════
   WEBSOCKET — tree updates + PTY bridge
══════════════════════════════════════════════════════════ */
function initWs() {
  if (ws && ws.readyState <= 1) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.onopen = () => {
    clearTimeout(wsReconnTimer);
    console.log('🔌 WS connected');
  };

  ws.onclose = () => {
    console.log('🔌 WS disconnected — reconnecting in 2s');
    wsReconnTimer = setTimeout(initWs, 2000);
  };

  ws.onerror = () => {};

  ws.onmessage = e => {
    let msg;
    try { msg = JSON.parse(e.data); } catch (_) { return; }

    switch (msg.type) {
      case 'tree_update':
        if (treeEl) { treeEl.innerHTML = ''; renderTree(msg.data, treeEl, true); }
        break;

      case 'pty_snapshot': {
        const entry = terms.get(msg.tid);
        if (entry) {
          entry.xterm.clear();
          if (msg.data) entry.xterm.write(msg.data);
          entry.cursor = msg.cursor || 0;
          setTermStatus(msg.tid, `Terminal ${msg.tid}`, 'connected');
        }
        break;
      }

      case 'pty_data': {
        const entry = terms.get(msg.tid);
        if (entry) {
          entry.xterm.write(msg.data);
          entry.cursor += msg.data.length;
        }
        break;
      }

      case 'pty_opened': {
        // Server opened a new terminal (possibly AI-triggered)
        const isNew   = !terms.has(msg.tid);
        const animate = isNew;
        getOrOpenTermTab(msg.tid, animate);
        setTermStatus(msg.tid, `Terminal ${msg.tid}`, 'connected');
        if (isNew) {
          showToast(`🖥️ Terminal ${msg.tid} opened`, 'info', 2500);
        }
        break;
      }

      case 'pty_closed': {
        const entry = terms.get(msg.tid);
        if (entry) setTermStatus(msg.tid, 'closed', 'disconnected');
        break;
      }

      case 'pty_exit': {
        const entry = terms.get(msg.tid);
        if (entry) {
          entry.xterm.writeln('\r\n\x1b[90m[shell exited]\x1b[0m');
          setTermStatus(msg.tid, 'exited', 'disconnected');
        }
        break;
      }
    }
  };
}

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

/* ══════════════════════════════════════════════════════════
   BOOT
══════════════════════════════════════════════════════════ */
document.addEventListener('DOMContentLoaded', () => {
  welcomeHtml = document.getElementById('welcome')?.outerHTML || '';
  initMonaco();
  initTheme();
  initCodeTabs();
  initComposer();
  initTopbarButtons();
  initModalButtons();
  initPanelResize();
  initWs();
  refreshThread();
  refreshTree();
  loadChatList();
  loadSkills();
  loadAndRestoreHistory();

  if (btnNewChat)       btnNewChat.addEventListener('click', startNewChatSession);
  if (btnNewChatFooter) btnNewChatFooter.addEventListener('click', startNewChatSession);
  if (btnAddTerminal)   btnAddTerminal.addEventListener('click', () => {
    const tid = _nextFreeTid();
    wsSend({ type: 'pty_new', tid });
    getOrOpenTermTab(tid, true);
    switchToTermTab(tid);
  });

  conversationEl.addEventListener('click', e => {
    const btn = e.target.closest('.suggestion');
    if (btn) { promptEl.value = btn.dataset.prompt || ''; promptEl.dispatchEvent(new Event('input')); promptEl.focus(); }
  });
  document.addEventListener('click', e => {
    const picker = document.getElementById('skill-picker');
    if (picker && !picker.contains(e.target) && e.target !== promptEl) hideSkillPicker();
  });

  // Boot animations
  if (window.gsap) {
    gsap.from('.topbar',       { y: -20, opacity: 0, duration: .5, ease: 'power3.out' });
    gsap.from('.chat-sidebar', { x: -24, opacity: 0, duration: .45, ease: 'power3.out', delay: .05 });
    gsap.from('.explorer',     { x: -24, opacity: 0, duration: .45, ease: 'power3.out', delay: .08 });
    gsap.from('.code-panel',   { x:  24, opacity: 0, duration: .45, ease: 'power3.out', delay: .11 });
    gsap.from('.welcome',      { y:  18, opacity: 0, duration: .55, ease: 'power3.out', delay: .20 });
  }
});

function _nextFreeTid() {
  for (let i = 1; i <= 9; i++) if (!terms.has(i)) return i;
  return 1;
}

/* ══════════════════════════════════════════════════════════
   HISTORY RESTORE
══════════════════════════════════════════════════════════ */
async function loadAndRestoreHistory() {
  try {
    const res  = await fetch('/api/history');
    const data = await res.json();
    if (!data.ok || !data.messages || !data.messages.length) return;
    hideWelcome();
    const banner = document.createElement('div');
    banner.className = 'history-banner';
    banner.innerHTML = `<span>📜 History restored · ${data.messages.length} messages</span><button class="history-banner-clear" id="btn-history-clear">Clear</button>`;
    conversationEl.appendChild(banner);
    banner.querySelector('#btn-history-clear').addEventListener('click', async () => {
      if (!confirm('Clear this chat\'s messages?')) return;
      await fetch('/api/history/clear', { method: 'POST' });
      banner.remove();
      conversationEl.querySelectorAll('.message').forEach(m => m.remove());
      welcomeGone = false;
      conversationEl.insertAdjacentHTML('afterbegin', welcomeHtml);
      if (window.gsap) gsap.from('#welcome', { opacity: 0, y: 12, duration: .3 });
      loadChatList();
    });
    data.messages.forEach(msg => {
      if      (msg.role === 'user') _renderUserMessage(msg.text, msg.image_url || null, msg.time, false);
      else if (msg.role === 'ai')   _renderAIMessage(msg.text, msg.time, false);
      else if (msg.role === 'sys')  _renderSysMessage(msg.text, msg.time, false);
    });
    conversationEl.scrollTop = conversationEl.scrollHeight;
  } catch (e) { console.warn('History restore failed:', e); }
}

/* ══════════════════════════════════════════════════════════
   CODE TABS
══════════════════════════════════════════════════════════ */
function initCodeTabs() {
  document.querySelectorAll('.code-tab[data-view]').forEach(tab => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.view;
      document.querySelectorAll('.code-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      document.querySelectorAll('.code-view').forEach(v => {
        v.classList.remove('active');
        if (v.id === target) v.classList.add('active');
      });
      if (target === 'editorView' && monacoEditor) monacoEditor.layout();
    });
  });
}

/* ══════════════════════════════════════════════════════════
   MONACO EDITOR
══════════════════════════════════════════════════════════ */
const EXT_LANG = { js:'javascript',ts:'typescript',jsx:'javascript',tsx:'typescript',py:'python',rb:'ruby',go:'go',rs:'rust',java:'java',html:'html',htm:'html',css:'css',scss:'scss',less:'less',json:'json',yaml:'yaml',yml:'yaml',toml:'ini',md:'markdown',sh:'shell',bash:'shell',bat:'bat',sql:'sql',c:'c',cpp:'cpp',h:'c',hpp:'cpp',php:'php',swift:'swift',kt:'kotlin',vue:'html',svelte:'html',xml:'xml',txt:'plaintext',env:'plaintext' };
const EXT_COLOR = { js:'#f7df1e',ts:'#3178c6',jsx:'#61dafb',tsx:'#3178c6',py:'#3572a5',rb:'#cc342d',go:'#00add8',rs:'#dea584',java:'#b07219',c:'#555',cpp:'#f34b7d',h:'#555',hpp:'#f34b7d',html:'#e44b23',htm:'#e44b23',css:'#563d7c',scss:'#c6538c',json:'#cbcb41',yaml:'#cb171e',yml:'#cb171e',toml:'#9c4221',md:'#083fa1',sh:'#4eaa25',bash:'#4eaa25',bat:'#c1f12e',sql:'#dad8d8',php:'#4f5d95',swift:'#f05138',kt:'#a97bff',vue:'#41b883',svelte:'#ff3e00',xml:'#0060ac',txt:'#aaa' };
function extLang(f) { const e = (f.split('.').pop() || '').toLowerCase(); return EXT_LANG[e] || 'plaintext'; }
function langLabel(f) { const m = extLang(f); return { javascript:'JavaScript',typescript:'TypeScript',python:'Python',html:'HTML',css:'CSS',json:'JSON',markdown:'Markdown',shell:'Shell',sql:'SQL',plaintext:'Text',go:'Go',rust:'Rust',ruby:'Ruby',java:'Java',c:'C',cpp:'C++',php:'PHP' }[m] || m; }
function fileIconSvg(name) { const ext = (name.split('.').pop() || '').toLowerCase(); const color = EXT_COLOR[ext] || '#888'; return `<svg viewBox="0 0 12 14" fill="none"><path d="M1 1h7l2 2v10a1 1 0 0 1-1 1H1a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z" fill="${color}" fill-opacity="0.85"/><path d="M8 1v2h2" fill="white" fill-opacity="0.35"/></svg>`; }
function dirIconSvg(open) { return `<svg viewBox="0 0 14 12" fill="none"><path d="M1 3a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1V11a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3z" fill="#dfb45c" fill-opacity="${open ? '0.9' : '0.55'}"/></svg>`; }
function currentMonacoTheme() { return document.body.classList.contains('dark') ? 'forge-dark' : 'forge-light'; }

function initMonaco() {
  require.config({ paths: { vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.55.1/min/vs' } });
  require(['vs/editor/editor.main'], () => {
    monaco.editor.defineTheme('forge-dark', { base: 'vs-dark', inherit: true, rules: [{ token: 'comment', foreground: '7F8D7E', fontStyle: 'italic' }, { token: 'keyword', foreground: 'DFB45C' }, { token: 'string', foreground: 'A4CB91' }, { token: 'number', foreground: 'D89B70' }], colors: { 'editor.background': '#20211D', 'editor.foreground': '#EEEFE7', 'editorLineNumber.foreground': '#64685E', 'editorLineNumber.activeForeground': '#B9BDAE', 'editor.lineHighlightBackground': '#292A24', 'editor.selectionBackground': '#574520', 'editorCursor.foreground': '#DFB45C' } });
    monaco.editor.defineTheme('forge-light', { base: 'vs', inherit: true, rules: [{ token: 'comment', foreground: '899084', fontStyle: 'italic' }, { token: 'keyword', foreground: '95651D' }, { token: 'string', foreground: '4F7D56' }, { token: 'number', foreground: 'A0623D' }], colors: { 'editor.background': '#FFFFFF', 'editor.foreground': '#30322E', 'editorLineNumber.foreground': '#B4B7AC', 'editorLineNumber.activeForeground': '#73766D', 'editor.lineHighlightBackground': '#F7F6F2', 'editor.selectionBackground': '#EADAB5', 'editorCursor.foreground': '#AE751F' } });
    monacoEditor = monaco.editor.create(document.getElementById('monaco'), {
      theme: currentMonacoTheme(), automaticLayout: true,
      fontFamily: "'IBM Plex Mono',monospace", fontSize: 13, lineHeight: 21,
      minimap: { enabled: true }, wordWrap: 'on', smoothScrolling: true,
      cursorBlinking: 'smooth', cursorSmoothCaretAnimation: 'on', folding: true,
      bracketPairColorization: { enabled: true }, padding: { top: 14, bottom: 14 },
      scrollbar: { verticalScrollbarSize: 5, horizontalScrollbarSize: 5 },
    });
    monacoEditor.onDidChangeCursorPosition(e => { cursorStateEl.textContent = `Ln ${e.position.lineNumber}, Col ${e.position.column}`; });
    monacoEditor.onDidChangeModelContent(() => { editorStateEl.textContent = '● unsaved'; });
    monacoEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, saveActiveFile);
  });
}

async function openFileInEditor(path) {
  if (!monacoEditor) return;
  document.querySelectorAll('.tree-file-row').forEach(r => r.classList.toggle('active', r.dataset.path === path));
  activeFilePath = path;
  activeFileEl.textContent = path.split('/').pop();
  languageStateEl.textContent = langLabel(path);
  editorStateEl.textContent = 'Loading…';
  if (monacoModels[path]) { monacoEditor.setModel(monacoModels[path]); editorStateEl.textContent = 'Ready'; return; }
  try {
    const res  = await fetch('/api/file?path=' + encodeURIComponent(path));
    const data = await res.json();
    if (!data.ok) { editorStateEl.textContent = 'Error'; return; }
    const lang  = extLang(path.split('/').pop());
    const model = monaco.editor.createModel(data.binary ? data.content : (data.content || ''), lang, monaco.Uri.parse('file:///workspace/' + path));
    monacoModels[path] = model;
    monacoEditor.setModel(model);
    editorStateEl.textContent = 'Ready';
  } catch (e) { editorStateEl.textContent = 'Error: ' + e.message; }
}

async function saveActiveFile() {
  if (!monacoEditor || !activeFilePath) return;
  const content = monacoEditor.getValue();
  editorStateEl.textContent = 'Saving…';
  try {
    const res  = await fetch('/api/file', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: activeFilePath, content }) });
    const data = await res.json();
    editorStateEl.textContent = data.ok ? '✓ Saved' : '⚠ ' + data.error;
    addLogRow('write', activeFilePath, data.ok ? 'saved' : 'failed');
  } catch (e) { editorStateEl.textContent = '⚠ ' + e.message; }
}

document.getElementById('btn-save').addEventListener('click', saveActiveFile);
document.getElementById('btn-format').addEventListener('click', () => { if (!monacoEditor) return; monacoEditor.getAction('editor.action.formatDocument')?.run(); editorStateEl.textContent = 'Formatted'; });

function initTheme() {
  const btn = document.getElementById('btn-theme'); if (!btn) return;
  btn.addEventListener('click', () => {
    const dark = document.body.classList.toggle('dark');
    btn.textContent = dark ? '☾' : '☼';
    if (window.monaco && monacoEditor) monaco.editor.setTheme(currentMonacoTheme());
    // Update all xterm themes
    terms.forEach(({ xterm }) => xterm.options.theme = _termTheme());
  });
}

/* ══════════════════════════════════════════════════════════
   TOAST
══════════════════════════════════════════════════════════ */
function showToast(message, type = 'success', duration = 3500) {
  let c = document.getElementById('toast-container');
  if (!c) { c = document.createElement('div'); c.id = 'toast-container'; document.body.appendChild(c); }
  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  t.innerHTML = `<span class="toast-msg">${escHtml(message)}</span><button class="toast-close">✕</button>`;
  c.appendChild(t);
  if (window.gsap) gsap.fromTo(t, { opacity: 0, y: 20, scale: .92 }, { opacity: 1, y: 0, scale: 1, duration: .28, ease: 'power3.out' });
  const dismiss = () => { if (!t.parentNode) return; if (window.gsap) gsap.to(t, { opacity: 0, y: 12, scale: .94, duration: .18, ease: 'power2.in', onComplete: () => t.remove() }); else t.remove(); };
  t.querySelector('.toast-close').addEventListener('click', dismiss);
  setTimeout(dismiss, duration);
}

/* ══════════════════════════════════════════════════════════
   CHAT SIDEBAR
══════════════════════════════════════════════════════════ */
async function loadChatList() {
  try {
    const res  = await fetch('/api/chats');
    const data = await res.json();
    if (!data.ok) return;
    activeChatId = data.active_chat_id;
    renderChatList(data.chats);
  } catch (e) { console.warn('loadChatList failed:', e); }
}

function renderChatList(chats) {
  if (!chatListEl) return;
  chatListEl.innerHTML = '';
  if (!chats || !chats.length) {
    chatListEl.innerHTML = `<div class="chat-list-empty"><svg viewBox="0 0 24 24" fill="none"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>No chats yet.<br/>Press + to start one.</div>`;
    return;
  }
  chats.forEach(chat => {
    const isActive = chat.id === activeChatId;
    const item     = document.createElement('div');
    item.className = 'chat-list-item' + (isActive ? ' active' : '');
    item.dataset.chatId = chat.id;
    const msgWord = chat.message_count === 1 ? 'msg' : 'msgs';
    item.innerHTML = `
      <div class="chat-list-icon"><svg viewBox="0 0 16 16" fill="none"><path d="M14 2H2a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h3l3 3 3-3h3a1 1 0 0 0 1-1V3a1 1 0 0 0-1-1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg></div>
      <div class="chat-list-info">
        <div class="chat-list-title">${escHtml(chat.title || 'New chat')}</div>
        <div class="chat-list-meta"><span>${escHtml(chat.created || '')}</span><span class="chat-list-meta-dot"></span><span>${chat.message_count} ${msgWord}</span></div>
      </div>
      <button class="chat-list-delete" title="Delete chat"><svg viewBox="0 0 16 16" fill="none" width="12" height="12"><path d="M5.5 2.5h5M2 4.5h12M4.5 4.5l.7 9h5.6l.7-9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;
    item.querySelector('.chat-list-delete').addEventListener('click', async e => { e.stopPropagation(); if (!confirm('Delete this chat?')) return; await deleteChatSession(chat.id, item); });
    item.addEventListener('click', () => openChatSession(chat.id));
    chatListEl.appendChild(item);
    if (window.gsap) gsap.from(item, { x: -10, opacity: 0, duration: .16, ease: 'power2.out' });
  });
}

async function openChatSession(chatId) {
  if (chatId === activeChatId) return;
  try {
    const res  = await fetch('/api/chats/switch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId }) });
    const data = await res.json();
    if (!data.ok) return;
    activeChatId = chatId;
    document.querySelectorAll('.chat-list-item').forEach(el => el.classList.toggle('active', el.dataset.chatId === chatId));
    if (data.thread_id) { threadDisplayEl.textContent = data.thread_id.slice(0, 12) + '…'; setAgentState('live', 'idle'); }
    clearConversation(false); hideWelcome();
    const msgs = data.messages || [];
    if (!msgs.length) { conversationEl.insertAdjacentHTML('afterbegin', welcomeHtml); welcomeGone = false; }
    else { msgs.forEach(msg => { if (msg.role === 'user') _renderUserMessage(msg.text, msg.image_url || null, msg.time, false); else if (msg.role === 'ai') _renderAIMessage(msg.text, msg.time, false); else if (msg.role === 'sys') _renderSysMessage(msg.text, msg.time, false); }); conversationEl.scrollTop = conversationEl.scrollHeight; }
  } catch (e) { console.warn('openChatSession error:', e); }
}

async function deleteChatSession(chatId, itemEl) {
  try {
    const res  = await fetch('/api/chats/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId }) });
    const data = await res.json();
    if (!data.ok) return;
    const remove = () => { itemEl.remove(); if (chatId === activeChatId && data.new_active_chat_id) { activeChatId = null; openChatSession(data.new_active_chat_id); } else if (chatId === activeChatId) { clearConversation(true); activeChatId = null; } };
    if (window.gsap) gsap.to(itemEl, { opacity: 0, x: -18, height: 0, paddingTop: 0, paddingBottom: 0, marginBottom: 0, duration: .2, ease: 'power2.in', onComplete: remove });
    else remove();
  } catch (e) { console.warn('deleteChatSession error:', e); }
}

async function startNewChatSession() {
  try {
    const res  = await fetch('/api/chats/new', { method: 'POST' });
    const data = await res.json();
    if (!data.ok) { addSysMessage('⚠ ' + data.error); return; }
    activeChatId = data.chat_id;
    threadDisplayEl.textContent = data.thread_id.slice(0, 12) + '…';
    setAgentState('live', 'idle');
    clearConversation(true);
    await loadChatList();
    addSysMessage('✓ New chat started — AI is initialising…');
  } catch (e) { addSysMessage('⚠ ' + e.message); }
}

/* ══════════════════════════════════════════════════════════
   TOPBAR + MODALS
══════════════════════════════════════════════════════════ */
function showModal(m) { m.classList.remove('hidden'); if (window.gsap) gsap.fromTo(m.querySelector('.modal-card'), { scale: .92, opacity: 0, y: 16 }, { scale: 1, opacity: 1, y: 0, duration: .22, ease: 'power3.out' }); }
function hideModal(m) { if (window.gsap) gsap.to(m.querySelector('.modal-card'), { scale: .94, opacity: 0, y: 10, duration: .15, ease: 'power2.in', onComplete: () => m.classList.add('hidden') }); else m.classList.add('hidden'); }

[modalReset, modalNewThread].forEach(m => { if (m) m.addEventListener('click', e => { if (e.target === m) hideModal(m); }); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (modalReset && !modalReset.classList.contains('hidden')) hideModal(modalReset);
    if (modalNewThread && !modalNewThread.classList.contains('hidden')) hideModal(modalNewThread);
    hideCtxMenu();
    hideSkillPicker();
    const lb = document.getElementById('img-lightbox'); if (lb) lb.remove();
  }
});

function initTopbarButtons() {
  const btnNewThread = document.getElementById('btn-newthread');
  const btnOpen      = document.getElementById('btn-open');
  const btnReset     = document.getElementById('btn-reset');
  const btnRefresh   = document.getElementById('btn-refresh');
  const btnClear     = document.getElementById('btn-clear');
  const btnNewFile   = document.getElementById('btn-newfile');
  const btnNewFolder = document.getElementById('btn-newfolder');
  if (btnNewThread) btnNewThread.addEventListener('click', startNewChatSession);
  if (btnOpen) btnOpen.addEventListener('click', async () => { try { await fetch('/api/open-folder', { method: 'POST' }); } catch (_) {} });
  if (btnReset) btnReset.addEventListener('click', () => showModal(modalReset));
  if (btnRefresh) btnRefresh.addEventListener('click', () => { if (window.gsap) gsap.to('#btn-refresh', { rotation: '+=360', duration: .5, ease: 'power2.inOut' }); refreshTree(); });
  if (btnClear) btnClear.addEventListener('click', async () => { if (!confirm('Clear messages in this chat?')) return; await fetch('/api/history/clear', { method: 'POST' }); clearConversation(true); loadChatList(); });
  if (btnNewFile) btnNewFile.addEventListener('click', () => promptNewFile(''));
  if (btnNewFolder) btnNewFolder.addEventListener('click', () => promptNewFolder(''));
}

function initModalButtons() {
  if (modalResetCancel) modalResetCancel.addEventListener('click', () => hideModal(modalReset));
  if (modalResetConfirm) modalResetConfirm.addEventListener('click', async () => {
    hideModal(modalReset);
    try {
      const res  = await fetch('/api/reset', { method: 'POST' });
      const data = await res.json();
      addSysMessage(data.ok ? '🗑 Workspace cleared.' : '⚠ ' + data.error);
      monacoModels = {}; activeFilePath = null; activeFileEl.textContent = '— no file —'; languageStateEl.textContent = '—';
      if (monacoEditor) monacoEditor.setModel(null);
      refreshTree();
    } catch (e) { addSysMessage('⚠ ' + e.message); }
  });
  if (modalNewThreadCancel) modalNewThreadCancel.addEventListener('click', () => hideModal(modalNewThread));
  if (modalNewThreadConfirm) modalNewThreadConfirm.addEventListener('click', async () => { hideModal(modalNewThread); await startNewChatSession(); });
}

function clearConversation(showWelcome) {
  conversationEl.querySelectorAll('.message,.history-banner').forEach(m => m.remove());
  const existing = document.getElementById('welcome'); if (existing) existing.remove();
  welcomeGone = false;
  if (showWelcome && welcomeHtml) { conversationEl.insertAdjacentHTML('afterbegin', welcomeHtml); if (window.gsap) gsap.from('#welcome', { opacity: 0, y: 12, duration: .3 }); }
}

async function refreshThread() {
  try { const res = await fetch('/api/thread'); const data = await res.json(); if (data.thread_id) { threadDisplayEl.textContent = data.thread_id.slice(0, 12) + '…'; setAgentState('live', 'idle'); } else { threadDisplayEl.textContent = 'none'; setAgentState('', 'offline'); } } catch (_) {}
}
function setAgentState(dotClass, label) { agentDotEl.className = 'agent-dot ' + dotClass; agentLabelEl.textContent = label; }

/* ── File tree ──────────────────────────────────────────────── */
function debounceTree() { clearTimeout(treeDebounce); treeDebounce = setTimeout(refreshTree, 150); }
async function refreshTree() {
  try { const res = await fetch('/api/tree'); const data = await res.json(); treeEl.innerHTML = ''; renderTree(data, treeEl, true); }
  catch (e) { treeEl.innerHTML = `<div style="padding:10px 14px;color:var(--red)">Tree error: ${escHtml(e.message)}</div>`; }
}

const CTX_ICONS = {
  file:   `<svg class="ctx-icon" viewBox="0 0 16 16" fill="none"><path d="M9 1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5L9 1z" stroke="currentColor" stroke-width="1.2"/><path d="M9 1v4h4" stroke="currentColor" stroke-width="1.2"/></svg>`,
  folder: `<svg class="ctx-icon" viewBox="0 0 16 16" fill="none"><path d="M1 4a1 1 0 0 1 1-1h4l1.5 2H14a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4z" stroke="currentColor" stroke-width="1.2"/></svg>`,
  rename: `<svg class="ctx-icon" viewBox="0 0 16 16" fill="none"><path d="M3 10.5l7.5-7.5 2.5 2.5-7.5 7.5H3v-2.5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`,
  trash:  `<svg class="ctx-icon" viewBox="0 0 16 16" fill="none"><path d="M5.5 2.5h5M2 4.5h12M4.5 4.5l.7 9h5.6l.7-9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};

function renderTree(node, container, isRoot) {
  if (node.type === 'dir') {
    const wrap = document.createElement('div'); wrap.className = 'tree-node';
    const row  = document.createElement('div'); row.className = 'tree-dir-row';
    const caret = document.createElement('span'); caret.className = 'tree-caret open'; caret.textContent = '›'; row.appendChild(caret);
    const icon  = document.createElement('span'); icon.className = 'tree-dir-icon'; icon.innerHTML = dirIconSvg(true); row.appendChild(icon);
    const label = document.createElement('span'); label.textContent = isRoot ? 'workspace' : (node.name || ''); row.appendChild(label);
    wrap.appendChild(row);
    const kids = document.createElement('div'); kids.className = 'tree-children';
    (node.children || []).forEach(child => renderTree(child, kids, false));
    wrap.appendChild(kids); container.appendChild(wrap);
    let open = true;
    row.addEventListener('click', e => {
      e.stopPropagation(); open = !open; caret.classList.toggle('open', open); icon.innerHTML = dirIconSvg(open);
      if (open) { kids.style.display = 'block'; if (window.gsap) gsap.from(kids, { height: 0, opacity: 0, duration: .18, ease: 'power2.out' }); }
      else { if (window.gsap) gsap.to(kids, { height: 0, opacity: 0, duration: .14, ease: 'power2.in', onComplete: () => { kids.style.display = 'none'; kids.style.height = ''; kids.style.opacity = ''; } }); else kids.style.display = 'none'; }
    });
    row.addEventListener('contextmenu', e => {
      e.preventDefault(); e.stopPropagation();
      const items = isRoot
        ? [{ label: 'New File', icon: CTX_ICONS.file, action: () => promptNewFile('') }, { label: 'New Folder', icon: CTX_ICONS.folder, action: () => promptNewFolder('') }]
        : [{ label: 'New File Here', icon: CTX_ICONS.file, action: () => promptNewFile(node.path) }, { label: 'New Folder Here', icon: CTX_ICONS.folder, action: () => promptNewFolder(node.path) }, 'sep', { label: 'Rename', icon: CTX_ICONS.rename, action: () => promptRename(node.path, node.name) }, { label: 'Delete Folder', icon: CTX_ICONS.trash, danger: true, action: () => confirmDelete(node.path, node.name, 'dir') }];
      showCtxMenu(e.clientX, e.clientY, items);
    });
  } else {
    const row = document.createElement('div'); row.className = 'tree-file-row'; row.dataset.path = node.path || node.name || '';
    const icon = document.createElement('span'); icon.className = 'tree-file-icon'; icon.innerHTML = fileIconSvg(node.name || ''); row.appendChild(icon);
    const nameEl = document.createElement('span'); nameEl.className = 'tree-file-name'; nameEl.textContent = node.name || ''; row.appendChild(nameEl);
    const sizeEl = document.createElement('span'); sizeEl.className = 'tree-file-size'; sizeEl.textContent = fmtBytes(node.size || 0); row.appendChild(sizeEl);
    container.appendChild(row);
    row.addEventListener('click', e => { e.stopPropagation(); document.querySelector('.code-tab[data-view="editorView"]')?.click(); openFileInEditor(row.dataset.path); });
    row.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); showCtxMenu(e.clientX, e.clientY, [{ label: 'Rename', icon: CTX_ICONS.rename, action: () => promptRename(node.path, node.name) }, 'sep', { label: 'Delete File', icon: CTX_ICONS.trash, danger: true, action: () => confirmDelete(node.path, node.name, 'file') }]); });
  }
}

function showCtxMenu(x, y, items) {
  ctxMenuEl.innerHTML = '';
  items.forEach(item => {
    if (item === 'sep') { const sep = document.createElement('div'); sep.className = 'ctx-sep'; ctxMenuEl.appendChild(sep); return; }
    const el = document.createElement('div'); el.className = 'ctx-item' + (item.danger ? ' danger' : '');
    el.innerHTML = (item.icon || '') + `<span>${escHtml(item.label)}</span>`;
    el.addEventListener('click', () => { hideCtxMenu(); item.action(); });
    ctxMenuEl.appendChild(el);
  });
  ctxMenuEl.style.display = 'block'; ctxMenuEl.style.left = x + 'px'; ctxMenuEl.style.top = y + 'px';
  const r = ctxMenuEl.getBoundingClientRect();
  if (r.right > window.innerWidth) ctxMenuEl.style.left = (x - r.width) + 'px';
  if (r.bottom > window.innerHeight) ctxMenuEl.style.top = (y - r.height) + 'px';
}
function hideCtxMenu() { ctxMenuEl.style.display = 'none'; }
document.addEventListener('click', hideCtxMenu);

async function promptNewFile(parentPath) { const name = prompt('New file name:'); if (!name?.trim()) return; const p = parentPath ? `${parentPath}/${name.trim()}` : name.trim(); try { const res = await fetch('/api/workspace/newfile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }) }); const data = await res.json(); if (data.ok) { addLogRow('file', p, 'created'); refreshTree(); setTimeout(() => { document.querySelector('.code-tab[data-view="editorView"]')?.click(); openFileInEditor(p); }, 300); } else addSysMessage('⚠ ' + data.error); } catch (e) { addSysMessage('⚠ ' + e.message); } }
async function promptNewFolder(parentPath) { const name = prompt('New folder name:'); if (!name?.trim()) return; const p = parentPath ? `${parentPath}/${name.trim()}` : name.trim(); try { const res = await fetch('/api/workspace/newfolder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }) }); const data = await res.json(); if (data.ok) { addLogRow('mkdir', p, 'created'); refreshTree(); } else addSysMessage('⚠ ' + data.error); } catch (e) { addSysMessage('⚠ ' + e.message); } }
async function promptRename(oldPath, name) { const newName = prompt(`Rename "${name}" to:`, name); if (!newName?.trim() || newName.trim() === name) return; const dir = oldPath.includes('/') ? oldPath.substring(0, oldPath.lastIndexOf('/')) : ''; const newPath = dir ? `${dir}/${newName.trim()}` : newName.trim(); try { const res = await fetch('/api/workspace/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ old_path: oldPath, new_path: newPath }) }); const data = await res.json(); if (data.ok) { addLogRow('edit', oldPath, `→ ${newPath}`); if (activeFilePath === oldPath) { activeFilePath = null; activeFileEl.textContent = '— no file —'; languageStateEl.textContent = '—'; if (monacoEditor) monacoEditor.setModel(null); } if (monacoModels[oldPath]) { monacoModels[oldPath].dispose(); delete monacoModels[oldPath]; } refreshTree(); } else addSysMessage('⚠ ' + data.error); } catch (e) { addSysMessage('⚠ ' + e.message); } }
async function confirmDelete(path, name, type) { const label = type === 'dir' ? `folder "${name}" and all its contents` : `file "${name}"`; if (!confirm(`Delete ${label}? This cannot be undone.`)) return; try { const res = await fetch('/api/workspace/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) }); const data = await res.json(); if (data.ok) { addLogRow('delete', path, 'deleted'); const wasOpen = activeFilePath === path || (type === 'dir' && activeFilePath?.startsWith(path + '/')); if (wasOpen) { activeFilePath = null; activeFileEl.textContent = '— no file —'; languageStateEl.textContent = '—'; if (monacoEditor) monacoEditor.setModel(null); } Object.keys(monacoModels).forEach(p => { if (p === path || p.startsWith(path + '/')) { monacoModels[p].dispose(); delete monacoModels[p]; } }); refreshTree(); } else addSysMessage('⚠ ' + data.error); } catch (e) { addSysMessage('⚠ ' + e.message); } }

/* ── Welcome ─────────────────────────────────────────────────── */
function hideWelcome() { if (welcomeGone) return; welcomeGone = true; const el = document.getElementById('welcome'); if (!el) return; if (window.gsap) gsap.to(el, { opacity: 0, y: -12, duration: .2, onComplete: () => el.remove() }); else el.remove(); }

/* ══════════════════════════════════════════════════════════
   SKILLS PICKER
══════════════════════════════════════════════════════════ */
async function loadSkills() {
  if (skillsCache.length > 0) return skillsCache;
  try { const res = await fetch('/api/skills'); const data = await res.json(); if (data.ok) skillsCache = data.skills; } catch (e) { console.warn('loadSkills failed:', e); }
  return skillsCache;
}

function getOrCreateSkillPicker() {
  let picker = document.getElementById('skill-picker');
  if (!picker) { picker = document.createElement('div'); picker.id = 'skill-picker'; picker.className = 'skill-picker hidden'; document.querySelector('.composer-wrap')?.appendChild(picker); }
  return picker;
}

async function showSkillPicker() {
  const skills = await loadSkills();
  const picker = getOrCreateSkillPicker();
  picker.innerHTML = `<div class="skill-picker-header"><span class="skill-picker-title"><svg viewBox="0 0 16 16" fill="none" width="13" height="13"><path d="M8 1l1.8 3.6L14 5.5l-3 2.9.7 4.1L8 10.4l-3.7 2.1.7-4.1L2 5.5l4.2-.9L8 1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/></svg>Install a Skill</span><button class="skill-picker-close" id="skill-picker-close">✕</button></div><div class="skill-list" id="skill-list"></div>`;
  const listEl = picker.querySelector('#skill-list');
  skills.forEach(skill => {
    const item = document.createElement('div'); item.className = 'skill-item'; item.dataset.id = skill.id;
    item.innerHTML = `<span class="skill-item-icon">${escHtml(skill.icon)}</span><div class="skill-item-info"><div class="skill-item-name">${escHtml(skill.name)}</div><div class="skill-item-desc">${escHtml(skill.description)}</div></div><svg class="skill-item-arrow" viewBox="0 0 16 16" fill="none" width="12" height="12"><path d="M6 3l5 5-5 5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    item.addEventListener('click', () => selectSkill(skill)); listEl.appendChild(item);
  });
  picker.classList.remove('hidden'); skillPickerVisible = true;
  picker.querySelector('#skill-picker-close').addEventListener('click', hideSkillPicker);
  if (window.gsap) gsap.fromTo(picker, { opacity: 0, y: 12, scale: .96 }, { opacity: 1, y: 0, scale: 1, duration: .22, ease: 'power3.out' });
}

function hideSkillPicker() {
  const picker = document.getElementById('skill-picker');
  if (!picker || picker.classList.contains('hidden')) return;
  skillPickerVisible = false;
  if (window.gsap) gsap.to(picker, { opacity: 0, y: 8, scale: .96, duration: .15, ease: 'power2.in', onComplete: () => picker.classList.add('hidden') });
  else picker.classList.add('hidden');
}

function selectSkill(skill) {
  hideSkillPicker(); pendingSkill = skill;
  promptEl.value = promptEl.value.replace(/@\S*$/, '').trimEnd();
  promptEl.style.height = 'auto'; promptEl.style.height = Math.min(promptEl.scrollHeight, 180) + 'px';
  showInstallBar(skill);
}

function showInstallBar(skill) {
  showAttach(`<span class="attach-skill-badge">${escHtml(skill.icon)}</span><strong>${escHtml(skill.name)}</strong><span class="attach-skill-note">— ready to install in this chat</span>`, false);
  btnSend.textContent = '⚡ Install'; btnSend.classList.add('btn-install');
  promptEl.placeholder = 'Press Install to activate this skill…'; promptEl.disabled = true;
}

function clearSkillMode() {
  pendingSkill = null; btnSend.textContent = 'Send ↗'; btnSend.classList.remove('btn-install');
  promptEl.placeholder = 'Tell Forge what you want to build… (Shift+Enter for newline)';
  promptEl.disabled = false; clearAttachments(); promptEl.focus();
}

async function installSkill() {
  if (!pendingSkill) return; const skill = pendingSkill;
  btnSend.disabled = true; btnSend.textContent = 'Installing…';
  try {
    const res  = await fetch('/api/skills/install', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ skill_id: skill.id }) });
    const data = await res.json();
    if (data.ok) showToast(`${skill.icon} ${skill.name} installed!`, 'success', 4000);
    else showToast(`⚠ Install failed: ${data.error}`, 'error', 5000);
  } catch (e) { showToast(`⚠ ${e.message}`, 'error', 5000); }
  finally { btnSend.disabled = false; clearSkillMode(); }
}

function handleAtTrigger(e) {
  const val = promptEl.value, cursor = promptEl.selectionStart, before = val.slice(0, cursor);
  if (before.endsWith('@') && (before.length === 1 || /\s/.test(before[before.length - 2]))) showSkillPicker();
  else if (skillPickerVisible) { const atMatch = before.match(/@(\S*)$/); if (atMatch) filterSkillPicker(atMatch[1]); else hideSkillPicker(); }
}

function filterSkillPicker(query) {
  const q = query.toLowerCase();
  document.querySelectorAll('.skill-item').forEach(item => {
    const name = item.querySelector('.skill-item-name')?.textContent.toLowerCase() || '';
    const desc = item.querySelector('.skill-item-desc')?.textContent.toLowerCase() || '';
    item.style.display = (name.includes(q) || desc.includes(q)) ? '' : 'none';
  });
}

/* ── Composer ─────────────────────────────────────────────────── */
function initComposer() {
  promptEl.addEventListener('input', e => { promptEl.style.height = 'auto'; promptEl.style.height = Math.min(promptEl.scrollHeight, 180) + 'px'; handleAtTrigger(e); });
  promptEl.addEventListener('keydown', e => {
    if (e.key === 'Escape' && skillPickerVisible) { e.preventDefault(); hideSkillPicker(); promptEl.value = promptEl.value.replace(/@\S*$/, '').trimEnd(); return; }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!btnSend.classList.contains('hidden')) { if (pendingSkill) installSkill(); else sendTurn(); } }
  });
  btnSend.addEventListener('click', () => { if (pendingSkill) installSkill(); else sendTurn(); });
  btnCancel.addEventListener('click', cancelTurn);
  if (window.gsap) {
    btnSend.addEventListener('mouseenter', () => gsap.to(btnSend, { boxShadow: '0 0 18px rgba(174,117,31,.5)', duration: .2 }));
    btnSend.addEventListener('mouseleave', () => gsap.to(btnSend, { boxShadow: 'none', duration: .2 }));
  }
  document.getElementById('file-image').addEventListener('change', uploadImage);
  document.getElementById('file-code').addEventListener('change', uploadCode);
}

function clearAttachments() { pendingImageUrl = null; pendingCodeMsg = null; attachBarEl.className = 'attach-bar hidden'; attachBarEl.innerHTML = ''; }
function showAttach(html, isError) { attachBarEl.innerHTML = html; attachBarEl.className = 'attach-bar' + (isError ? ' error' : ''); if (window.gsap) gsap.from(attachBarEl, { y: -6, opacity: 0, duration: .18 }); }

async function uploadImage(e) { const file = e.target.files[0]; if (!file) return; showAttach('⬆ Uploading image…', false); const fd = new FormData(); fd.append('file', file); try { const res = await fetch('/api/upload/image', { method: 'POST', body: fd }); const data = await res.json(); if (data.ok) { pendingImageUrl = data.image_url; showAttach(`🖼 <strong>${escHtml(file.name)}</strong> ready`, false); } else showAttach('⚠ Upload failed: ' + escHtml(data.error), true); } catch (err) { showAttach('⚠ ' + escHtml(err.message), true); } e.target.value = ''; }
async function uploadCode(e) { const file = e.target.files[0]; if (!file) return; const fd = new FormData(); fd.append('file', file); try { const res = await fetch('/api/upload/code', { method: 'POST', body: fd }); const data = await res.json(); if (data.ok) { pendingCodeMsg = data.message; showAttach(`📄 <strong>${escHtml(data.filename)}</strong> attached`, false); } else showAttach('⚠ Attach failed: ' + escHtml(data.error), true); } catch (err) { showAttach('⚠ ' + escHtml(err.message), true); } e.target.value = ''; }

/* ── Send turn ─────────────────────────────────────────────── */
async function sendTurn() {
  const raw      = promptEl.value.trim();
  const imageUrl = pendingImageUrl;
  let message    = raw;
  if (pendingCodeMsg) message = pendingCodeMsg + (raw ? '\n\n' + raw : '');
  if (!message && !imageUrl) return;
  addUserMessage(raw, imageUrl);
  promptEl.value = ''; promptEl.style.height = 'auto';
  clearAttachments();
  setBusy(true);
  // Switch to activity tab
  document.querySelector('.code-tab[data-view="activityView"]')?.click();
  try {
    const res  = await fetch('/api/turn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: message || ' ', image_url: imageUrl }) });
    const data = await res.json();
    if (!data.ok) { addSysMessage('⚠ ' + (data.error || 'Unknown error')); setBusy(false); return; }
    currentJob = data.job_id;
    refreshThread();
    openStream(data.job_id);
  } catch (e) { setBusy(false); addSysMessage('⚠ ' + e.message); }
}

/* ── SSE stream ─────────────────────────────────────────────── */
function openStream(jobId) {
  evtSource = new EventSource('/api/turn/stream?job_id=' + jobId);
  evtSource.onmessage = e => { let ev; try { ev = JSON.parse(e.data); } catch (_) { return; } handleStreamEvent(ev); };
  evtSource.addEventListener('close', finishStream);
  evtSource.onerror = finishStream;
}

function handleStreamEvent(ev) {
  switch (ev.type) {
    case 'status': addLogRow('status', ev.message || '', ''); break;
    case 'chain':  addLogRow('chain',  ev.message || '', ''); break;
    case 'action': {
      const a = ev.action || {};
      addLogRow(a.kind || 'action', a.path || '', a.detail || '');
      if (a.kind === 'trm') {
        const tid = a.tid || 1;
        // AI opened / used a terminal — open it with animation if new
        const isNew = !terms.has(tid);
        getOrOpenTermTab(tid, isNew);
        if (isNew) {
          // Brief delay then switch to show the terminal
          setTimeout(() => switchToTermTab(tid), 300);
        } else {
          flashTermTab(tid);
        }
      }
      if (['write','edit','mkdir','delete','file','image','image_nobg'].includes(a.kind)) {
        if (a.path && monacoModels[a.path]) { monacoModels[a.path].dispose(); delete monacoModels[a.path]; }
        debounceTree();
        if (a.path && a.path === activeFilePath) setTimeout(() => openFileInEditor(activeFilePath), 400);
      }
      if (a.kind === 'plan' && a.detail) addSysMessage('📋 ' + a.detail);
      break;
    }
    case 'to_user':
    case 'prose':  addAIMessage(ev.message || ''); break;
    case 'error':  addLogRow('error', ev.message || '', ''); addSysMessage('⚠ ' + ev.message); break;
    case 'done':   addLogRow('status', '✓ ' + (ev.message || 'done'), ''); break;
  }
}

function finishStream() { if (evtSource) { evtSource.close(); evtSource = null; } currentJob = null; setBusy(false); refreshTree(); loadChatList(); }
async function cancelTurn() { const jobId = currentJob; if (evtSource) { evtSource.close(); evtSource = null; } currentJob = null; setBusy(false); addSysMessage('⏹ Response stopped.'); refreshTree(); loadChatList(); if (jobId) fetch('/api/turn/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job_id: jobId }) }).catch(() => {}); }

function setBusy(busy) {
  if (busy) {
    btnSend.classList.add('hidden'); btnCancel.classList.remove('hidden');
    promptEl.disabled = true; showTyping(); setAgentState('busy', 'working…');
  } else {
    btnCancel.classList.add('hidden'); btnSend.classList.remove('hidden');
    promptEl.disabled = false; hideTyping(); setAgentState('live', 'idle');
    promptEl.focus();
  }
}

function showTyping() {
  typingBar.classList.remove('hidden');
  if (window.gsap) {
    gsap.from(typingBar, { opacity: 0, y: 6, duration: .2 });
    if (typingTween) typingTween.kill();
    typingTween = gsap.to('.typing-dots span', { y: -5, stagger: .14, repeat: -1, yoyo: true, duration: .35, ease: 'power1.inOut' });
  }
}
function hideTyping() { if (typingTween) { typingTween.kill(); typingTween = null; } if (window.gsap) gsap.to(typingBar, { opacity: 0, y: 4, duration: .15, onComplete: () => typingBar.classList.add('hidden') }); else typingBar.classList.add('hidden'); }

/* ── Messages ─────────────────────────────────────────────────── */
function _renderUserMessage(text, imageUrl, time, animate) {
  if (!text && !imageUrl) return; const t = time || nowTime(); let body = '';
  if (imageUrl) body += `<img src="${escHtml(imageUrl)}" class="message-image" alt="attachment"/>`;
  if (text) body += escHtml(text);
  const msg = document.createElement('div'); msg.className = 'message user';
  msg.innerHTML = `<div class="message-avatar">YOU</div><div class="message-content"><div class="message-meta"><strong>You</strong><span>${t}</span></div><div class="message-body">${body}</div></div>`;
  msg.querySelectorAll('.message-image').forEach(img => img.addEventListener('click', () => openLightbox(img.src)));
  appendMsg(msg, animate);
}
function _renderAIMessage(text, time, animate) {
  const t    = time || nowTime();
  const html = (typeof marked !== 'undefined' && text) ? marked.parse(text) : escHtml(text || '');
  const msg  = document.createElement('div'); msg.className = 'message ai';
  msg.innerHTML = `<div class="message-avatar">AI</div><div class="message-content"><div class="message-meta"><strong>Forge</strong><span>${t}</span></div><div class="message-body">${html}</div></div>`;
  appendMsg(msg, animate);
  msg.querySelectorAll('pre code').forEach(block => { if (typeof hljs !== 'undefined') hljs.highlightElement(block); });
}
function _renderSysMessage(text, time, animate) {
  const t   = time || nowTime();
  const msg = document.createElement('div'); msg.className = 'message sys';
  msg.innerHTML = `<div class="message-avatar">—</div><div class="message-content"><div class="message-meta"><strong>System</strong><span>${t}</span></div><div class="message-body">${escHtml(text)}</div></div>`;
  appendMsg(msg, animate);
}
function addUserMessage(text, imageUrl) { hideWelcome(); _renderUserMessage(text, imageUrl, nowTime(), true); }
function addAIMessage(text)             { hideWelcome(); _renderAIMessage(text, nowTime(), true); }
function addSysMessage(text)            { hideWelcome(); _renderSysMessage(text, nowTime(), true); }
function appendMsg(el, animate = true)  { conversationEl.appendChild(el); if (animate && window.gsap) gsap.from(el, { opacity: 0, y: 14, duration: .28, ease: 'power3.out' }); conversationEl.scrollTop = conversationEl.scrollHeight; }

/* ── Activity log ─────────────────────────────────────────────── */
const LOG_ICONS = {
  write:`<svg viewBox="0 0 16 16" fill="currentColor"><path d="M11.013 1.427a1.75 1.75 0 0 1 2.474 0l1.086 1.086a1.75 1.75 0 0 1 0 2.474l-8.61 8.61c-.21.21-.47.364-.756.445l-3.251.93a.75.75 0 0 1-.927-.928l.929-3.25c.081-.286.235-.547.445-.758l8.61-8.61zm1.414 1.06a.25.25 0 0 0-.354 0L10.811 3.75l1.439 1.44 1.263-1.263a.25.25 0 0 0 0-.354l-1.086-1.086zM11.189 6.25 9.75 4.81 3.22 11.34a.249.249 0 0 0-.064.108l-.558 1.953 1.953-.558a.249.249 0 0 0 .108-.064L11.19 6.25z"/></svg>`,
  edit:`<svg viewBox="0 0 16 16" fill="none"><path d="M3 10.5l7.5-7.5 2.5 2.5-7.5 7.5H3v-2.5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M1 15h14" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>`,
  read:`<svg viewBox="0 0 16 16" fill="none"><path d="M2 3h5l1.5 1.5H13a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3z" stroke="currentColor" stroke-width="1.2"/><path d="M5 8.5h6M5 10.5h4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>`,
  mkdir:`<svg viewBox="0 0 16 16" fill="none"><path d="M1 4a1 1 0 0 1 1-1h4l1.5 2H14a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4z" stroke="currentColor" stroke-width="1.2"/><path d="M8 7.5v3M6.5 9h3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`,
  delete:`<svg viewBox="0 0 16 16" fill="none"><path d="M5.5 2.5h5M2 4.5h12M4.5 4.5l.7 9h5.6l.7-9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  status:`<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.2"/><path d="M8 7.5V11" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="5.5" r=".8" fill="currentColor"/></svg>`,
  chain:`<svg viewBox="0 0 16 16" fill="none"><path d="M6.5 9.5a3.5 3.5 0 0 0 4.95 0l1.5-1.5a3.5 3.5 0 0 0-4.95-4.95l-.75.75" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M9.5 6.5a3.5 3.5 0 0 0-4.95 0L3.05 8a3.5 3.5 0 0 0 4.95 4.95l.75-.75" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`,
  error:`<svg viewBox="0 0 16 16" fill="none"><path d="M8 1.5 1 14.5h14L8 1.5z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M8 6.5v3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="11.5" r=".8" fill="currentColor"/></svg>`,
  plan:`<svg viewBox="0 0 16 16" fill="none"><path d="M2 3.5h12M2 7h8M2 10.5h10M2 14h6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>`,
  file:`<svg viewBox="0 0 16 16" fill="none"><path d="M9.5 1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5L9.5 1z" stroke="currentColor" stroke-width="1.2"/><path d="M9.5 1v4.5H14" stroke="currentColor" stroke-width="1.2"/></svg>`,
  action:`<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.2"/><path d="M8 4.5v4l2.5 1.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`,
  trm:`<svg viewBox="0 0 16 16" fill="none"><rect x="1" y="1" width="14" height="14" rx="2" stroke="currentColor" stroke-width="1.2"/><path d="M4 5l3 3-3 3M9 11h3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};

function addLogRow(kind, path, detail) {
  const row   = document.createElement('div'); row.className = 'log-row';
  const badge = document.createElement('div'); badge.className = `log-badge lb-${kind}`; badge.innerHTML = LOG_ICONS[kind] || LOG_ICONS.action; row.appendChild(badge);
  if (path)   { const pEl = document.createElement('span'); pEl.className = 'log-path';   pEl.textContent = path;   row.appendChild(pEl); }
  if (detail) { const dEl = document.createElement('span'); dEl.className = 'log-detail'; dEl.textContent = detail; row.appendChild(dEl); }
  activityLogEl.appendChild(row);
  if (window.gsap) gsap.from(row, { x: -8, opacity: 0, duration: .15, ease: 'power2.out' });
  activityLogEl.scrollTop = activityLogEl.scrollHeight;
}

/* ── Panel drag-resize ─────────────────────────────────────────── */
function initPanelResize() {
  const resizeLeft  = document.getElementById('resize-left');
  const resizeRight = document.getElementById('resize-right');
  if (!resizeLeft || !resizeRight || !explorerEl || !codePanelEl) return;
  let dragging = null, startX = 0, startWidth = 0;
  function onMouseDown(panel, handle, dir) {
    return e => { dragging = { panel, handle, dir }; startX = e.clientX; startWidth = panel.getBoundingClientRect().width; handle.classList.add('dragging'); document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none'; e.preventDefault(); };
  }
  resizeLeft.addEventListener('mousedown', onMouseDown(explorerEl, resizeLeft, 1));
  resizeRight.addEventListener('mousedown', onMouseDown(codePanelEl, resizeRight, -1));
  document.addEventListener('mousemove', e => {
    if (!dragging) return;
    const dx = e.clientX - startX; let newW = startWidth + dx * dragging.dir;
    if (dragging.panel === explorerEl) newW = Math.max(140, Math.min(520, newW));
    else newW = Math.max(200, Math.min(900, newW));
    dragging.panel.style.width = newW + 'px';
    terms.forEach(({ fitAddon }) => { try { fitAddon.fit(); } catch (_) {} });
  });
  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging.handle.classList.remove('dragging'); document.body.style.cursor = ''; document.body.style.userSelect = ''; dragging = null;
    if (monacoEditor) monacoEditor.layout();
    terms.forEach(({ fitAddon }) => { try { fitAddon.fit(); } catch (_) {} });
  });
}

/* ── Lightbox ─────────────────────────────────────────────────── */
function openLightbox(src) { const existing = document.getElementById('img-lightbox'); if (existing) existing.remove(); const lb = document.createElement('div'); lb.className = 'img-lightbox'; lb.id = 'img-lightbox'; lb.innerHTML = `<img src="${escHtml(src)}" alt="attachment"/>`; lb.addEventListener('click', () => lb.remove()); document.body.appendChild(lb); if (window.gsap) gsap.from(lb, { opacity: 0, duration: .18 }); }

/* ── Utilities ─────────────────────────────────────────────────── */
function escHtml(v) { return String(v).replace(/&/g,'&').replace(/</g,'<').replace(/>/g,'>').replace(/"/g,'&quot;').replace(/'/g,'&#039;'); }
function fmtBytes(n) { if (n < 1024) return n + 'b'; if (n < 1024*1024) return (n/1024).toFixed(1) + 'kb'; return (n/1024/1024).toFixed(1) + 'mb'; }
function nowTime() { return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }