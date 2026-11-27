require('dotenv').config();
const conf = require('./bots.config');
const { DEFAULTS, compile } = require('./src/shortcuts');
const store = require('./src/store');
const { startDashboard } = require('./src/dashboard');
const { findFfmpeg } = require('./src/ffmpeg');
const { MusicBot } = require('./src/MusicBot');

process.on('unhandledRejection', e => console.error('unhandledRejection:', e?.message || e));
process.on('uncaughtException', e => console.error('uncaughtException:', e?.message || e));

const ffmpeg = findFfmpeg();
console.log(ffmpeg ? 'ffmpeg: ' + ffmpeg : '⚠ ffmpeg مش موجود — شغّل npm install');
if (process.env.YTDLP_PATH) console.log('yt-dlp: ' + process.env.YTDLP_PATH);

store.load();
if (!store.writable()) console.warn('⚠ مجلد الحفظ ' + store.DIR + ' مو قابل للكتابة — اربط Disk (DATA_DIR) عشان الإعدادات ما تضيع');
const flag = (v, d) => v === undefined || v === '' ? d : !/^(0|false|no|off)$/i.test(v);
const globalVol = Number(process.env.DEFAULT_VOLUME) || 100;

function loadBots() {
  const list = [];
  for (const k of Object.keys(process.env)) {
    const m = /^BOT_(\d+)_TOKEN$/.exec(k); if (!m) continue;
    const n = +m[1], e = s => (process.env[`BOT_${n}_${s}`] || '').trim();
    const token = (process.env[k] || '').trim(); if (!token) continue;
    const saved = store.get(n); // اللي اختاره من الداشبورد يغلب BOT_n_VOICE (اختياري كقيمة افتراضية)
    const voiceId = 'voiceId' in saved ? saved.voiceId : (/^\d{15,25}$/.test(e('VOICE')) ? e('VOICE') : null);
    let own = {};
    if (e('SHORTCUTS')) { try { own = JSON.parse(e('SHORTCUTS')); } catch { console.error(`⚠ BOT_${n}_SHORTCUTS مش JSON صحيح — اتجاهل`); } }
    const bc = conf.bots?.[n] || {};
    list.push({
      index: n, token, voiceId, ffmpeg,
      name: e('NAME') || bc.name || `بوت ${n}`,
      volume: Number(e('VOLUME')) || bc.volume || globalVol,
      prefix: e('PREFIX') || conf.prefix || '',
      requireInVoice: flag(process.env.REQUIRE_IN_VOICE, true),
      userShortcuts: saved.shortcuts || {},
      baseLayers: [DEFAULTS, conf.shared, bc.shortcuts, own],
      shortcuts: compile(DEFAULTS, conf.shared, bc.shortcuts, own, saved.shortcuts)
    });
  }
  return list.sort((a, b) => a.index - b.index);
}

const cfgs = loadBots();
if (!cfgs.length) console.error('✖ ما لقيت أي بوت. ضيف BOT_1_TOKEN في المتغيرات.');
const bots = cfgs.map(c => new MusicBot(c));

(async () => {
  for (const b of bots) { // تسجيل دخول متدرّج عشان ما نضغط ديسكورد
    b.start().catch(e => console.error(`[${b.cfg.name}] فشل تسجيل الدخول: ${e.message}`));
    await new Promise(r => setTimeout(r, 1500));
  }
})();

// الداشبورد (واجهة اختيار الروم والاختصارات) + /health
const PORT = process.env.PORT || 3000, PASS = process.env.DASHBOARD_PASSWORD;
if (!PASS) console.error('✖ DASHBOARD_PASSWORD مو موجود — الداشبورد مقفول. ضيفه في المتغيرات.');
const http = require('http');
if (PASS) startDashboard({ bots, store, port: PORT, password: PASS });
else http.createServer((q, r) => { r.writeHead(q.url === '/health' ? 200 : 503); r.end(q.url === '/health' ? 'ok' : 'DASHBOARD_PASSWORD مطلوب'); }).listen(PORT);

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { // الإيقاف = الوقت الوحيد اللي يطلعون فيه
  console.log('إيقاف…'); bots.forEach(b => { try { b.client.destroy(); } catch {} }); setTimeout(() => process.exit(0), 1000);
});
