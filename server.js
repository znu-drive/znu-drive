#!/usr/bin/env node
// ZNU Drive — cloud drive site.
// No dependencies: plain Node.js http server.
// Env: PORT, ADMIN_PASSWORD, SITE_PASSWORD,
//      R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET,
//      GITHUB_TOKEN, GITHUB_REPO
// Upload destinations (admin picks; default = first configured):
// 1) Cloudflare R2 (S3-compatible) when the four R2_* vars are set (durable)
// 2) Google Drive when the GOOGLE_* OAuth vars are set (durable)
// 3) project repository under files/ via the GitHub API (GITHUB_TOKEN)
// 4) local server disk (temporary on free hosting)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
// Viewer gate: everyone must enter this code before seeing any data.
// Override with SITE_PASSWORD env var on the host.
const SITE_PASSWORD = process.env.SITE_PASSWORD || 'Znu-frvDG9zin7kf';
const STORAGE_CHAT_ID = process.env.STORAGE_CHAT_ID || '';
// Cloudflare R2 storage (S3-compatible, signed by hand with SigV4 below).
const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || '';
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || '';
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || '';
const R2_BUCKET = process.env.R2_BUCKET || '';
const R2_ENABLED = !!(R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET);
// Endpoint override exists for local testing against a mock S3 server.
const R2_ENDPOINT = (process.env.R2_ENDPOINT ||
  `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`).replace(/\/$/, '');
// Google Drive storage via Drive API + OAuth refresh token.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GOOGLE_REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN || '';
const GOOGLE_DRIVE_FOLDER_ID = process.env.GOOGLE_DRIVE_FOLDER_ID || '';
const DRIVE_ENABLED = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && GOOGLE_REFRESH_TOKEN);
// Base overrides exist for local testing against a mock Drive API.
const GOOGLE_TOKEN_URL = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const DRIVE_API = (process.env.GOOGLE_DRIVE_API_BASE ||
  'https://www.googleapis.com/drive/v3').replace(/\/$/, '');
const DRIVE_UPLOAD_API = (process.env.GOOGLE_DRIVE_UPLOAD_BASE ||
  'https://www.googleapis.com/upload/drive/v3').replace(/\/$/, '');
// Independent upload storage fallback (no chat app involved):
// - GITHUB_TOKEN set  -> file is committed to GITHUB_REPO under files/ (durable)
// - not set           -> file is kept in ./uploads on this server (temporary)
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPO = process.env.GITHUB_REPO || 'znu-drive/znu-drive';
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const GITHUB_API = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const MAX_UPLOAD = (R2_ENABLED ? 50 : 25) * 1024 * 1024; // per-file upload limit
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
const COURSES_INFO_PATH = path.join(ROOT, 'courses-info.json');
let coursesInfoFile = { courses: {} };
try {
  const parsed = JSON.parse(fs.readFileSync(COURSES_INFO_PATH, 'utf8'));
  if (parsed && typeof parsed === 'object') coursesInfoFile = parsed;
} catch {}
if (!coursesInfoFile.courses || typeof coursesInfoFile.courses !== 'object') coursesInfoFile.courses = {};
let coursesInfo = coursesInfoFile.courses;

function saveCatalog() {
  fs.writeFileSync(CATALOG_PATH, JSON.stringify(catalog, null, 1));
}
function saveCoursesInfo() {
  coursesInfoFile.courses = coursesInfo;
  fs.writeFileSync(COURSES_INFO_PATH, JSON.stringify(coursesInfoFile, null, 1));
}

// ---------- site settings store ----------
// settings.json: announcement banner, maintenance mode, pinned subjects/files,
// per-file star ratings and student file requests. Ephemeral disk on free
// hosting means it resets on redeploy, same as codes/visitors.
const SETTINGS_PATH = path.join(ROOT, 'settings.json');
let settings = { announcement: '', maintenance: false, pinned: [], ratings: {}, requests: [] };
try {
  const parsed = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  if (parsed && typeof parsed === 'object') {
    settings = {
      announcement: String(parsed.announcement || ''),
      maintenance: !!parsed.maintenance,
      pinned: Array.isArray(parsed.pinned) ? parsed.pinned.map(String) : [],
      ratings: parsed.ratings && typeof parsed.ratings === 'object' ? parsed.ratings : {},
      requests: Array.isArray(parsed.requests) ? parsed.requests : [],
    };
  }
} catch (_) {}
function saveSettings() {
  try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 1)); } catch (_) {}
}
function ratingSummary(key, viewer) {
  const r = settings.ratings[key];
  if (!r || !r.count) return { avg: null, count: 0, mine: null };
  return {
    avg: Math.round((r.sum / r.count) * 10) / 10,
    count: r.count,
    mine: viewer && r.by && r.by[viewer] ? r.by[viewer] : null,
  };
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

function allFiles() {
  const out = [];
  for (const s of catalog.subjects) {
    for (const hit of walkFiles(s, s, [])) out.push(hit);
  }
  return out;
}
function fileSummary(hit, viewer) {
  const f = hit.file;
  const st = stats.files[f.key] || { opens: 0, downloads: 0 };
  return {
    key: f.key, name: f.name, kind: f.kind, size: f.size || null,
    added_at: f.added_at || null,
    subjectId: hit.subject.id, subjectName: hit.subject.name,
    folderPath: hit.folderPath,
    opens: st.opens || 0, downloads: st.downloads || 0,
    rating: ratingSummary(f.key, viewer),
    category: classifyFile(hit.folderPath, f.name),
  };
}

// Automatic file classification by folder/file name, so the UI can offer
// category filters per subject (lectures / sections / worksheets / past
// exams / summaries / other). Keywords are matched after normalize().
const FILE_CATEGORIES = [
  { id: 'lectures', label: 'محاضرات' },
  { id: 'sections', label: 'سكاشن' },
  { id: 'worksheets', label: 'ورك شيت' },
  { id: 'exams', label: 'امتحانات سابقة' },
  { id: 'summaries', label: 'ملخصات' },
  { id: 'other', label: 'أخرى' },
];
function classifyFile(folderPath, name) {
  const hay = normalize([...(folderPath || []), name || ''].join(' / '));
  const has = (...words) => words.some(w => hay.includes(w));
  const word = (...words) => words.some(w => new RegExp(`(^|[^a-z0-9])${w}([^a-z0-9]|$)`).test(hay));
  if (has('worksheet', 'ورك شيت', 'وركشيت', 'شيت', 'واجب', 'تكليف', 'assignment', 'homework') ||
      word('sheet', 'sheets', 'hw', 'task', 'tasks')) return 'worksheets';
  if (has('امتحان', 'اختبار', 'ميدتيرم', 'ميد ترم', 'فاينل', 'نموذج اجابه', 'midterm', 'final exam', 'past exam') ||
      word('exam', 'exams', 'quiz', 'quizzes', 'mid', 'final')) return 'exams';
  if (has('ملخص', 'مراجعه', 'summary', 'summaries', 'revision', 'cheat') ||
      word('notes', 'note')) return 'summaries';
  if (has('سكشن', 'سكاشن', 'section', 'tutorial') || word('sec', 'secs')) return 'sections';
  if (has('محاضره', 'محاضرات', 'شرح', 'lecture', 'lectures') || word('lec', 'lecs')) return 'lectures';
  return 'other';
}
function classificationFor(subjectId, viewer) {
  const buckets = Object.fromEntries(FILE_CATEGORIES.map(c => [c.id, []]));
  for (const hit of allFiles()) {
    if (subjectId && hit.subject.id !== subjectId) continue;
    buckets[classifyFile(hit.folderPath, hit.file.name)].push(fileSummary(hit, viewer));
  }
  return FILE_CATEGORIES.map(c => ({
    id: c.id, label: c.label, count: buckets[c.id].length, files: buckets[c.id],
  }));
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
// --- Cloudflare R2 (S3 API, AWS Signature Version 4 signed by hand) ---
function sha256hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}
// RFC3986 encoding for S3 canonical URI segments.
function s3Encode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g,
    c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
async function r2Request(method, key, body, contentType) {
  const payload = body || Buffer.alloc(0);
  const payloadHash = sha256hex(payload);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto'; // R2 uses the "auto" region
  const canonicalUri = '/' + [R2_BUCKET, ...key.split('/')].map(s3Encode).join('/');
  const host = new URL(R2_ENDPOINT).host;
  const headers = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) headers['content-type'] = contentType;
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map(h => `${h}:${headers[h].trim()}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');
  const canonicalRequest = [method, canonicalUri, '', canonicalHeaders,
    signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope,
    sha256hex(canonicalRequest)].join('\n');
  const kDate = hmac('AWS4' + R2_SECRET_ACCESS_KEY, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning)
    .update(stringToSign).digest('hex');
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${R2_ACCESS_KEY_ID}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  delete headers.host; // fetch sets Host itself
  return fetch(R2_ENDPOINT + canonicalUri, {
    method, headers, body: method === 'GET' || method === 'DELETE' ? undefined : payload,
  });
}
async function r2Upload(key, filename, data) {
  const objectKey = `files/${key}-${safeRepoName(filename)}`;
  const res = await r2Request('PUT', objectKey, data, mimeOf(filename));
  if (!res.ok) throw new Error('r2 upload ' + res.status);
  return objectKey;
}
async function r2Fetch(objectKey) {
  const res = await r2Request('GET', objectKey);
  if (!res.ok) return null;
  return Buffer.from(await res.arrayBuffer());
}
async function r2Delete(objectKey) {
  const res = await r2Request('DELETE', objectKey);
  return res.ok || res.status === 404;
}

// --- Google Drive (Drive API v3, OAuth refresh token) ---
let driveTokenCache = { token: '', expiresAt: 0 };
async function driveAccessToken() {
  if (driveTokenCache.token && Date.now() < driveTokenCache.expiresAt - 60000) {
    return driveTokenCache.token;
  }
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: GOOGLE_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new Error('drive token ' + res.status);
  const data = await res.json();
  driveTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
  };
  return driveTokenCache.token;
}
async function driveUpload(filename, data) {
  const token = await driveAccessToken();
  const boundary = 'znu-drive-' + crypto.randomBytes(12).toString('hex');
  const metadata = { name: filename };
  if (GOOGLE_DRIVE_FOLDER_ID) metadata.parents = [GOOGLE_DRIVE_FOLDER_ID];
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify(metadata) + `\r\n--${boundary}\r\nContent-Type: ${mimeOf(filename)}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await fetch(`${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });
  if (!res.ok) throw new Error('drive upload ' + res.status);
  const created = await res.json();
  if (!created.id) throw new Error('drive upload: no id');
  return created.id;
}
async function driveFetch(fileId) {
  const token = await driveAccessToken();
  const res = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  return Buffer.from(await res.arrayBuffer());
}
async function driveDelete(fileId) {
  const token = await driveAccessToken();
  const res = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.ok || res.status === 404;
}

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
  if (!inline) trackDownload(key);
  const hit = findFile(key);
  if (!hit) return json(res, 404, { error: 'file not found' });
  const f = hit.file;
  // 1) Uploaded to Cloudflare R2 cloud storage (durable)
  if (f.r2_key) {
    if (!R2_ENABLED) {
      return json(res, 503, { error: 'خدمة التخزين السحابي غير مفعّلة حالياً' });
    }
    const buf = await r2Fetch(f.r2_key);
    if (!buf) return json(res, 502, { error: 'تعذر الوصول للملف من التخزين السحابي' });
    return sendBuffer(req, res, buf, f.name, inline);
  }
  // 2) Uploaded to Google Drive (durable)
  if (f.drive_id) {
    if (!DRIVE_ENABLED) {
      return json(res, 503, { error: 'خدمة التخزين السحابي غير مفعّلة حالياً' });
    }
    const buf = await driveFetch(f.drive_id);
    if (!buf) return json(res, 502, { error: 'تعذر الوصول للملف من التخزين السحابي' });
    return sendBuffer(req, res, buf, f.name, inline);
  }
  // 3) Uploaded to the project repository (durable, independent storage)
  if (f.github_path) {
    const buf = await githubFetch(f.github_path);
    if (!buf) return json(res, 502, { error: 'تعذر الوصول للملف من التخزين السحابي' });
    return sendBuffer(req, res, buf, f.name, inline);
  }
  // 4) Uploaded to this server's local disk (temporary fallback)
  if (f.local_path) {
    const localPath = path.join(UPLOADS_DIR, path.basename(f.local_path));
    if (!fs.existsSync(localPath)) {
      return json(res, 410, { error: 'هذا الملف كان محفوظاً مؤقتاً على الخادم ولم يعد موجوداً، ارفعه مرة أخرى' });
    }
    return sendBuffer(req, res, fs.readFileSync(localPath), f.name, inline);
  }
  // 5) Legacy catalog files kept in the previous cloud storage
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

// Fetch a file's bytes from whichever storage holds it (for folder ZIPs).
// Returns { buf } on success or { error } with a user-facing Arabic reason.
async function fetchFileBuffer(f) {
  try {
    if (f.r2_key) {
      if (!R2_ENABLED) return { error: 'خدمة التخزين السحابي غير مفعّلة حالياً' };
      const buf = await r2Fetch(f.r2_key);
      return buf ? { buf } : { error: 'تعذر الوصول للملف من التخزين السحابي' };
    }
    if (f.drive_id) {
      if (!DRIVE_ENABLED) return { error: 'خدمة التخزين السحابي غير مفعّلة حالياً' };
      const buf = await driveFetch(f.drive_id);
      return buf ? { buf } : { error: 'تعذر الوصول للملف من التخزين السحابي' };
    }
    if (f.github_path) {
      const buf = await githubFetch(f.github_path);
      return buf ? { buf } : { error: 'تعذر الوصول للملف من التخزين السحابي' };
    }
    if (f.local_path) {
      const localPath = path.join(UPLOADS_DIR, path.basename(f.local_path));
      if (!fs.existsSync(localPath)) return { error: 'هذا الملف كان محفوظاً مؤقتاً على الخادم ولم يعد موجوداً' };
      return { buf: fs.readFileSync(localPath) };
    }
    if (!TOKEN || !f.telegram_file_id) return { error: 'خدمة التخزين السحابي غير مفعّلة حالياً' };
    const info = await telegram('getFile', { file_id: f.telegram_file_id });
    if (!info.ok || !info.result.file_path) return { error: 'تعذر الوصول للملف من التخزين السحابي' };
    const upstream = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${info.result.file_path}`);
    if (!upstream.ok) return { error: 'تعذر تحميل الملف من التخزين السحابي' };
    return { buf: Buffer.from(await upstream.arrayBuffer()) };
  } catch (_) {
    return { error: 'تعذر تحميل الملف من التخزين السحابي' };
  }
}

// ---------- ZIP writer (store-only, no libraries) ----------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function makeZip(entries) {
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) |
    ((Math.floor(now.getSeconds() / 2)) & 31);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 127) << 9) |
    (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(0, 8); // method: store
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    chunks.push(local, nameBuf, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); // central directory signature
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42); // local header offset
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralSize = central.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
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
function viewerSession(req) {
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
    return crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(oldSig))
      ? { name, codeId: 'master' } : null;
  }
  let data;
  try { data = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch (_) { return null; }
  if (!data || !data.n) return null;
  if (data.c && data.c !== 'master') {
    const code = accessCodes.find(c => c.id === data.c);
    if (!code || codeStatus(code) !== 'active') return null; // expired/revoked/deleted
  }
  if (data.e && Date.parse(data.e) <= Date.now()) return null;
  return { name: data.n, codeId: data.c || 'master' };
}
function viewerName(req) {
  const session = viewerSession(req);
  return session ? session.name : null;
}

// Per-code concurrent session limit (optional maxSessions on a code).
// Active sessions are tracked in memory by name+IP, refreshed by heartbeat;
// a session counts as active for 2 minutes after its last heartbeat/login.
const codeSessions = new Map(); // codeId -> Map("name|ip" -> lastSeenMs)
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0].trim();
}
function pruneCodeSessions(codeId) {
  const sessions = codeSessions.get(codeId);
  if (!sessions) return new Map();
  const cutoff = Date.now() - 120000;
  for (const [key, lastSeen] of sessions) {
    if (lastSeen < cutoff) sessions.delete(key);
  }
  if (!sessions.size) codeSessions.delete(codeId);
  return sessions;
}
function touchCodeSession(codeId, name, ip) {
  if (!codeId || codeId === 'master') return;
  const sessions = pruneCodeSessions(codeId);
  sessions.set(`${name}|${ip}`, Date.now());
  codeSessions.set(codeId, sessions);
}
function dropCodeSession(codeId, name, ip) {
  const sessions = codeSessions.get(codeId);
  if (sessions) sessions.delete(`${name}|${ip}`);
}
// Returns true when this login may proceed (and registers the session).
function admitCodeSession(code, name, ip) {
  const limit = Number(code.maxSessions);
  if (!Number.isInteger(limit) || limit < 1) return true; // no limit set
  const sessions = pruneCodeSessions(code.id);
  const key = `${name}|${ip}`;
  if (!sessions.has(key) && sessions.size >= limit) return false;
  sessions.set(key, Date.now());
  codeSessions.set(code.id, sessions);
  return true;
}
function isViewer(req) {
  return isAdmin(req) || !!viewerName(req);
}
const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>درايف الميكاترونكس — تسجيل الدخول</title>
<link rel="icon" type="image/webp" href="/assets/logo.webp">
<link rel="apple-touch-icon" href="/assets/logo.webp">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Cairo:wght@800;900&family=Tajawal:wght@400;500;700&display=swap" rel="stylesheet">
<script>(function(){try{var t=localStorage.getItem('theme');if(t!=='dark'&&t!=='light')t=matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';document.documentElement.dataset.theme=t;}catch(e){document.documentElement.dataset.theme='dark'}})();</script>
<style>
:root{--bg:#0f1d1f;--text:#e9f4f2;--muted:#9db8b4;--glass:rgba(22,40,43,.72);--border:rgba(120,210,195,.24);--input:rgba(0,0,0,.28);--shadow:rgba(4,18,20,.45);--imgop:.22;color-scheme:dark}
html[data-theme="light"]{--bg:#f2f8f7;--text:#21383a;--muted:#5f7a78;--glass:rgba(255,255,255,.78);--border:rgba(20,120,110,.22);--input:rgba(255,255,255,.85);--shadow:rgba(40,110,105,.25);--imgop:.65;color-scheme:light}
*{box-sizing:border-box;font-family:'Tajawal',system-ui,'Segoe UI',Tahoma,sans-serif}h1{font-family:'Cairo','Tajawal',sans-serif}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;color:var(--text);transition:background-color .45s,color .45s;
background:var(--bg)}body::before{content:'';position:fixed;inset:0;background:linear-gradient(180deg,transparent 55%,rgba(13,148,136,.12)),url('/assets/hero-bg.webp') center/cover no-repeat;opacity:var(--imgop);filter:saturate(1.12) contrast(1.04) brightness(1.03);pointer-events:none}body::after{content:'';position:fixed;width:420px;height:420px;border-radius:50%;inset-inline-start:-170px;top:10%;border:56px solid rgba(95,201,184,.12);pointer-events:none}
.card{position:relative;background:var(--glass);transition:background-color .45s,border-color .45s;backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);
border:1px solid var(--border);border-radius:28px;padding:42px 34px;width:min(92vw,380px);
text-align:center;box-shadow:0 24px 60px var(--shadow);animation:pop .45s cubic-bezier(.2,1.4,.4,1)}
@keyframes pop{from{opacity:0;transform:scale(.92) translateY(14px)}to{opacity:1;transform:none}}
.logoimg{width:96px;height:96px;border-radius:26px;object-fit:cover;display:block;margin:0 auto;box-shadow:0 12px 32px var(--shadow);animation:float 3s ease-in-out infinite}
@keyframes float{0%,100%{transform:translateY(0)}50%{transform:translateY(-7px)}}
h1{font-size:26px;font-weight:900;margin:10px 0 4px}p{color:var(--muted);font-size:14px;margin:0 0 20px}
input{width:100%;padding:13px 16px;border-radius:14px;border:1px solid var(--border);
background:var(--input);color:var(--text);font-size:16px;text-align:center;outline:none;transition:.25s}
input:focus{border-color:#2bb3a3;box-shadow:0 0 0 4px rgba(43,179,163,.22);transform:scale(1.02)}
button{width:100%;margin-top:14px;padding:13px;border:0;border-radius:14px;cursor:pointer;
background:linear-gradient(135deg,#0d9488,#2bb3a3);color:#fff;font-size:16px;font-weight:700;transition:.2s}
button:hover{transform:translateY(-2px);box-shadow:0 10px 24px rgba(13,148,136,.38)}
button:active{transform:scale(.97)}
.themebtn{position:absolute;top:14px;inset-inline-end:14px;width:42px;height:42px;margin:0;padding:0;border-radius:50%;
background:var(--glass);border:1px solid var(--border);color:var(--text);font-size:19px;display:grid;place-items:center}
.themebtn:hover{box-shadow:none}
.err{color:#e8a458;font-size:14px;min-height:20px;margin-top:12px}
.shake{animation:shake .4s}@keyframes shake{0%,100%{transform:none}25%{transform:translateX(7px)}75%{transform:translateX(-7px)}}
h1{font-size:30px}
.card>*{animation:float-in .55s cubic-bezier(.22,1,.36,1) both}
.card>*:nth-child(2){animation-delay:40ms}.card>*:nth-child(3){animation-delay:110ms}
.card>*:nth-child(4){animation-delay:180ms}.card>*:nth-child(5){animation-delay:250ms}
.card>*:nth-child(6){animation-delay:320ms}.card>*:nth-child(7){animation-delay:390ms}
@keyframes float-in{from{opacity:0;transform:translateY(16px) scale(.99)}to{opacity:1;transform:none}}
body::before{inset:-4%}
@media (prefers-reduced-motion:reduce){.card>*,.logoimg{animation:none!important}}

</style></head><body>
<div class="card" id="card">
<button class="themebtn" id="themeBtn" aria-label="تبديل الوضع الليلي والنهاري" title="الوضع الليلي / النهاري"></button>
<img class="logoimg" src="/assets/logo.webp" alt="شعار درايف الميكاترونكس">
<h1>درايف الميكاترونكس</h1>
<p>اكتب اسمك وكود الدخول لعرض المواد والملفات</p>
<input id="nm" type="text" placeholder="الاسم" autocomplete="name" style="margin-bottom:12px">
<input id="pw" type="password" placeholder="كود الدخول" autocomplete="current-password">
<button id="go">تسجيل الدخول</button>
<div class="err" id="err"></div>
</div>
<script>
const pw=document.getElementById('pw'),nm=document.getElementById('nm'),err=document.getElementById('err'),card=document.getElementById('card');
async function login(){
  if(!nm.value.trim()){err.textContent='من فضلك اكتب اسمك أولاً';nm.focus();return;}
  const r=await fetch('/api/site/login',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({name:nm.value.trim(),password:pw.value})});
  if(r.ok){location.href='/';}
  else{const d=await r.json().catch(()=>({}));err.textContent=d.error||'الكود غير صحيح، حاول مرة أخرى';card.classList.remove('shake');void card.offsetWidth;card.classList.add('shake');}
}
document.getElementById('go').onclick=login;
pw.addEventListener('keydown',e=>{if(e.key==='Enter')login();});
nm.addEventListener('keydown',e=>{if(e.key==='Enter')pw.focus();});
nm.focus();
const themeBtn=document.getElementById('themeBtn');
function paintTheme(){themeBtn.textContent=document.documentElement.dataset.theme==='light'?'🌙':'☀️'}
themeBtn.onclick=function(){const next=document.documentElement.dataset.theme==='light'?'dark':'light';
document.documentElement.dataset.theme=next;try{localStorage.setItem('theme',next)}catch(e){}paintTheme();};
paintTheme();
</script></body></html>`;

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function maintenancePage() {
  const note = settings.announcement
    ? `<p style="color:#5f7a78">${escapeHtml(settings.announcement)}</p>` : '';
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>درايف الميكاترونكس — صيانة</title>
<link rel="icon" type="image/webp" href="/assets/logo.webp">
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
font-family:system-ui,'Segoe UI',Tahoma,sans-serif;background:#f2f8f7;color:#21383a;text-align:center}
.card{background:#fff;border:1px solid rgba(20,120,110,.22);border-radius:24px;padding:40px 32px;
width:min(92vw,380px);box-shadow:0 20px 50px rgba(40,110,105,.18)}
img{width:88px;height:88px;border-radius:24px;object-fit:cover}
h1{font-size:24px;margin:14px 0 6px}p{color:#5f7a78;font-size:15px;line-height:1.8;margin:0 0 8px}
a{display:inline-block;margin-top:16px;color:#0d9488;font-weight:700;text-decoration:none}</style>
</head><body><div class="card">
<img src="/assets/logo.webp" alt="شعار درايف الميكاترونكس">
<h1>الموقع في صيانة حالياً</h1>
<p>بنجهز تحديثات على درايف الميكاترونكس، ارجع بعد شوية وهتلاقي كل المواد والملفات جاهزة.</p>
${note}
<a href="/login">تسجيل الدخول</a>
</div></body></html>`;
}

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

const STATS_PATH = path.join(ROOT, 'stats.json');
let stats = { subjects: {}, files: {} };
try { const d = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8')); if (d && d.subjects && d.files) stats = d; } catch (_) {}
let statsTimer = null;
function saveStats() { clearTimeout(statsTimer);
  statsTimer = setTimeout(() => { try { fs.writeFileSync(STATS_PATH, JSON.stringify(stats)); } catch (_) {} }, 1500); }
function trackOpen(kind, id) { const bucket = kind === 'subject' ? stats.subjects : stats.files;
  const e = bucket[id] || (bucket[id] = { opens: 0, downloads: 0, last: null });
  e.opens++; e.last = new Date().toISOString(); saveStats(); }
function trackDownload(id) { const e = stats.files[id] || (stats.files[id] = { opens: 0, downloads: 0, last: null });
  e.downloads++; e.last = new Date().toISOString(); saveStats(); }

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
function jsonCached(req, res, obj) {
  const body = JSON.stringify(obj);
  const etag = '"' + crypto.createHash('sha1').update(body).digest('hex') + '"';
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); return res.end(); }
  const headers = { 'Content-Type': 'application/json; charset=utf-8', ETag: etag,
    'Cache-Control': 'private, max-age=60, must-revalidate' };
  if (body.length > 1024 && /gzip/.test(req.headers['accept-encoding'] || '')) {
    headers['Content-Encoding'] = 'gzip'; headers.Vary = 'Accept-Encoding';
    res.writeHead(200, headers); return res.end(zlib.gzipSync(body));
  }
  res.writeHead(200, headers); return res.end(body);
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

const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/manifest+json' };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    // ---- viewer gate ----
    if (p === '/assets/hero-bg.webp' || p === '/assets/logo.webp' || p === '/favicon.ico') {
      const fp = path.join(PUBLIC_DIR, 'assets', p === '/assets/hero-bg.webp' ? 'hero-bg.webp' : 'logo.webp');
      if (fs.existsSync(fp)) { res.writeHead(200, { 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=86400' }); return fs.createReadStream(fp).pipe(res); }
      res.writeHead(404); return res.end();
    }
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
      const grant = (codeId, expiresAt, cookieMaxAge, asAdmin) => {
        recordVisitor(req, name);
        const maxAge = expiresAt
          ? Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000))
          : (cookieMaxAge || 2592000);
        const cookies = [
          `site=${siteCookieValue(name, codeId, expiresAt)}; HttpOnly; Path=/; Max-Age=${maxAge}; SameSite=Lax`,
        ];
        if (asAdmin) {
          cookies.push(`admin=${adminCookieValue()}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`);
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': cookies,
        });
        return res.end(JSON.stringify({ ok: true, admin: !!asAdmin }));
      };
      // Admin code on the main login page: full admin session, no separate tab.
      if (ADMIN_PASSWORD && entered === ADMIN_PASSWORD) return grant('master', null, null, true);
      if (entered === SITE_PASSWORD) return grant('master', null);
      const code = accessCodes.find(c => c.code === entered);
      if (code) {
        const status = codeStatus(code);
        if (status === 'revoked') return json(res, 401, { error: 'هذا الكود ملغي، تواصل مع الأدمن للحصول على كود جديد' });
        if (status === 'expired') return json(res, 401, { error: 'انتهت صلاحية هذا الكود، تواصل مع الأدمن لتجديده' });
        if (!admitCodeSession(code, name, clientIp(req))) {
          return json(res, 403, { error: 'هذا الكود مستخدم حالياً على الحد الأقصى المسموح من الجلسات، انتظر قليلاً أو تواصل مع الأدمن' });
        }
        code.use_count = (code.use_count || 0) + 1;
        code.last_used_at = new Date().toISOString();
        code.last_used_by = name;
        saveCodes();
        return grant(code.id, code.expires_at, code.expires_at ? null : 31536000); // lifetime code: 1-year cookie
      }
      return json(res, 401, { error: 'الكود غير صحيح، حاول مرة أخرى' });
    }
    if (p === '/api/site/logout' && req.method === 'POST') {
      const session = viewerSession(req);
      if (session) dropCodeSession(session.codeId, session.name, clientIp(req));
      res.writeHead(200, { 'Content-Type': 'application/json',
        'Set-Cookie': ['site=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax','admin=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax'] });
      return res.end(JSON.stringify({ ok: true }));
    }
    // Maintenance mode: non-admins get a maintenance page / 503. Login and
    // logout stay reachable so the admin can still sign in and anyone can
    // sign out; a signed-in admin passes through normally.
    if (settings.maintenance && !isAdmin(req) && p !== '/api/admin/login') {
      if (p.startsWith('/api/')) {
        return json(res, 503, { error: 'الموقع في صيانة حالياً، حاول مرة أخرى بعد قليل' });
      }
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(maintenancePage());
    }
    if (!isViewer(req) && p !== '/api/admin/login') {
      if (p.startsWith('/api/')) return json(res, 401, { error: 'site password required' });
      res.writeHead(302, { Location: '/login' });
      return res.end();
    }

    if (p === '/api/site/heartbeat' && req.method === 'POST') {
      const session = viewerSession(req);
      if (session) {
        touchPresence(req, session.name);
        touchCodeSession(session.codeId, session.name, clientIp(req));
      }
      return json(res, 200, { ok: true });
    }

    // ---- public API ----
    if (p === '/api/catalog') return jsonCached(req, res, publicCatalog());

    if (p === '/api/site/info' && req.method === 'GET') {
      const viewer = viewerName(req);
      const hits = allFiles();
      const recent = [...hits]
        .sort((a, b) => String(b.file.added_at || '').localeCompare(String(a.file.added_at || '')))
        .slice(0, 8).map(hit => fileSummary(hit, viewer));
      const popular = hits
        .map(hit => fileSummary(hit, viewer))
        .filter(f => f.opens + f.downloads > 0)
        .sort((a, b) => (b.opens + b.downloads) - (a.opens + a.downloads))
        .slice(0, 8);
      const pinned = settings.pinned.map(id => {
        const subject = catalog.subjects.find(s => s.id === id);
        if (subject) {
          return { type: 'subject', id: subject.id, name: subject.name,
            level: subject.level, semester: subject.semester,
            info: coursesInfo[subject.name] || null };
        }
        const hit = findFile(id);
        return hit ? { type: 'file', ...fileSummary(hit, viewer) } : null;
      }).filter(Boolean);
      const ratings = {};
      for (const hit of hits) {
        const summary = ratingSummary(hit.file.key, viewer);
        if (summary.count) ratings[hit.file.key] = summary;
      }
      const categories = classificationFor(null, viewer)
        .map(({ id, label, count }) => ({ id, label, count }));
      return json(res, 200, {
        viewerName: viewer,
        announcement: settings.announcement,
        maintenance: settings.maintenance,
        pinned, recent, popular, ratings, categories,
      });
    }

    // File classification filters: per subject (?subject=<id>) with files,
    // or overall category counts when no subject is given.
    if (p === '/api/classify' && req.method === 'GET') {
      const viewer = viewerName(req);
      const subjectId = u.searchParams.get('subject') || '';
      if (subjectId && !catalog.subjects.some(s => s.id === subjectId)) {
        return json(res, 404, { error: 'المادة غير موجودة' });
      }
      const categories = classificationFor(subjectId || null, viewer);
      return json(res, 200, {
        subjectId: subjectId || null,
        categories: subjectId ? categories
          : categories.map(({ id, label, count }) => ({ id, label, count })),
      });
    }

    if (p === '/api/rate' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 4096)).toString('utf8') || '{}');
      const key = String(body.key || '');
      const stars = Number(body.stars);
      if (!findFile(key)) return json(res, 404, { error: 'الملف غير موجود' });
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
        return json(res, 400, { error: 'التقييم يجب أن يكون من 1 إلى 5 نجوم' });
      }
      const by = viewerName(req) || 'الأدمن';
      const entry = settings.ratings[key] || (settings.ratings[key] = { sum: 0, count: 0, by: {} });
      entry.by = entry.by || {};
      if (entry.by[by]) entry.sum += stars - entry.by[by]; // re-rating replaces
      else { entry.sum += stars; entry.count++; }
      entry.by[by] = stars;
      saveSettings();
      return json(res, 200, { ok: true, rating: ratingSummary(key, by) });
    }

    if (p === '/api/request-file' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
      const title = String(body.title || '').trim().slice(0, 200);
      if (!title) return json(res, 400, { error: 'اكتب اسم الملف أو المادة المطلوبة' });
      const entry = {
        id: 'r' + crypto.randomBytes(8).toString('hex'),
        title,
        details: String(body.details || '').trim().slice(0, 1000),
        by: viewerName(req) || 'الأدمن',
        time: new Date().toISOString(),
        done: false,
      };
      settings.requests.push(entry);
      if (settings.requests.length > 500) settings.requests = settings.requests.slice(-500);
      saveSettings();
      return json(res, 200, { ok: true, request: entry });
    }

    if (p === '/api/folder-zip' && req.method === 'GET') {
      const subjectId = u.searchParams.get('subject') || '';
      let folderPath = [];
      try { folderPath = JSON.parse(u.searchParams.get('path') || '[]'); } catch (_) {}
      if (!Array.isArray(folderPath)) folderPath = [];
      folderPath = folderPath.map(String);
      const target = getFolder(subjectId, folderPath);
      if (!target) return json(res, 404, { error: 'المجلد غير موجود' });
      const collected = [];
      for (const hit of walkFiles(target.node, target.subject, folderPath)) collected.push(hit);
      const MAX_ZIP_FILES = 60;
      const MAX_ZIP_BYTES = 200 * 1024 * 1024;
      const failed = [];
      const entries = [];
      const usedNames = new Set();
      let totalBytes = 0;
      for (const hit of collected.slice(0, MAX_ZIP_FILES)) {
        const rel = [...hit.folderPath.slice(folderPath.length), hit.file.name]
          .map(part => String(part).replace(/[\\/:*?"<>|]/g, '_'))
          .join('/');
        const fetched = await fetchFileBuffer(hit.file);
        if (!fetched.buf) { failed.push(`${rel} — ${fetched.error}`); continue; }
        if (totalBytes + fetched.buf.length > MAX_ZIP_BYTES) {
          failed.push(`${rel} — تجاوز الحجم الكلي المسموح لملف ZIP واحد`);
          continue;
        }
        totalBytes += fetched.buf.length;
        let entryName = rel;
        for (let n = 2; usedNames.has(entryName); n++) {
          const dot = rel.lastIndexOf('.');
          entryName = dot > 0 ? `${rel.slice(0, dot)} (${n})${rel.slice(dot)}` : `${rel} (${n})`;
        }
        usedNames.add(entryName);
        entries.push({ name: entryName, data: fetched.buf });
        trackDownload(hit.file.key);
      }
      for (const hit of collected.slice(MAX_ZIP_FILES)) {
        const rel = [...hit.folderPath.slice(folderPath.length), hit.file.name].join('/');
        failed.push(`${rel} — لم يُضمَّن لأن الحد الأقصى ${MAX_ZIP_FILES} ملفاً في المرة الواحدة`);
      }
      if (!collected.length) failed.push('هذا المجلد فارغ، لا توجد ملفات لتنزيلها.');
      if (failed.length) {
        entries.push({
          name: 'ملفات-تعذر-تنزيلها.txt',
          data: Buffer.from('الملفات التالية لم تُضمَّن في هذا الملف المضغوط:\n\n' +
            failed.join('\n') + '\n', 'utf8'),
        });
      }
      const zip = makeZip(entries);
      const zipName = (folderPath[folderPath.length - 1] || target.subject.name || 'folder')
        .replace(/[\\/:*?"<>|]/g, '_') + '.zip';
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
        'Content-Length': zip.length,
      });
      return res.end(zip);
    }

    if (p === '/api/track' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 4096)).toString('utf8') || '{}');
      if (body.kind === 'subject' && catalog.subjects.some(x => x.id === body.id)) trackOpen('subject', body.id);
      else if (body.kind === 'file' && findFile(body.id)) trackOpen('file', body.id);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/search') {
      const q = normalize(u.searchParams.get('q') || '');
      const typeFilter = u.searchParams.get('type') || 'all';
      if (!q) return json(res, 200, { results: [] });
      const results = [];
      for (const s of catalog.subjects) {
        const info = coursesInfo[s.name] || {};
        if (typeFilter === 'all' && (normalize(s.name).includes(q) ||
            normalize(info.code || '').includes(q) || normalize(info.about || '').includes(q))) {
          results.push({ type: 'subject', subjectId: s.id, subjectName: s.name, level: s.level, semester: s.semester });
        }
        const walkFolders = (node, folderPath) => {
          for (const [name, child] of Object.entries(node.folders || {})) {
            if (typeFilter === 'all' && normalize(name).includes(q)) {
              results.push({ type: 'folder', subjectId: s.id, subjectName: s.name, folderPath: [...folderPath, name], name });
            }
            walkFolders(child, [...folderPath, name]);
          }
        };
        walkFolders(s, []);
        for (const { file, folderPath } of walkFiles(s, s, [])) {
          const ext = (file.name.split('.').pop() || '').toLowerCase();
          const ftype = ext === 'pdf' ? 'pdf'
            : ['png','jpg','jpeg','gif','webp','svg'].includes(ext) ? 'image'
            : ['mp4','mkv','mov','webm'].includes(ext) ? 'video' : 'other';
          if ((typeFilter === 'all' || typeFilter === ftype) && normalize(file.name).includes(q)) {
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

      if (p === '/api/admin/stats') {
        const topSubjects = Object.entries(stats.subjects)
          .map(([id, v]) => { const sub = catalog.subjects.find(x => x.id === id);
            return sub ? { id, name: sub.name, opens: v.opens, last: v.last } : null; })
          .filter(Boolean).sort((a, b) => b.opens - a.opens).slice(0, 10);
        const topFiles = Object.entries(stats.files)
          .map(([key, v]) => { const hit = findFile(key);
            return hit ? { key, name: hit.file.name, subjectName: hit.subject.name,
              opens: v.opens, downloads: v.downloads, last: v.last } : null; })
          .filter(Boolean).sort((a, b) => (b.opens + b.downloads) - (a.opens + a.downloads)).slice(0, 15);
        const sum = (obj, field) => Object.values(obj)
          .reduce((total, v) => total + (v[field] || 0), 0);
        const now = Date.now();
        const totals = {
          subjects: catalog.subjects.length,
          files: allFiles().length,
          opens: sum(stats.subjects, 'opens') + sum(stats.files, 'opens'),
          downloads: sum(stats.files, 'downloads'),
          visitors: visitors.length,
          visitorsUnique: new Set(visitors.map(v => v.name)).size,
          activeNow: [...presence.values()]
            .filter(p => now - Date.parse(p.lastSeen) < 75000).length,
          codes: accessCodes.length,
          codesActive: accessCodes.filter(c => codeStatus(c) === 'active').length,
          requests: settings.requests.length,
          requestsOpen: settings.requests.filter(r => !r.done).length,
        };
        return json(res, 200, { totals, topSubjects, topFiles });
      }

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
          return json(res, 400, { error: 'المدة يجب أن تكون عدد أيام من 1 إلى 3650 أو مدى الحياة' });
        }
        // Omar can write his own custom code, or leave it empty for a random one.
        let code = String(body.code || '').trim();
        if (code) {
          if (code.length < 4 || code.length > 64 || !/^[\p{L}\p{N}._-]+$/u.test(code)) {
            return json(res, 400, { error: 'الكود المخصص يجب أن يكون من 4 إلى 64 حرفاً أو رقماً، دون مسافات (يُسمح بـ - و _ و .)' });
          }
          if (code === SITE_PASSWORD || (ADMIN_PASSWORD && code === ADMIN_PASSWORD)) {
            return json(res, 409, { error: 'هذا الكود مستخدم بالفعل ككود رئيسي، اختر كوداً آخر' });
          }
          if (accessCodes.some(c => c.code === code)) {
            return json(res, 409, { error: 'هذا الكود موجود بالفعل، اختر كوداً آخر أو ولّد كوداً عشوائياً' });
          }
        } else {
          do { code = generateCode(); } while (accessCodes.some(c => c.code === code));
        }
        let maxSessions = null; // null = بدون حد للجلسات
        if (body.maxSessions !== undefined && body.maxSessions !== null && body.maxSessions !== '') {
          maxSessions = Number(body.maxSessions);
          if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 100) {
            return json(res, 400, { error: 'حد الجلسات يجب أن يكون عدداً من 1 إلى 100 أو يُترك فارغاً لعدم وجود حد' });
          }
        }
        const now = new Date();
        const entry = {
          id: 'c' + crypto.randomBytes(8).toString('hex'),
          code,
          label: String(body.label || '').trim().slice(0, 80),
          days,
          maxSessions,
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

      if (p === '/api/admin/codes/bulk' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
        const count = Number(body.count);
        if (!Number.isInteger(count) || count < 1 || count > 100) {
          return json(res, 400, { error: 'عدد الأكواد يجب أن يكون من 1 إلى 100' });
        }
        const lifetime = body.days === 'lifetime' || body.lifetime === true;
        const days = lifetime ? null : Number(body.days);
        if (!lifetime && (!Number.isInteger(days) || days < 1 || days > 3650)) {
          return json(res, 400, { error: 'المدة يجب أن تكون عدد أيام من 1 إلى 3650 أو مدى الحياة' });
        }
        let maxSessions = null;
        if (body.maxSessions !== undefined && body.maxSessions !== null && body.maxSessions !== '') {
          maxSessions = Number(body.maxSessions);
          if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 100) {
            return json(res, 400, { error: 'حد الجلسات يجب أن يكون عدداً من 1 إلى 100 أو يُترك فارغاً لعدم وجود حد' });
          }
        }
        const now = new Date();
        const created = [];
        for (let i = 0; i < count; i++) {
          let code;
          do { code = generateCode(); } while (accessCodes.some(c => c.code === code));
          const entry = {
            id: 'c' + crypto.randomBytes(8).toString('hex'),
            code,
            label: String(body.label || '').trim().slice(0, 80),
            days,
            maxSessions,
            created_at: now.toISOString(),
            expires_at: lifetime ? null : new Date(now.getTime() + days * 86400000).toISOString(),
            revoked: false,
            use_count: 0,
            last_used_at: null,
            last_used_by: null,
          };
          accessCodes.push(entry);
          created.push(publicCode(entry));
        }
        saveCodes();
        return json(res, 200, { ok: true, codes: created });
      }

      // ---- site settings / pin / exports / requests ----
      if (p === '/api/admin/settings' && req.method === 'GET') {
        return json(res, 200, {
          announcement: settings.announcement,
          maintenance: settings.maintenance,
          pinned: settings.pinned,
          requests: settings.requests.length,
          requestsOpen: settings.requests.filter(r => !r.done).length,
        });
      }
      if (p === '/api/admin/settings' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
        if (body.announcement !== undefined) {
          settings.announcement = String(body.announcement || '').trim().slice(0, 500);
        }
        if (body.maintenance !== undefined) settings.maintenance = !!body.maintenance;
        saveSettings();
        return json(res, 200, { ok: true,
          announcement: settings.announcement, maintenance: settings.maintenance });
      }
      if (p === '/api/admin/pin' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 4096)).toString('utf8') || '{}');
        const id = String(body.id || '');
        if (!catalog.subjects.some(s => s.id === id) && !findFile(id)) {
          return json(res, 404, { error: 'المادة أو الملف غير موجود' });
        }
        const i = settings.pinned.indexOf(id);
        if (i === -1) settings.pinned.push(id); else settings.pinned.splice(i, 1);
        saveSettings();
        return json(res, 200, { ok: true, pinned: settings.pinned, isPinned: i === -1 });
      }
      if (p === '/api/admin/export/visitors.csv' && req.method === 'GET') {
        const cell = v => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
        const rows = [['name', 'time', 'ip', 'device', 'os', 'browser', 'user_agent']];
        for (const v of visitors) {
          const d = deviceInfo(v.ua);
          rows.push([v.name, v.time, v.ip, d.type, d.os, d.browser, v.ua]);
        }
        const csv = '﻿' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="visitors.csv"',
        });
        return res.end(csv);
      }
      if (p === '/api/admin/backup/catalog.json' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="catalog.json"',
        });
        return res.end(JSON.stringify(catalog, null, 1));
      }
      if (p === '/api/admin/requests' && req.method === 'GET') {
        return json(res, 200, { requests: [...settings.requests].reverse() });
      }
      m = p.match(/^\/api\/admin\/requests\/([a-z0-9]+)\/(done|delete)$/);
      if (m && req.method === 'POST') {
        const i = settings.requests.findIndex(r => r.id === m[1]);
        if (i === -1) return json(res, 404, { error: 'الطلب غير موجود' });
        if (m[2] === 'done') {
          settings.requests[i].done = !settings.requests[i].done;
          saveSettings();
          return json(res, 200, { ok: true, request: settings.requests[i] });
        }
        settings.requests.splice(i, 1);
        saveSettings();
        return json(res, 200, { ok: true });
      }

      // ---- subjects ----
      if (p === '/api/admin/subject' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
        const name = String(body.name || '').trim().slice(0, 200);
        if (!name) return json(res, 400, { error: 'اكتب اسم المادة' });
        if (catalog.subjects.some(s => s.name === name)) {
          return json(res, 409, { error: 'توجد مادة بهذا الاسم بالفعل' });
        }
        const maxNumeric = catalog.subjects.reduce((max, s) => {
          const n = /^s(\d+)$/.exec(s.id);
          return n ? Math.max(max, Number(n[1])) : max;
        }, 0);
        let id = 's' + (maxNumeric + 1);
        while (catalog.subjects.some(s => s.id === id)) id = 's' + crypto.randomBytes(4).toString('hex');
        const subject = {
          id, name,
          level: String(body.level || '').trim().slice(0, 40),
          semester: Number(body.semester) || 1,
          files: [], folders: {},
        };
        catalog.subjects.push(subject);
        coursesInfo[name] = {
          code: String(body.code || '').trim().slice(0, 40),
          category: String(body.category || 'general').trim().slice(0, 40) || 'general',
          about: String(body.about || '').trim().slice(0, 1000),
          credit_hours: body.hours === undefined || body.hours === null || body.hours === ''
            ? null : Number(body.hours),
        };
        saveCatalog();
        saveCoursesInfo();
        return json(res, 200, { ok: true, subject: { id, name, level: subject.level,
          semester: subject.semester, info: coursesInfo[name] } });
      }
      m = p.match(/^\/api\/admin\/subject\/([A-Za-z0-9_-]+)$/);
      if (m && (req.method === 'PUT' || req.method === 'DELETE')) {
        const i = catalog.subjects.findIndex(s => s.id === m[1]);
        if (i === -1) return json(res, 404, { error: 'المادة غير موجودة' });
        const subject = catalog.subjects[i];
        if (req.method === 'DELETE') {
          const filesCount = [...walkFiles(subject, subject, [])].length;
          catalog.subjects.splice(i, 1);
          delete coursesInfo[subject.name];
          settings.pinned = settings.pinned.filter(id => id !== subject.id);
          saveCatalog();
          saveCoursesInfo();
          saveSettings();
          return json(res, 200, { ok: true, removedFiles: filesCount });
        }
        const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
        const oldName = subject.name;
        if (body.name !== undefined) {
          const name = String(body.name || '').trim().slice(0, 200);
          if (!name) return json(res, 400, { error: 'اكتب اسم المادة' });
          if (name !== oldName && catalog.subjects.some(s => s.name === name)) {
            return json(res, 409, { error: 'توجد مادة بهذا الاسم بالفعل' });
          }
          subject.name = name;
        }
        if (body.level !== undefined) subject.level = String(body.level || '').trim().slice(0, 40);
        if (body.semester !== undefined) subject.semester = Number(body.semester) || subject.semester;
        const info = coursesInfo[oldName] || { code: '', category: 'general', about: '', credit_hours: null };
        if (body.code !== undefined) info.code = String(body.code || '').trim().slice(0, 40);
        if (body.about !== undefined) info.about = String(body.about || '').trim().slice(0, 1000);
        if (body.category !== undefined) info.category = String(body.category || 'general').trim().slice(0, 40) || 'general';
        if (body.hours !== undefined) {
          info.credit_hours = body.hours === null || body.hours === '' ? null : Number(body.hours);
        }
        if (subject.name !== oldName) delete coursesInfo[oldName];
        coursesInfo[subject.name] = info;
        saveCatalog();
        saveCoursesInfo();
        return json(res, 200, { ok: true, subject: { id: subject.id, name: subject.name,
          level: subject.level, semester: subject.semester, info } });
      }

      // ---- folder rename / delete ----
      if ((p === '/api/admin/folder/rename' || p === '/api/admin/folder/delete') &&
          req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
        let folderPath = Array.isArray(body.path) ? body.path.map(String) : [];
        if (body.oldName) folderPath = [...folderPath, String(body.oldName)];
        if (!folderPath.length) return json(res, 400, { error: 'حدد المجلد المطلوب' });
        const parent = getFolder(body.subject, folderPath.slice(0, -1));
        const oldName = folderPath[folderPath.length - 1];
        if (!parent || !(parent.node.folders || {})[oldName]) {
          return json(res, 404, { error: 'المجلد غير موجود' });
        }
        if (p === '/api/admin/folder/delete') {
          const node = parent.node.folders[oldName];
          const filesCount = [...walkFiles(node, parent.subject, folderPath)].length;
          delete parent.node.folders[oldName];
          saveCatalog();
          return json(res, 200, { ok: true, removedFiles: filesCount });
        }
        const newName = String(body.newName || body.name || '').trim().slice(0, 200);
        if (!newName || newName.includes('/')) return json(res, 400, { error: 'اسم المجلد غير صحيح' });
        if (newName !== oldName && parent.node.folders[newName]) {
          return json(res, 409, { error: 'يوجد مجلد بهذا الاسم بالفعل' });
        }
        if (newName !== oldName) {
          const rebuilt = {};
          for (const [key, value] of Object.entries(parent.node.folders)) {
            rebuilt[key === oldName ? newName : key] = value;
          }
          parent.node.folders = rebuilt;
          saveCatalog();
        }
        return json(res, 200, { ok: true, path: [...folderPath.slice(0, -1), newName] });
      }

      // ---- file rename / move ----
      m = p.match(/^\/api\/admin\/file\/([a-z0-9]+)\/(rename|move)$/);
      if (m && req.method === 'POST') {
        const hit = findFile(m[1]);
        if (!hit) return json(res, 404, { error: 'الملف غير موجود' });
        const body = JSON.parse((await readBody(req, 10240)).toString('utf8') || '{}');
        if (m[2] === 'rename') {
          const name = String(body.name || body.newName || '').trim().slice(0, 300);
          if (!name || name.includes('/')) return json(res, 400, { error: 'اسم الملف غير صحيح' });
          hit.file.name = name;
          hit.file.kind = kindOf(name);
          saveCatalog();
          return json(res, 200, { ok: true, file: { key: hit.file.key, name } });
        }
        const destPath = Array.isArray(body.path) ? body.path.map(String) : [];
        const dest = getFolder(body.subject, destPath);
        if (!dest) return json(res, 404, { error: 'مجلد الوجهة غير موجود' });
        const source = getFolder(hit.subject.id, hit.folderPath);
        const index = (source.node.files || []).findIndex(f => f.key === m[1]);
        if (index === -1) return json(res, 404, { error: 'الملف غير موجود' });
        const [file] = source.node.files.splice(index, 1);
        dest.node.files = dest.node.files || [];
        dest.node.files.push(file);
        saveCatalog();
        return json(res, 200, { ok: true, subject: body.subject, path: destPath });
      }

      if (p === '/api/admin/storage') {
        const destinations = [
          { id: 'r2', label: 'سحابة R2', enabled: R2_ENABLED },
          { id: 'drive', label: 'جوجل درايف', enabled: DRIVE_ENABLED },
          { id: 'repo', label: 'مستودع المشروع', enabled: !!GITHUB_TOKEN },
        ];
        const first = destinations.find(d => d.enabled);
        return json(res, 200, first
          ? { mode: first.id, durable: true, destinations,
              message: `التخزين: ${first.label} ✅ تُحفظ الملفات المرفوعة بشكل دائم، ويمكنك تغيير وجهة الرفع من الأسفل` }
          : { mode: 'local', durable: false, destinations,
              message: '⚠️ التخزين السحابي غير مُفعَّل، ستُحفظ الملفات مؤقتاً على الخادم وقد تضيع عند إعادة النشر' });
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
          return json(res, 413, { error: `حجم الملف أكبر من الحد المسموح للرفع (${MAX_UPLOAD / 1024 / 1024}MB)` });
        }
        const key = 'f' + crypto.randomBytes(8).toString('hex');
        const entry = {
          key, name: part.filename, kind: kindOf(part.filename),
          size: part.data.length,
          added_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
        };
        let warning = null;
        const dest = u.searchParams.get('dest') || '';
        if (dest === 'r2' && !R2_ENABLED) {
          return json(res, 503, { error: 'سحابة R2 غير مُفعَّلة في إعدادات الاستضافة' });
        }
        if (dest === 'drive' && !DRIVE_ENABLED) {
          return json(res, 503, { error: 'جوجل درايف غير مُفعَّل في إعدادات الاستضافة' });
        }
        if (dest === 'repo' && !GITHUB_TOKEN) {
          return json(res, 503, { error: 'مستودع المشروع غير مُفعَّل في إعدادات الاستضافة' });
        }
        if (dest === 'r2' || (!dest && R2_ENABLED)) {
          try {
            entry.r2_key = await r2Upload(key, part.filename, part.data);
          } catch (_) {
            return json(res, 502, { error: 'تعذّر حفظ الملف في سحابة R2، تحقق من مفاتيح التخزين' });
          }
        } else if (dest === 'drive' || (!dest && DRIVE_ENABLED)) {
          try {
            entry.drive_id = await driveUpload(part.filename, part.data);
          } catch (_) {
            return json(res, 502, { error: 'تعذّر حفظ الملف في جوجل درايف، تحقق من إعدادات الربط' });
          }
        } else if (GITHUB_TOKEN) {
          try {
            entry.github_path = await githubUpload(key, part.filename, part.data);
          } catch (_) {
            return json(res, 502, { error: 'تعذّر حفظ الملف في مستودع المشروع، تحقق من مفتاح الرفع' });
          }
        } else {
          fs.mkdirSync(UPLOADS_DIR, { recursive: true });
          entry.local_path = `${key}-${safeRepoName(part.filename)}`;
          fs.writeFileSync(path.join(UPLOADS_DIR, entry.local_path), part.data);
          warning = 'حُفظ مؤقتاً على الخادم، فعِّل التخزين السحابي ليكون الحفظ دائماً';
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
          if (f.r2_key && R2_ENABLED) { try { await r2Delete(f.r2_key); } catch (_) {} }
          if (f.drive_id && DRIVE_ENABLED) { try { await driveDelete(f.drive_id); } catch (_) {} }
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

    if (p.startsWith('/api/')) return json(res, 404, { error: 'المسار غير موجود' });

    // ---- static / SPA ----
    const filePath = p === '/' ? path.join(PUBLIC_DIR, 'index.html')
      : path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath);
      const cache = ext === '.html' ? 'no-cache' : 'public, max-age=86400';
      if (ext === '.html' && /gzip/.test(req.headers['accept-encoding'] || '')) {
        res.writeHead(200, { 'Content-Type': STATIC_TYPES[ext], 'Cache-Control': cache,
          'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
        return fs.createReadStream(filePath).pipe(zlib.createGzip()).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': STATIC_TYPES[ext] || 'application/octet-stream', 'Cache-Control': cache });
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
