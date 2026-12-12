// Player weapons: GZDoom-style psprites (weapon + flash layers), raise/lower,
// A_WeaponReady/A_ReFire, selection, and the screen-space draw.
const WEAPONTOP = 32, WEAPONBOTTOM = 128;

class PSprite {
  constructor(owner) { this.p = owner; this.state = -1; this.tics = 0; this.sprite = 'TNT1'; this.frame = 'A'; this.bright = false; this.info = null; this.ox = 0; this.oy = 0; }
  setState(id) {
    const W = this.p.world, db = W.db;
    for (let guard = 0; guard < 200; guard++) {
      if (id < 0) { this.state = -1; return; }
      let st = db.states[id];
      while (st && st.flowOnly) { id = st.nextId; if (id < 0) { this.state = -1; return; } st = db.states[id]; }
      this.state = id;
      if (st.sprite !== '####' && st.sprite !== '----') this.sprite = st.sprite;
      if (st.frame !== '#') this.frame = st.frame;
      this.bright = !!st.bright;
      if (st.offset) { this.p.psx = st.offset[0] || this.p.psx; this.p.psy = st.offset[1] || this.p.psy; }
      this.tics = typeof st.tics === 'object' ? st.tics.random[0] : st.tics;
      if (st.action) {
        const r = W.actions.run(this.p.mo, st, this);
        if (this.state !== id) return; // action switched states itself
        if (r !== undefined && r !== id) { id = r; continue; }
      }
      if (this.tics !== 0) return;
      id = st.nextId;
    }
  }
  tick() { if (this.state < 0 || this.tics === -1) return; if (--this.tics <= 0) this.setState(this.p.world.db.states[this.state].nextId); }
}

export class Weapons {
  constructor(player) {
    this.player = player; this.world = player.world; this.mo = player.mo; Weapons.world = this.world;
    this.weapon = null; this.pending = null;
    this.psp = new PSprite(this); this.flash = new PSprite(this);
    this.psx = 0; this.psy = WEAPONBOTTOM; this.ready = 0; this.refire = 0;
    this.fire = false; this.alt = false; this.held = false;
    this.curbob = 0; this.bobbing = false; this.bobX = this.bobY = this.prevBobX = this.prevBobY = 0;
  }
  owned() { return [...this.mo.inv.keys()].map((k) => this.world.db.get(k)).filter((i) => i && i.isA('weapon')); }

  // ---- ammo (Weapon.CheckAmmo / DepleteAmmo / PlayerPawn.PickNewWeapon) ----
  static ammoInfo(db, w) {
    if (w._ammo) return w._ammo;
    if (Weapons.world) return Weapons.world.weaponAmmo(w);
    const t = (k) => { const v = w.props[k]?.[0]; return v && v.toLowerCase() !== 'none' && db.get(v) ? v.toLowerCase() : null; };
    const n = (k, d) => (w.props[k] ? parseFloat(w.props[k][0]) : d);
    return (w._ammo = {
      t1: t('weapon.ammotype') || t('weapon.ammotype1'), t2: t('weapon.ammotype2'),
      use1: n('weapon.ammouse', n('weapon.ammouse1', 0)), use2: n('weapon.ammouse2', 0),
      give1: n('weapon.ammogive', n('weapon.ammogive1', 0)), give2: n('weapon.ammogive2', 0),
      opt: !!w.flags['weapon.ammo_optional'], altOpt: !!w.flags['weapon.alt_ammo_optional'],
      both: !!w.flags['weapon.primary_uses_both'], altBoth: !!w.flags['weapon.alt_uses_both'], checkBoth: !!w.flags['weapon.ammo_checkboth'],
      hasAlt: w.label('altfire') >= 0,
    });
  }
  // mode: 0 primary, 1 alt, 2 either
  checkAmmo(mode, autoSwitch, requireAmmo = false, w = this.weapon) {
    if (!w) return false;
    if (mode === 2) { const ok = this.checkAmmo(0, false, false, w) || this.checkAmmo(1, false, false, w); if (!ok && autoSwitch) this.pickNewWeapon(); return ok; }
    const A = Weapons.ammoInfo(this.world.db, w), alt = mode === 1;
    if (!requireAmmo && (alt ? A.altOpt : A.opt)) return true;
    const c1 = A.t1 ? this.mo.inv.get(A.t1) || 0 : 0, c2 = A.t2 ? this.mo.inv.get(A.t2) || 0 : 0;
    let enough = (c1 >= A.use1 ? 1 : 0) | (c2 >= A.use2 ? 2 : 0);
    const mask = (alt ? A.altBoth : A.both) ? 3 : 1 << (alt ? 1 : 0);
    if (alt && !A.hasAlt) enough &= 1;
    if ((enough & mask) === mask || (enough && A.checkBoth)) return true;
    if (autoSwitch) this.pickNewWeapon();
    return false;
  }
  depleteAmmo(alt, checkEnough = true) {
    const w = this.weapon; if (!w) return false;
    if (checkEnough && !this.checkAmmo(alt ? 1 : 0, false)) return false;
    const A = Weapons.ammoInfo(this.world.db, w), inv = this.mo.inv;
    const take = (t, n) => { if (!t || !n) return; const v = Math.max(0, (inv.get(t) || 0) - n); inv.set(t, v); };
    if (!alt) { take(A.t1, A.use1); if (A.both) take(A.t2, A.use2); }
    else { take(A.t2, A.use2); if (A.altBoth) take(A.t1, A.use1); }
    return true;
  }
  // PickNewWeapon -> BestWeapon: lowest SelectionOrder whose primary fire has ammo
  pickNewWeapon() {
    let best = null, order = Infinity;
    for (const w of this.owned()) {
      const o = this.order(w); if (o >= order) continue;
      const A = Weapons.ammoInfo(this.world.db, w);
      if (!A.opt && !this.checkAmmo(0, false, false, w)) continue;
      best = w; order = o;
    }
    if (best && best !== this.weapon) this.select(best);
    return best;
  }

  give(info) {
    if (!info.isA('weapon')) return;
    if (this.weapon === info || this.pending === info) return;
    this.select(info);
  }
  take(cls) { if (this.weapon && this.weapon.name === cls && !this.mo.inv.has(cls)) { this.weapon = null; this.psp.state = -1; const o = this.owned(); if (o.length) this.select(o[0]); } }
  select(info) {
    if (!info) return false;
    this.pending = info;
    if (!this.weapon || this.psp.state < 0) this.bringUp();
    return true;
  }
  bringUp() {
    const w = this.pending; this.pending = null; if (!w) return;
    this.weapon = w; this.psp.info = w; this.flash.state = -1;
    this.psy = WEAPONBOTTOM; this.psx = 0;
    const id = w.label('select'); this.psp.setState(id >= 0 ? id : w.label('ready'));
    this.world.onWeaponUp?.(w);
  }
  cycle(dir) { const o = this.owned().sort((a, b) => this.order(a) - this.order(b)); if (!o.length) return; let i = o.indexOf(this.pending || this.weapon); i = (i + dir + o.length) % o.length; this.select(o[i]); }
  slot(n) { const o = this.owned().sort((a, b) => this.order(a) - this.order(b)); if (o[n]) this.select(o[n]); }
  order(i) { return this.world.db.num(i, 'weapon.selectionorder', 1000); }

  // ---- action hooks (called from actions.js with the psprite as context) ----
  weaponReady(flags = 0) {
    const w = this.weapon; if (!w) return;
    // WRF_NOBOB 1, WRF_NOSWITCH 2, WRF_NOPRIMARY 4, WRF_NOSECONDARY 8 (constants.zs)
    if (this.pending && !(flags & 2)) { const id = w.label('deselect'); if (id >= 0) { this.psp.setState(id); return; } }
    this.ready = 1;
    // DoReadyWeaponToFire: primary wins over alt; NOAUTOFIRE needs a fresh press
    if (!(flags & 4) && this.fire) { if (!this.held || !w.flags['weapon.noautofire']) { this.held = true; this.fireWeapon(false, null); return; } }
    else if (!(flags & 8) && this.alt) { if (!this.held || !w.flags['weapon.noautofire']) { this.held = true; this.fireWeapon(true, null); return; } }
    else this.held = false;
    this.bobbing = !(flags & 1); // WF_WEAPONBOBBING unless WRF_NOBOB
  }
  // PlayerPawn.FireWeapon / FireWeaponAlt
  fireWeapon(alt, state) {
    const w = this.weapon; if (!w) return;
    if (!this.checkAmmo(alt ? 1 : 0, true)) return;
    this.altFire = alt;
    if (!w.flags['weapon.noalert']) this.world.noiseAlert?.(this.p.mo, this.p.mo); // P_NoiseAlert
    let id = state ?? -1;
    if (id < 0) { // GetAtkState / GetAltAtkState: Hold on refire
      if (this.refire) id = w.label(alt ? 'althold' : 'hold');
      if (id < 0) id = w.label(alt ? 'altfire' : 'fire');
    }
    if (id >= 0) this.psp.setState(id);
  }
  // PlayerPawn.BobWeapon: curbob eases toward player.bob; angle = 128*maptime * 360/8192
  updateBob() {
    const p = this.player;
    this.prevBobX = this.bobX; this.prevBobY = this.bobY;
    const target = this.bobbing ? p.bob || 0 : 0;
    if (this.curbob !== target) {
      if (Math.abs(target - this.curbob) <= 1) this.curbob = target;
      else this.curbob += Math.sign(target - this.curbob) * Math.max(1, Math.abs(this.curbob - target) / 40);
    }
    const ang = (128 * this.world.tic) * (2 * Math.PI / 8192);
    const b = this.bobbing ? p.bob || 0 : this.curbob;
    if (this.curbob !== 0) { this.bobX = b * Math.cos(ang); this.bobY = b * Math.abs(Math.sin(ang)); }
    else { this.bobX = 0; this.bobY = 0; }
  }
  lower(speed = 6) {
    this.psy += speed;
    if (this.psy < WEAPONBOTTOM) return;
    this.psy = WEAPONBOTTOM;
    if (this.pending) this.bringUp(); else { this.psp.state = -1; }
    return -2; // state already changed
  }
  raise(speed = 6) {
    if (this.pending) { const id = this.weapon.label('deselect'); if (id >= 0) this.psp.setState(id); return; }
    this.psy -= speed;
    if (this.psy > WEAPONTOP) return;
    this.psy = WEAPONTOP;
    const id = this.weapon.label('ready'); this.psp.setState(id); return -2;
  }
  // A_ReFire(flash, autoSwitch)
  refireCheck(label, autoSwitch = true) {
    const w = this.weapon; if (!w) return;
    const pend = !!this.pending;
    if (this.fire && !this.altFire && !pend && this.mo.health > 0) { this.refire++; return this.refireTo(false, label); }
    if (this.alt && this.altFire && !pend && this.mo.health > 0) { this.refire++; return this.refireTo(true, label); }
    this.refire = 0;
    this.checkAmmo(this.altFire ? 1 : 0, autoSwitch);
  }
  refireTo(alt, label) {
    const before = this.psp.state;
    const id = label ? this.world.actions.findState(this.mo, label) : -1;
    this.fireWeapon(alt, id >= 0 ? id : null);
    if (this.psp.state !== before) return -2; // state already changed
  }
  gunFlash(label) { const w = this.weapon; if (!w) return; const id = label ? w.label(label) : w.label('flash'); if (id >= 0) this.flash.setState(id); }

  tick(cmd) {
    this.fire = !!cmd.fire; this.alt = !!cmd.alt;
    if (!this.fire && !this.alt) this.held = false;
    if (this.pending && !this.weapon) this.bringUp();
    this.bobbing = false;
    this.psp.tick(); this.flash.tick();
    // A_WeaponReady runs on the frame's first tic only; keep bobbing while in a Ready state
    if (!this.bobbing && this.weapon && this.psp.state >= 0 && this.world.db.states[this.psp.state].action?.fn?.toLowerCase() === 'a_weaponready') this.bobbing = true;
    this.updateBob();
  }
}

// ---- drawing ---------------------------------------------------------------------
const VS = `#version 300 es
layout(location=0) in vec2 aPos; layout(location=1) in vec3 aUV;
out vec3 vUV; void main(){ vUV = aUV; gl_Position = vec4(aPos, 0.0, 1.0); }`;
const FS = `#version 300 es
precision highp float; precision highp sampler2DArray;
in vec3 vUV; uniform sampler2DArray uTex; uniform vec4 uColor; uniform vec4 uCMStart; uniform vec3 uCMRange; out vec4 frag;
void main(){ vec4 t = texture(uTex, vUV); if (t.a < 0.5) discard;
  if (uCMStart.w > 0.5) { float g = dot(t.rgb, vec3(0.3, 0.56, 0.14)); frag = vec4(clamp(uCMStart.rgb + g * uCMRange, 0.0, 1.0), t.a); return; }
  frag = vec4(t.rgb * uColor.rgb, t.a * uColor.a); }`;

export class WeaponRenderer {
  constructor(gl, compile, sprites) {
    this.gl = gl; this.sp = sprites; this.prog = compile(gl, VS, FS);
    this.vao = gl.createVertexArray(); gl.bindVertexArray(this.vao);
    this.vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    this.data = new Float32Array(2 * 4 * 5); gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 20, 8);
    gl.bindVertexArray(null);
  }
  // light: 0..1 multiplier from the player's sector, color [r,g,b]
  // Doom psprite placement: 320x200 units, x scaled for 4:3 (H/240), y = H/200; the
  // weapon hangs from the centre of the view window, so a status bar lifts it like vanilla.
  draw(weapons, w, h, barH, light, color, frac = 1, cm = null) {
    const gl = this.gl, sp = this.sp; if (!sp.tex) return;
    const scale = h / 200, xs = h / 240, cx = w / 2, cy = (h - barH) / 2;
    gl.useProgram(this.prog.p); gl.bindVertexArray(this.vao); gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, sp.tex); gl.uniform1i(this.prog.u.uTex, 0);
    if (cm) { gl.uniform4f(this.prog.u.uCMStart, cm[0], cm[1], cm[2], 1); gl.uniform3f(this.prog.u.uCMRange, cm[3] - cm[0], cm[4] - cm[1], cm[5] - cm[2]); } else gl.uniform4f(this.prog.u.uCMStart, 0, 0, 0, 0);
    for (const ps of [weapons.psp, weapons.flash]) {
      if (ps.state < 0 || ps.sprite === 'TNT1') continue;
      const f = sp.frame(ps.sprite, ps.frame, 0); if (!f) continue;
      const bx = weapons.prevBobX + (weapons.bobX - weapons.prevBobX) * frac, by = weapons.prevBobY + (weapons.bobY - weapons.prevBobY) * frac;
      const left = cx + (weapons.psx + bx - f.ox - 160) * xs, top = cy + (weapons.psy + by - f.oy - 100) * scale;
      const right = left + f.w * xs, bot = top + f.h * scale;
      const vh = h - barH, X = (x) => (x / w) * 2 - 1, Y = (y) => 1 - (y / vh) * 2;
      let u0 = f.u0, u1 = f.u1; if (f.mirror) [u0, u1] = [u1, u0];
      const d = this.data;
      d.set([X(left), Y(top), u0, f.v0, f.layer, X(right), Y(top), u1, f.v0, f.layer, X(left), Y(bot), u0, f.v1, f.layer, X(right), Y(bot), u1, f.v1, f.layer]);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo); gl.bufferSubData(gl.ARRAY_BUFFER, 0, d);
      const k = ps.bright ? 1 : light;
      gl.uniform4f(this.prog.u.uColor, color[0] * k, color[1] * k, color[2] * k, 1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST);
  }
}
