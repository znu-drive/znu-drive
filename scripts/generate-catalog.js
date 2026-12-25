#!/usr/bin/env node
// Generates catalog.json from the ZNU bot's data.json.
// Usage: node scripts/generate-catalog.js [path-to-data.json]
// Default source: ~/workspace/znu-bot/data.json (local) — on Render the
// committed catalog.json is used as-is.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const src = process.argv[2] || path.join(os.homedir(), 'workspace/znu-bot/data.json');
const out = path.join(__dirname, '..', 'catalog.json');
const data = JSON.parse(fs.readFileSync(src, 'utf8'));

let counter = 0;
function fileKey(subjectId, folderPath, fileName) {
  const h = crypto.createHash('sha1')
    .update(subjectId + '|' + folderPath.join('/') + '|' + fileName + '|' + (counter++))
    .digest('hex').slice(0, 16);
  return 'f' + h;
}

function convertNode(node, subjectId, folderPath) {
  return {
    files: (node.files || []).map(f => ({
      key: fileKey(subjectId, folderPath, f.file_name || 'file'),
      name: f.file_name || 'file',
      kind: f.kind || 'document',
      added_at: f.added_at || null,
      telegram_file_id: f.file_id, // server-side only, stripped by API
    })),
    folders: Object.fromEntries(
      Object.entries(node.folders || {}).map(([name, child]) => [
        name, convertNode(child, subjectId, [...folderPath, name]),
      ])
    ),
  };
}

const subjects = Object.entries(data).map(([name, node]) => ({
  id: node.id || name,
  name,
  level: node.level || '',
  semester: node.semester || null,
  ...convertNode(node, node.id || name, []),
}));

const catalog = { generated_at: new Date().toISOString(), subjects };
fs.writeFileSync(out, JSON.stringify(catalog, null, 1));
const total = JSON.stringify(catalog).match(/"telegram_file_id"/g)?.length || 0;
console.log(`catalog.json written: ${subjects.length} subjects, ${total} files -> ${out}`);
