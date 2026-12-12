// Screen overlay: Print / HudMessage text and FadeTo blends (cheap DOM layer).
// GZDoom's DamageToAlpha table (v_blend.cpp)
const DTA = [0, 8, 16, 23, 30, 36, 42, 47, 53, 58, 62, 67, 71, 75, 79, 83, 87, 90, 94, 97, 100, 103, 107, 109, 112, 115, 118, 120, 123, 125, 128, 130, 133, 135, 137, 139, 141, 143, 145, 147, 149, 151, 153, 155, 157, 159, 160, 162, 164, 165, 167, 169, 170, 172, 173, 175, 176, 178, 179, 181, 182, 183, 185, 186, 187, 189, 190, 191, 192, 194, 195, 196, 197, 198, 200, 201, 202, 203, 204, 205, 206, 207, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 221, 222, 223, 224, 225, 226, 227, 228, 229, 229, 230, 231, 232, 233, 234, 235, 235, 236, 237];
export class Hud {
  constructor(root) {
    this.root = root;
    this.fade = document.createElement('div');
    this.fade.style.cssText = 'position:absolute;inset:0;pointer-events:none;background:rgba(0,0,0,0)';
    this.layer = document.createElement('div');
    this.layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;font:bold 22px/1.2 sans-serif;color:#fff;text-shadow:2px 2px 0 #000';
    this.blendEl = document.createElement('div');
    this.blendEl.style.cssText = 'position:absolute;inset:0;pointer-events:none;background:transparent';
    root.append(this.blendEl, this.fade, this.layer);
    this.fader = null; this.lastBlend = '';
    this.msgs = new Map(); this.time = 0;
    this.cur = [0, 0, 0, 0]; this.from = [0, 0, 0, 0]; this.to = [0, 0, 0, 0]; this.fadeT = 0; this.fadeDur = 0;
  }
  el(id, text, x, y) {
    let m = this.msgs.get(id);
    if (!m) { const e = document.createElement('div'); e.style.cssText = 'position:absolute;white-space:pre;text-align:center;transform:translate(-50%,-50%)'; this.layer.append(e); m = { e }; this.msgs.set(id, m); }
    m.e.textContent = text; m.e.style.left = x * 100 + '%'; m.e.style.top = y * 100 + '%'; m.e.style.opacity = 1;
    return m;
  }
  pickup(text) { const m = this.el('pickup', text, 0.02, 0.03); m.e.style.transform = 'none'; m.e.style.textAlign = 'left'; m.e.style.font = 'bold 15px/1.2 sans-serif'; m.start = this.time; m.hold = 3; m.type = 0; }
  // A_SetBlend: DFlashFader from (c1, a1) to (c2, a2) over secs
  setBlend(c1, a1, c2, a2, secs) {
    const rgb = (c) => [((c >> 16) & 255) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255];
    this.fader = { from: [...rgb(c1), a1], to: [...rgb(c2), a2], t: 0, dur: Math.max(secs, 1e-6) };
  }
  // V_AddBlend compositing of the player's palette effects, like GZDoom's 2D blend
  blendFrame(pl, W, dt) {
    let r = 0, g = 0, b = 0, a = 0;
    const add = (R, G, B, A) => { if (A <= 0) return; const a2 = a + (1 - a) * A, a3 = a / a2; r = r * a3 + R * (1 - a3); g = g * a3 + G * (1 - a3); b = b * a3 + B * (1 - a3); a = a2; };
    const mo = pl.mo;
    if (mo.powers) for (const p of mo.powers.values()) {
      if (!p.blend) continue;
      if (p.tics > 0 && p.tics <= 128 && p.tics & 8 && !p.info.flags['inventory.noscreenblink']) continue;
      add(p.blend[0], p.blend[1], p.blend[2], p.blend[3]);
    }
    if (pl.bonusCount) add(0xd6 / 255, 0xba / 255, 0x45 / 255, Math.min(0.5, (pl.bonusCount << 3) / 255));
    if (pl.damageCount) { const c = Math.min(pl.damageCount, 113); add(1, 0, 0, Math.min(175, DTA[c]) / 255); }
    if (pl.poisonCount) add(0.04, 0.2571, 0, Math.min(pl.poisonCount, 64) / 93.2571428571);
    if (this.fader) {
      const f = this.fader; f.t += dt; const k = Math.min(1, f.t / f.dur);
      add(f.from[0] + (f.to[0] - f.from[0]) * k, f.from[1] + (f.to[1] - f.from[1]) * k, f.from[2] + (f.to[2] - f.from[2]) * k, f.from[3] + (f.to[3] - f.from[3]) * k);
      if (k >= 1) this.fader = null;
    }
    const css = a > 0.002 ? `rgba(${(r * 255) | 0},${(g * 255) | 0},${(b * 255) | 0},${Math.min(1, a).toFixed(3)})` : 'transparent';
    if (css !== this.lastBlend) { this.lastBlend = css; this.blendEl.style.background = css; }
  }
  print(text) { const m = this.el('print', text, 0.5, 0.3); m.start = this.time; m.hold = 3; m.type = 0; }
  hudMessage(o) {
    let x = o.x, y = o.y;
    if (o.size && o.size[0]) { x = x / o.size[0]; y = y / o.size[1]; }
    else { if (x < 0) x = -x; if (y < 0) y = -y; x = x > 1 ? x % 1 : x; y = y > 1 ? y % 1 : y; }
    const m = this.el(o.id ? 'h' + o.id : 'h' + Math.random(), o.text, Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y)));
    m.start = this.time; m.hold = o.hold || 0; m.type = o.type & 0xff; m.extra = o.extra || [];
  }
  fadeTo(r, g, b, a, secs) { this.from = this.cur.slice(); this.to = [r, g, b, Math.max(0, Math.min(1, a))]; this.fadeT = 0; this.fadeDur = secs; }
  fadeRange() {}
  cancelFade() { this.cur = [0, 0, 0, 0]; this.to = this.cur.slice(); this.fadeDur = 0; this.apply(); }
  apply() { const c = this.cur; this.fade.style.background = `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${c[3]})`; }
  update(dt) {
    this.time += dt;
    if (this.fadeDur > 0 || this.cur.some((v, i) => v !== this.to[i])) {
      this.fadeT += dt; const k = this.fadeDur > 0 ? Math.min(1, this.fadeT / this.fadeDur) : 1;
      this.cur = this.from.map((v, i) => v + (this.to[i] - v) * k);
      if (k >= 1) { this.cur = this.to.slice(); this.fadeDur = 0; }
      this.apply();
    }
    for (const [id, m] of this.msgs) {
      const t = this.time - m.start;
      if (m.hold <= 0 && m.type === 0) continue; // hold 0 = stay forever
      let end = m.hold, op = 1;
      if (m.type === 1) { end = m.hold + (m.extra[0] || 0); if (t > m.hold) op = 1 - (t - m.hold) / (m.extra[0] || 1); }
      else if (m.type === 3) { const fi = m.extra[0] || 0, fo = m.extra[1] || 0; end = fi + m.hold + fo; op = t < fi ? t / fi : t > fi + m.hold ? 1 - (t - fi - m.hold) / (fo || 1) : 1; }
      else if (m.type === 2) { const tt = m.extra[0] || 0, fo = m.extra[1] || 0; const full = m.e.dataset.full ?? (m.e.dataset.full = m.e.textContent); const n = tt ? Math.floor(t / tt) : full.length; m.e.textContent = full.slice(0, n); end = full.length * tt + m.hold + fo; if (t > end - fo) op = 1 - (t - (end - fo)) / (fo || 1); }
      m.e.style.opacity = Math.max(0, Math.min(1, op));
      if (t >= end) { m.e.remove(); this.msgs.delete(id); }
    }
  }
}
