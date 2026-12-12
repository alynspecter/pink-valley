// Screen overlay: Print / HudMessage text and FadeTo blends (cheap DOM layer).
export class Hud {
  constructor(root) {
    this.root = root;
    this.fade = document.createElement('div');
    this.fade.style.cssText = 'position:absolute;inset:0;pointer-events:none;background:rgba(0,0,0,0)';
    this.layer = document.createElement('div');
    this.layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;font:bold 22px/1.2 sans-serif;color:#fff;text-shadow:2px 2px 0 #000';
    root.append(this.fade, this.layer);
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
  flashPickup() { this.fade.animate([{ background: 'rgba(255,255,128,0.15)' }, { background: this.fade.style.background }], { duration: 120 }); }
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
