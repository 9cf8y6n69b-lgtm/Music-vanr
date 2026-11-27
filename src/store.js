// تخزين إعدادات الداشبورد (الروم + الاختصارات) في ملف JSON.
// على Render لازم Disk دايم (DATA_DIR=/data) وإلا تضيع الإعدادات عند إعادة التشغيل.
const fs = require('fs'), path = require('path');
const DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DIR, 'settings.json');
let data = { bots: {} };

function load() {
  try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
  if (!data || typeof data !== 'object' || typeof data.bots !== 'object') data = { bots: {} };
  return data;
}
const get = n => data.bots[n] || {};
function save() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
    fs.renameSync(tmp, FILE);
    return true;
  } catch (e) { console.error('⚠ ما قدرت أحفظ الإعدادات:', e.message); return false; }
}
function set(n, patch) { data.bots[n] = { ...get(n), ...patch }; return save(); }
function writable() {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.accessSync(DIR, fs.constants.W_OK); return true; } catch { return false; }
}

module.exports = { load, get, set, writable, DIR };
