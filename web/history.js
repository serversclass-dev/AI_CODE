/**
 * Multi-session chat history persistence.
 * Stores to chat_history.json in PROJECT_ROOT.
 *
 * Structure:
 * {
 *   active_chat_id: "hex",
 *   chats: [
 *     {
 *       id: "hex",
 *       title: "...",
 *       thread_id: "...",
 *       created: "YYYY-MM-DD",
 *       messages: [
 *         { id, role, text, time, date, image_url? }
 *       ]
 *     }
 *   ]
 * }
 */
const fs   = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const { PROJECT_ROOT } = require('../core/config');

const HISTORY_FILE = path.join(PROJECT_ROOT, 'chat_history.json');

// ── Helpers ───────────────────────────────────────────────────
function nowTime() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function nowDate() {
  return new Date().toISOString().slice(0, 10);
}
function makeTitle(messages) {
  for (const m of messages) {
    if (m.role === 'user' && m.text && m.text.trim()) {
      const t = m.text.trim().replace(/\n/g, ' ');
      return t.length > 60 ? t.slice(0, 60) + '…' : t;
    }
  }
  return 'New chat';
}

// ── Raw load/save ─────────────────────────────────────────────
function _loadRaw() {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));

      // Migrate old single-session format
      if (data.messages && !data.chats) {
        const cid = uuidv4().replace(/-/g, '');
        const migrated = {
          active_chat_id: cid,
          chats: [{
            id:        cid,
            title:     makeTitle(data.messages || []),
            thread_id: data.thread_id || null,
            created:   nowDate(),
            messages:  data.messages || [],
          }],
        };
        _saveRaw(migrated);
        return migrated;
      }

      // Ensure all messages have ids
      let changed = false;
      for (const chat of data.chats || []) {
        for (const msg of chat.messages || []) {
          if (!msg.id) { msg.id = uuidv4().replace(/-/g, ''); changed = true; }
        }
      }
      if (changed) _saveRaw(data);

      return data;
    }
  } catch (_) {}
  return { active_chat_id: null, chats: [] };
}

function _saveRaw(data) {
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (_) {}
}

function _getChat(data, chatId) {
  return (data.chats || []).find(c => c.id === chatId) || null;
}

function _activeChat(data) {
  if (data.active_chat_id) {
    const c = _getChat(data, data.active_chat_id);
    if (c) return c;
  }
  const chats = data.chats || [];
  return chats.length ? chats[chats.length - 1] : null;
}

// ── Public API ────────────────────────────────────────────────

function getAllChats() {
  const data = _loadRaw();
  return [...(data.chats || [])]
    .reverse()
    .map(c => ({
      id:            c.id,
      title:         c.title || 'New chat',
      created:       c.created || '',
      thread_id:     c.thread_id || null,
      message_count: (c.messages || []).length,
      active:        c.id === data.active_chat_id,
    }));
}

function getActiveChatId() {
  return _loadRaw().active_chat_id || null;
}

function newChat(threadId) {
  const cid  = uuidv4().replace(/-/g, '');
  const data = _loadRaw();
  data.chats.push({
    id:        cid,
    title:     'New chat',
    thread_id: threadId,
    created:   nowDate(),
    messages:  [],
  });
  data.active_chat_id = cid;
  _saveRaw(data);
  return cid;
}

function switchChat(chatId) {
  const data = _loadRaw();
  const c    = _getChat(data, chatId);
  if (!c) return false;
  data.active_chat_id = chatId;
  _saveRaw(data);
  return true;
}

function deleteChat(chatId) {
  const data   = _loadRaw();
  const before = data.chats.length;
  data.chats   = data.chats.filter(c => c.id !== chatId);
  if (data.chats.length === before) return false;
  if (data.active_chat_id === chatId) {
    data.active_chat_id = data.chats.length
      ? data.chats[data.chats.length - 1].id
      : null;
  }
  _saveRaw(data);
  return true;
}

function getMessages(chatId = null) {
  const data = _loadRaw();
  const c    = chatId ? _getChat(data, chatId) : _activeChat(data);
  return c ? (c.messages || []) : [];
}

function getThreadId(chatId = null) {
  const data = _loadRaw();
  const c    = chatId ? _getChat(data, chatId) : _activeChat(data);
  return c ? (c.thread_id || null) : null;
}

function saveThreadId(threadId, chatId = null) {
  const data = _loadRaw();
  const c    = chatId ? _getChat(data, chatId) : _activeChat(data);
  if (c) { c.thread_id = threadId; _saveRaw(data); }
}

function appendMessage(role, text, imageUrl = null, chatId = null) {
  const msgId = uuidv4().replace(/-/g, '');
  const record = { id: msgId, role, text, time: nowTime(), date: nowDate() };
  if (imageUrl) record.image_url = imageUrl;

  const data = _loadRaw();
  let c = chatId ? _getChat(data, chatId) : _activeChat(data);

  if (!c) {
    // Auto-create a chat
    const cid = uuidv4().replace(/-/g, '');
    c = { id: cid, title: 'New chat', thread_id: null, created: nowDate(), messages: [] };
    data.chats.push(c);
    data.active_chat_id = cid;
  }

  c.messages.push(record);
  if (role === 'user' && (!c.title || c.title === 'New chat')) {
    c.title = makeTitle(c.messages);
  }
  _saveRaw(data);
  return msgId;
}

function deleteMessage(msgId, chatId = null) {
  const data = _loadRaw();
  const c    = chatId ? _getChat(data, chatId) : _activeChat(data);
  if (!c) return false;
  const before = c.messages.length;
  c.messages   = c.messages.filter(m => m.id !== msgId);
  if (c.messages.length < before) { _saveRaw(data); return true; }
  return false;
}

function clearActiveChatMessages() {
  const data = _loadRaw();
  const c    = _activeChat(data);
  if (c) { c.messages = []; _saveRaw(data); }
}

function clearHistory() {
  _saveRaw({ active_chat_id: null, chats: [] });
}

module.exports = {
  getAllChats,
  getActiveChatId,
  newChat,
  switchChat,
  deleteChat,
  getMessages,
  getThreadId,
  saveThreadId,
  appendMessage,
  deleteMessage,
  clearActiveChatMessages,
  clearHistory,
};