const { execFile } = require('child_process');

// ───── SoundCloud (عميل واحد مشترك بين كل البوتات) ─────
let _sc = null;
const getSc = () => (_sc ||= new (require('soundcloud.ts').Soundcloud)());
async function sct(fn) {
  try { return await fn(getSc()); }
  catch (e) { if (/client ?id/i.test(String(e?.message))) { _sc = null; return fn(getSc()); } throw e; }
}

const SC_RE = /^https?:\/\/(www\.|m\.|on\.)?soundcloud\.com\//i;
const MEDIA_EXT = /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|webm|mp4|m3u8|mpga|wma)(\?|#|$)/i;
const KNOWN_SITES = /^https?:\/\/([a-z0-9-]+\.)*(youtube\.com|youtu\.be|spotify\.com|tiktok\.com|instagram\.com|twitter\.com|x\.com|twitch\.tv|facebook\.com|vimeo\.com|dailymotion\.com|bandcamp\.com|anghami\.com)\//i;

const classify = u => SC_RE.test(u) ? 'soundcloud' : MEDIA_EXT.test(u) ? 'direct' : 'page';

// يمنع الروابط الداخلية (localhost / شبكات خاصة) ويقبل http/https بس
function assertSafe(u) {
  let x; try { x = new URL(u); } catch { throw new Error('الرابط مو صحيح'); }
  if (!/^https?:$/.test(x.protocol)) throw new Error('الروابط المدعومة http/https بس');
  const h = x.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') ||
      /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) ||
      /^\[(::1?|f[cd][0-9a-f]{2}:|fe80:)/.test(h)) throw new Error('الرابط ده مش مسموح');
  return x;
}

function guessTitle(u) {
  try {
    const last = decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop() || '');
    return last.replace(MEDIA_EXT, '').replace(/[_\-.]+/g, ' ').trim() || new URL(u).hostname;
  } catch { return 'رابط صوت'; }
}
const directTrack = (url, title) => ({ title: title || guessTitle(url), author: 'رابط مباشر', dur: 0, direct: url });

const toTrack = r => ({
  title: r.title || 'بدون اسم', author: r.user?.username || '', dur: r.duration || 0,
  art: (r.artwork_url || r.user?.avatar_url || '').replace('-large', '-t500x500') || undefined, raw: r
});

// ───── yt-dlp (اختياري): يفتح يوتيوب وغيره لو حاط الملف ومعرّف YTDLP_PATH ─────
const hasYtdlp = () => !!process.env.YTDLP_PATH;
function ytdlpTrack(page) {
  return new Promise((resolve, reject) => {
    execFile(process.env.YTDLP_PATH, ['--no-playlist', '--no-warnings', '-f', 'bestaudio/best', '-J', page],
      { timeout: 45000, maxBuffer: 30 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) return reject(new Error('yt-dlp: ' + String(stderr || err.message).trim().split('\n').pop().slice(0, 200)));
        try {
          const j = JSON.parse(stdout), url = j.url || j.requested_formats?.[0]?.url;
          if (!url) throw new Error('no url');
          resolve({ title: j.title || guessTitle(page), author: j.uploader || j.channel || '', dur: (j.duration || 0) * 1000,
            art: j.thumbnail, direct: url, headers: j.http_headers, page, at: Date.now(), kind: 'ytdlp' });
        } catch { reject(new Error('yt-dlp: ما قدرت أقرأ نتيجة الرابط')); }
      });
  });
}
// روابط yt-dlp تنتهي، فنجددها لو الأغنية انتظرت في القائمة
async function refreshTrack(t) {
  if (t.kind === 'ytdlp' && Date.now() - t.at > 120000) Object.assign(t, await ytdlpTrack(t.page));
  return t;
}

// ───── الدالة الرئيسية: أي نص/رابط ← قائمة أغاني ─────
async function resolve(q, log = () => {}) {
  q = String(q).trim();
  if (/^https?:\/\//i.test(q)) {
    const kind = classify(q);
    if (kind === 'soundcloud') {
      if (/\/sets\//.test(q)) {
        const pl = await sct(s => s.playlists.get(q));
        const full = await sct(s => s.tracks.getArray(pl.tracks.map(t => t.id).slice(0, 50), true));
        if (!full.length) throw new Error('القايمة فاضية');
        return full.map(toTrack);
      }
      return [toTrack(await sct(s => s.tracks.get(q)))];
    }
    assertSafe(q);
    if (kind === 'direct') return [directTrack(q)];
    if (hasYtdlp()) { try { return [await ytdlpTrack(q)]; } catch (e) { log(e.message); if (KNOWN_SITES.test(q)) throw e; } }
    else if (KNOWN_SITES.test(q)) throw new Error('روابط هذا الموقع تحتاج yt-dlp (شوف README)');
    return [directTrack(q)]; // راديو/ستريم بدون امتداد: نجرّب ffmpeg مباشرة
  }
  const r = await sct(s => s.tracks.search({ q }));
  let list = r.collection.filter(x => x.policy !== 'BLOCK');
  const BAD = /instrumental|karaoke|backing|minus|no vocals?|type beat|اينسترومنتال|كاريوكي|موسيقى فقط|بدون (غنا|كلمات|صوت)/i;
  if (!BAD.test(q)) { const clean = list.filter(x => !BAD.test((x.title || '') + ' ' + (x.genre || ''))); if (clean.length) list = clean; }
  const score = x => (x.policy === 'ALLOW' ? 1e12 : 0) + ((x.duration || 0) > 90000 ? 5e11 : 0) + (x.playback_count || 0);
  list.sort((a, b) => score(b) - score(a));
  if (!list[0]) throw new Error('مفيش نتايج');
  log('اخترت: ' + list[0].title + ' — ' + (list[0].permalink_url || ''));
  return [toTrack(list[0])];
}

const scStreamLink = (raw, proto) => sct(s => s.util.streamLink(raw, proto));

module.exports = { resolve, refreshTrack, directTrack, classify, assertSafe, scStreamLink, MEDIA_EXT };
