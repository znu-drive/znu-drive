#!/usr/bin/env node
// ZNU Drive — Google Drive-like site, Telegram as cloud storage.
// No dependencies: plain Node.js http server.
// Env: PORT, TELEGRAM_BOT_TOKEN, ADMIN_PASSWORD, STORAGE_CHAT_ID
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const STORAGE_CHAT_ID = process.env.STORAGE_CHAT_ID || '';
const ROOT = __dirname;
const CATALOG_PATH = path.join(ROOT, 'catalog.json');
const PUBLIC_DIR = path.join(ROOT, 'public');

let catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));

function saveCatalog() {
  fs.writeFileSync(CATALOG_PATH, JSON.stringify(catalog, null, 1));
}

// ---------- catalog helpers ----------
function* walkFiles(node, subject, folderPath) {
  for (const f of node.files || []) yield { file: f, subject, folderPath };
  for (const [name, child] of Object.entries(node.folders || {})) {
    yield* walkFiles(child, subject, [...folderPath, name]);
  }
}
function findFile(key) {
  for (const s of catalog.subjects) {
    for (const hit of walkFiles(s, s, [])) {
      if (hit.file.key === key) return hit;
    }
  }
  return null;
}
function publicNode(node) {
  return {
    files: (node.files || []).map(f => ({
      key: f.key, name: f.name, kind: f.kind, added_at: f.added_at,
    })),
    folders: Object.fromEntries(
      Object.entries(node.folders || {}).map(([k, v]) => [k, publicNode(v)])
    ),
  };
}
function publicCatalog() {
  return {
    generated_at: catalog.generated_at,
    subjects: catalog.subjects.map(s => ({
      id: s.id, name: s.name, level: s.level, semester: s.semester,
      ...publicNode(s),
    })),
  };
}
function getFolder(subjectId, folderPath) {
  const s = catalog.subjects.find(x => x.id === subjectId);
  if (!s) return null;
  let node = s;
  for (const name of folderPath) {
    node = (node.folders || {})[name];
    if (!node) return null;
  }
  return { subject: s, node };
}

// Arabic-insensitive normalization: hamza/taa-marbuta/alef variants, diacritics
function normalize(str) {
  return String(str || '')
    .replace(/[\u064B-\u0652\u0670]/g, '')
    .replace(/[إأآا]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase().trim();
}

// ---------- telegram ----------
async function telegram(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

const MIME = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', mp3: 'audio/mpeg',
  zip: 'application/zip', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  txt: 'text/plain; charset=utf-8',
};
function mimeOf(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

async function serveTelegramFile(req, res, key, inline) {
  const hit = findFile(key);
  if (!hit) return json(res, 404, { error: 'file not found' });
  if (!TOKEN) return json(res, 503, { error: 'TELEGRAM_BOT_TOKEN not configured' });
  const info = await telegram('getFile', { file_id: hit.file.telegram_file_id });
  if (!info.ok || !info.result.file_path) {
    return json(res, 502, { error: 'telegram getFile failed', detail: info.description || '' });
  }
  const url = `https://api.telegram.org/file/bot${TOKEN}/${info.result.file_path}`;
  const upstream = await fetch(url);
  if (!upstream.ok) return json(res, 502, { error: 'telegram download failed' });
  const name = hit.file.name;
  res.writeHead(200, {
    'Content-Type': mimeOf(name),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    ...(upstream.headers.get('content-length')
      ? { 'Content-Length': upstream.headers.get('content-length') } : {}),
    'Cache-Control': 'private, max-age=3600',
  });
  const reader = upstream.body.getReader();
  (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise(r => res.once('drain', r));
        }
      }
    } catch (_) { /* client disconnected */ }
    res.end();
  })();
}

// ---------- admin auth ----------
function adminCookieValue() {
  return crypto.createHmac('sha256', ADMIN_PASSWORD).update('znu-drive-admin').digest('hex');
}
function isAdmin(req) {
  if (!ADMIN_PASSWORD) return false;
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/admin=([a-f0-9]+)/);
  return !!m && crypto.timingSafeEqual(
    Buffer.from(m[1].padEnd(64, '0').slice(0, 64)),
    Buffer.from(adminCookieValue()));
}

// ---------- http helpers ----------
function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req, limit = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
// Minimal multipart/form-data parser (single file field)
function parseMultipart(body, contentType) {
  const boundary = contentType.split('boundary=')[1];
  if (!boundary) return null;
  const sep = Buffer.from('--' + boundary);
  let start = body.indexOf(sep);
  while (start !== -1) {
    const headerEnd = body.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) break;
    const headers = body.slice(start, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    const next = body.indexOf(sep, dataStart);
    if (next === -1) break;
    const data = body.slice(dataStart, next - 2); // strip trailing CRLF
    const nameMatch = headers.match(/filename="([^"]*)"/);
    if (nameMatch && nameMatch[1]) {
      return { filename: path.basename(nameMatch[1]), data };
    }
    start = next;
  }
  return null;
}

const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    // ---- public API ----
    if (p === '/api/catalog') return json(res, 200, publicCatalog());

    if (p === '/api/search') {
      const q = normalize(u.searchParams.get('q') || '');
      if (!q) return json(res, 200, { results: [] });
      const results = [];
      for (const s of catalog.subjects) {
        if (normalize(s.name).includes(q)) {
          results.push({ type: 'subject', subjectId: s.id, subjectName: s.name, level: s.level, semester: s.semester });
        }
        const walkFolders = (node, folderPath) => {
          for (const [name, child] of Object.entries(node.folders || {})) {
            if (normalize(name).includes(q)) {
              results.push({ type: 'folder', subjectId: s.id, subjectName: s.name, folderPath: [...folderPath, name], name });
            }
            walkFolders(child, [...folderPath, name]);
          }
        };
        walkFolders(s, []);
        for (const { file, folderPath } of walkFiles(s, s, [])) {
          if (normalize(file.name).includes(q)) {
            results.push({ type: 'file', subjectId: s.id, subjectName: s.name, folderPath, key: file.key, name: file.name, kind: file.kind });
          }
        }
        if (results.length > 200) break;
      }
      return json(res, 200, { results: results.slice(0, 200) });
    }

    let m = p.match(/^\/api\/file\/([a-z0-9]+)\/(download|preview)$/);
    if (m) return serveTelegramFile(req, res, m[1], m[2] === 'preview');

    // ---- admin API ----
    if (p === '/api/admin/login' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
      if (ADMIN_PASSWORD && body.password === ADMIN_PASSWORD) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': `admin=${adminCookieValue()}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`,
        });
        return res.end(JSON.stringify({ ok: true }));
      }
      return json(res, 401, { error: 'wrong password' });
    }
    if (p === '/api/admin/me') return json(res, 200, { admin: isAdmin(req) });

    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return json(res, 401, { error: 'admin only' });

      if (p === '/api/admin/upload' && req.method === 'POST') {
        if (!TOKEN || !STORAGE_CHAT_ID) return json(res, 503, { error: 'TELEGRAM_BOT_TOKEN / STORAGE_CHAT_ID not configured' });
        const subjectId = u.searchParams.get('subject');
        const folderPath = JSON.parse(u.searchParams.get('path') || '[]');
        const target = getFolder(subjectId, folderPath);
        if (!target) return json(res, 404, { error: 'folder not found' });
        const body = await readBody(req);
        const part = parseMultipart(body, req.headers['content-type'] || '');
        if (!part) return json(res, 400, { error: 'no file in upload' });
        if (part.data.length > 50 * 1024 * 1024) return json(res, 413, { error: 'file exceeds Telegram bot upload limit (50MB)' });
        const form = new FormData();
        form.append('chat_id', STORAGE_CHAT_ID);
        form.append('document', new Blob([part.data], { type: mimeOf(part.filename) }), part.filename);
        const tgRes = await fetch(`https://api.telegram.org/bot${TOKEN}/sendDocument`, { method: 'POST', body: form });
        const tg = await tgRes.json();
        if (!tg.ok) return json(res, 502, { error: 'telegram upload failed', detail: tg.description || '' });
        const doc = tg.result.document;
        const entry = {
          key: 'f' + crypto.randomBytes(8).toString('hex'),
          name: part.filename, kind: 'document',
          added_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
          telegram_file_id: doc.file_id,
        };
        target.node.files = target.node.files || [];
        target.node.files.push(entry);
        saveCatalog();
        return json(res, 200, { ok: true, file: { key: entry.key, name: entry.name } });
      }

      if (p === '/api/admin/folder' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
        const target = getFolder(body.subject, body.path || []);
        if (!target) return json(res, 404, { error: 'folder not found' });
        const name = String(body.name || '').trim();
        if (!name || name.includes('/')) return json(res, 400, { error: 'bad folder name' });
        target.node.folders = target.node.folders || {};
        if (target.node.folders[name]) return json(res, 409, { error: 'folder exists' });
        target.node.folders[name] = { files: [], folders: {} };
        saveCatalog();
        return json(res, 200, { ok: true });
      }

      m = p.match(/^\/api\/admin\/file\/([a-z0-9]+)$/);
      if (m && req.method === 'DELETE') {
        for (const s of catalog.subjects) {
          let removed = false;
          const del = node => {
            const i = (node.files || []).findIndex(f => f.key === m[1]);
            if (i !== -1) { node.files.splice(i, 1); removed = true; return; }
            for (const child of Object.values(node.folders || {})) del(child);
          };
          del(s);
          if (removed) { saveCatalog(); return json(res, 200, { ok: true }); }
        }
        return json(res, 404, { error: 'file not found' });
      }
      return json(res, 404, { error: 'unknown admin route' });
    }

    // ---- static / SPA ----
    const filePath = p === '/' ? path.join(PUBLIC_DIR, 'index.html')
      : path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      res.writeHead(200, { 'Content-Type': STATIC_TYPES[path.extname(filePath)] || 'application/octet-stream' });
      return fs.createReadStream(filePath).pipe(res);
    }
    // SPA fallback
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(PUBLIC_DIR, 'index.html')).pipe(res);
  } catch (err) {
    return json(res, 500, { error: String(err && err.message || err) });
  }
});

server.listen(PORT, () => {
  console.log(`ZNU Drive listening on port ${PORT} — ${catalog.subjects.length} subjects`);
});
