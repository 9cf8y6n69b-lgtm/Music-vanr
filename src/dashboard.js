const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseShortcutText, shortcutsToText } = require('./shortcuts');

const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'));
const sessions = new Map();   // sid → انتهاء الصلاحية
const fails = new Map();      // ip → { n, until }
const SESSION_MS = 7 * 24 * 3600 * 1000;

const safeEq = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const ip = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const cookie = (req, k) => (req.headers.cookie || '').split(/;\s*/).map(c => c.split('=')).find(c => c[0] === k)?.[1];
const authed = req => { const s = cookie(req, 'sid'), e = s && sessions.get(s); if (e && e > Date.now()) return true; if (s) sessions.delete(s); return false; };

function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((ok, no) => {
    let b = ''; req.on('data', c => { b += c; if (b.length > 100000) { no(new Error('كبير')); req.destroy(); } });
    req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch { no(new Error('JSON غلط')); } });
    req.on('error', no);
  });
}

function botState(b) {
  const c = b.client;
  const guilds = [...(c.guilds?.cache?.values() || [])].map(g => ({
    id: g.id, name: g.name,
    channels: [...g.channels.cache.values()].filter(ch => ch.isVoiceBased()).sort((x, y) => (x.rawPosition || 0) - (y.rawPosition || 0))
      .map(ch => ({ id: ch.id, name: ch.name, stage: ch.type === 13 }))
  }));
  return {
    index: b.cfg.index, name: b.cfg.name, tag: c.user?.tag || null, online: b.ready, voiceId: b.voiceId, inVoice: b.isReady(),
    playing: b.cur?.title || null, queue: b.queue.length, error: b.lastError, shortcuts: shortcutsToText(b.userShortcuts), guilds
  };
}

function startDashboard({ bots, store, port, password }) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x'), p = url.pathname;
      if (p === '/health') return json(res, 200, { bots: bots.length, online: bots.filter(b => b.ready).length, inVoice: bots.filter(b => b.isReady()).length });
      if (req.method === 'GET' && p === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(PAGE);
      }
      if (!p.startsWith('/api/')) return json(res, 404, { error: 'مش موجود' });

      if (req.method === 'POST') { // حماية CSRF: JSON فقط + نفس الأصل
        if (!/application\/json/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: 'JSON فقط' });
        const o = req.headers.origin; if (o) { try { if (new URL(o).host !== req.headers.host) return json(res, 403, { error: 'أصل غير مسموح' }); } catch { return json(res, 403, { error: 'أصل غير مسموح' }); } }
      }

      if (req.method === 'POST' && p === '/api/login') {
        const k = ip(req), f = fails.get(k) || { n: 0, until: 0 };
        if (f.until > Date.now()) return json(res, 429, { error: 'محاولات كثيرة، جرّب بعد شوي' });
        const { password: pw } = await readBody(req);
        if (!pw || !safeEq(pw, password)) {
          f.n++; if (f.n >= 5) { f.until = Date.now() + 15 * 60 * 1000; f.n = 0; } fails.set(k, f);
          return json(res, 401, { error: 'كلمة المرور غلط' });
        }
        fails.delete(k);
        const sid = crypto.randomBytes(32).toString('hex'); sessions.set(sid, Date.now() + SESSION_MS);
        const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
        return json(res, 200, { ok: true }, { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}` });
      }
      if (!authed(req)) return json(res, 401, { error: 'سجّل دخول' });

      if (req.method === 'POST' && p === '/api/logout') {
        sessions.delete(cookie(req, 'sid')); return json(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; Max-Age=0; Path=/' });
      }
      if (req.method === 'GET' && p === '/api/state') return json(res, 200, { persistent: store.writable(), dir: store.DIR, bots: bots.map(botState) });

      const m = /^\/api\/bots\/(\d+)\/(voice|shortcuts)$/.exec(p);
      if (req.method === 'POST' && m) {
        const b = bots.find(x => x.cfg.index === +m[1]); if (!b) return json(res, 404, { error: 'البوت مش موجود' });
        const body = await readBody(req);
        if (m[2] === 'voice') {
          const id = body.channelId ? String(body.channelId) : null;
          if (id) {
            const ch = b.client.channels.cache.get(id);
            if (!ch || !ch.isVoiceBased()) return json(res, 400, { error: 'الروم مش موجود أو مو صوتي (والبوت لازم يكون في السيرفر)' });
            const other = bots.find(x => x !== b && x.voiceId === id);
            if (other) return json(res, 409, { error: `الروم مستخدم من ${other.cfg.name}` });
          }
          b.setVoice(id);
          return json(res, 200, { ok: true, saved: store.set(b.cfg.index, { voiceId: id }) });
        }
        const { map, errors } = parseShortcutText(body.text);
        if (errors.length) return json(res, 400, { error: errors.join('\n') });
        b.setShortcuts(map);
        return json(res, 200, { ok: true, saved: store.set(b.cfg.index, { shortcuts: map }) });
      }
      return json(res, 404, { error: 'مش موجود' });
    } catch (e) { json(res, 500, { error: e.message }); }
  });
  server.listen(port, () => console.log('dashboard: port ' + port));
  return server;
}

module.exports = { startDashboard };
