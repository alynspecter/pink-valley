// Sound effects (WebAudio, positional with GZDoom's linear 200..1200 rolloff
// and stereo pan) and music (streamed <audio>, Ogg).
const MIN_DIST = 200, MAX_DIST = 1200;

export class Audio {
  constructor(base, world) {
    this.base = base; this.W = world;
    this.ctx = null; this.buffers = new Map(); this.playing = [];
    this.sfxVolume = 1; this.musicVolume = 0.5; this.musicScale = 1;
    this.music = new window.Audio(); this.music.loop = true; this.music.preload = 'auto';
    this.musicName = '';
    const unlock = () => { this.ensure(); this.ctx?.resume(); if (this.musicName && this.music.paused && this.music.src) this.music.play().catch(() => {}); };
    addEventListener('pointerdown', unlock); addEventListener('keydown', unlock);
  }
  async load() {
    const [snd, mus] = await Promise.all([fetch(this.base + 'sounds.json').then((r) => r.json()), fetch(this.base + 'music.json').then((r) => r.json())]);
    this.defs = snd.sounds; this.randoms = snd.randoms; this.players = snd.players; this.tracks = mus;
  }
  ensure() {
    if (this.ctx) return this.ctx;
    try { this.ctx = new AudioContext(); this.master = this.ctx.createGain(); this.master.gain.value = this.sfxVolume; this.master.connect(this.ctx.destination); } catch { this.ctx = null; }
    return this.ctx;
  }

  resolve(name) {
    if (!name || !this.defs) return null;
    let n = String(name).toLowerCase();
    for (let i = 0; i < 8; i++) {
      if (n.startsWith('*')) { let p = this.players[n]; while (p && p.dup) p = this.players[p.dup]; if (p) return { f: p.f }; n = n.slice(1); }
      const r = this.randoms[n]; if (r) { n = r[Math.floor(Math.random() * r.length)]; continue; }
      const d = this.defs[n]; if (!d) return null;
      if (d.alias) { n = d.alias; continue; }
      return { ...d, name: n };
    }
    return null;
  }
  buffer(f) {
    let b = this.buffers.get(f);
    if (!b) { b = fetch(this.base + 'sounds/' + f).then((r) => r.arrayBuffer()).then((ab) => this.ctx.decodeAudioData(ab)).catch(() => null); this.buffers.set(f, b); }
    return b;
  }
  prefetch(names) { if (!this.ensure()) return; for (const n of names) { const d = this.resolve(n); if (d) this.buffer(d.f); } }

  // sound(name, origin actor|null|{x,y}, volume, channel, loop, attenuation)
  async sound(name, origin, vol = 1, chan = 0, loop = false, attn = 1) {
    if (!this.ensure()) return;
    const d = this.resolve(name); if (!d) return;
    chan = chan & 7;
    const key = origin && chan ? origin : null;
    if (key) {
      const ex = this.playing.find((p) => p.origin === key && p.chan === chan);
      if (ex) { if (loop && ex.name === d.name) return; this.stopEntry(ex); }
    }
    const same = this.playing.filter((p) => p.name === d.name);
    if (same.length >= (d.limit || 4)) this.stopEntry(same[0]);
    const entry = { name: d.name, origin, chan, loop, attn: d.attn ?? attn, vol: Math.min(1, vol * (d.vol ?? 1)), src: null, gain: null, pan: null, dead: false };
    this.playing.push(entry);
    const buf = await this.buffer(d.f);
    if (!buf || entry.dead) { this.remove(entry); return; }
    const ctx = this.ctx, src = ctx.createBufferSource(); src.buffer = buf; src.loop = !!loop;
    const g = ctx.createGain(), p = ctx.createStereoPanner();
    src.connect(g).connect(p).connect(this.master);
    entry.src = src; entry.gain = g; entry.pan = p;
    this.place(entry);
    src.onended = () => this.remove(entry);
    src.start();
  }
  stopEntry(e) { e.dead = true; try { e.src?.stop(); } catch {} this.remove(e); }
  remove(e) { const i = this.playing.indexOf(e); if (i >= 0) this.playing.splice(i, 1); }
  stopSound(origin, chan) { for (const e of [...this.playing]) if (e.origin === origin && (chan < 0 || (e.chan === (chan & 7)))) this.stopEntry(e); }
  soundVolume(origin, chan, v) { for (const e of this.playing) if (e.origin === origin && e.chan === (chan & 7)) { e.vol = v; this.place(e); } }
  sectorStop() {}
  soundPitch(origin, chan, pitch) { for (const e of this.playing) if (e.origin === origin && e.chan === (chan & 7) && e.src?.playbackRate) e.src.playbackRate.value = pitch || 1; }

  place(e) {
    if (!e.gain) return;
    const L = this.listener; let g = e.vol, pan = 0;
    const o = e.origin;
    if (o && L && e.attn > 0 && !(o.player && o === this.W.player?.mo)) {
      let x = o.x, y = o.y;
      if (o.lineSound !== undefined) { const m = this.W.level.m, l = o.lineSound, v1 = m.lineI[l * 12], v2 = m.lineI[l * 12 + 1]; x = (m.verts[v1 * 2] + m.verts[v2 * 2]) / 2; y = (m.verts[v1 * 2 + 1] + m.verts[v2 * 2 + 1]) / 2; }
      if (x === undefined) { e.gain.gain.value = g; return; }
      const dx = x - L.x, dy = y - L.y, dist = Math.hypot(dx, dy) * e.attn;
      g *= dist <= MIN_DIST ? 1 : dist >= MAX_DIST ? 0 : 1 - (dist - MIN_DIST) / (MAX_DIST - MIN_DIST);
      if (dist > 1) { const rel = Math.atan2(dy, dx) - L.yaw; pan = -Math.sin(rel) * 0.8; }
    }
    e.gain.gain.value = g; e.pan.pan.value = pan;
  }
  update(cam) { this.listener = cam; for (const e of this.playing) if (e.origin) this.place(e); }

  // ---- music ----
  setMusic(name, order) {
    name = String(name || '').toUpperCase();
    if (name === '*' || name === '' || name === 'NOMUSIC') { this.musicName = ''; this.music.pause(); return; }
    if (name === this.musicName) return;
    const file = this.tracks?.[name] || this.tracks?.[name.replace(/^D_/, '')];
    if (!file) { console.warn('music not found', name); return; }
    this.musicName = name;
    this.music.src = this.base + 'music/' + encodeURIComponent(file);
    this.music.volume = this.musicVolume * this.musicScale;
    this.music.play().catch(() => {}); // starts after the first click/key if autoplay is blocked
  }
  setMusicVolume(v) { this.musicScale = Math.max(0, Math.min(1, v)); this.music.volume = this.musicVolume * this.musicScale; }
}
