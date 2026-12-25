#!/usr/bin/env node
// ZNU Drive — cloud drive site.
// No dependencies: plain Node.js http server.
// Env: PORT, ADMIN_PASSWORD, SITE_PASSWORD, GITHUB_TOKEN, GITHUB_REPO
// Uploads are stored independently in the project repository under files/
// via the GitHub API when GITHUB_TOKEN is set; otherwise they are stored
// locally on the server disk (temporary on free hosting).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
// Viewer gate: everyone must enter this code before seeing any data.
// Override with SITE_PASSWORD env var on the host.
const SITE_PASSWORD = process.env.SITE_PASSWORD || 'Znu-frvDG9zin7kf';
const STORAGE_CHAT_ID = process.env.STORAGE_CHAT_ID || '';
// Independent upload storage (no chat app involved):
// - GITHUB_TOKEN set  -> file is committed to GITHUB_REPO under files/ (durable)
// - not set           -> file is kept in ./uploads on this server (temporary)
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPO = process.env.GITHUB_REPO || 'znu-drive/znu-drive';
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const GITHUB_API = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const MAX_UPLOAD = 25 * 1024 * 1024; // practical limit for one API commit
// Per-person access codes with expiry, created by the admin (e.g. 10/30/365 days).
// Stored in codes.json next to the server. On Render free tier the disk is
// ephemeral: codes reset on every redeploy/restart. SITE_PASSWORD above stays
// as the master viewer code with no expiry.
const CODES_PATH = require('path').join(__dirname, 'codes.json');
let accessCodes = [];
try { accessCodes = JSON.parse(require('fs').readFileSync(CODES_PATH, 'utf8')); } catch (_) { accessCodes = []; }
function saveCodes() {
  try { require('fs').writeFileSync(CODES_PATH, JSON.stringify(accessCodes, null, 1)); } catch (_) {}
}
function codeStatus(c) {
  if (c.revoked) return 'revoked';
  if (c.expires_at && Date.parse(c.expires_at) <= Date.now()) return 'expired'; // null = lifetime
  return 'active';
}
function publicCode(c) {
  return { ...c, status: codeStatus(c) };
}
function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 10; i++) out += chars[crypto.randomInt(chars.length)];
  return 'Znu-' + out;
}
const ROOT = __dirname;
const CATALOG_PATH = path.join(ROOT, 'catalog.json');
const PUBLIC_DIR = path.join(ROOT, 'public');

let catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
let coursesInfo = {};
try { coursesInfo = JSON.parse(fs.readFileSync(path.join(ROOT, 'courses-info.json'), 'utf8')).courses || {}; } catch {}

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
      size: f.size || null,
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
      id: s.id, name: s.name, level: s.level, semester: s.semester, info: coursesInfo[s.name] || null,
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

// ---------- cloud storage ----------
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
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8', json: 'application/json',
  svg: 'image/svg+xml', webm: 'video/webm', mov: 'video/quicktime',
  wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
};
function kindOf(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (['mp4','webm','mov','mkv'].includes(ext)) return 'video';
  if (['png','jpg','jpeg','gif','webp','svg'].includes(ext)) return 'image';
  if (['mp3','wav','ogg','m4a'].includes(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (['txt','md','csv','json'].includes(ext)) return 'text';
  return 'document';
}
function mimeOf(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

// ---------- independent file storage ----------
function githubHeaders(raw) {
  return {
    'Accept': raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'znu-drive',
    ...(GITHUB_TOKEN ? { 'Authorization': `Bearer ${GITHUB_TOKEN}` } : {}),
  };
}
function safeRepoName(name) {
  return name.replace(/[\\/:*?"<>|#%]/g, '_').slice(0, 120) || 'file';
}
async function githubUpload(key, filename, data) {
  const repoPath = `files/${key}-${safeRepoName(filename)}`;
  const res = await fetch(
    `${GITHUB_API}/repos/${GITHUB_REPO}/contents/${repoPath.split('/').map(encodeURIComponent).join('/')}`,
    {
      method: 'PUT',
      headers: { ...githubHeaders(false), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `رفع ملف من الموقع: ${filename}`,
        content: data.toString('base64'),
        branch: GITHUB_BRANCH,
      }),
    });
  if (!res.ok) throw new Error('github upload ' + res.status);
  return repoPath;
}
async function githubFetch(repoPath) {
  // Works with a token (private or public repo) and without one (public repo).
  const res = await fetch(
    `${GITHUB_API}/repos/${GITHUB_REPO}/contents/${repoPath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(GITHUB_BRANCH)}`,
    { headers: githubHeaders(true) });
  if (!res.ok) return null;
  return Buffer.from(await res.arrayBuffer());
}
async function githubDelete(repoPath) {
  if (!GITHUB_TOKEN) return false;
  const metaRes = await fetch(
    `${GITHUB_API}/repos/${GITHUB_REPO}/contents/${repoPath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(GITHUB_BRANCH)}`,
    { headers: githubHeaders(false) });
  if (!metaRes.ok) return false;
  const meta = await metaRes.json();
  const res = await fetch(
    `${GITHUB_API}/repos/${GITHUB_REPO}/contents/${repoPath.split('/').map(encodeURIComponent).join('/')}`,
    {
      method: 'DELETE',
      headers: { ...githubHeaders(false), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'حذف ملف من الموقع', sha: meta.sha, branch: GITHUB_BRANCH }),
    });
  return res.ok;
}

function sendBuffer(req, res, buf, name, inline) {
  const headers = {
    'Content-Type': mimeOf(name),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? parseInt(range[1], 10) : 0;
    let end = range[2] ? parseInt(range[2], 10) : buf.length - 1;
    if (!range[1]) { start = Math.max(0, buf.length - parseInt(range[2], 10)); end = buf.length - 1; }
    if (start > end || start >= buf.length) {
      res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` });
      return res.end();
    }
    end = Math.min(end, buf.length - 1);
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${buf.length}`,
      'Content-Length': end - start + 1 });
    return res.end(buf.subarray(start, end + 1));
  }
  res.writeHead(200, { ...headers, 'Content-Length': buf.length });
  return res.end(buf);
}

async function serveFile(req, res, key, inline) {
  const hit = findFile(key);
  if (!hit) return json(res, 404, { error: 'file not found' });
  const f = hit.file;
  // 1) Uploaded to the project repository (durable, independent storage)
  if (f.github_path) {
    const buf = await githubFetch(f.github_path);
    if (!buf) return json(res, 502, { error: 'تعذر الوصول للملف من التخزين السحابي' });
    return sendBuffer(req, res, buf, f.name, inline);
  }
  // 2) Uploaded to this server's local disk (temporary fallback)
  if (f.local_path) {
    const localPath = path.join(UPLOADS_DIR, path.basename(f.local_path));
    if (!fs.existsSync(localPath)) {
      return json(res, 410, { error: 'الملف ده كان متخزن مؤقتاً على السيرفر ومبقاش موجود، ارفعه تاني' });
    }
    return sendBuffer(req, res, fs.readFileSync(localPath), f.name, inline);
  }
  // 3) Legacy catalog files kept in the previous cloud storage
  if (!TOKEN || !f.telegram_file_id) {
    return json(res, 503, { error: 'خدمة التخزين السحابي غير مفعّلة حالياً' });
  }
  const info = await telegram('getFile', { file_id: f.telegram_file_id });
  if (!info.ok || !info.result.file_path) {
    return json(res, 502, { error: 'تعذر الوصول للملف من التخزين السحابي' });
  }
  const url = `https://api.telegram.org/file/bot${TOKEN}/${info.result.file_path}`;
  const upstream = await fetch(url, req.headers.range ? { headers: { Range: req.headers.range } } : {});
  if (!upstream.ok && upstream.status !== 206) {
    return json(res, 502, { error: 'تعذر تحميل الملف من التخزين السحابي' });
  }
  res.writeHead(upstream.status === 206 ? 206 : 200, {
    'Content-Type': mimeOf(f.name),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    'Accept-Ranges': 'bytes',
    ...(upstream.headers.get('content-length')
      ? { 'Content-Length': upstream.headers.get('content-length') } : {}),
    ...(upstream.headers.get('content-range')
      ? { 'Content-Range': upstream.headers.get('content-range') } : {}),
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

// ---------- site (viewer) auth ----------
function siteCookieValue(name, codeId, expiresAt) {
  const payload = Buffer.from(JSON.stringify(
    { n: name, c: codeId || 'master', e: expiresAt || null }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SITE_PASSWORD)
    .update('znu-drive-site:' + payload).digest('hex');
  return payload + '.' + sig;
}
function viewerName(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/site=([A-Za-z0-9_-]+)\.([a-f0-9]{64})/);
  if (!m) return null;
  const expected = crypto.createHmac('sha256', SITE_PASSWORD)
    .update('znu-drive-site:' + m[1]).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(expected))) {
    // Backward compat: old cookie = base64url(name) signed over the name.
    let name;
    try { name = Buffer.from(m[1], 'base64url').toString('utf8'); } catch (_) { return null; }
    const oldSig = crypto.createHmac('sha256', SITE_PASSWORD)
      .update('znu-drive-site:' + name).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(oldSig)) ? name : null;
  }
  let data;
  try { data = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch (_) { return null; }
  if (!data || !data.n) return null;
  if (data.c && data.c !== 'master') {
    const code = accessCodes.find(c => c.id === data.c);
    if (!code || codeStatus(code) !== 'active') return null; // expired/revoked/deleted
  }
  if (data.e && Date.parse(data.e) <= Date.now()) return null;
  return data.n;
}
function isViewer(req) {
  return isAdmin(req) || !!viewerName(req);
}
const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>درايف الميكاترونكس — دخول</title>
<style>
*{box-sizing:border-box;font-family:system-ui,'Segoe UI',Tahoma,sans-serif}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;color:#eef2ff;
background:radial-gradient(900px 600px at 85% -10%,#3b2d8f55,transparent),radial-gradient(800px 500px at 0% 110%,#0e749055,transparent),#0b1020}
.card{background:rgba(255,255,255,.07);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);
border:1px solid rgba(255,255,255,.16);border-radius:24px;padding:36px 30px;width:min(92vw,380px);
text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.45);animation:pop .45s cubic-bezier(.2,1.4,.4,1)}
@keyframes pop{from{opacity:0;transform:scale(.92) translateY(14px)}to{opacity:1;transform:none}}
.icon{font-size:44px;animation:float 3s ease-in-out infinite}
@keyframes float{0%,100%{transform:translateY(0)}50%{transform:translateY(-7px)}}
h1{font-size:22px;margin:10px 0 4px}p{color:#aab4d4;font-size:14px;margin:0 0 20px}
input{width:100%;padding:13px 16px;border-radius:14px;border:1px solid rgba(255,255,255,.2);
background:rgba(0,0,0,.25);color:#fff;font-size:16px;text-align:center;outline:none;transition:.25s}
input:focus{border-color:#7c6cff;box-shadow:0 0 0 4px #7c6cff33;transform:scale(1.02)}
button{width:100%;margin-top:14px;padding:13px;border:0;border-radius:14px;cursor:pointer;
background:linear-gradient(135deg,#7c6cff,#0ea5b7);color:#fff;font-size:16px;font-weight:700;transition:.2s}
button:hover{transform:translateY(-2px);box-shadow:0 10px 24px #7c6cff55}
button:active{transform:scale(.97)}
.err{color:#ff8fa3;font-size:14px;min-height:20px;margin-top:12px}
.shake{animation:shake .4s}@keyframes shake{0%,100%{transform:none}25%{transform:translateX(7px)}75%{transform:translateX(-7px)}}
</style></head><body>
<div class="card" id="card">
<div class="icon">🔐</div>
<h1>درايف الميكاترونكس</h1>
<p>اكتب اسمك وكود الدخول عشان تشوف المواد والملفات</p>
<input id="nm" type="text" placeholder="اسمك" autocomplete="name" style="margin-bottom:12px">
<input id="pw" type="password" placeholder="كود الدخول" autocomplete="current-password">
<button id="go">دخول</button>
<div class="err" id="err"></div>
</div>
<script>
const pw=document.getElementById('pw'),nm=document.getElementById('nm'),err=document.getElementById('err'),card=document.getElementById('card');
async function login(){
  if(!nm.value.trim()){err.textContent='اكتب اسمك الأول';nm.focus();return;}
  const r=await fetch('/api/site/login',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({name:nm.value.trim(),password:pw.value})});
  if(r.ok){location.href='/';}
  else{const d=await r.json().catch(()=>({}));err.textContent=d.error||'الكود غلط، جرب تاني';card.classList.remove('shake');void card.offsetWidth;card.classList.add('shake');}
}
document.getElementById('go').onclick=login;
pw.addEventListener('keydown',e=>{if(e.key==='Enter')login();});
nm.addEventListener('keydown',e=>{if(e.key==='Enter')pw.focus();});
nm.focus();
</script></body></html>`;

// ---------- visitor log ----------
// Stored in visitors.json next to the server. On Render free tier the disk is
// ephemeral: the log resets on every redeploy/restart.
const VISITORS_PATH = path.join(ROOT, 'visitors.json');
let visitors = [];
try { visitors = JSON.parse(fs.readFileSync(VISITORS_PATH, 'utf8')); } catch (_) { visitors = []; }
// Live presence (WhatsApp-style): name -> last heartbeat time. In-memory only.
const presence = new Map();
function touchPresence(req, name) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0].trim();
  presence.set(name, {
    lastSeen: new Date().toISOString(), ip,
    ua: String(req.headers['user-agent'] || '').slice(0, 300),
  });
}
function recordVisitor(req, name) {
  name = String(name).slice(0, 80);
  touchPresence(req, name);
  const p = presence.get(name);
  visitors.push({ name, time: p.lastSeen, ip: p.ip, ua: p.ua });
  if (visitors.length > 5000) visitors = visitors.slice(-5000);
  try { fs.writeFileSync(VISITORS_PATH, JSON.stringify(visitors)); } catch (_) {}
}

function deviceInfo(ua) {
  ua = String(ua || '');
  const type = /iPad|Tablet/i.test(ua) ? 'تابلت'
    : /Mobile|Android|iPhone|iPod/i.test(ua) ? 'موبايل' : 'كمبيوتر';
  let os = 'غير معروف';
  if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';
  let browser = 'غير معروف';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser/i.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  return { type, os, browser, label: `${type} · ${os} · ${browser}` };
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
    // ---- viewer gate ----
    if (p === '/login') {
      if (isViewer(req)) { res.writeHead(302, { Location: '/' }); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(LOGIN_PAGE);
    }
    if (p === '/api/site/login' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
      const name = String(body.name || '').trim();
      if (!name) return json(res, 400, { error: 'name required' });
      const entered = String(body.password || '').trim();
      const grant = (codeId, expiresAt, cookieMaxAge) => {
        recordVisitor(req, name);
        const maxAge = expiresAt
          ? Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000))
          : (cookieMaxAge || 2592000);
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': `site=${siteCookieValue(name, codeId, expiresAt)}; HttpOnly; Path=/; Max-Age=${maxAge}; SameSite=Lax`,
        });
        return res.end(JSON.stringify({ ok: true }));
      };
      if (entered === SITE_PASSWORD) return grant('master', null);
      const code = accessCodes.find(c => c.code === entered);
      if (code) {
        const status = codeStatus(code);
        if (status === 'revoked') return json(res, 401, { error: 'الكود ده ملغي، كلم الأدمن يديك كود جديد' });
        if (status === 'expired') return json(res, 401, { error: 'الكود ده انتهت صلاحيته، كلم الأدمن يجددلك' });
        code.use_count = (code.use_count || 0) + 1;
        code.last_used_at = new Date().toISOString();
        code.last_used_by = name;
        saveCodes();
        return grant(code.id, code.expires_at, code.expires_at ? null : 31536000); // lifetime code: 1-year cookie
      }
      return json(res, 401, { error: 'الكود غلط، جرب تاني' });
    }
    if (p === '/api/site/logout' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json',
        'Set-Cookie': ['site=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax','admin=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax'] });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (!isViewer(req) && p !== '/api/admin/login') {
      if (p.startsWith('/api/')) return json(res, 401, { error: 'site password required' });
      res.writeHead(302, { Location: '/login' });
      return res.end();
    }

    if (p === '/api/site/heartbeat' && req.method === 'POST') {
      const name = viewerName(req);
      if (name) touchPresence(req, name);
      return json(res, 200, { ok: true });
    }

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
            results.push({ type: 'file', subjectId: s.id, subjectName: s.name, folderPath, key: file.key, name: file.name, kind: file.kind, size: file.size || null, added_at: file.added_at || null });
          }
        }
        if (results.length > 200) break;
      }
      return json(res, 200, { results: results.slice(0, 200) });
    }

    let m = p.match(/^\/api\/file\/([a-z0-9]+)\/(download|preview)$/);
    if (m) return serveFile(req, res, m[1], m[2] === 'preview');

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

      if (p === '/api/admin/visitors') {
        const byName = {};
        for (const v of visitors) {
          if (!byName[v.name]) byName[v.name] = { name: v.name, count: 0, last: v.time, ip: v.ip, ua: v.ua };
          byName[v.name].count++;
          if (v.time >= byName[v.name].last) {
            byName[v.name].last = v.time; byName[v.name].ip = v.ip; byName[v.name].ua = v.ua;
          }
        }
        const now = Date.now();
        const people = Object.values(byName).map(person => {
          const pres = presence.get(person.name);
          const lastSeen = pres ? pres.lastSeen : person.last;
          return {
            ...person,
            lastSeen,
            active: !!pres && (now - Date.parse(pres.lastSeen)) < 75000,
            device: deviceInfo(pres ? pres.ua : person.ua),
          };
        }).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
        return json(res, 200, {
          total: visitors.length,
          people,
          log: [...visitors].reverse().slice(0, 200)
            .map(v => ({ ...v, device: deviceInfo(v.ua) })),
        });
      }

      if (p === '/api/admin/codes' && req.method === 'GET') {
        return json(res, 200, { codes: accessCodes.map(publicCode) });
      }
      if (p === '/api/admin/codes' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
        const lifetime = body.days === 'lifetime' || body.lifetime === true;
        const days = lifetime ? null : Number(body.days);
        if (!lifetime && (!Number.isInteger(days) || days < 1 || days > 3650)) {
          return json(res, 400, { error: 'المدة لازم تكون عدد أيام من 1 لـ 3650 أو مدى الحياة' });
        }
        // Omar can write his own custom code, or leave it empty for a random one.
        let code = String(body.code || '').trim();
        if (code) {
          if (code.length < 4 || code.length > 64 || !/^[\p{L}\p{N}._-]+$/u.test(code)) {
            return json(res, 400, { error: 'الكود المخصص لازم يكون من 4 لـ 64 حرف/رقم، من غير مسافات (مسموح - و _ و .)' });
          }
          if (code === SITE_PASSWORD || (ADMIN_PASSWORD && code === ADMIN_PASSWORD)) {
            return json(res, 409, { error: 'الكود ده مستخدم أصلاً ككود رئيسي/أدمن، اختار كود تاني' });
          }
          if (accessCodes.some(c => c.code === code)) {
            return json(res, 409, { error: 'الكود ده موجود أصلاً، اختار كود تاني أو ولّد واحد عشوائي' });
          }
        } else {
          do { code = generateCode(); } while (accessCodes.some(c => c.code === code));
        }
        const now = new Date();
        const entry = {
          id: 'c' + crypto.randomBytes(8).toString('hex'),
          code,
          label: String(body.label || '').trim().slice(0, 80),
          days,
          created_at: now.toISOString(),
          expires_at: lifetime ? null : new Date(now.getTime() + days * 86400000).toISOString(), // null = مدى الحياة
          revoked: false,
          use_count: 0,
          last_used_at: null,
          last_used_by: null,
        };
        accessCodes.push(entry);
        saveCodes();
        return json(res, 200, { ok: true, code: publicCode(entry) });
      }
      m = p.match(/^\/api\/admin\/codes\/([a-z0-9]+)\/revoke$/);
      if (m && req.method === 'POST') {
        const code = accessCodes.find(c => c.id === m[1]);
        if (!code) return json(res, 404, { error: 'code not found' });
        code.revoked = true;
        saveCodes();
        return json(res, 200, { ok: true, code: publicCode(code) });
      }
      m = p.match(/^\/api\/admin\/codes\/([a-z0-9]+)$/);
      if (m && req.method === 'DELETE') {
        const i = accessCodes.findIndex(c => c.id === m[1]);
        if (i === -1) return json(res, 404, { error: 'code not found' });
        accessCodes.splice(i, 1);
        saveCodes();
        return json(res, 200, { ok: true });
      }

      if (p === '/api/admin/storage') {
        return json(res, 200, GITHUB_TOKEN
          ? { mode: 'repo', durable: true,
              message: 'الرفع بيتحفظ في مستودع المشروع على طول ✅' }
          : { mode: 'local', durable: false,
              message: '⚠️ مفتاح مستودع المشروع مش مضبوط، الرفع هيتخزن مؤقتاً على السيرفر وممكن يضيع مع إعادة النشر' });
      }

      if (p === '/api/admin/upload' && req.method === 'POST') {
        const subjectId = u.searchParams.get('subject');
        const folderPath = JSON.parse(u.searchParams.get('path') || '[]');
        const target = getFolder(subjectId, folderPath);
        if (!target) return json(res, 404, { error: 'folder not found' });
        const body = await readBody(req);
        const part = parseMultipart(body, req.headers['content-type'] || '');
        if (!part) return json(res, 400, { error: 'no file in upload' });
        if (part.data.length > MAX_UPLOAD) {
          return json(res, 413, { error: 'حجم الملف أكبر من الحد المسموح للرفع (25MB)' });
        }
        const key = 'f' + crypto.randomBytes(8).toString('hex');
        const entry = {
          key, name: part.filename, kind: kindOf(part.filename),
          size: part.data.length,
          added_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
        };
        let warning = null;
        if (GITHUB_TOKEN) {
          try {
            entry.github_path = await githubUpload(key, part.filename, part.data);
          } catch (_) {
            return json(res, 502, { error: 'تعذر حفظ الملف في مستودع المشروع، اتأكد من مفتاح الرفع' });
          }
        } else {
          fs.mkdirSync(UPLOADS_DIR, { recursive: true });
          entry.local_path = `${key}-${safeRepoName(part.filename)}`;
          fs.writeFileSync(path.join(UPLOADS_DIR, entry.local_path), part.data);
          warning = 'اترفع مؤقتاً على السيرفر، اضبط مفتاح مستودع المشروع عشان الحفظ يبقى دائم';
        }
        target.node.files = target.node.files || [];
        target.node.files.push(entry);
        saveCatalog();
        return json(res, 200, { ok: true, warning,
          file: { key: entry.key, name: entry.name, size: entry.size } });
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
        const hit = findFile(m[1]);
        if (hit) {
          const f = hit.file;
          if (f.local_path) {
            try { fs.unlinkSync(path.join(UPLOADS_DIR, path.basename(f.local_path))); } catch (_) {}
          }
          if (f.github_path) { try { await githubDelete(f.github_path); } catch (_) {} }
        }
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
