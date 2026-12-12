// GZDoom's Doom menus (MENUDEF: MainMenu, SkillMenu, OptionsMenu + the mod's
// "PINK VALLEY GIBS" submenu), drawn on a 2D canvas in 320x200 units like GZDoom.
const TICS = 1000 / 35;
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
// wadsrc/static/textcolors.txt (normal ranges); "untranslated" approximates the raw FON2 palette
const RANGES = Object.fromEntries(Object.entries({
  red: ['#3F0000', '#FF0000'], white: ['#242424', '#FFFFFF'], gray: ['#272727', '#EFEFEF'], gold: ['#732B00', '#FFFF73'], brick: ['#470000', '#FFB8B8'],
  untranslated: ['#040204', '#FC0204'], // DBIGFONT's own colours: black outline, red fill
}).map(([k, v]) => [k, v.map(hex)]));

export const settings = Object.assign({
  sens: 1, hudScale: 0, invert: false, alwaysRun: false, sfx: 0.8, music: 0.5, explodey: 1, showFps: false, resScale: 1,
}, JSON.parse(localStorage.getItem('pv.settings') || '{}'));
export const saveSettings = () => localStorage.setItem('pv.settings', JSON.stringify(settings));

export class Menu {
  constructor(canvas, gfx, opts) {
    this.c = canvas; this.ctx = canvas.getContext('2d'); this.gfx = gfx; this.o = opts; // {skills, audio, language, onNewGame, onQuit, onChange, onSave, onLoad, title}
    this.stack = []; this.msg = null; this.t0 = performance.now(); this.tintCache = new Map();
    addEventListener('keydown', (e) => this.key(e), true);
    canvas.addEventListener('mousemove', (e) => this.mouse(e, false));
    canvas.addEventListener('mousedown', (e) => this.mouse(e, true));
    canvas.addEventListener('wheel', (e) => { if (this.active) { this.move(e.deltaY > 0 ? 1 : -1); e.preventDefault(); } }, { passive: false });
    gfx.preload(['M_DOOM', 'M_NGAME', 'M_OPTION', 'M_LOADG', 'M_SAVEG', 'M_QUITG', 'M_SKULL1', 'M_SKULL2', 'M_NEWG', 'M_SKILL', 'FONT_BIGFONT', 'FONT_SMALLFONT']);
  }
  get active() { return this.stack.length > 0 || !!this.msg; }
  sound(n) { this.o.audio?.sound(n, null, 1, 0); }

  // ---- menu definitions ----
  mainMenu() {
    return { kind: 'list', patches: [['M_DOOM', 94, 2]], x: 97, y: 72, spacing: 16, sel: 0, items: [
      { patch: 'M_NGAME', act: () => this.push(this.skillMenu()) },
      { patch: 'M_OPTION', act: () => this.push(this.optionsMenu()) },
      { patch: 'M_LOADG', act: () => this.o.onLoad ? this.o.onLoad() : this.message('Saved games are not available yet.', null) },
      { patch: 'M_SAVEG', act: () => this.o.title ? this.message("You can't save if you aren't playing!\n\nPress a key.", null) : this.o.onSave ? this.o.onSave() : this.message('Saved games are not available yet.', null) },
      { patch: 'M_QUITG', act: () => this.quitPrompt() },
    ] };
  }
  skillMenu() {
    return { kind: 'list', patches: [['M_NEWG', 96, 14], ['M_SKILL', 54, 38]], x: 48, y: 63, spacing: 16, sel: 2, items: this.o.skills.map((s, i) => ({
      text: this.loc(s.name || s.id), color: s.textcolor,
      act: () => { if (s.mustconfirm) this.message(this.loc(s.mustconfirm === true ? '$NIGHTMARE' : s.mustconfirm) + '\n\n(Y / N)', () => this.o.onNewGame(i)); else this.o.onNewGame(i); },
    })) };
  }
  optionsMenu() {
    const S = settings, ch = (f) => () => { f(); saveSettings(); this.o.onChange?.(); };
    return { kind: 'options', title: 'OPTIONS', sel: 0, items: [
      { label: 'Mouse sensitivity', get: () => S.sens.toFixed(1), left: ch(() => (S.sens = Math.max(0.2, +(S.sens - 0.1).toFixed(1)))), right: ch(() => (S.sens = Math.min(5, +(S.sens + 0.1).toFixed(1)))) },
      { label: 'Invert mouse', get: () => (S.invert ? 'On' : 'Off'), toggle: ch(() => (S.invert = !S.invert)) },
      { label: 'Always run', get: () => (S.alwaysRun ? 'On' : 'Off'), toggle: ch(() => (S.alwaysRun = !S.alwaysRun)) },
      { label: 'Sound volume', get: () => Math.round(S.sfx * 100) + '%', left: ch(() => (S.sfx = Math.max(0, +(S.sfx - 0.1).toFixed(1)))), right: ch(() => (S.sfx = Math.min(1, +(S.sfx + 0.1).toFixed(1)))) },
      { label: 'Music volume', get: () => Math.round(S.music * 100) + '%', left: ch(() => (S.music = Math.max(0, +(S.music - 0.1).toFixed(1)))), right: ch(() => (S.music = Math.min(1, +(S.music + 0.1).toFixed(1)))) },
      { label: 'Screen size', get: () => ({ 10: 'Status bar', 11: 'Fullscreen HUD', 12: 'No HUD' }[this.o.blocks()] || this.o.blocks()), left: ch(() => this.o.setBlocks(this.o.blocks() - 1)), right: ch(() => this.o.setBlocks(this.o.blocks() + 1)) },
      { label: 'HUD scale', get: () => (S.hudScale ? S.hudScale + 'x' : 'Auto'), left: ch(() => (S.hudScale = Math.max(0, S.hudScale - 1))), right: ch(() => (S.hudScale = Math.min(6, S.hudScale + 1))) },
      { label: 'Render scale', get: () => Math.round(S.resScale * 100) + '%', left: ch(() => (S.resScale = Math.max(0.25, S.resScale - 0.25))), right: ch(() => (S.resScale = Math.min(1, S.resScale + 0.25))) },
      { label: 'Show FPS', get: () => (S.showFps ? 'On' : 'Off'), toggle: ch(() => (S.showFps = !S.showFps)) },
      { label: '' },
      { label: 'PINK VALLEY GIBS', sub: () => this.push(this.gibsMenu()) },
    ] };
  }
  gibsMenu() {
    const S = settings;
    return { kind: 'options', title: 'Mod Options', sel: 0, items: [
      { label: 'GIBS/FLESH/BONES', get: () => (S.explodey ? 'true' : 'false'), toggle: () => { S.explodey = S.explodey ? 0 : 1; saveSettings(); this.o.onChange?.(); } },
      { label: 'FLESH AND BLOOD WHEN AN ACTOR DIES', static: true },
    ] };
  }
  quitPrompt() {
    const n = 1 + Math.floor(Math.random() * 14);
    const q = this.o.language?.['QUITMSG' + n] || this.o.language?.QUITMSG || 'are you sure you want to\nquit this great game?';
    this.message(q + '\n\n' + this.loc('$DOSY'), () => this.o.onQuit());
  }

  loc(s) { s = String(s); return s.startsWith('$') ? (this.o.language?.[s.slice(1).toUpperCase()] ?? s.slice(1)) : s; }
  open() { if (!this.active) { this.stack = [this.mainMenu()]; this.sound('menu/activate'); } }
  close() { this.stack = []; this.msg = null; this.sound('menu/clear'); this.o.onClose?.(); }
  push(m) { this.stack.push(m); this.sound('menu/choose'); }
  back() { if (this.msg) { this.msg = null; return; } this.stack.pop(); this.sound('menu/backup'); if (!this.stack.length) this.close(); }
  message(text, yes) { this.msg = { text: this.loc(text), yes }; }
  top() { return this.stack[this.stack.length - 1]; }
  move(d) {
    const m = this.top(); if (!m) return;
    let i = m.sel;
    for (let k = 0; k < m.items.length; k++) { i = (i + d + m.items.length) % m.items.length; const it = m.items[i]; if (it.patch || it.text || it.act || it.sub || it.toggle || it.left) break; }
    m.sel = i; this.sound('menu/cursor');
  }
  activate(it) { if (!it) return; if (it.act) it.act(); else if (it.sub) it.sub(); else if (it.toggle) { it.toggle(); this.sound('menu/change'); } }

  key(e) {
    if (e.code === 'Escape') {
      e.preventDefault(); e.stopImmediatePropagation();
      if (!this.active) { this.open(); this.o.onOpen?.(); } else if (this.msg) this.msg = null; else if (this.stack.length > 1) this.back(); else if (!this.o.title) this.close(); else this.back();
      return;
    }
    if (!this.active) { if (this.o.title) { this.open(); e.preventDefault(); e.stopImmediatePropagation(); } return; }
    e.preventDefault(); e.stopImmediatePropagation();
    if (this.msg) {
      if (e.code === 'KeyY' || (e.code === 'Enter' && !this.msg.yes)) { const y = this.msg.yes; this.msg = null; y?.(); }
      else if (e.code === 'KeyN' || e.code === 'Backspace' || !this.msg.yes) this.msg = null;
      return;
    }
    const m = this.top(), it = m.items[m.sel];
    if (e.code === 'ArrowDown' || e.code === 'KeyS') this.move(1);
    else if (e.code === 'ArrowUp' || e.code === 'KeyW') this.move(-1);
    else if (e.code === 'Enter' || e.code === 'Space') this.activate(it);
    else if (e.code === 'Backspace') this.back();
    else if ((e.code === 'ArrowLeft' || e.code === 'KeyA') && it?.left) { it.left(); this.sound('menu/change'); }
    else if ((e.code === 'ArrowRight' || e.code === 'KeyD') && it?.right) { it.right(); this.sound('menu/change'); }
    else if ((e.code === 'ArrowLeft' || e.code === 'ArrowRight') && it?.toggle) { it.toggle(); this.sound('menu/change'); }
  }
  // mouse: map to 320x200 and hit-test the rows
  mouse(e, click) {
    if (!this.active) return;
    if (this.msg) { if (click) { const y = this.msg.yes; this.msg = null; if (y && e.button === 0) y(); } return; }
    const r = this.c.getBoundingClientRect(), k = Math.max(1, Math.floor(Math.min(r.width / 320, r.height / 200)));
    const x = (e.clientX - r.left - (r.width - 320 * k) / 2) / k, y = (e.clientY - r.top - (r.height - 200 * k) / 2) / k;
    const m = this.top(); if (!m) return;
    let hit = -1;
    if (m.kind === 'list') hit = Math.floor((y - m.y) / m.spacing);
    else hit = Math.floor((y - m.y0) / m.rowH);
    if (hit >= 0 && hit < m.items.length && (m.items[hit].patch || m.items[hit].text || m.items[hit].label) && !m.items[hit].static) {
      if (m.sel !== hit) { m.sel = hit; this.sound('menu/cursor'); }
      if (click) {
        const it = m.items[hit];
        if (e.button === 2 && it.left) it.left(); else if (it.right && x > 160) it.right(); else if (it.left && x <= 160) it.left(); else this.activate(it);
      }
    }
    if (click && e.button === 2 && hit < 0) this.back();
  }

  // ---- drawing ----
  // GZDoom font translation: the glyph luminance ramp is remapped onto a textcolors.txt range
  tinted(name, color) {
    const key = name + color; let c = this.tintCache.get(key); if (c) return c;
    const e = this.gfx.get(name); if (!e) return null;
    const [lo, hi] = RANGES[String(color).toLowerCase()] || RANGES.white;
    c = document.createElement('canvas'); c.width = e.img.width; c.height = e.img.height;
    const x = c.getContext('2d'); x.drawImage(e.img, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height), p = d.data;
    for (let i = 0; i < p.length; i += 4) { if (!p[i + 3]) continue; const t = Math.max(0, (p[i] - 64) / 191); for (let k = 0; k < 3; k++) p[i + k] = lo[k] + (hi[k] - lo[k]) * t; }
    x.putImageData(d, 0, 0);
    this.tintCache.set(key, c); return c;
  }
  textWidth(font, s) { const f = this.gfx.fonts[font]; let w = 0; for (const ch of s.toUpperCase()) { const g = f.chars[ch.charCodeAt(0)]; w += g ? g[1] + 1 : f.space; } return w; }
  text(font, s, x, y, color) {
    const f = this.gfx.fonts[font], img = this.tinted('FONT_' + font, color || '#fff'); if (!img) return;
    for (const ch of s.toUpperCase()) {
      const g = f.chars[ch.charCodeAt(0)];
      if (!g) { x += f.space; continue; }
      this.ctx.drawImage(img, g[0], 0, g[1], f.height, this.X(x), this.Y(y), g[1] * this.sx, f.height * this.sy);
      x += g[1] + 1;
    }
  }
  patch(name, x, y) { const e = this.gfx.get(name); if (!e) return; const [w, h, ox, oy] = e.meta; this.ctx.drawImage(e.img, this.X(x - ox), this.Y(y - oy), w * this.sx, h * this.sy); }

  draw(W, H) {
    const c = this.c;
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const ctx = this.ctx; ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, W, H);
    c.style.pointerEvents = this.active ? 'auto' : 'none';
    if (!this.active) return;
    const k = Math.max(1, Math.floor(Math.min(W / 320, H / 200))); this.sx = this.sy = k; // CleanXfac/CleanYfac
    const left = (W - 320 * k) / 2, top = (H - 200 * k) / 2;
    this.X = (x) => left + x * k; this.Y = (y) => top + y * k;
    ctx.fillStyle = 'rgba(255,215,0,0.12)'; ctx.fillRect(0, 0, W, H); // gameinfo dimcolor/dimamount
    const tic = Math.floor((performance.now() - this.t0) / TICS);
    const m = this.top();
    if (m && !this.msg) {
      if (m.kind === 'list') {
        for (const p of m.patches) this.patch(...p);
        m.items.forEach((it, i) => { const y = m.y + i * m.spacing; if (it.patch) this.patch(it.patch, m.x, y); else this.text('BIGFONT', it.text, m.x, y, !it.color ? 'red' : RANGES[it.color.toLowerCase()] ? it.color.toLowerCase() : 'untranslated'); });
        this.patch(tic % 16 < 8 ? 'M_SKULL1' : 'M_SKULL2', m.x - 32, m.y + m.sel * m.spacing - 5);
      } else {
        const tw = this.textWidth('BIGFONT', m.title); this.text('BIGFONT', m.title, 160 - tw / 2, 10, 'gold');
        m.rowH = 10; m.y0 = 40;
        m.items.forEach((it, i) => {
          const y = m.y0 + i * m.rowH, sel = i === m.sel;
          if (it.static) { const w = this.textWidth('SMALLFONT', it.label); this.text('SMALLFONT', it.label, 160 - w / 2, y, 'gray'); return; }
          if (!it.label) return;
          if (it.sub) { const w = this.textWidth('SMALLFONT', it.label); this.text('SMALLFONT', it.label, 160 - w / 2, y, sel ? 'gold' : 'white'); }
          else { const w = this.textWidth('SMALLFONT', it.label); this.text('SMALLFONT', it.label, 154 - w, y, sel ? 'gold' : 'red'); this.text('SMALLFONT', it.get(), 166, y, 'gray'); }
          if (sel && tic % 16 < 8) this.text('SMALLFONT', '>', it.sub || it.static ? 160 - this.textWidth('SMALLFONT', it.label) / 2 - 12 : 146 - this.textWidth('SMALLFONT', it.label), y, 'gold');
        });
      }
    }
    if (this.msg) {
      const lines = this.msg.text.split('\n'), f = this.gfx.fonts.SMALLFONT, lh = f.height + 1;
      let y = 100 - (lines.length * lh) / 2;
      for (const l of lines) { const w = this.textWidth('SMALLFONT', l); this.text('SMALLFONT', l, 160 - w / 2, y, 'white'); y += lh; }
    }
  }
}
