// The mod's SBARINFO ported by hand: "normal" (STBAR, screenblocks 10) and
// "fullscreen" (fullscreenoffsets, screenblocks 11) bars plus the Doom mugshot.
// Drawn on a 2D canvas that is only repainted when something visible changes.

export class Gfx {
  constructor(base) { this.base = base; this.imgs = new Map(); }
  async load() { const j = await fetch(this.base + 'gfx.json').then((r) => r.json()); this.info = j.gfx; this.fonts = j.fonts; }
  get(name) {
    if (!name) return null; name = name.toUpperCase();
    let e = this.imgs.get(name);
    if (!e) {
      const meta = this.info[name] || (name.startsWith('FONT_') ? [0, 0, 0, 0] : null);
      e = { img: null, meta, ready: false };
      this.imgs.set(name, e);
      if (meta) { const img = new Image(); img.src = this.base + 'gfx/' + encodeURIComponent(name) + '.png'; img.decode().then(() => { e.img = img; e.ready = true; this.onload?.(); }).catch(() => {}); }
    }
    return e.ready ? e : null;
  }
  preload(names) { for (const n of names) this.get(n); }
}

const WHITE = '#fff';

export class StatusBar {
  constructor(canvas, world, gfx) {
    this.c = canvas; this.ctx = canvas.getContext('2d'); this.W = world; this.gfx = gfx;
    this.blocks = +(localStorage.getItem('pv.hudsize') || 11); // the mod is played with its fullscreen HUD
    this.sig = ''; this.dirty = true;
    gfx.onload = () => { this.dirty = true; };
    // mugshot state
    this.face = { level: 0, look: 0, lookTics: 0, special: null, specialTics: 0, rampage: 0, lastHealth: 100 };
    gfx.preload(['STBAR', 'STTPRCNT', 'STARMS', 'FONT_INDEXFONT', ...[...'0123456789'].map((d) => 'STTNUM' + d), 'STTMINUS']);
    for (let l = 0; l < 5; l++) gfx.preload([0, 1, 2].map((i) => `STFST${l}${i}`).concat([`STFTL${l}0`, `STFTR${l}0`, `STFOUCH${l}`, `STFEVL${l}`, `STFKILL${l}`]));
    gfx.preload(['STFDEAD0', 'STFGOD0']);
  }
  setBlocks(n) { this.blocks = Math.max(3, Math.min(12, n)); localStorage.setItem('pv.hudsize', this.blocks); this.dirty = true; }
  // height in device pixels covered by the normal status bar (the 3D view sits above it)
  barHeight(H) { return this.blocks <= 10 ? Math.round((32 * H) / 200) : 0; }

  // ---- mugshot (simplified FMugShot / ST_updateFaceWidget) ----
  onPain(damage, source) {
    const f = this.face, mo = this.W.player.mo;
    if (damage > 20 || !source || source === mo) { f.special = 'OUCH'; f.specialTics = 35; return; }
    let d = Math.atan2(source.y - mo.y, source.x - mo.x) - mo.angle;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    f.special = Math.abs(d) < Math.PI / 4 ? 'KILL' : d > 0 ? 'TL' : 'TR';
    f.specialTics = 35;
  }
  onGrin() { this.face.special = 'EVL'; this.face.specialTics = 70; }
  tick(fire) {
    const f = this.face, hp = this.W.player.mo.health;
    if (fire) { if (++f.rampage > 70 && !f.special) { f.special = 'KILL'; f.specialTics = 1; } } else f.rampage = 0;
    if (f.specialTics > 0 && --f.specialTics === 0) f.special = null;
    if (--f.lookTics <= 0) { f.look = Math.floor(Math.random() * 3); f.lookTics = 17; }
    f.lastHealth = hp;
  }
  faceName() {
    const mo = this.W.player.mo, f = this.face;
    if (mo.health <= 0) return 'STFDEAD0';
    if (this.W.player.god) return 'STFGOD0';
    const level = Math.min(4, Math.floor(((100 - Math.min(100, Math.max(0, mo.health))) * 5) / 101));
    switch (f.special) {
      case 'OUCH': return `STFOUCH${level}`;
      case 'EVL': return `STFEVL${level}`;
      case 'KILL': return `STFKILL${level}`;
      case 'TL': return `STFTL${level}0`;
      case 'TR': return `STFTR${level}0`;
    }
    return `STFST${level}${f.look}`;
  }

  // ---- values ----
  values() {
    const W = this.W, p = W.player, mo = p.mo, wpn = p.weapons.weapon, db = W.db;
    const ammoCls = (k) => wpn ? (wpn.props[k]?.[0] || '').toLowerCase() : '';
    const a1 = ammoCls('weapon.ammotype') || ammoCls('weapon.ammotype1'), a2r = ammoCls('weapon.ammotype2');
    const a2 = a2r && a2r !== a1 ? a2r : ''; // usessecondaryammo: AmmoType2 && AmmoType2 != AmmoType1
    const icon = (cls) => { const i = cls && db.get(cls); return i ? (i.props['inventory.icon']?.[0] || '') : ''; };
    const inv = (n) => mo.inv.get(n.toLowerCase()) || 0;
    return {
      health: Math.max(0, mo.health | 0), armor: mo.armor | 0, armorIcon: mo.armorIcon || '',
      a1, a2, ammo1: a1 ? inv(a1) : 0, ammo2: a2 ? inv(a2) : 0, icon1: icon(a1), icon2: icon(a2),
      playing: inv('ISPLAYING') >= 1, face: this.faceName(),
      slots: [2, 3, 4, 5, 6, 7].map((s) => (p.slots[s] || []).some((w) => mo.inv.has(w)) ? 1 : 0).join(''),
      ammoList: ['SHOTAMMO', 'METRAAMMO', 'GRLAMMO', 'FUEL', 'PISTOLAMMO', 'GRANADE', 'MISSILFAMMO', 'GASS'].map(inv).join(','),
      keys: [...mo.inv.keys()].filter((k) => db.get(k)?.isA('key')).join(','),
    };
  }

  // ---- drawing helpers ----
  img(name, x, y, sx, sy, align) {
    const e = this.gfx.get(name); if (!e) return;
    const [w, h, ox, oy] = e.meta;
    let dx, dy;
    if (align === 'centerbottom') { dx = x - w / 2; dy = y - h; } else { dx = x - ox; dy = y - oy; }
    this.ctx.drawImage(e.img, this.X(dx, sx), this.Y(dy, sy), w * sx, h * sy);
  }
  // HUDFONT_DOOM (patch glyphs) or INDEXFONT (sheet), right aligned at x like SBARINFO drawnumber
  number(font, value, len, x, y, sx, sy, shadow) {
    let s = String(Math.min(value, 10 ** len - 1));
    if (font === 'HUDFONT_DOOM') {
      const glyphs = [...s].map((ch) => this.gfx.get(ch === '-' ? 'STTMINUS' : 'STTNUM' + ch));
      if (glyphs.some((g) => !g)) return;
      let ax = x - glyphs.reduce((t, g) => t + g.meta[0], 0) + 1;
      for (const g of glyphs) {
        if (shadow) { this.ctx.globalAlpha = 0.5; this.ctx.filter = 'brightness(0)'; this.ctx.drawImage(g.img, this.X(ax + 2, sx), this.Y(y + 2, sy), g.meta[0] * sx, g.meta[1] * sy); this.ctx.filter = 'none'; this.ctx.globalAlpha = 1; }
        this.ctx.drawImage(g.img, this.X(ax, sx), this.Y(y, sy), g.meta[0] * sx, g.meta[1] * sy); ax += g.meta[0];
      }
    } else {
      const sheet = this.gfx.get('FONT_INDEXFONT'), f = this.gfx.fonts.INDEXFONT; if (!sheet) return;
      let ax = x - s.length * 4 + 1;
      for (const ch of s) { const g = f.chars[ch.charCodeAt(0)]; if (g) this.ctx.drawImage(sheet.img, g[0], g[2], 4, 6, this.X(ax, sx), this.Y(y, sy), 4 * sx, 6 * sy); ax += 4; }
    }
  }

  draw(W, H, force) {
    const c = this.c;
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; this.dirty = true; }
    const v = this.values();
    const sig = JSON.stringify(v) + this.blocks;
    if (!this.dirty && !force && sig === this.sig) return;
    this.sig = sig; this.dirty = false;
    const ctx = this.ctx; ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, W, H);
    if (this.blocks >= 12 || this.W.player.mo.inv.has('nohud')) return;
    if (this.blocks <= 10) this.drawNormal(v, W, H); else this.drawFull(v, W, H);
  }

  // statusbar normal: 320x200 space, 4:3 corrected, centred at the bottom
  drawNormal(v, W, H) {
    const sy = H / 200, sx = H / 240, left = (W - 320 * sx) / 2;
    this.X = (x) => left + x * sx; this.Y = (y) => y * sy;
    const ctx = this.ctx, top = 168 * sy;
    ctx.fillStyle = '#2b1d1d'; ctx.fillRect(0, top, W, H - top); // border flat stand-in at the sides
    this.img('STBAR', 0, 168, sx, sy);
    this.img('STTPRCNT', 90, 171, sx, sy); this.img('STTPRCNT', 221, 171, sx, sy);
    this.number('HUDFONT_DOOM', v.ammo1, 3, 40, 171, sx, sy); if (!v.a1) {} // ammo1 is 0 when the weapon uses none
    this.number('HUDFONT_DOOM', v.health, 3, 83, 171, sx, sy);
    this.number('HUDFONT_DOOM', v.armor, 3, 212, 171, sx, sy);
    const keys = v.keys ? v.keys.split(',') : [];
    const has = (k) => keys.some((x) => x.includes(k));
    if (has('blue')) this.img(has('skull') ? 'STKEYS3' : 'STKEYS0', 239, 171, sx, sy);
    if (has('yellow')) this.img('STKEYS1', 239, 181, sx, sy);
    if (has('red')) this.img('STKEYS2', 239, 191, sx, sy);
    const am = v.ammoList.split(',').map(Number);
    [173, 179, 185, 191].forEach((y, i) => { this.number('INDEXFONT', am[i], 3, 285, y, sx, sy); this.number('INDEXFONT', am[4 + i], 3, 312, y, sx, sy); });
    this.img('STARMS', 104, 168, sx, sy);
    const pos = [[111, 172], [123, 172], [135, 172], [111, 182], [123, 182], [135, 182]];
    [...v.slots].forEach((o, i) => this.img((o === '1' ? 'STYSNUM' : 'STGNUM') + (i + 2), pos[i][0], pos[i][1], sx, sy));
    this.img(v.face, 143, 168, sx, sy);
  }

  // statusbar fullscreen, fullscreenoffsets: negative x/y count from the right/bottom
  drawFull(v, W, H) {
    if (!v.playing) return; // ININVENTORY ISPLAYING, 1
    const k = this.hudScale > 0 ? this.hudScale : Math.max(1, H / 400), sx = k, sy = k * 1.2; // matches the real game's HUD size (640x400 base), hud_aspectscale
    this.X = (x) => (x < 0 ? W + x * sx : x * sx); this.Y = (y) => (y < 0 ? H + y * sy : y * sy);
    // mugshot / numbers place their origin then extend right/down in HUD units
    const at = (fn, x, y) => { const bx = this.X(x), by = this.Y(y); this.X = (xx) => bx + (xx - x) * sx; this.Y = (yy) => by + (yy - y) * sy; fn(); this.X = (xx) => (xx < 0 ? W + xx * sx : xx * sx); this.Y = (yy) => (yy < 0 ? H + yy * sy : yy * sy); };
    at(() => this.img(v.face, 3, -34, sx, sy), 3, -34);
    at(() => this.number('HUDFONT_DOOM', v.health, 10, 82, -25, sx, sy, true), 82, -25);
    if (v.armorIcon) at(() => this.img(v.armorIcon, 20, -35, sx, sy, 'centerbottom'), 20, -35);
    if (v.armor) at(() => this.number('HUDFONT_DOOM', v.armor, 10, 82, -51, sx, sy, true), 82, -51);
    if (v.icon1) at(() => this.img(v.icon1, -14, -4, sx, sy, 'centerbottom'), -14, -4);
    if (v.a1) at(() => this.number('HUDFONT_DOOM', v.ammo1, 10, -25, -20, sx, sy, true), -25, -20);
    if (v.a2) {
      if (v.icon2) at(() => this.img(v.icon2, -14, -22, sx, sy, 'centerbottom'), -14, -22);
      at(() => this.number('HUDFONT_DOOM', v.ammo2, 10, -25, -38, sx, sy, true), -25, -38);
    }
  }
}
