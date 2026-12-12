// Action functions (A_*) and the DECORATE/ZScript expression compiler.
// Action args and anonymous-function bodies are compiled once into JS
// functions evaluated against a scope proxy (case-insensitive names).
const DEG = Math.PI / 180, FIX = 65536;

// ---- constants ---------------------------------------------------------------
const C = {
  true: 1, false: 0, null: 0,
  chan_auto: 0, chan_weapon: 1, chan_voice: 2, chan_item: 3, chan_body: 4, chan_5: 5, chan_6: 6, chan_7: 7, chan_listenerz: 8, chan_maybe_local: 16, chan_ui: 32, chan_nopause: 64, chan_loop: 256, chan_nostop: 4096, chan_overlap: 8192,
  attn_none: 0, attn_norm: 1, attn_idle: 1.001, attn_static: 3,
  aaptr_default: 0, aaptr_null: 1, aaptr_target: 2, aaptr_master: 4, aaptr_tracer: 8, aaptr_player_gettarget: 16, aaptr_player_getconversation: 32, aaptr_player1: 64, aaptr_friendplayer: 0x4000, aaptr_linetarget: 0x8000,
  ptr_target: 2, ptr_master: 4, ptr_tracer: 8,
  cmf_aimoffset: 1, cmf_aimdirection: 2, cmf_trackowner: 4, cmf_checktargetdead: 8, cmf_absolutepitch: 16, cmf_offsetpitch: 32, cmf_savepitch: 64, cmf_absoluteangle: 128, cmf_badpitch: 256,
  sxf_transfertranslation: 1, sxf_absoluteposition: 2, sxf_absoluteangle: 4, sxf_absolutemomentum: 8, sxf_absolutevelocity: 8, sxf_setmaster: 16, sxf_nocheckposition: 32, sxf_telefrag: 64, sxf_clientside: 128, sxf_transferambushflag: 256, sxf_transferpitch: 512, sxf_transferpointers: 1024, sxf_useblood: 2048, sxf_clearcallertid: 4096, sxf_multiplyspeed: 8192, sxf_transferscale: 16384, sxf_transferspecial: 32768, sxf_clearcallerspecial: 65536, sxf_transferstencilcol: 131072, sxf_transferalpha: 262144, sxf_transferrenderstyle: 524288, sxf_settarget: 1048576, sxf_settracer: 2097152, sxf_nopointers: 4194304, sxf_originator: 8388608, sxf_transfersprite: 16777216, sxf_transferroll: 33554432, sxf_isTarget: 67108864, sxf_istarget: 67108864, sxf_ismaster: 134217728, sxf_istracer: 268435456,
  cvf_relative: 1, cvf_replace: 2,
  cpf_useammo: 1, cpf_daggersound: 2, cpf_pullin: 4, cpf_norandompuff: 8, cpf_nonturn: 16, cpf_steal_armor: 32,
  xf_hurtsource: 1, xf_notmissile: 4, xf_explicitdamagetype: 8, xf_noaffectsource: 16, xf_nosplash: 16, xf_thrustz: 32, xf_thrustless: 64, xf_nodamage: 128, xf_circular: 256,
  lof_nosightcheck: 1, lof_nosoundcheck: 2, lof_dontchasegoal: 4, lof_noseesound: 8, lof_fullvolseesound: 16, lof_nojump: 32,
  chf_fastchase: 1, chf_noplayactive: 2, chf_nightmarefast: 4, chf_resurrect: 8, chf_dontmove: 16, chf_norandomturn: 32, chf_nodirectionturn: 64, chf_nopostattackturn: 128, chf_stopifblocked: 256, chf_dontidle: 512, chf_dontlookallaround: 1024, chf_dontturn: 416,
  wrf_nobob: 1, wrf_noswitch: 2, wrf_noprimary: 4, wrf_nosecondary: 8, wrf_nofire: 12, wrf_allowreload: 16, wrf_allowzoom: 32, wrf_disableswitch: 64, wrf_allowuser1: 128, wrf_allowuser2: 256, wrf_allowuser3: 512, wrf_allowuser4: 1024,
  fbf_useammo: 1, fbf_norandom: 2, fbf_explicitangle: 4, fbf_nopitch: 8, fbf_noflash: 16, fbf_norandompuff: 32,
  cbaf_aimfacing: 1, cbaf_norandom: 2, cbaf_explicitangle: 4, cbaf_nopitch: 8, cbaf_norandompuff: 16,
  ffmf_useammo: 1, cmf_checkmissile: 0,
  stf_noplaysound: 0, rsf_fog: 1, rsf_keepangle: 2, rsf_telefrag: 4,
  cpxf_ancestor: 1, cpxf_lessorequal: 2, cpxf_noz: 4, cpxf_countdead: 8, cpxf_deadonly: 16, cpxf_exact: 32, cpxf_settarget: 64, cpxf_setmaster: 128, cpxf_settracer: 256, cpxf_farthest: 512, cpxf_closest: 1024, cpxf_setonptr: 2048, cpxf_checksight: 4096,
  slf_fixed: 0, jlosf_proj: 1, jlosf_noactors: 2, jlosf_combatant: 4, jlosf_alerted: 8,
  sf_fullbright: 0, dmss_foilinvul: 1, dmss_affectarmor: 2, dmss_kill: 4, dmss_nofactor: 8, kill_noaffectpointers: 0,
  style_none: 0, style_normal: 1, style_fuzzy: 2, style_soultrans: 3, style_optfuzzy: 4, style_stencil: 5, style_translucent: 6, style_add: 7, style_shaded: 8, style_translucentstencil: 9, style_shadow: 10, style_subtract: 11, style_addstencil: 12, style_addshaded: 13,
  sight_default: 0,
};
const STYLES = ['none', 'normal', 'fuzzy', 'soultrans', 'optfuzzy', 'stencil', 'translucent', 'add', 'shaded', 'translucentstencil', 'shadow', 'subtract', 'addstencil', 'addshaded'];

// ---- source translation --------------------------------------------------------
// ZScript keywords are case-insensitive; JS's are not (only touch code outside string literals)
const KW = /\b(if|else|return|while|for|do|break|continue|switch|case|default|true|false|null|let|int|double|bool|string|let)\b/gi;
const lowerKeywords = (src) => src.split(/("(?:[^"\\]|\\.)*")/).map((part, i) => (i & 1 ? part : part.replace(KW, (k) => k.toLowerCase()))).join('');
function translate(src) {
  return lowerKeywords(src)
    .replace(/\b(random|frandom|randompick|frandompick)\s*\[[^\]]*\]/gi, '$1')
    // locals must be block-scoped: a `var` inside with($) would write through to the scope proxy
    .replace(/\b(?:let|int|uint|double|float|bool|string|name|Actor|vector2|vector3|class<\w+>)\s+(?=[A-Za-z_]\w*\s*(=|;|,))/g, 'let ')
    .replace(/\b(self|invoker)\s*\./gi, '')
    .replace(/~==/g, '==')
    .replace(/(^|[(,])\s*[A-Za-z_]\w*\s*:(?!:)/g, '$1')
    .replace(/\bstatic\s+const\b/gi, 'var');
}
const cache = new Map();
function compile(src, isExpr) {
  const key = (isExpr ? 'e:' : 's:') + src;
  let f = cache.get(key);
  if (f === undefined) {
    try { f = new Function('$', isExpr ? `with($){return (${translate(src)});}` : `with($){${translate(src)}}`); }
    catch (e) { console.warn('compile failed:', src.slice(0, 120), e.message); f = null; }
    cache.set(key, f);
  }
  return f;
}

export class Actions {
  constructor(world) {
    this.W = world; world.actions = this;
    this.cur = null; // actor running the current action
    const self = this;
    // scope proxy: every identifier resolves here (functions, constants, actor fields)
    this.scope = new Proxy({}, {
      has: (_, k) => typeof k === 'string' && !(k in globalThis && k !== 'name' && k !== 'status' && k !== 'top' && k !== 'self' && k !== 'length' && k !== 'origin'),
      get: (_, k) => (k === Symbol.unscopables ? undefined : self.lookup(String(k))),
      set: (_, k, v) => { self.assign(String(k), v); return true; },
    });
  }

  lookup(k) {
    const lk = k.toLowerCase(), a = this.cur;
    const cf = a && a.info.funcs?.[lk];
    if (cf && cf.body !== undefined) return this.classFunc(a, lk, cf);
    const fn = this.fns[lk];
    if (fn) return (...args) => fn.call(this, a, ...args);
    if (lk in C) return C[lk];
    if (a) {
      if (a.vars && lk in a.vars) return a.vars[lk];
      switch (lk) {
        case 'self': return a;
        case 'health': return a.health; case 'angle': return a.angle / DEG; case 'pitch': return a.pitch / DEG;
        case 'pos': return { x: a.x, y: a.y, z: a.z }; case 'x': return a.x; case 'y': return a.y; case 'z': return a.z;
        case 'velx': return a.vx; case 'vely': return a.vy; case 'velz': return a.vz; case 'vel': return { x: a.vx, y: a.vy, z: a.vz };
        case 'target': return a.target || null; case 'master': return a.master || null; case 'tracer': return a.tracer || null;
        case 'floorz': return a.floorz; case 'ceilingz': return a.ceilingz; case 'height': return a.height; case 'radius': return a.radius;
        case 'speed': return a.speed; case 'alpha': return a.alpha; case 'scale': return { x: a.scaleX, y: a.scaleY };
        case 'tid': return a.tid; case 'special': return a.special; case 'args': return a.args; case 'player': return a.player || null;
        case 'waterlevel': return 0; case 'reactiontime': return a.reactionTime || 0; case 'threshold': return a.threshold || 0;
        case 'level': return { time: this.W.tic, maptime: this.W.tic, mapname: this.W.mapName };
        case 'gametic': return this.W.tic; case 'multiplayer': return false; case 'deathmatch': return false;
        case 'bdormant': return !!a.flags.dormant; case 'bshootable': return !!a.flags.shootable; case 'bsolid': return !!a.flags.solid;
        case 'bfriendly': return !!a.flags.friendly; case 'bcorpse': return a.health <= 0;
      }
      if (lk.startsWith('b') && lk.length > 2) return !!a.flags[lk.slice(1)];
      if (lk.startsWith('user_')) return 0;
    }
    return 0;
  }
  assign(k, v) {
    const lk = k.toLowerCase(), a = this.cur; if (!a) return;
    switch (lk) {
      case 'health': a.health = v; return; case 'angle': a.angle = v * DEG; return; case 'pitch': a.pitch = v * DEG; return;
      case 'velx': a.vx = v; return; case 'vely': a.vy = v; return; case 'velz': a.vz = v; return;
      case 'alpha': a.alpha = v; return; case 'speed': a.speed = v; return; case 'target': a.target = v; return;
      case 'master': a.master = v; return; case 'tracer': a.tracer = v; return; case 'reactiontime': a.reactionTime = v; return;
      case 'threshold': a.threshold = v; return; case 'special': a.special = v; return; case 'tid': a.tid = v; return;
    }
    if (lk.startsWith('b') && lk.length > 2 && !(a.vars && lk in a.vars)) { a.flags[lk.slice(1)] = !!v; return; }
    if (!a.vars) a.vars = {};
    a.vars[lk] = v;
  }

  // call a mod-defined ZScript method on actor a
  classFunc(a, name, cf) {
    if (cf._f === undefined) {
      const params = String(cf.args || '').split(',').map((p) => p.trim().split(/\s+/).pop()).filter((p) => p && /^[A-Za-z_]\w*$/.test(p));
      try { cf._f = new Function('$', ...params, `with($){${translate(cf.body)}}`); } catch (e) { console.warn('compile failed:', name, e.message); cf._f = null; }
    }
    return (...args) => { if (!cf._f) return 0; const prev = this.cur; this.cur = a; try { return cf._f(this.scope, ...args); } finally { this.cur = prev; } };
  }

  evalArg(a, s) {
    if (s === undefined || s === '') return undefined;
    if (/^-?\d+(\.\d+)?$/.test(s)) return +s;
    if (/^"[^"]*"$/.test(s)) return s.slice(1, -1);
    const f = compile(s, true);
    if (!f) return 0;
    const prev = this.cur; this.cur = a;
    try { return f(this.scope); } catch (e) { return 0; } finally { this.cur = prev; }
  }

  // Run the action of a state; returns a state id to jump to, or undefined.
  run(a, st, ctx = null) {
    const act = st.action;
    const prev = this.cur, prevCtx = this.ctx; this.cur = a; this.ctx = ctx; this.jump = undefined;
    try {
      if (act.code !== undefined) {
        const f = act._f === undefined ? (act._f = compile(act.code, false)) : act._f;
        if (f) { const r = f(this.scope); if (r !== undefined && r !== null) return this.toState(a, r); }
        return undefined;
      }
      const lk = act._lk || (act._lk = act.fn.toLowerCase());
      const cf = a.info.funcs?.[lk];
      const fn = cf && cf.body !== undefined ? ((x, ...v) => this.classFunc(x, lk, cf)(...v)) : this.fns[lk];
      if (!fn) { this.missing(act.fn); return undefined; }
      const args = act._args || (act._args = act.args.map((s) => (/^-?\d+(\.\d+)?$/.test(s) ? +s : /^"[^"]*"$/.test(s) ? s.slice(1, -1) : { src: s })));
      const vals = args.map((v) => (v && v.src !== undefined ? this.evalArg(a, v.src) : v));
      const r = fn.call(this, a, ...vals);
      return this.toState(a, r);
    } catch (e) {
      if (!this.errs) this.errs = new Set();
      const k = (act.fn || act.code || '').slice(0, 60);
      if (!this.errs.has(k)) { this.errs.add(k); console.warn('action error in', a.cls, k, e.message); }
      return undefined;
    } finally { this.cur = prev; this.ctx = prevCtx; }
  }

  toState(a, r) {
    if (r === undefined || r === null || r === false || r === true) return undefined;
    if (typeof r === 'number') return r >= 0 ? r : undefined;
    if (typeof r === 'object' && r.state !== undefined && r.world === undefined) return r.state; // a state jump, not a returned actor
    if (typeof r === 'string') { const id = this.findState(a, r); return id >= 0 ? id : undefined; }
    return undefined;
  }
  findState(a, label) {
    if (typeof label === 'number') { // A_Jump with an offset: relative to the current state
      const o = this.ctx || a; return label > 0 ? o.state + label : -1;
    }
    const o = this.ctx || a;
    label = String(label);
    if (/^\d+$/.test(label)) return o.state + +label;
    const db = this.W.db;
    const id = db.resolveGoto(db.states[o.state]?.owner || o.info?.name || a.cls, label);
    if (id >= 0) return id;
    return (o.info || a.info).label(label);
  }
  missing(fn) { if (!this.miss) this.miss = new Set(); const k = fn.toLowerCase(); if (!this.miss.has(k)) { this.miss.add(k); console.warn('action not implemented:', fn); } }

  // ---- helpers ------------------------------------------------------------------
  ptr(a, p) { if (!p) return a; if (p === 2) return a.target; if (p === 4) return a.master; if (p === 8) return a.tracer; if (p === 1) return null; if (p === 64 || p === 0x4000) return this.W.player?.mo; if (p === 16) return a.player ? this.aimLine(a, a.angle, 8192, 35 * DEG).target : null; return a; }
  dist(a, b) { return Math.hypot(b.x - a.x, b.y - a.y); }
  dist3(a, b) { return Math.hypot(b.x - a.x, b.y - a.y, b.z + b.height / 2 - (a.z + a.height / 2)); }
  angleTo(a, b) { return Math.atan2(b.y - a.y, b.x - a.x); }
  sight(a, b) { return b && this.W.physics ? this.W.physics.checkSight(a, b) : !!b; }
  rnd(n = 256) { return Math.floor(Math.random() * n); }
  random2() { return this.rnd(256) - this.rnd(256); }
  sound(a, snd, chan, vol, loop, attn) { this.W.audio?.sound(snd, a, vol ?? 1, chan ?? 0, !!loop, attn ?? 1); }
  // Actor.CheckInventory: amount > 0 -> have at least that many; amount 0 -> at the item's MaxAmount
  checkInv(t, cls, amount = 0) {
    if (!t || !cls) return false;
    const key = String(cls).toLowerCase(); if (!t.inv.has(key) && key !== 'health') return false;
    const n = this.W.countInv(t, cls);
    if (amount > 0) return n >= amount;
    const info = this.W.db.get(key);
    const max = t.ammoMax?.get(info?.name || key) ?? (info ? this.W.db.num(info, 'inventory.maxamount', 1) : 1);
    return n >= max;
  }
  sndProp(a, k) { const v = a.info.props[k]; return v && v[0]; }

  spawnMissile(src, cls, z, ang, pitch, target) {
    const info = this.W.db.get(this.W.db.replacement.get(String(cls).toLowerCase()) || cls);
    if (!info) return null;
    const m = this.W.spawn(info, src.x, src.y, z, ang);
    if (!m) return null;
    m.target = src; // missile owner
    const sp = this.W.db.num(info, 'speed', 10);
    m.vx = Math.cos(ang) * Math.cos(pitch) * sp; m.vy = Math.sin(ang) * Math.cos(pitch) * sp; m.vz = -Math.sin(pitch) * sp;
    if (m.flags.floorhugger || m.flags.ceilinghugger) m.vz = 0;
    m.tracer = target; m.flags.missile = true;
    const snd = this.sndProp(m, 'seesound'); if (snd) this.sound(m, snd);
    // P_CheckMissileSpawn: randomize tics, step a little forward (still inside the shooter's radius)
    if (m.flags.randomize && m.tics > 0) { m.tics -= this.rnd(256) & 3; if (m.tics < 1) m.tics = 1; }
    const maxd = src.radius ?? 0;
    if (maxd > 0 && (m.vx || m.vy)) { let ax = m.vx, ay = m.vy, az = m.vz; do { ax *= 0.5; ay *= 0.5; az *= 0.5; } while (ax * ax + ay * ay >= maxd * maxd); m.x += ax; m.y += ay; m.z += az; }
    this.W.physics?.settle(m);
    if (this.W.physics && !m.flags.noclip && !this.W.physics.checkPosition(m, m.x, m.y)) this.W.explodeMissile(m, this.W.physics.blockLine, this.W.physics.blockThing);
    return m;
  }
  aimPitch(src, z, t) { if (!t) return 0; const d = this.dist(src, t) || 1; return -Math.atan2(t.z + t.height / 2 - z, d); }

  // ---- player aiming (P_AimLineAttack / P_BulletSlope / P_SpawnPlayerMissile) ----
  viewPitch(a) { return a.player ? -(a.player.pitch || 0) : a.pitch || 0; } // GZDoom sense: positive looks down
  attackZ(a) { return a.z + a.height / 2 + (a.player ? this.W.db.num(a.info, 'player.attackzoffset', 8) : 8) - (a.floorClip || 0); }
  aimLine(a, ang, range, vrange, z0 = this.attackZ(a)) {
    const W = this.W, P = W.physics, base = this.viewPitch(a);
    const res = { pitch: base, target: null };
    if (!P) return res;
    const dx = Math.cos(ang), dy = Math.sin(ang);
    const wall = P.lineAttack(a, ang, range, z0, 0, true); // first solid wall (things ignored)
    const maxD = wall.t * range;
    let best = Infinity;
    for (const t of W.actors) {
      if (!t.alive || t === a || !t.flags.shootable || t.flags.noblockmap || (t.flags.friendly && a.player)) continue;
      const d = rayBox(a.x, a.y, dx, dy, t.x, t.y, t.radius);
      if (d < 0 || d > maxD || d >= best) continue;
      const dd = Math.max(d, 1);
      const ptop = -Math.atan2(t.z + t.height - z0, dd), pbot = -Math.atan2(t.z - z0, dd);
      const lo = Math.max(ptop, base - vrange), hi = Math.min(pbot, base + vrange);
      if (lo > hi) continue;
      if (!P.checkSight(a, t)) continue;
      best = d; res.target = t; res.pitch = (lo + hi) / 2;
    }
    return res;
  }
  autoaimRange(a) { const w = a.player?.weapons.weapon; return w && w.flags['weapon.noautoaim'] ? 0.5 * DEG : 35 * DEG; }
  bulletSlope(a) {
    const vr = this.autoaimRange(a);
    let r;
    for (const d of [0, 5.625, -5.625]) { r = this.aimLine(a, a.angle + d * DEG, 1024, vr); if (r.target) return r; }
    return r;
  }
  // SpawnPlayerMissile: autoaim may turn the shot by 5.625 degrees
  spawnPlayerMissile(a, cls, ang, ox, oy, height, noAutoaim) {
    let an = ang, pitch = this.viewPitch(a), target = null;
    if (!noAutoaim) {
      const vr = this.autoaimRange(a);
      for (const d of [0, 5.625, -5.625]) { const r = this.aimLine(a, ang + d * DEG, 1024, vr); if (r.target) { an = ang + d * DEG; pitch = r.pitch; target = r.target; break; } }
    }
    const z = a.z + a.height / 2 - (a.floorClip || 0) + (a.player ? this.W.db.num(a.info, 'player.attackzoffset', 8) - 4 : 4) + height;
    const m = this.spawnMissile({ x: a.x + ox, y: a.y + oy, radius: a.radius }, cls, z, an, pitch, null);
    if (m) { m.target = a; if (target && m.flags.seekermissile) m.tracer = target; }
    return m;
  }
  isWeaponState() { return !!(this.ctx && this.ctx.p); }
  useAmmo(a) { const w = a.player?.weapons; if (!w || !this.isWeaponState()) return true; return w.depleteAmmo(!!w.altFire, true); }

  // ---- the functions ---------------------------------------------------------------
  fns = {
    // flow
    a_jump(a, chance, ...labels) { if (labels.length && this.rnd(256) < chance) return this.findState(a, labels[this.rnd(labels.length)]); },
    a_jumpif(a, cond, label) { if (cond) return this.findState(a, label); },
    a_jumpifinventory(a, cls, amount, label, ptr) { if (this.checkInv(this.ptr(a, ptr), cls, amount)) return this.findState(a, label); },
    a_jumpifintargetinventory(a, cls, amount, label, ptr) { if (a.target && this.checkInv(this.ptr(a.target, ptr), cls, amount)) return this.findState(a, label); },
    a_jumpifhealthlower(a, hp, label, ptr) { const t = this.ptr(a, ptr); if (t && t.health < hp) return this.findState(a, label); },
    a_jumpifcloser(a, d, label, noz) { const t = a.player ? null : a.target; if (t && (noz ? this.dist(a, t) : this.dist3(a, t)) < d && this.sight(a, t)) return this.findState(a, label); },
    a_jumpiftargetinsidemeleerange(a, label) { if (this.inMelee(a)) return this.findState(a, label); },
    a_jumpiftargetinlos(a, label, fov, flags, dist) { const t = a.target; if (t && this.sight(a, t) && (!dist || this.dist(a, t) <= dist)) return this.findState(a, label); },
    a_checksight(a, label) { const p = this.W.player?.mo; if (!p || !this.sight(p, a)) return this.findState(a, label); },
    a_checkfloor(a, label) { if (a.z <= a.floorz + 0.5) return this.findState(a, label); },
    a_checkceiling(a, label) { if (a.z + a.height >= a.ceilingz - 0.5) return this.findState(a, label); },
    a_checkflag(a, flag, label, ptr) { const t = this.ptr(a, ptr); if (t && t.flags[String(flag).toLowerCase().replace(/^.*\./, '')]) return this.findState(a, label); },
    a_checkrange(a, d, label) { const p = this.W.player?.mo; if (!p || this.dist3(a, p) > d) return this.findState(a, label); },
    // A_CheckProximity (GZDoom): exact class unless ANCESTOR; z-range unless NOZ; dead ones only with COUNTDEAD/DEADONLY
    a_checkproximity(a, label, cls, d, count = 1, flags = 0, ptr = 0) {
      const ref = this.ptr(a, ptr); if (!ref) return;
      cls = String(cls).toLowerCase(); let n = 0;
      for (const t of this.W.actors) {
        if (!t.alive || t === ref || t === a) continue;
        if (flags & 1 ? !t.info.isA(cls) : t.cls !== cls) continue;
        if (this.dist(ref, t) >= d) continue;
        if (!(flags & 4) && !(ref.z > t.z ? ref.z - (t.z + t.height) < d : t.z - (ref.z + ref.height) < d)) continue;
        if (flags & 4096 && !this.sight(t, ref)) continue;
        const dead = t.health <= 0 && t.flags.ismonster;
        if (dead ? !(flags & 24) : flags & 16) continue;
        n++;
      }
      const ok = n === count || (n < count ? !!(flags & 2) && !(flags & 32) : !(flags & 34));
      if (ok) return this.findState(a, label);
    },
    a_countdown(a) { if (--a.reactionTime <= 0) { this.W.kill(a, null, 'None'); } },
    resolvestate(a, label) { return label === null || label === 0 ? null : { state: this.findState(a, label) }; },
    state(a, label) { return { state: this.findState(a, label) }; },
    findstate(a, label) { return { state: this.findState(a, label) }; },
    setstate(a, st) { if (st && st.state >= 0) a.setState(st.state); },
    random(a, lo, hi) { lo = Math.trunc(lo); hi = Math.trunc(hi); if (hi < lo) [lo, hi] = [hi, lo]; return lo + this.rnd(hi - lo + 1); },
    frandom(a, lo, hi) { return lo + Math.random() * (hi - lo); },
    randompick(a, ...v) { return v[this.rnd(v.length)]; },
    countinv(a, cls, ptr) { const t = this.ptr(a, ptr); return t ? this.W.countInv(t, cls) : 0; },
    checkinventory(a, cls, amount = 0, ptr) { return this.checkInv(this.ptr(a, ptr), cls, amount); },
    distance3d(a, other) { return other ? this.dist3(a, other) : 0; },
    distance2d(a, other) { return other ? this.dist(a, other) : 0; },
    getmaxhealth(a) { return this.W.db.num(a.info, 'health', 1000); },
    getcvar() { return 0; },
    players(a) { return [{ mo: this.W.player?.mo, health: this.W.player?.mo.health }]; },
    abs(a, v) { return Math.abs(v); }, min(a, x, y) { return Math.min(x, y); }, max(a, x, y) { return Math.max(x, y); },
    sin(a, d) { return Math.sin(d * DEG); }, cos(a, d) { return Math.cos(d * DEG); }, sqrt(a, v) { return Math.sqrt(v); },
    destroy(a) { a.destroy(); },

    // look & chase (P_LookForPlayers / A_Chase)
    a_look(a) { return this.look(a); }, a_look2(a) { return this.look(a); }, a_turretlook(a) { return this.look(a); },
    a_lookex(a, flags = 0, minseedist = 0, maxseedist = 0, maxheardist = 0, fov = 0, label) { return this.lookEx(a, flags, minseedist, maxseedist, maxheardist, fov, label); },
    a_alertmonsters(a, maxdist = 0, flags = 0) { const t = flags & 1 || !a.player && a.target ? a.target : a; if (t) this.W.noiseAlert(a.player ? a : t, a.player ? a : t, maxdist); },
    a_clearlastheard(a) { a.lastHeard = null; },
    a_wander(a) { this.wander(a); },
    a_chase(a, melee, missile, flags = 0) { this.chase(a, melee, missile, flags); },
    a_vilechase(a) { this.chase(a); },
    a_facetarget(a) { const t = a.target; if (!t) return; a.flags.ambush = false; a.angle = this.angleTo(a, t); if (t.flags.shadow) a.angle += (Math.random() - Math.random()) * 45 * DEG / 2; },
    a_cleartarget(a) { a.target = null; },
    a_killtarget(a) { if (a.target) this.W.damage(a.target, a, 1000000, 'None', true); },
    a_killchildren(a) { for (const t of this.W.actors) if (t.master === a && t.alive) this.W.damage(t, a, 1000000, 'None', true); },
    a_damagetarget(a, n, type) { if (a.target) this.W.damage(a.target, a, n, type || 'None'); },
    a_damageself(a, n, type) { this.W.damage(a, a, n, type || 'None'); },
    a_sethealth(a, n, ptr) { const t = this.ptr(a, ptr); if (t) t.health = n; },
    a_resethealth(a) { a.health = this.W.db.num(a.info, 'health', 1000); },
    healthing(a, n) { a.health += n; },
    a_die(a, type) { this.W.kill(a, null, type || 'None'); },
    a_pain(a) { const s = this.sndProp(a, 'painsound'); if (s) this.sound(a, s, 2); },
    a_scream(a) { const s = this.sndProp(a, 'deathsound'); if (s) this.sound(a, s, 2); },
    a_xscream(a) { this.sound(a, 'misc/gibbed', 2); },
    a_playerscream(a) { this.sound(a, '*death', 2); },
    a_activesound(a) { const s = this.sndProp(a, 'activesound'); if (s) this.sound(a, s, 2); },
    a_noblocking(a) { a.flags.solid = false; this.dropItems(a); },
    a_fall(a) { a.flags.solid = false; this.dropItems(a); },
    a_bossdeath() {},
    a_stop(a) { a.vx = a.vy = a.vz = 0; },
    a_recoil(a, f) { a.vx -= Math.cos(a.angle) * f; a.vy -= Math.sin(a.angle) * f; },
    thrustthingz(a, tid, force, up, add) { const v = force / 4 * (up ? -1 : 1); if (add) a.vz += v; else a.vz = v; },
    setorigin(a, p) { if (p) { a.x = p.x; a.y = p.y; a.z = p.z; } },

    // attacks
    // A_SpawnProjectile(missiletype, spawnheight=32, spawnofs_xy=0, angle=0, flags=0, pitch=0, ptr=AAPTR_TARGET)
    a_custommissile(a, cls, z = 32, xy = 0, ang = 0, flags = 0, pitch = 0, ptr = 2) {
      const t = this.ptr(a, ptr);
      if (flags & 8 && t && t.health <= 0) return; // CMF_CHECKTARGETDEAD
      const ca = Math.cos(a.angle - Math.PI / 2), sa = Math.sin(a.angle - Math.PI / 2);
      const sx = a.x + ca * xy, sy = a.y + sa * xy, sz = a.z + z - (a.floorClip || 0);
      const src = { x: sx, y: sy, radius: a.radius };
      let ang2, pit;
      if (flags & 2 || !t) { // CMF_AIMDIRECTION (or no target): straight along the actor's facing
        ang2 = flags & 128 ? ang * DEG : a.angle + ang * DEG;
        pit = flags & 16 ? pitch * DEG : (a.pitch || 0) + pitch * DEG;
      } else {
        // P_SpawnMissileXYZ: velocity along source->target (feet to feet), corrected over the target's head
        const info = this.W.db.get(this.W.db.replacement.get(String(cls).toLowerCase()) || cls); if (!info) return;
        const ox = flags & 1 ? sx : a.x, oy = flags & 1 ? sy : a.y; // CMF_AIMOFFSET
        let vx = t.x - ox, vy = t.y - oy, vz = t.z - a.z;
        if (info.flags.floorhugger || info.flags.ceilinghugger) vz = 0;
        else if (sz - a.z >= t.height) vz += t.height - sz + a.z;
        ang2 = flags & 128 ? ang * DEG : Math.atan2(vy, vx) + ang * DEG;
        pit = -Math.atan2(vz, Math.hypot(vx, vy) || 1);
        if (flags & 16) pit = pitch * DEG; else if (flags & 32) pit += pitch * DEG;
      }
      const m = this.spawnMissile(src, cls, sz, ang2, pit, t);
      if (m) m.target = a;
    },
    a_spawnprojectile(a, ...args) { return this.fns.a_custommissile.call(this, a, ...args); },
    // A_FireProjectile(missiletype, angle=0, useammo=true, spawnofs_xy=0, spawnheight=0, flags=0, pitch=0)
    a_firecustommissile(a, cls, ang = 0, useammo = 1, xy = 0, z = 0, flags = 0, pitch = 0) {
      if (!a.player) return;
      if (useammo && !this.useAmmo(a)) return;
      if (!cls) return;
      const ca = Math.cos(a.angle - Math.PI / 2), sa = Math.sin(a.angle - Math.PI / 2);
      const shoot = flags & 1 ? a.angle + ang * DEG : a.angle; // FPF_AIMATANGLE
      const p = a.player, saved = p.pitch || 0; p.pitch = saved - pitch * DEG;
      const m = this.spawnPlayerMissile(a, cls, shoot, ca * xy, sa * xy, z, !!(flags & 4));
      p.pitch = saved;
      if (m && !(flags & 1) && ang) { const sp = Math.hypot(m.vx, m.vy); m.angle += ang * DEG; m.vx = Math.cos(m.angle) * sp; m.vy = Math.sin(m.angle) * sp; }
      return m;
    },
    a_fireprojectile(a, ...args) { return this.fns.a_firecustommissile.call(this, a, ...args); },
    a_seekermissile(a, thresh = 0, maxturn = 0) {
      const t = a.tracer; if (!t || t.health <= 0) return;
      const want = this.angleTo(a, t); let d = want - a.angle; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
      const lim = maxturn * DEG; if (Math.abs(d) > lim) d = Math.sign(d) * lim;
      a.angle += d; const sp = Math.hypot(a.vx, a.vy) || a.speed;
      a.vx = Math.cos(a.angle) * sp; a.vy = Math.sin(a.angle) * sp;
      const dist = this.dist(a, t) / (sp || 1); if (dist > 0) a.vz = (t.z + t.height / 2 - a.z) / dist;
    },
    a_custommeleeattack(a, dmg = 0, meleesound, misssound, type = 'Melee', bleed) {
      if (!a.target) return; a.angle = this.angleTo(a, a.target);
      if (this.inMelee(a)) { if (meleesound) this.sound(a, meleesound, 1); this.W.damage(a.target, a, dmg, type || 'Melee'); }
      else if (misssound) this.sound(a, misssound, 1);
    },
    a_custombulletattack(a, spread = 0, vspread, num = 1, dmg = 3, puff, range = 2048, flags = 0) {
      const t = a.target; if (!t) return; a.angle = this.angleTo(a, t);
      const snd = this.sndProp(a, 'attacksound'); if (snd) this.sound(a, snd, 1);
      for (let i = 0; i < Math.max(1, num); i++) this.hitscan(a, a.angle + (Math.random() - 0.5) * 2 * spread * DEG, range, flags & 2 ? dmg : dmg * (1 + this.rnd(3)), puff, a.z + a.height / 2 + 8 - (a.floorClip || 0), this.aimPitch(a, a.z + a.height / 2, t));
    },
    a_posattack(a) { this.fns.a_custombulletattack.call(this, a, 22.5, 0, 1, 5); },
    // A_FireBullets(spread_xy, spread_z, numbullets, damage, pufftype, flags=FBF_USEAMMO, range=0, missile, spawnheight=32, spawnofs_xy=0)
    a_firebullets(a, sx = 0, sy = 0, num = 1, dmg = 5, puff, flags = 1, range = 0, missile, mh = 32, mxy = 0) {
      const p = a.player; if (!p) return;
      const w = p.weapons;
      if (flags & 1 && w.weapon && this.isWeaponState() && !w.depleteAmmo(!!w.altFire, true)) return;
      if (!range) range = 8192;
      const slope = flags & 8 ? 0 : this.bulletSlope(a).pitch; // FBF_NOPITCH
      const z0 = this.attackZ(a), bang = a.angle;
      const snd = w.weapon && w.weapon.props.attacksound?.[0]; if (snd) this.sound(a, snd, 1);
      const shot = (an, pi) => {
        this.hitscan(a, an, range, flags & 2 ? dmg : dmg * (1 + this.rnd(3)), puff, z0, pi);
        if (missile) { const ca = Math.cos(a.angle - Math.PI / 2), sa = Math.sin(a.angle - Math.PI / 2); this.spawnPlayerMissile(a, missile, bang, ca * mxy, sa * mxy, mh - 32, true); }
      };
      if ((num === 1 && !w.refire) || num === 0) shot(bang, slope);
      else {
        const n = num < 0 ? 1 : num;
        for (let i = 0; i < n; i++) {
          if (flags & 4) shot(bang + sx * DEG, slope + sy * DEG); // FBF_EXPLICITANGLE
          else shot(bang + sx * DEG * this.random2() / 255, slope + sy * DEG * this.random2() / 255);
        }
      }
    },
    // A_CustomPunch(damage, norandom, flags=CPF_USEAMMO, pufftype, range=0, lifesteal, lifestealmax, armorbonustype, meleesound, misssound)
    a_custompunch(a, dmg = 2, norandom = 0, flags = 1, puff, range = 0, lifesteal = 0, lifestealmax = 0, armorbonus, meleesound, misssound) {
      const p = a.player; if (!p) return;
      if (!norandom) dmg *= 1 + this.rnd(8);
      const ang = a.angle + this.random2() * (5.625 / 256) * DEG;
      if (!range) range = 64;
      const aim = this.aimLine(a, ang, range, 35 * DEG);
      if (flags & 1 && aim.target && this.isWeaponState() && !p.weapons.depleteAmmo(!!p.weapons.altFire, true)) return;
      const hit = this.hitscan(a, ang, range, dmg, puff, this.attackZ(a), aim.pitch, 'Melee');
      if (!hit || !hit.thing) { if (misssound) this.sound(a, misssound, 1); return; }
      if (lifesteal > 0) { const max = lifestealmax || this.W.db.num(a.info, 'health', 100); if (a.health < max) a.health = Math.min(max, a.health + Math.floor(dmg * lifesteal)); }
      const snd = meleesound || p.weapons.weapon?.props.attacksound?.[0]; if (snd) this.sound(a, snd, 1);
      if (!(flags & 16)) a.angle = Math.atan2(hit.thing.y - a.y, hit.thing.x - a.x); // CPF_NOTURN
      if (flags & 4) a.flags.justattacked = true; // CPF_PULLIN
    },
    // A_Saw(fullsound, hitsound, damage=2, pufftype, flags=0, range=0, spread_xy=2.8125, spread_z=0, lifesteal, lifestealmax)
    a_saw(a, full = 'weapons/sawfull', hitsnd = 'weapons/sawhit', dmg = 2, puff, flags = 0, range = 0, sxy = 2.8125, sz = 0, lifesteal = 0, lifestealmax = 0) {
      const p = a.player; if (!p) return;
      if (!range) range = 65; // SAWRANGE
      const ang = a.angle + this.random2() * (sxy / 255) * DEG;
      const aim = this.aimLine(a, ang, range, 35 * DEG);
      if (!(flags & 8)) dmg *= 1 + this.rnd(10); // SF_NORANDOM
      const w = p.weapons;
      if (!aim.target) {
        if (!(flags & 512) && this.isWeaponState()) w.depleteAmmo(!!w.altFire, true); // SF_NOUSEAMMOMISS
        this.hitscan(a, ang, range + 1, 0, puff, this.attackZ(a), aim.pitch);
        if (full) this.sound(a, full, 1);
        return;
      }
      if (!(flags & 16) && this.isWeaponState()) w.depleteAmmo(!!w.altFire, true); // SF_NOUSEAMMO
      this.hitscan(a, ang, range, dmg, puff, this.attackZ(a), aim.pitch, 'Melee');
      if (lifesteal > 0) { const max = lifestealmax || this.W.db.num(a.info, 'health', 100); if (a.health < max) a.health = Math.min(max, a.health + Math.floor(dmg * lifesteal)); }
      if (hitsnd) this.sound(a, hitsnd, 1);
      if (!(flags & 1)) { // SF_NOTURN: turn toward the target, 4.5 degrees at most
        const t = aim.target, want = Math.atan2(t.y - a.y, t.x - a.x); let d = want - a.angle; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
        const lim = 4.5 * DEG; a.angle += d < 0 ? Math.max(d, -lim) : Math.min(d, lim);
      }
      if (!(flags & 4)) a.flags.justattacked = true; // SF_NOPULLIN
    },
    a_m_saw(a, full = 'weapons/sawfull', hitsnd = 'weapons/sawhit', dmg = 2) { const t = a.target; if (!t) return; a.angle = this.angleTo(a, t); if (this.inMelee(a)) { this.W.damage(t, a, dmg * (1 + this.rnd(8)), 'Melee'); if (hitsnd) this.sound(a, hitsnd, 1); } else if (full) this.sound(a, full, 1); },
    a_railattack(a, dmg = 0, xy = 0, useammo = 1) { if (useammo && a.player && !this.useAmmo(a)) return; this.hitscan(a, a.angle, 8192, dmg, null, this.attackZ(a), a.player ? this.bulletSlope(a).pitch : 0); },
    a_customrailgun(a, dmg = 0) { this.hitscan(a, a.angle, 8192, dmg, null, a.z + 32, a.target ? this.aimPitch(a, a.z + 32, a.target) : 0); },
    a_explode(a, dmg = -1, dist = -1, flags = 1, alert, fulldist = 0) {
      if (dmg < 0) { dmg = this.W.db.num(a.info, 'damage', 128) || 128; } if (dist < 0) dist = dmg;
      this.W.radiusAttack(a, a.target || a, dmg, dist, flags, fulldist);
    },
    a_blast(a, flags = 0, strength = 255, radius = 255) {
      for (const t of this.W.actors) { if (!t.alive || t === a || !(t.flags.shootable || t.flags.missile)) continue; const d = this.dist(a, t); if (d > radius) continue; const an = this.angleTo(a, t); const s = strength / Math.max(1, t.mass || 100) * 4; t.vx += Math.cos(an) * s; t.vy += Math.sin(an) * s; }
    },
    a_skullattack(a, speed = 20) { const t = a.target; if (!t) return; a.flags.skullfly = true; a.angle = this.angleTo(a, t); a.vx = Math.cos(a.angle) * speed; a.vy = Math.sin(a.angle) * speed; const d = this.dist(a, t) / speed || 1; a.vz = (t.z + t.height / 2 - a.z) / d; },
    a_painattack(a, cls = 'LostSoul') { if (a.target) { a.angle = this.angleTo(a, a.target); const s = this.W.spawn(cls, a.x + Math.cos(a.angle) * (a.radius + 8), a.y + Math.sin(a.angle) * (a.radius + 8), a.z + 8, a.angle); if (s) { s.target = a.target; this.fns.a_skullattack.call(this, s); } } },
    // A_SkullPop: the player's view rides a bloody skull thrown from the corpse
    a_skullpop(a, cls = 'BloodySkull') {
      const m = this.W.spawn(cls, a.x, a.y, a.z + 48, a.angle);
      if (!m) return;
      m.vx = this.random2() / 128; m.vy = this.random2() / 128; m.vz = 2 + this.rnd(256) / 1024;
      this.W.physics?.settle(m);
      if (a.player) { a.player.camActor = m; m.camHeight = this.W.db.num(m.info, 'player.viewheight', 0) || m.height * 0.5; }
    },
    a_givetotarget(a, cls, n = 1) { if (a.target) this.W.giveInv(a.target, cls, n); },
    a_giveinventory(a, cls, n = 1, ptr) { const t = this.ptr(a, ptr); if (t) this.W.giveInv(t, cls, n || 1); },
    a_takeinventory(a, cls, n = 0, flags, ptr) { const t = this.ptr(a, ptr); if (t) this.W.takeInv(t, cls, n || 0x7fffffff); },
    a_selectweapon(a, cls) { return this.W.player?.setWeapon?.(cls); },

    // spawning & movement
    a_spawnitemex(a, cls, xo = 0, yo = 0, zo = 0, vx = 0, vy = 0, vz = 0, ang = 0, flags = 0, fail = 0, tid = 0) {
      if (fail && this.rnd(256) < fail) return;
      let x, y; const ca = Math.cos(a.angle), sa = Math.sin(a.angle);
      if (flags & 2) { x = a.x + xo; y = a.y + yo; } else { x = a.x + xo * ca + yo * sa; y = a.y + xo * sa - yo * ca; }
      const angle = flags & 4 ? ang * DEG : a.angle + ang * DEG;
      const m = this.W.spawn(cls, x, y, a.z + zo - (a.floorClip || 0), angle);
      if (!m) return;
      if (flags & 8) { m.vx = vx; m.vy = vy; } else { const c2 = Math.cos(angle), s2 = Math.sin(angle); m.vx = vx * c2 + vy * s2; m.vy = vx * s2 - vy * c2; }
      m.vz = vz; if (tid) m.tid = tid;
      if (flags & 16 || flags & 134217728) m.master = a;
      if (flags & 1048576) m.target = a; else if (flags & 1024 || !(flags & 4194304)) m.target = a.flags.missile ? a.target : a.target || a;
      if (flags & 1048576) m.target = a;
      if (flags & 2097152) m.tracer = a;
      if (flags & 262144) m.alpha = a.alpha;
      if (flags & 16384) { m.scaleX = a.scaleX; m.scaleY = a.scaleY; }
      if (m.flags.missile) m.target = a.flags.missile ? a.target : a;
      this.W.physics?.settle(m);
      if (!(flags & 32) && m.flags.solid && this.W.physics && !this.W.physics.checkPosition(m, m.x, m.y)) { m.destroy(); return; }
    },
    a_spawnitem(a, cls, dist = 0, z = 0) { const m = this.W.spawn(cls, a.x + Math.cos(a.angle) * (dist + a.radius), a.y + Math.sin(a.angle) * (dist + a.radius), a.z + z, a.angle); if (m) { m.master = a; this.W.physics?.settle(m); } },
    spawn(a, cls, pos) { return this.W.spawn(cls, pos?.x ?? a.x, pos?.y ?? a.y, pos?.z ?? a.z, 0); },
    a_changevelocity(a, x = 0, y = 0, z = 0, flags = 0, ptr) {
      const t = this.ptr(a, ptr) || a;
      let vx = x, vy = y;
      if (flags & 1) { const c = Math.cos(t.angle), s = Math.sin(t.angle); vx = x * c - y * s; vy = x * s + y * c; }
      if (flags & 2) { t.vx = vx; t.vy = vy; t.vz = z; } else { t.vx += vx; t.vy += vy; t.vz += z; }
    },
    a_setspeed(a, s, ptr) { const t = this.ptr(a, ptr); if (t) t.speed = s; },
    a_changeflag(a, flag, v) { flag = String(flag).toLowerCase().replace(/^.*\./, ''); a.flags[flag] = !!v; if (flag === 'solid' && this.W.physics) { if (v) this.W.physics.linkThing(a); } },
    a_setrenderstyle(a, alpha, style) { a.alpha = alpha; a.renderStyle = typeof style === 'number' ? STYLES[style] || 'normal' : String(style).toLowerCase().replace(/["']/g, ''); },
    a_settranslucent(a, alpha, mode = 0) { a.alpha = alpha; a.renderStyle = mode === 1 ? 'add' : mode === 2 ? 'none' : alpha < 1 ? 'translucent' : 'normal'; },
    a_fadeout(a, step = 0.1, remove = 1) { a.alpha -= step; if (a.alpha <= 0 && remove) a.destroy(); },
    a_fadein(a, step = 0.1) { a.alpha = Math.min(1, a.alpha + step); },
    a_setscale(a, sx, sy, ptr) { const t = this.ptr(a, ptr) || a; t.scaleX = sx; t.scaleY = sy || sx; },
    a_setsize(a, r, h) { if (r >= 0) a.radius = r; if (h >= 0) a.height = h; },
    a_settranslation(a, name) { const n = String(name || '').toLowerCase(); a.translation = n && this.W.translations?.[n] ? n : null; if (a.translation && a.sprite) this.W.requestTranslated?.(a.sprite + ':' + n); },
    a_setblend(a, c1, alpha, tics, c2, alpha2 = 0) { if (a.player) this.W.hud?.setBlend?.(parseColor(c1), alpha, parseColor(c2 ?? 0), alpha2, tics / 35); },
    a_setcrosshair(a, n) { if (a.player) a.player.crosshair = n; },
    a_light(a, n) { if (a.player) a.player.extralight = Math.max(-20, Math.min(20, n | 0)); },
    a_light0(a) { if (a.player) a.player.extralight = 0; }, a_light1(a) { if (a.player) a.player.extralight = 1; }, a_light2(a) { if (a.player) a.player.extralight = 2; },
    a_playerskincheck() {},
    a_startfire(a) { this.sound(a, 'vile/firestrt'); }, a_firecrackle(a) { this.sound(a, 'vile/firecrkl'); },

    // sound
    a_playsound(a, snd = 'weapons/pistol', chan = 4, vol = 1, loop = 0, attn = 1) { this.sound(a, snd, chan, vol, loop, attn); },
    a_startsound(a, snd, chan = 0, flags = 0, vol = 1, attn = 1) { this.sound(a, snd, chan, vol, flags & 1, attn); },
    a_playsoundex(a, snd, chan, loop, attn) { this.sound(a, snd, typeof chan === 'number' ? chan : 0, 1, loop); },
    a_stopsound(a, chan = 4) { this.W.audio?.stopSound(a, chan); },
    a_stopallsounds(a) { this.W.audio?.stopSound(a, -1); },
    a_soundpitch(a, chan, pitch) { this.W.audio?.soundPitch?.(a, chan, pitch); }, a_soundvolume(a, chan, vol) { this.W.audio?.soundVolume(a, chan, vol); },

    // weapons (player sprites) — handled by the weapon system when present
    a_weaponready(a, f) { a.player?.weapons.weaponReady(f); }, a_lower(a, s) { return a.player?.weapons.lower(s); }, a_raise(a, s) { return a.player?.weapons.raise(s); },
    a_refire(a, label, autoSwitch = 1) { if (this.isWeaponState()) return a.player?.weapons.refireCheck(label, !!autoSwitch); }, a_clearrefire(a) { if (a.player) a.player.weapons.refire = 0; }, a_gunflash(a, label) { a.player?.weapons.gunFlash(label); },
    a_jumpifnoammo(a, label) { const w = a.player?.weapons; if (!w?.weapon || !this.isWeaponState()) return; if (!w.checkAmmo(w.altFire ? 1 : 0, false, true)) return this.findState(a, label); },
    a_checkreload(a) { const w = a.player?.weapons; if (w?.weapon) w.checkAmmo(w.altFire ? 1 : 0, true); }, a_openshotgun2(a) { this.sound(a, 'weapons/sshoto'); }, a_loadshotgun2(a) { this.sound(a, 'weapons/sshotl'); }, a_closeshotgun2(a) { this.sound(a, 'weapons/sshotc'); },
    a_cposrefire(a) { if (this.rnd(256) < 40) return; const t = a.target; if (!t || t.health <= 0 || !this.sight(a, t)) return a.info.label('see'); },
  };

  // ---- AI helpers -----------------------------------------------------------------
  inMelee(a) { const t = a.target; if (!t) return false; const r = this.W.db.num(a.info, 'meleerange', 44) + t.radius; return this.dist(a, t) < r && t.z <= a.z + a.height && t.z + t.height >= a.z && this.sight(a, t); }

  // ---- GZDoom P_IsVisible / P_LookForPlayers / A_Look / A_LookEx (p_enemy.cpp) ----
  isFriend(a, b) { return !!(a.flags.friendly && (b.flags.friendly || b.player)); }
  meleeRange(a) { const v = parseFloat(a.info.props.meleerange?.[0]); return Number.isFinite(v) ? v : 44; }
  isVisible(a, o, allaround, P) {
    if (!o) return false;
    const maxd = P ? P.max : 0, mind = P ? P.min : 0, fov = allaround ? 0 : P ? P.fov : 180;
    const d = this.dist(a, o);
    if (maxd && d > maxd) return false;
    if (mind && d < mind) return false;
    if (fov) {
      let an = this.angleTo(a, o) - a.angle; an = Math.abs(Math.atan2(Math.sin(an), Math.cos(an))) / DEG;
      if (an > fov / 2 && (mind || d > this.meleeRange(a) + a.radius)) return false; // real close: react anyway
    }
    return this.sight(a, o);
  }
  lookForPlayers(a, allaround, P) {
    if (a.hateTid) { const t = a.target; if (t && t.alive && t.health > 0 && this.isVisible(a, t, allaround, P)) return true; }
    if (a.flags.friendly) return false; // no hostile monsters for friends to find here
    const p = this.W.player?.mo;
    if (!p || p.health <= 0 || !p.alive || this.W.player.notarget) return false;
    if (!this.isVisible(a, p, allaround, P)) return false;
    a.target = p; return true;
  }
  seeYou(a, flags, label) {
    const snd = this.sndProp(a, 'seesound');
    if (snd && !(flags & 8)) this.sound(a, snd, 2, 1, false, flags & 16 ? 0 : 1);
    if (a.target && !a.inChase && !(flags & 32)) { const id = label ? this.findState(a, label) : a.info.label('see'); if (id >= 0) return a.setState(id); }
  }
  heard(a, flags = 0, maxheard = 0) {
    if (a.hateTid) return a.target;
    if (flags & 2) return null; // LOF_NOSOUNDCHECK
    let t = a.lastHeard;
    if (t && (t.health <= 0 || !t.alive)) t = null;
    else if (t && maxheard && this.dist(a, t) > maxheard) { t = null; a.lastHeard = null; }
    return t;
  }
  look(a) {
    if (a.flags.dormant) return;
    a.threshold = 0;
    const targ = this.heard(a);
    if (targ && targ.flags.shootable) {
      if (this.isFriend(a, targ)) {
        if (this.lookForPlayers(a, a.flags.lookallaround, null)) return this.seeYou(a, 0);
        const see = a.info.label('see'); if (see >= 0) return a.setState(see);
        return this.wander(a);
      }
      a.target = targ;
      if (!a.flags.ambush || this.sight(a, targ)) return this.seeYou(a, 0);
    }
    if (!this.lookForPlayers(a, a.flags.lookallaround, null)) return;
    return this.seeYou(a, 0);
  }
  // flags: 1 NOSIGHTCHECK, 2 NOSOUNDCHECK, 4 DONTCHASEGOAL, 8 NOSEESOUND, 16 FULLVOLSEESOUND, 32 NOJUMP
  lookEx(a, flags = 0, mind = 0, maxd = 0, maxheard = 0, fov = 0, label) {
    if (a.flags.dormant) return;
    const P = { fov: fov || 180, min: mind, max: maxd };
    a.threshold = 0;
    const targ = this.heard(a, flags, maxheard);
    if (targ && targ.flags.shootable) {
      if (this.isFriend(a, targ)) {
        if (a.flags.standstill) return;
        if (!(flags & 1) && this.lookForPlayers(a, a.flags.lookallaround, P)) return this.seeYou(a, flags, label);
        if (a.inChase) return;
        const id = label ? this.findState(a, label) : a.info.label('see');
        return id >= 0 ? a.setState(id) : this.wander(a);
      }
      a.target = targ === a ? null : targ;
      if (a.target) {
        if (!a.flags.ambush) return this.seeYou(a, flags, label);
        const d = this.dist(a, a.target);
        if (this.sight(a, a.target) && (!mind || d > mind) && (!maxd || d < maxd)) return this.seeYou(a, flags, label);
      }
    }
    if (flags & 1) return; // LOF_NOSIGHTCHECK: only noise wakes it
    if (!this.lookForPlayers(a, a.flags.lookallaround, P)) return;
    return this.seeYou(a, flags, label);
  }

  wander(a) { if (--a.moveCount < 0 || !this.move(a)) { a.moveDir = this.rnd(8); a.moveCount = this.rnd(32); } a.angle = a.moveDir * 45 * DEG; }

  chase(a, melee, missile, flags = 0) {
    if (a.inChase) return; // MF7_INCHASE
    a.inChase = true;
    try { return this.chase1(a, melee, missile, flags); } finally { a.inChase = false; }
  }
  chase1(a, melee, missile, flags = 0) {
    const W = this.W;
    if (a.reactionTime > 0) a.reactionTime--;
    if (a.threshold > 0) a.threshold--;
    // turn towards movement direction
    if (a.moveDir !== undefined && a.moveDir < 8 && !(flags & 64)) {
      const want = a.moveDir * 45 * DEG; let d = want - a.angle; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
      if (d > 0.01) a.angle += Math.min(d, 45 * DEG); else if (d < -0.01) a.angle -= Math.min(-d, 45 * DEG);
    }
    const t = a.target;
    if (!t || t.health <= 0 || !t.alive) {
      a.target = null;
      if (this.lookForPlayers(a, true, null)) return; // got a new target
      if (flags & 512 || a.flags.friendly) this.wander(a); else this.setIdle(a);
      return;
    }
    if (a.flags.justattacked) { a.flags.justattacked = false; this.newChaseDir(a); return; }
    // melee
    const meleeState = melee === undefined ? a.info.label('melee') : melee ? this.findState(a, melee) : -1;
    if (meleeState >= 0 && this.inMelee(a) && !a.flags.frightened) { const s = this.sndProp(a, 'attacksound'); if (s) this.sound(a, s, 1); return a.setState(meleeState); }
    // missile
    const missileState = missile === undefined ? a.info.label('missile') : missile ? this.findState(a, missile) : -1;
    if (missileState >= 0 && a.moveCount <= 0 && this.checkMissileRange(a)) { a.flags.justattacked = true; return a.setState(missileState); }
    if (flags & 16) return; // CHF_DONTMOVE
    if (--a.moveCount < 0 || !this.move(a)) this.newChaseDir(a);
    // active sound
    if (this.rnd(256) < 3) { const s = this.sndProp(a, 'activesound'); if (s) this.sound(a, s, 2); }
  }

  // SetIdle: back to the Idle/Spawn sequence unless already in it
  inSequence(a, start) { const st = this.W.db.states; let id = start; for (let i = 0; i < 64 && id >= 0; i++) { if (id === a.state) return true; id = st[id].nextId; } return false; }
  setIdle(a) { let id = a.info.label('idle'); if (id < 0) id = a.info.label('spawn'); if (id >= 0) a.setState(id); } // AActor::SetIdle restarts the sequence

  checkMissileRange(a) {
    const t = a.target; if (!t || !this.sight(a, t)) return false;
    if (a.reactionTime > 0) return false;
    let d = this.dist(a, t) - 64;
    if (!a.info.label('melee') || a.info.label('melee') < 0) d -= 128;
    const minRange = this.W.db.num(a.info, 'minmissilechance', 200);
    d = Math.min(d, minRange);
    return this.rnd(256) >= d;
  }

  move(a) {
    if (a.moveDir === undefined || a.moveDir >= 8) return false;
    const sp = a.speed;
    const an = a.moveDir * 45 * DEG;
    const nx = a.x + Math.cos(an) * sp, ny = a.y + Math.sin(an) * sp;
    const P = this.W.physics; if (!P) return false;
    const oz = a.z;
    if (!P.tryMove(a, nx, ny)) {
      // try to open doors (use lines)
      if (a.flags.canusewalls && P.blockLine >= 0) this.W.activateLine(a, P.blockLine, 0, 'use');
      return false;
    }
    if (!a.flags.float) a.z = a.floorz; else a.z = oz;
    return true;
  }

  newChaseDir(a) {
    const t = a.target; if (!t) return;
    const dx = t.x - a.x, dy = t.y - a.y;
    const toward = (Math.round(Math.atan2(dy, dx) / (45 * DEG)) + 8) % 8;
    const frightened = a.flags.frightened;
    const base = frightened ? (toward + 4) % 8 : toward;
    const old = a.moveDir ?? base, turnaround = (old + 4) % 8;
    const tries = [base, (base + 1) % 8, (base + 7) % 8, (base + 2) % 8, (base + 6) % 8, old, (base + 3) % 8, (base + 5) % 8, turnaround];
    for (const d of tries) { if (d === turnaround && d !== tries[0]) continue; a.moveDir = d; if (this.move(a)) { a.moveCount = this.rnd(16); return; } }
    a.moveDir = turnaround; if (this.move(a)) { a.moveCount = this.rnd(16); return; }
    a.moveDir = 8;
  }

  // P_LineAttack: damage, blood or puff, impact lines
  hitscan(a, ang, range, dmg, puff, z, pitch, type = 'Hitscan') {
    const W = this.W, P = W.physics; if (!P) return null;
    const hit = P.lineAttack(a, ang, range, z, pitch);
    if (!hit) return null;
    const puffCls = puff || 'BulletPuff', pinfo = W.db.get(W.db.replacement.get(String(puffCls).toLowerCase()) || puffCls);
    const dtype = pinfo?.props.damagetype?.[0] || (type === 'Melee' ? 'Melee' : 'None');
    const spawnPuff = (x, y, zz) => {
      if (!pinfo) return null;
      const m = W.spawn(pinfo, x, y, zz + this.random2() / 64, ang + Math.PI);
      if (!m) return null;
      m.target = a;
      if (m.flags.randomize && m.tics > 0) { m.tics -= this.rnd(256) & 3; if (m.tics < 1) m.tics = 1; }
      if (type === 'Melee') { const id = m.info.label('melee'); if (id >= 0) m.setState(id); }
      return m;
    };
    if (hit.thing) {
      const t = hit.thing;
      if (pinfo?.flags.hittracer) a.tracer = t;
      const bleed = !t.flags.noblood && !t.flags.invulnerable && !t.flags.dormant && !pinfo?.flags.bloodlessimpact;
      if (!bleed || pinfo?.flags.puffonactors || pinfo?.flags.alwayspuff) spawnPuff(hit.x, hit.y, hit.z);
      if (dmg) W.damage(t, a, dmg, dtype);
      if (bleed && dmg) W.spawnBlood?.(hit.x, hit.y, hit.z, ang + Math.PI, dmg, t);
    } else {
      if (hit.line >= 0 && type !== 'Melee') W.activateLine?.(a, hit.line, hit.side ?? 0, 'impact');
      spawnPuff(hit.x, hit.y, hit.z);
    }
    return hit;
  }

  dropItems(a) {
    const d = a.info.props.dropitem; if (!d || a.dropped) return; a.dropped = true;
    const cls = d[0], chance = d.length > 1 ? +d[1] : 255;
    if (chance >= 255 || this.rnd(256) <= chance) { const m = this.W.spawn(cls, a.x, a.y, a.z + a.height / 2, 0); if (m) { m.flags.dropped = true; m.vz = 5; m.vx = (Math.random() - 0.5) * 4; m.vy = (Math.random() - 0.5) * 4; this.W.physics?.settle(m); } }
  }
}

// Doom-style ray vs. axis-aligned box (the blockmap's view of an actor); entry distance or -1
function rayBox(ox, oy, dx, dy, cx, cy, r) {
  let t0 = -Infinity, t1 = Infinity;
  for (const [o, d, lo, hi] of [[ox, dx, cx - r, cx + r], [oy, dy, cy - r, cy + r]]) {
    if (Math.abs(d) < 1e-12) { if (o < lo || o > hi) return -1; continue; }
    let a = (lo - o) / d, b = (hi - o) / d; if (a > b) { const t = a; a = b; b = t; }
    if (a > t0) t0 = a; if (b < t1) t1 = b; if (t0 > t1) return -1;
  }
  if (t1 < 0) return -1;
  return Math.max(0, t0);
}
export { rayBox };

// GZDoom V_GetColor for action arguments: "rr gg bb" (2 hex digits each, extra digits ignored), "#rrggbb", "rrggbb", names, ints
const NAMED = { black: 0, white: 0xffffff, red: 0xff0000, green: 0x00ff00, blue: 0x0000ff, yellow: 0xffff00, purple: 0xa020f0, cyan: 0x00ffff, gold: 0xffd700, gray: 0xbebebe, grey: 0xbebebe, orange: 0xffa500, brown: 0xa52a2a, pink: 0xffc0cb, none: 0 };
export function parseColor(v) {
  if (typeof v === 'number') return v & 0xffffff;
  const s = String(v ?? '').trim();
  if (!s) return 0;
  if (s[0] === '#') { if (s.length === 7) return parseInt(s.slice(1), 16) || 0; if (s.length === 4) return parseInt(s[1] + s[1] + s[2] + s[2] + s[3] + s[3], 16) || 0; return 0; }
  if (/^[0-9a-f]{6}$/i.test(s)) return parseInt(s, 16);
  if (NAMED[s.toLowerCase()] !== undefined) return NAMED[s.toLowerCase()];
  const parts = s.split(/\s+/); let c = 0;
  for (let i = 0; i < 3; i++) { const p = parts[i] || ''; const h = p.length === 1 ? p + p : p.slice(0, 2); c = (c << 8) | (parseInt(h || '0', 16) || 0); }
  return c;
}
