// الاختصارات: كلمة → أمر. كل بوت يقدر يضيف/يغيّر اختصاراته (bots.config.js أو متغير BOT_n_SHORTCUTS).
// القيمة = اسم الأمر، وممكن تلصق معه قيمة ثابتة. مثال:  'قران': 'play https://soundcloud.com/...'
const ACTIONS = ['play', 'stop', 'skip', 'pause', 'resume', 'loop', 'queue', 'np', 'volume'];
const NEEDS_ARG = new Set(['play', 'volume']); // باقي الأوامر لازم تنكتب لوحدها عشان ما تتفعّل بالغلط

const DEFAULTS = {
  'ش': 'play', 'شغل': 'play', 'شغّل': 'play', 'تشغيل': 'play', 'play': 'play',
  'وقف': 'stop', 'ستوب': 'stop', 'stop': 'stop',
  'تخطي': 'skip', 'سكب': 'skip', 'عدي': 'skip', 'skip': 'skip',
  'مؤقت': 'pause', 'بوز': 'pause', 'pause': 'pause',
  'كمل': 'resume', 'استمر': 'resume', 'resume': 'resume',
  'تكرار': 'loop', 'لوب': 'loop', 'loop': 'loop',
  'قائمة': 'queue', 'القائمة': 'queue', 'الطابور': 'queue', 'queue': 'queue',
  'الحين': 'np', 'الان': 'np', 'الآن': 'np', 'np': 'np',
  'صوت': 'volume', 'فوليوم': 'volume', 'vol': 'volume', 'volume': 'volume'
};

const normalize = s => String(s).toLowerCase().replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/\s+/g, ' ').trim();

// يدمج: الافتراضي ← المشترك ← اختصارات البوت. قيمة false/null = تحذف اختصار افتراضي.
function compile(...layers) {
  const merged = {};
  for (const l of layers) for (const [k, v] of Object.entries(l || {})) merged[normalize(k)] = v;
  const out = [];
  for (const [key, val] of Object.entries(merged)) {
    if (!key || !val) continue;
    const s = String(val).trim(), i = s.search(/\s/);
    const action = (i === -1 ? s : s.slice(0, i)).toLowerCase(), fixed = i === -1 ? '' : s.slice(i + 1).trim();
    if (!ACTIONS.includes(action)) { console.warn(`اختصار "${key}" فيه أمر مجهول "${action}" — اتجاهل`); continue; }
    out.push({ key, words: key.split(' ').length, action, fixed });
  }
  return out.sort((a, b) => b.words - a.words || b.key.length - a.key.length);
}

// يرجّع { action, arg } أو null لو الرسالة مو أمر
function parseCommand(content, table, prefix = '') {
  let text = String(content || '').trim();
  if (prefix) { if (!text.startsWith(prefix)) return null; text = text.slice(prefix.length).trim(); }
  if (!text) return null;
  const tokens = text.split(/\s+/);
  for (const e of table) {
    if (tokens.length < e.words || normalize(tokens.slice(0, e.words).join(' ')) !== e.key) continue;
    const rest = tokens.slice(e.words).join(' ');
    if (!NEEDS_ARG.has(e.action) && rest) return null;
    return { action: e.action, arg: e.fixed || rest };
  }
  return null;
}

// نص الداشبورد (سطر لكل اختصار):  كلمة = أمر [قيمة]   —   "كلمة = حذف" يلغي اختصار افتراضي
function parseShortcutText(text) {
  const map = {}, errors = [];
  String(text || '').split(/\r?\n/).forEach((line, i) => {
    const l = line.trim(); if (!l || l.startsWith('#')) return;
    const k = l.indexOf('=');
    const key = k > 0 ? l.slice(0, k).trim() : '', val = k > 0 ? l.slice(k + 1).trim() : '';
    if (!key || !val) return void errors.push(`سطر ${i + 1}: الصيغة  كلمة = أمر`);
    if (/^(false|حذف)$/i.test(val)) { map[key] = false; return; }
    const action = val.split(/\s+/)[0].toLowerCase();
    if (!ACTIONS.includes(action)) return void errors.push(`سطر ${i + 1}: أمر مجهول "${action}"`);
    map[key] = val;
  });
  return { map, errors };
}
const shortcutsToText = map => Object.entries(map || {}).map(([k, v]) => `${k} = ${v === false ? 'حذف' : v}`).join('\n');

module.exports = { ACTIONS, DEFAULTS, compile, parseCommand, normalize, parseShortcutText, shortcutsToText };
