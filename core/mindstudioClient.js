/**
 * MindStudio API client + CDN upload  (Node.js port of mindstudio_client.py)
 * Handles: token fetch, thread creation, chat streaming, priming, image CDN upload.
 * All functions return { value, error } or { ok, error } style objects.
 */

'use strict';

const fs      = require('fs');
const path    = require('path');
const https   = require('https');
const http    = require('http');
const { URL } = require('url');

const {
  CDN_UPLOAD_URL,
  TOKEN_URL,
  THREAD_URL,
  CHAT_URL,
  ORGANIZATION_ID,
  PRIMING_MESSAGE,
} = require('./config');

// ── helpers ───────────────────────────────────────────────────

const CONTENT_TYPES = {
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
  '.bmp':  'image/bmp',
  '.svg':  'image/svg+xml',
};

function _guessContentType(filename) {
  const ext = path.extname(filename).toLowerCase();
  return CONTENT_TYPES[ext] || 'application/octet-stream';
}

function _mindstudioHeaders(token) {
  return {
    'Authorization':     `Bearer: ${token}`,
    'X-Organization-Id': ORGANIZATION_ID,
    'Accept-Language':   'ar',
    'User-Agent':        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
    'Accept':            'application/json',
    'Content-Type':      'application/json',
    'Origin':            'https://app.mindstudio.ai',
    'Referer':           'https://app.mindstudio.ai/',
    'Sec-Ch-Ua':         '"Not-A.Brand";v="24", "Chromium";v="146"',
    'Sec-Ch-Ua-Mobile':  '?0',
    'Sec-Ch-Ua-Platform':'"Windows"',
    'Sec-Fetch-Site':    'cross-site',
    'Sec-Fetch-Mode':    'cors',
    'Sec-Fetch-Dest':    'empty',
  };
}

/** Minimal fetch wrapper that returns { body, status, error } */
function _request(urlStr, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return resolve({ error: `Bad URL: ${urlStr}` }); }

    const lib = u.protocol === 'https:' ? https : http;
    const opts = {
      hostname: u.hostname,
      port:     u.port || (u.protocol === 'https:' ? 443 : 80),
      path:     u.pathname + u.search,
      method,
      headers,
    };

    const req = lib.request(opts, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ body: Buffer.concat(chunks).toString('utf8'), status: res.statusCode }));
    });
    req.on('error', e => resolve({ error: e.message }));
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

/** Streaming fetch — calls onChunk(string) for each chunk, resolves when done */
function _streamRequest(urlStr, { method = 'POST', headers = {}, body } = {}, onChunk) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error(`Bad URL: ${urlStr}`)); }

    const lib = u.protocol === 'https:' ? https : http;
    const opts = {
      hostname: u.hostname,
      port:     u.port || (u.protocol === 'https:' ? 443 : 80),
      path:     u.pathname + u.search,
      method,
      headers,
    };

    const req = lib.request(opts, (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => reject(new Error(`HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString('utf8').slice(0, 200)}`)));
        return;
      }
      res.setEncoding('utf8');
      res.on('data', chunk => onChunk(chunk));
      res.on('end', () => resolve());
    });
    req.on('error', e => reject(e));
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

// ── multipart form-data builder ───────────────────────────────

function _buildMultipart(fields, fileField, filename, fileBuffer, contentType) {
  const boundary = `----FormBoundary${Date.now().toString(16)}`;
  const parts    = [];

  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${k}"\r\n\r\n` +
      `${v}\r\n`
    );
  }
  // file part
  parts.push(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${fileField}"; filename="${filename}"\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`
  );

  const prefix = Buffer.from(parts.join(''), 'utf8');
  const suffix = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body   = Buffer.concat([prefix, fileBuffer, suffix]);

  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

// ══════════════════════════════════════════════════════════════
// Public API
// ══════════════════════════════════════════════════════════════

/**
 * Fetch a short-lived access token.
 * @returns {{ token: string|null, error: string|null }}
 */
async function getAccessToken() {
  const { body, status, error } = await _request(TOKEN_URL);
  if (error) return { token: null, error };
  try {
    const data  = JSON.parse(body);
    const token = data.access_token;
    if (!token) return { token: null, error: `No access_token in response: ${body.slice(0, 200)}` };
    return { token, error: null };
  } catch (e) {
    return { token: null, error: `JSON parse error: ${e.message}` };
  }
}

/**
 * Create a new MindStudio thread.
 * @returns {{ threadId: string|null, error: string|null }}
 */
async function createThread() {
  const { token, error: tokErr } = await getAccessToken();
  if (tokErr) return { threadId: null, error: tokErr };

  const headers = { ..._mindstudioHeaders(token) };
  const { body, status, error } = await _request(THREAD_URL, {
    method:  'POST',
    headers,
    body:    JSON.stringify({ launchVariables: {} }),
  });
  if (error) return { threadId: null, error };

  try {
    const data     = JSON.parse(body);
    const threadId = data?.thread?.id;
    if (threadId) return { threadId, error: null };
    return { threadId: null, error: `No thread id. Raw: ${body.slice(0, 400)}` };
  } catch (e) {
    return { threadId: null, error: `JSON parse: ${e.message}` };
  }
}

/**
 * Stream a chat message, wait for <response_real> tag.
 * @returns {{ content: string, error: string|null }}
 */
async function sendChat(threadId, message, imageUrl = null) {
  const payload = { thread_id: threadId, message };
  if (imageUrl) payload.image_url = imageUrl;

  const bodyStr = JSON.stringify(payload);
  const headers = {
    'Content-Type':   'application/json',
    'Content-Length': Buffer.byteLength(bodyStr),
  };

  let buffer = '';
  try {
    await _streamRequest(CHAT_URL, { method: 'POST', headers, body: bodyStr }, (chunk) => {
      buffer += chunk;
    });
  } catch (e) {
    return { content: '', error: `${e.constructor.name}: ${e.message}` };
  }

  const m = buffer.match(/<response_real>([\s\S]*?)<\/response_real>/);
  if (m) {
    const content = m[1];
    if (content.startsWith('ERROR:')) return { content: '', error: content.slice(6).trim() };
    return { content, error: null };
  }
  return { content: '', error: 'Stream ended without <response_real> tag' };
}

/**
 * Send the system priming message once (fire-and-forget wrapper).
 * @returns {{ error: string|null }}
 */
async function sendPrimingMessage(threadId) {
  const { error } = await sendChat(threadId, PRIMING_MESSAGE);
  return { error: error || null };
}

/**
 * Two-step MindStudio CDN image upload.
 * 1) POST /v1/cdn/upload → presigned S3 url + fields + publicUrl
 * 2) POST file bytes to S3 as multipart/form-data
 * @returns {{ publicUrl: string|null, error: string|null }}
 */
async function uploadImageToCdn(imagePath) {
  if (!fs.existsSync(imagePath)) return { publicUrl: null, error: `Image not found: ${imagePath}` };

  const filename    = path.basename(imagePath);
  const contentType = _guessContentType(filename);

  const { token, error: tokErr } = await getAccessToken();
  if (tokErr) return { publicUrl: null, error: `token: ${tokErr}` };

  const headers = { ..._mindstudioHeaders(token) };
  const { body: presignBody, status: presignStatus, error: presignErr } = await _request(CDN_UPLOAD_URL, {
    method:  'POST',
    headers,
    body:    JSON.stringify({ filename, contentType }),
  });
  if (presignErr) return { publicUrl: null, error: `CDN presign error: ${presignErr}` };
  if (presignStatus !== 200) return { publicUrl: null, error: `CDN presign HTTP ${presignStatus}: ${presignBody.slice(0, 300)}` };

  let info;
  try { info = JSON.parse(presignBody); } catch (e) { return { publicUrl: null, error: `CDN presign JSON: ${e.message}` }; }

  const s3Url    = info.url;
  const fields   = info.fields || {};
  const publicUrl = info.publicUrl || info.url;

  if (!s3Url || !Object.keys(fields).length) {
    return { publicUrl: null, error: `CDN presign missing url/fields: ${presignBody.slice(0, 300)}` };
  }

  const fileBuffer = fs.readFileSync(imagePath);
  const { body: s3Body, contentType: multipartCT } = _buildMultipart(fields, 'file', filename, fileBuffer, contentType);

  // s3Headers unused inline — length passed directly in request opts below

  // Use the full body Buffer for S3 upload
  const s3Result = await new Promise((resolve) => {
    let u;
    try { u = new URL(s3Url); } catch (e) { return resolve({ error: `Bad S3 URL: ${s3Url}` }); }
    const lib  = u.protocol === 'https:' ? https : http;
    const opts = {
      hostname: u.hostname,
      port:     u.port || (u.protocol === 'https:' ? 443 : 80),
      path:     u.pathname + u.search,
      method:   'POST',
      headers:  { 'Content-Type': multipartCT, 'Content-Length': s3Body.length },
    };
    const req = lib.request(opts, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', e => resolve({ error: e.message }));
    req.write(s3Body);
    req.end();
  });

  if (s3Result.error) return { publicUrl: null, error: `S3 upload error: ${s3Result.error}` };
  if ([200, 201, 204].includes(s3Result.status)) return { publicUrl, error: null };
  return { publicUrl: null, error: `S3 upload HTTP ${s3Result.status}: ${s3Result.body.slice(0, 300)}` };
}

module.exports = {
  getAccessToken,
  createThread,
  sendChat,
  sendPrimingMessage,
  uploadImageToCdn,
};