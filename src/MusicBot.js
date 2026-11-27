const { spawn } = require('child_process');
const { Readable, Transform } = require('stream');
const {
  Client, GatewayIntentBits, Options, Events, ChannelType, PermissionsBitField, EmbedBuilder,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags
} = require('discord.js');
const {
  joinVoiceChannel, getVoiceConnection, createAudioPlayer, createAudioResource, AudioPlayerStatus,
  VoiceConnectionStatus, entersState, StreamType, NoSubscriberBehavior
} = require('@discordjs/voice');
const { parseCommand, compile } = require('./shortcuts');
const { resolve, refreshTrack, directTrack, scStreamLink, MEDIA_EXT } = require('./resolver');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const P = PermissionsBitField.Flags;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mmss = ms => ms ? `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}` : 'مباشر';
const LOOP = { off: 'مقفول', track: 'الأغنية', queue: 'القايمة' };
const URL_RE = /https?:\/\/[^\s<>]+/i;

async function* hlsChunks(url, ctl) {
  const get = async u => { const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: ctl.signal }); if (!r.ok) throw new Error('HLS HTTP ' + r.status); return r; };
  let txt = await (await get(url)).text(), base = url;
  if (/#EXT-X-STREAM-INF/.test(txt)) {
    const ln = txt.split(/\r?\n/); const i = ln.findIndex(l => l.startsWith('#EXT-X-STREAM-INF'));
    base = new URL(ln.slice(i + 1).find(l => l && !l.startsWith('#')), url).href;
    txt = await (await get(base)).text();
  }
  if (/#EXT-X-KEY:(?!METHOD=NONE)/.test(txt)) throw new Error('الأغنية مشفرة (HLS) ومش مدعومة');
  const map = /#EXT-X-MAP:.*URI="([^"]+)"/.exec(txt);
  if (map) yield Buffer.from(await (await get(new URL(map[1], base).href)).arrayBuffer());
  const segs = txt.split(/\r?\n/).filter(l => l && !l.startsWith('#')).map(l => new URL(l, base).href);
  if (!segs.length) throw new Error('قايمة HLS فاضية');
  for (const sg of segs) {
    if (ctl.signal.aborted) return;
    const r = await get(sg);
    for await (const c of r.body) { if (ctl.signal.aborted) return; yield Buffer.from(c); }
  }
}

class MusicBot {
  // cfg: { index, name, token, voiceId, volume, requireInVoice, prefix, shortcuts(compiled), ffmpeg }
  constructor(cfg) {
    this.cfg = cfg; this.voiceId = cfg.voiceId; this.volume = cfg.volume;
    this.group = 'bot' + cfg.index; // مهم: يفصل اتصالات الصوت بين البوتات في نفس العملية
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
      makeCache: Options.cacheWithLimits({
        MessageManager: 0, ReactionManager: 0, PresenceManager: 0, ThreadManager: 0, StageInstanceManager: 0,
        GuildMemberManager: { maxSize: 50, keepOverLimit: m => m.id === m.client.user?.id }
      })
    });
    this.userShortcuts = cfg.userShortcuts || {}; this.lastError = null;
    this.queue = []; this.cur = null; this.loop = 'off'; this.player = null; this.conn = null;
    this.proc = null; this.res = null; this.np = null; this.gen = 0; this.joining = false; this.rejoinT = null; this.ready = false;
  }
  log(...a) { console.log(`[${this.cfg.name}]`, ...a); }

  async start() {
    const c = this.client;
    c.once(Events.ClientReady, () => { this.ready = true; this.log(this.voiceId ? `جاهز كـ ${c.user.tag} — الروم ${this.voiceId}` : `جاهز كـ ${c.user.tag} — ما له روم، اختاره من الداشبورد`); this.ensureConnected(); });
    c.on(Events.MessageCreate, m => this.onMessage(m).catch(e => this.log('msg error:', e.message)));
    c.on(Events.InteractionCreate, i => this.onInteraction(i).catch(e => this.log('btn error:', e.message)));
    c.on(Events.VoiceStateUpdate, (o, n) => { // لو انسحب/انقل/انطرد: يرجع لروم دايم
      if (this.voiceId && n.id === c.user?.id && n.channelId !== this.voiceId) this.scheduleRejoin(1500);
    });
    c.on(Events.Error, e => this.log('client error:', e.message));
    await c.login(this.cfg.token);
  }

  // ───── الروم الصوتي: دخول دايم وإعادة دخول تلقائي ─────
  scheduleRejoin(ms = 3000) { clearTimeout(this.rejoinT); this.rejoinT = setTimeout(() => this.ensureConnected(), ms); }
  async ensureConnected() {
    if (this.joining) return; this.joining = true;
    try {
      for (let a = 0; ; a++) {
        try { await this.join(); this.lastError = null; return; }
        catch (e) { this.lastError = e.message; this.log('الدخول فشل: ' + e.message + ' — إعادة المحاولة'); await sleep(Math.min(5000 * (a + 1), 60000)); }
      }
    } finally { this.joining = false; }
  }
  isReady() { return this.conn?.state.status === VoiceConnectionStatus.Ready; }
  async join() {
    if (!this.voiceId) return; // ما له روم بعد
    const ch = await this.client.channels.fetch(this.voiceId).catch(() => null);
    if (!ch || !ch.isVoiceBased()) throw new Error('الروم الصوتي مش موجود — اختر روم ثاني من الداشبورد');
    const g = ch.guild, me = g.members.me || await g.members.fetchMe();
    const p = ch.permissionsFor(me);
    if (!p.has(P.ViewChannel) || !p.has(P.Connect)) throw new Error('ما عندي صلاحية Connect في الروم');
    if (!p.has(P.Speak)) this.log('⚠ ما عندي صلاحية Speak في الروم — ما راح يطلع صوت');
    if (this.isReady() && me.voice?.channelId === ch.id) return;
    const old = this.conn; this.conn = null; try { old?.destroy(); } catch {}
    const conn = joinVoiceChannel({ channelId: ch.id, guildId: g.id, adapterCreator: g.voiceAdapterCreator, selfDeaf: true, group: this.group });
    this.conn = conn;
    conn.on('error', e => this.log('voice error: ' + e.message));
    conn.on(VoiceConnectionStatus.Disconnected, async () => {
      try { await Promise.race([entersState(conn, VoiceConnectionStatus.Signalling, 5000), entersState(conn, VoiceConnectionStatus.Connecting, 5000)]); }
      catch { try { conn.destroy(); } catch {} }
    });
    conn.on(VoiceConnectionStatus.Destroyed, () => { if (this.conn === conn) { this.conn = null; this.scheduleRejoin(); } });
    try { await entersState(conn, VoiceConnectionStatus.Ready, 20000); }
    catch { if (this.conn === conn) this.conn = null; try { conn.destroy(); } catch {} throw new Error('ما قدرت أدخل الروم (صلاحيات Connect/Speak؟)'); }
    conn.subscribe(this.ensurePlayer());
    if (ch.type === ChannelType.GuildStageVoice) await me.voice.setSuppressed(false).catch(() => this.log('⚠ روم Stage: اعطه Invite to speak أو Mute Members'));
    this.log('دخلت الروم ✔');
  }
  ensurePlayer() {
    if (this.player) return this.player;
    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    this.player.on(AudioPlayerStatus.Idle, () => this.next().catch(e => this.log('next error:', e.message)));
    this.player.on('error', e => this.log('audio error: ' + e.message));
    return this.player;
  }

  // ───── تغيير الروم/الاختصارات من الداشبورد ─────
  setVoice(id) {
    clearTimeout(this.rejoinT);
    this.stop(); this.lastError = null;
    const old = this.conn; this.conn = null; try { old?.destroy(); } catch {} // يطلع من الروم القديم (الوحيد اللي يطلع فيه)
    this.voiceId = id || null;
    if (this.voiceId) this.ensureConnected();
  }
  setShortcuts(map) { this.userShortcuts = map; this.cfg.shortcuts = compile(...this.cfg.baseLayers, map); }

  // ───── الشات (شات الروم الصوتي فقط) ─────
  chan() { return this.client.channels.cache.get(this.voiceId); }
  say(text) { return this.chan()?.send({ content: text, allowedMentions: { parse: [] } }).catch(() => null); }

  async onMessage(msg) {
    if (msg.author.bot || !msg.guild || !this.voiceId || msg.channelId !== this.voiceId) return; // يستجيب بشات روم البوت فقط
    const content = msg.content || '';
    const files = [...msg.attachments.values()].filter(a => /^(audio|video)\//i.test(a.contentType || '') || MEDIA_EXT.test(a.url));
    const cmd = parseCommand(content, this.cfg.shortcuts, this.cfg.prefix);
    const url = URL_RE.exec(content)?.[0]?.replace(/[)>\].,،]+$/, '');
    if (!cmd && !files.length && !url) return; // دردشة عادية: تجاهل
    if (this.cfg.requireInVoice && msg.member?.voice?.channelId !== this.voiceId) return void msg.reply({ content: '🔇 ادخل الروم الصوتي أول.', allowedMentions: { repliedUser: false } }).catch(() => {});
    const by = msg.member?.displayName || msg.author.username;
    try {
      if (cmd) return await this.runCommand(cmd, by);
      if (files.length) { for (const a of files.slice(0, 10)) await this.play(directTrack(a.url, a.name.replace(MEDIA_EXT, '').replace(/[_\-.]+/g, ' ')), by); return; }
      await this.play(url, by);
    } catch (e) { this.say('⚠️ ' + e.message); }
  }
  async runCommand({ action, arg }, by) {
    switch (action) {
      case 'play': if (!arg) return void this.say('اكتب اسم الأغنية أو الرابط: `ش اسم الأغنية`'); return void await this.play(arg, by);
      case 'stop': if (!this.cur && !this.queue.length) return void this.say('مفيش حاجة شغالة.'); this.stop(); return void this.say(`⏹️ ${by} وقّف الموسيقى`);
      case 'skip': if (!this.cur) return void this.say('مفيش حاجة شغالة.'); this.skip(); return void this.say(`⏭️ ${by} عدّى الأغنية`);
      case 'pause': this.pause(true); return void this.say('⏸️ توقفت مؤقتاً');
      case 'resume': this.pause(false); return void this.say('▶️ كملت');
      case 'loop': this.cycleLoop(); return void this.say(`🔁 التكرار: ${LOOP[this.loop]}`);
      case 'queue': {
        if (!this.cur) return void this.say('القايمة فاضية.');
        const l = this.queue.slice(0, 10).map((t, k) => `${k + 1}. ${t.title}`).join('\n');
        return void this.say(`**الآن:** ${this.cur.title}` + (l ? `\n${l}` : '') + (this.queue.length > 10 ? `\n… و${this.queue.length - 10} غيرها` : ''));
      }
      case 'np': return void (this.cur ? this.sendPanel(this.cur) : this.say('مفيش حاجة شغالة.'));
      case 'volume': {
        const n = parseInt(arg, 10); if (isNaN(n)) return void this.say(`🔊 الصوت الحالي: ${this.volume}%`);
        this.setVolume(n); return void this.say(`🔊 الصوت: ${this.volume}%`);
      }
    }
  }

  // ───── لوحة التحكم (أزرار) ─────
  panel(t) {
    const paused = this.player?.state.status === AudioPlayerStatus.Paused, S = ButtonStyle.Secondary;
    const b = (id, emoji, st = S) => new ButtonBuilder().setCustomId(id).setEmoji(emoji).setStyle(st);
    const embed = new EmbedBuilder().setColor(0x5865F2).setTitle(String(t.title).slice(0, 250))
      .setDescription(`${t.author || ''}\n⏱ ${mmss(t.dur)} • التكرار: ${LOOP[this.loop]}${t.by ? ' • طلبه ' + t.by : ''}`)
      .setFooter({ text: this.cfg.name });
    if (t.art) embed.setThumbnail(t.art);
    return {
      embeds: [embed], allowedMentions: { parse: [] },
      components: [
        new ActionRowBuilder().addComponents(b('mu_pause', paused ? '▶️' : '⏸️'), b('mu_skip', '⏭️'), b('mu_stop', '⏹️'), b('mu_loop', this.loop === 'track' ? '🔂' : '🔁', this.loop !== 'off' ? ButtonStyle.Primary : S)),
        new ActionRowBuilder().addComponents(b('mu_vdn', '🔉'), new ButtonBuilder().setCustomId('mu_vl').setLabel(`${this.volume}%`).setStyle(S).setDisabled(true), b('mu_vup', '🔊'))
      ]
    };
  }
  async sendPanel(t) {
    this.np?.delete().catch(() => {});
    this.np = await this.chan()?.send(this.panel(t)).catch(e => { this.log('ما قدرت أرسل اللوحة: ' + e.message); return null; });
  }
  async onInteraction(i) {
    if (!i.isButton() || !i.customId.startsWith('mu_') || i.channelId !== this.voiceId) return;
    if (this.cfg.requireInVoice && i.member?.voice?.channelId !== this.voiceId) return void i.reply({ content: 'ادخل الروم الصوتي أول.', flags: MessageFlags.Ephemeral });
    const a = i.customId.slice(3), who = i.member?.displayName || i.user.username;
    if (!this.cur && a !== 'vl') return void i.update({ content: 'الموسيقى اتوقفت.', embeds: [], components: [] });
    if (a === 'skip') { await i.update({ content: `⏭️ ${who} عدّى الأغنية`, embeds: [], components: [] }); return this.skip(); }
    if (a === 'stop') { await i.update({ content: `⏹️ ${who} وقّف الموسيقى`, embeds: [], components: [] }); return this.stop(false); }
    if (a === 'pause') this.pause();
    else if (a === 'loop') this.cycleLoop();
    else if (a === 'vup' || a === 'vdn') this.setVolume(this.volume + (a === 'vup' ? 10 : -10));
    return i.update(this.panel(this.cur));
  }

  // ───── التشغيل ─────
  async play(input, by) {
    if (!this.isReady()) await this.join();
    const tracks = typeof input === 'string' ? await resolve(input, m => this.log(m)) : [input];
    tracks.forEach(t => { t.by = by; });
    const wasIdle = !this.cur;
    this.queue.push(...tracks);
    if (wasIdle) await this.next();
    else this.say(`➕ أضفت للقائمة: **${tracks[0].title}**${tracks.length > 1 ? ` (+${tracks.length - 1})` : ''} — رقم ${this.queue.length - tracks.length + 1}`);
  }
  killProc() { try { this.proc?.kill('SIGKILL'); } catch {} this.proc = null; }
  async next(skip) {
    if (this.cur && this.loop === 'track' && !skip) return this.startTrack(this.cur, false);
    if (this.cur && this.loop === 'queue') this.queue.push(this.cur);
    this.cur = this.queue.shift() || null;
    if (!this.cur) { this.res = null; this.np?.delete().catch(() => {}); this.np = null; return; } // البوت يظل في الروم
    await this.startTrack(this.cur, true);
  }
  skip() { return this.queue.length || this.loop !== 'off' ? this.next(true) : this.stop(false); }
  stop(deletePanel = true) {
    this.gen++; this.queue = []; this.cur = null; this.res = null; this.killProc(); this.player?.stop(true);
    if (deletePanel) this.np?.delete().catch(() => {}); this.np = null; // البوت يظل في الروم
  }
  pause(force) {
    if (!this.player) return;
    const paused = this.player.state.status === AudioPlayerStatus.Paused;
    if (force === undefined ? paused : force === false) this.player.unpause(); else this.player.pause();
  }
  cycleLoop() { this.loop = { off: 'track', track: 'queue', queue: 'off' }[this.loop]; }
  setVolume(n) { this.volume = Math.max(0, Math.min(150, +n || 0)); this.res?.volume?.setVolume(this.volume / 100); }

  async startTrack(t, announce) {
    this.killProc();
    const gen = ++this.gen;
    let reported = false;
    const report = why => {
      if (reported) return; reported = true; this.log('Play error: ' + why);
      this.say(`مقدرتش أشغل **${t.title}**\n${why}`);
    };
    try {
      if (!this.cfg.ffmpeg) throw new Error('ffmpeg مش موجود على السيرفر');
      await refreshTrack(t);
      let args, feed = null, proto = 'direct'; const ctl = new AbortController();
      const out = ['-vn', '-loglevel', 'error', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'];
      if (t.direct) {
        const hdr = t.headers ? ['-headers', Object.entries(t.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')] : ['-user_agent', UA];
        args = [...hdr, '-protocol_whitelist', 'http,https,tcp,tls,crypto', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-i', t.direct, ...out];
      } else {
        let url;
        for (const p of ['progressive', 'hls']) { try { url = await scStreamLink(t.raw, p); if (url) { proto = p; break; } } catch {} }
        if (!url) throw new Error('مفيش رابط تشغيل للأغنية دي');
        if (gen !== this.gen) return;
        feed = proto === 'progressive'
          ? Readable.fromWeb((await (async () => { const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctl.signal }); if (!r.ok || !r.body) throw new Error('تحميل الأغنية فشل: HTTP ' + r.status); return r; })()).body)
          : Readable.from(hlsChunks(url, ctl));
        args = ['-i', 'pipe:0', ...out];
      }
      if (gen !== this.gen) { ctl.abort(); return; }
      let err = '', got = false;
      const proc = spawn(this.cfg.ffmpeg, args, { stdio: [feed ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      this.proc = proc;
      proc.on('close', () => { try { ctl.abort(); } catch {} });
      proc.stdin?.on('error', () => {});
      if (feed) { feed.on('error', e => { err = (err + ' ' + e.message).slice(-500); try { proc.stdin.end(); } catch {} }); feed.pipe(proc.stdin); }
      const tap = new Transform({ transform(c, e, cb) { if (!got) { got = true; clearTimeout(to); } cb(null, c); } });
      const to = setTimeout(() => { if (!got && this.proc === proc) { report('انتهت مهلة تحميل الصوت'); this.killProc(); tap.end(); } }, 25000);
      proc.stderr.on('data', d => { err = (err + d).slice(-500); });
      proc.stdout.on('error', () => {}); proc.stdout.pipe(tap);
      proc.on('error', e => { clearTimeout(to); if (this.proc === proc) { report('ffmpeg: ' + e.message); tap.end(); } });
      proc.on('close', code => { clearTimeout(to); if (!got && this.proc === proc) { report(err.trim().split('\n').slice(-3).join(' | ') || `ffmpeg خرج بكود ${code}`); tap.end(); } });
      const res = createAudioResource(tap, { inputType: StreamType.Raw, inlineVolume: true });
      res.volume.setVolume(this.volume / 100);
      this.res = res; this.ensurePlayer().play(res);
      if (announce) await this.sendPanel(t);
    } catch (e) {
      report(e.message);
      if (gen === this.gen) { this.cur = null; await this.next(true); }
    }
  }
}

module.exports = { MusicBot };
