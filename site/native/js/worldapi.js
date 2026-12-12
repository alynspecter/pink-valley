// World services used by ACS and action specials.
import { World } from './world.js';
import { lineActivation, Specials } from './specials.js';
import { parseColor } from './actions.js';
import { LF } from './mapdata.js';

const FIX = 65536, DEG = Math.PI / 180;
const W = World.prototype;

W.random = function (lo, hi) { if (hi < lo) [lo, hi] = [hi, lo]; return lo + Math.floor(Math.random() * (hi - lo + 1)); };
W.byTid = function (tid) { if (!tid) return []; return this.actors.filter((a) => a.alive && a.tid === tid); };
W.tidOrActivator = function (tid, activator) { return tid ? this.byTid(tid) : activator ? [activator] : []; };
W.thingCount = function (type, tid) {
  let n = 0;
  for (const a of this.actors) {
    if (!a.alive || (tid && a.tid !== tid)) continue;
    if (type && a.info.spawnId !== type) continue;
    if (a.health <= 0 && (a.flags.ismonster || a.flags.countkill)) continue;
    n++;
  }
  return n;
};
W.thingCountName = function (cls, tid) {
  cls = cls.toLowerCase(); let n = 0;
  for (const a of this.actors) if (a.alive && (!tid || a.tid === tid) && a.cls === cls && !(a.health <= 0 && a.flags.ismonster)) n++;
  return n;
};
W.localize = function (s) { return s.startsWith('$') ? (this.language?.[s.slice(1).toUpperCase()] ?? s.slice(1)) : s; }; // GZDoom: missing key -> key name

// ---- lines ----
W.lines = function (id) { return this.level.linesById?.get(id) || []; };
W.setLineSpecial = function (id, sp, args) { const m = this.level.m; for (const l of this.lines(id)) { m.lineI[l * 12 + 5] = sp; for (let i = 0; i < 5; i++) m.lineI[l * 12 + 6 + i] = args[i] | 0; } };
W.setLineBlocking = function (id, set, clear = 0) {
  // ACS SetLineBlocking(id, BLOCK_*) and Line_SetBlocking(id, setflags, clearflags)
  const m = this.level.m;
  for (const l of this.lines(id)) {
    let f = m.lineI[l * 12 + 4];
    if (arguments.length === 2) { // SetLineBlocking: BLOCK_NOTHING 0, CREATURES 1, EVERYTHING 2, RAILING 3, PLAYERS 4
      f &= ~(LF.blocking | LF.blockeverything | LF.blockplayers);
      if (set === 1 || set === 3) f |= LF.blocking; else if (set === 2) f |= LF.blocking | LF.blockeverything; else if (set === 4) f |= LF.blockplayers;
    } else {
      const map = [LF.blocking, LF.blockmonsters, LF.blockplayers, 0, LF.blockprojectiles, LF.blockeverything, 0, LF.blockuse, LF.blocksight, LF.blockhitscan];
      for (let b = 0; b < map.length; b++) { if (set & (1 << b)) f |= map[b]; if (clear & (1 << b)) f &= ~map[b]; }
    }
    m.lineI[l * 12 + 4] = f;
  }
};
W.setLineTexture = function (id, side, pos, name) {
  const L = this.level, m = L.m, tid = this.textures.id(name.toUpperCase(), false);
  for (const l of this.lines(id)) {
    const sd = m.lineI[l * 12 + 2 + (side ? 1 : 0)]; if (sd < 0) continue;
    L.sideTex[sd * 3 + (pos === 0 ? 0 : pos === 1 ? 1 : 2)] = tid;
    L.sectorChanged(L.sideSector(sd));
  }
};
W.changeFlat = function (tag, name, ceil) {
  const L = this.level, id = this.textures.id(name.toUpperCase(), true);
  for (const s of L.sectorsByTag.get(tag) || []) { (ceil ? L.ceilPic : L.floorPic)[s] = id; L.sectorChanged(s); }
};
W.changeSky = async function (s1) { const bm = await this.textures.bitmapFor(s1.toUpperCase()); if (bm) this.renderer?.setSky(bm); };

W.activateLine = function (actor, l, side, how) {
  const m = this.level.m, o = l * 12, flags = m.lineI[o + 4], sp = m.lineI[o + 5];
  if (!sp || !lineActivation(flags, how, actor, sp)) return false;
  if (how === 'use' && side !== 0) return false;
  const args = Array.from(m.lineI.subarray(o + 6, o + 11));
  const ok = this.specials.exec(sp, args, actor, l, side, this.acs);
  if (!(flags & LF.repeatspecial)) m.lineI[o + 5] = 0;
  if (how === 'use' && ok) this.switchTexture?.(l);
  return ok;
};
// P_NoiseAlert: flood the noise through open two-sided lines; a second
// sound-blocking line stops it. Actors in reached sectors remember the target.
W.noiseAlert = function (emitter, target, maxdist = 0) {
  if (!emitter || emitter.sector < 0) return;
  const L = this.level, m = L.m, n = L.nsec;
  if (!this._noiseStamp || this._noiseStamp.length !== n) { this._noiseStamp = new Int32Array(n); this._noiseTrav = new Int8Array(n); this._noiseId = 0; }
  const stamp = this._noiseStamp, trav = this._noiseTrav, id = ++this._noiseId, list = [];
  const mark = (s, blocks) => { if (stamp[s] === id && trav[s] <= blocks + 1) return; stamp[s] = id; trav[s] = blocks + 1; list.push(s, blocks); };
  mark(emitter.sector, 0);
  for (let i = 0; i < list.length; i += 2) {
    const sec = list[i], blocks = list[i + 1];
    for (const l of L.secLines[sec]) {
      const flags = m.lineI[l * 12 + 4]; if (!(flags & LF.twosided)) continue;
      const f = L.lineFront(l), b = L.lineBack(l); if (b < 0 || f === b) continue;
      const other = f === sec ? b : f;
      const v1 = m.lineI[l * 12], v2 = m.lineI[l * 12 + 1], x1 = m.verts[v1 * 2], y1 = m.verts[v1 * 2 + 1], x2 = m.verts[v2 * 2], y2 = m.verts[v2 * 2 + 1];
      const closed = (sf, sc) => sf(x1, y1) >= sc(x1, y1) && sf(x2, y2) >= sc(x2, y2);
      const Fs = (x, y) => L.floorZ(sec, x, y), Cs = (x, y) => L.ceilZ(sec, x, y), Fo = (x, y) => L.floorZ(other, x, y), Co = (x, y) => L.ceilZ(other, x, y);
      if (closed(Fs, Co) || closed(Fo, Cs) || closed(Fo, Co)) continue; // closed door
      if (flags & LF.blocksound) { if (!blocks) mark(other, 1); } else mark(other, blocks);
    }
  }
  for (const a of this.actors) {
    if (!a.alive || a === target || a.sector < 0 || stamp[a.sector] !== id) continue;
    if (maxdist && Math.hypot(a.x - emitter.x, a.y - emitter.y) > maxdist) continue;
    a.lastHeard = target;
  }
};
W.crossLine = function (actor, l, side) { this.activateLine(actor, l, side, 'cross'); };

// ---- inventory ----
W.countInv = function (a, cls) { if (!a) return 0; if (cls.toLowerCase() === 'health') return a.health; return a.inv.get(cls.toLowerCase()) || 0; };
// Inventory.CallTryPickup for every kind of item the mod uses. Returns true when the item was taken.
// opts.dropped: the item was dropped by a monster (ammo gives half)
W.giveInv = function (a, cls, n = 1, opts = {}) {
  if (!a || !a.inv) return false; cls = String(cls).toLowerCase(); const info = this.db.get(this.db.replacement.get(cls) || cls) || this.db.get(cls);
  if (cls === 'health') { a.health += n; return true; }
  if (!info) return false;
  cls = info.name;
  const N = (k, d) => this.db.num(info, k, d), player = !!a.player, sk = this.skillInfo || {};
  const ignoreSkill = !!info.flags['inventory.ignoreskill'];
  if (info.isA('health')) {
    const amt = N('inventory.amount', 1) * Math.max(1, n) * (player && sk.healthfactor || 1);
    const max = info.props['inventory.maxamount'] ? N('inventory.maxamount', 0) : this.db.num(a.info, 'health', 100);
    if (a.health >= max && !info.flags['inventory.alwayspickup']) return false;
    if (a.health < max) a.health = Math.min(max, a.health + Math.floor(amt));
    return true;
  }
  if (info.isA('basicarmorpickup') || info.isA('basicarmorbonus')) return this.giveArmor(a, info) || !!info.flags['inventory.alwayspickup'];
  if (info.isA('custominventory')) return this.customPickup(a, info);
  if (info.isA('powerup')) return this.givePower(a, info);
  if (info.isA('backpackitem')) return this.giveBackpack(a, info);
  if (info.isA('weaponpiece')) return this.giveWeaponPiece(a, info);
  if (info.isA('weapon')) return this.giveWeapon(a, info, opts);
  if (info.isA('ammo')) {
    let amt = n;
    if (opts.dropped) amt = Math.floor(amt * (sk.dropammofactor > 0 ? sk.dropammofactor : 0.5));
    if (player && !ignoreSkill && sk.ammofactor && amt > 0) amt = Math.floor(amt * sk.ammofactor);
    const max = this.ammoMax(a, info), cur = a.inv.get(cls) || 0;
    if (cur >= max && !info.flags['inventory.alwayspickup']) return false;
    a.inv.set(cls, Math.min(max, cur + amt));
    if (player) this.player.onGive?.(info, amt);
    return true;
  }
  const max = info.props['inventory.maxamount'] ? N('inventory.maxamount', 1) : info.isA('key') ? 1 : 1;
  const cur = a.inv.get(cls) || 0;
  if (cur >= max && !info.flags['inventory.alwayspickup'] && cur > 0) return false;
  a.inv.set(cls, Math.min(max || 0x7fffffff, cur + Math.max(1, n)));
  if (!cur && this.invLife(cls) !== null) { (a.invTick || (a.invTick = new Map())).set(cls, 0); }
  if (player) this.player.onGive?.(info, n);
  return true;
};
W.ammoMax = function (a, info) { return a.ammoMax?.get(info.name) ?? (this.db.num(info, 'inventory.maxamount', 0) || 0x7fffffff); };
// Weapon.AddAmmo / AddExistingAmmo
W.addAmmo = function (a, weapon, type, amount, existingOnly) {
  if (!type || amount < 0) return false;
  const ai = this.db.get(type); if (!ai) return false;
  if (!weapon.flags['inventory.ignoreskill'] && a.player && this.skillInfo?.ammofactor) amount = Math.floor(amount * this.skillInfo.ammofactor);
  const has = a.inv.has(ai.name), cur = a.inv.get(ai.name) || 0, max = this.ammoMax(a, ai);
  if (existingOnly) { if (!has || cur >= max) return false; a.inv.set(ai.name, Math.min(max, cur + amount)); return true; }
  if (cur < max || !has) a.inv.set(ai.name, Math.min(max, cur + amount));
  return true;
};
W.giveWeapon = function (a, info, opts = {}) {
  const A = this.weaponAmmo(info);
  let g1 = A.give1, g2 = A.give2;
  if (opts.dropped) { g1 = Math.floor(g1 / 2); g2 = Math.floor(g2 / 2); }
  if (a.inv.has(info.name)) { // PickupForAmmo: only taken when it adds ammo
    const got = (A.t1 ? this.addAmmo(a, info, A.t1, g1, true) : false) | (A.t2 ? this.addAmmo(a, info, A.t2, g2, true) : false);
    return !!got || !!info.flags['inventory.alwayspickup'];
  }
  a.inv.set(info.name, 1);
  if (A.t1) this.addAmmo(a, info, A.t1, g1, false);
  if (A.t2) this.addAmmo(a, info, A.t2, g2, false);
  if (a.player) this.player.onGive?.(info, 1);
  return true;
};
W.weaponAmmo = function (w) {
  if (w._ammo) return w._ammo;
  const t = (k) => { const v = w.props[k]?.[0]; return v && v.toLowerCase() !== 'none' && this.db.get(v) ? v.toLowerCase() : null; };
  const n = (k, d) => (w.props[k] ? parseFloat(w.props[k][0]) : d);
  return (w._ammo = {
    t1: t('weapon.ammotype') || t('weapon.ammotype1'), t2: t('weapon.ammotype2'),
    use1: n('weapon.ammouse', n('weapon.ammouse1', 0)), use2: n('weapon.ammouse2', 0),
    give1: n('weapon.ammogive', n('weapon.ammogive1', 0)), give2: n('weapon.ammogive2', 0),
    opt: !!w.flags['weapon.ammo_optional'], altOpt: !!w.flags['weapon.alt_ammo_optional'],
    both: !!w.flags['weapon.primary_uses_both'], altBoth: !!w.flags['weapon.alt_uses_both'], checkBoth: !!w.flags['weapon.ammo_checkboth'],
    hasAlt: w.label('altfire') >= 0,
  });
};
// BackpackItem: raise every ammo's capacity to its backpack maximum and give the backpack amount
W.giveBackpack = function (a, info) {
  const m = a.ammoMax || (a.ammoMax = new Map());
  const first = !a.inv.has(info.name);
  for (const name of Object.keys(this.db.raw)) {
    const ai = this.db.get(name); if (!ai || !ai.parent || ai.parent.name !== 'ammo') continue;
    const bmax = ai.props['ammo.backpackmaxamount'] ? this.db.num(ai, 'ammo.backpackmaxamount', 0) : 0;
    if (first && bmax > this.ammoMax(a, ai)) m.set(ai.name, bmax);
    let amt = this.db.num(ai, 'ammo.backpackamount', 0);
    if (a.player && !ai.flags['inventory.ignoreskill'] && this.skillInfo?.ammofactor) amt = Math.floor(amt * this.skillInfo.ammofactor);
    if (amt > 0 || a.inv.has(ai.name)) a.inv.set(ai.name, Math.min(this.ammoMax(a, ai), (a.inv.get(ai.name) || 0) + amt));
  }
  a.inv.set(info.name, 1);
  return true;
};
// WeaponPiece: assemble the weapon once every numbered piece is held
W.giveWeaponPiece = function (a, info) {
  const wcls = info.props['weaponpiece.weapon']?.[0]?.toLowerCase(); if (!wcls) return false;
  const num = this.db.num(info, 'weaponpiece.number', 1);
  const pieces = a.pieces || (a.pieces = new Map());
  const mask = pieces.get(wcls) || 0, bit = 1 << (num - 1);
  if (mask & bit && a.inv.has(wcls)) return false;
  pieces.set(wcls, mask | bit);
  a.inv.set(info.name, 1);
  let total = 0;
  for (const name of Object.keys(this.db.raw)) { const pi = this.db.get(name); if (pi && pi.isA('weaponpiece') && pi.props['weaponpiece.weapon']?.[0]?.toLowerCase() === wcls) total = Math.max(total, this.db.num(pi, 'weaponpiece.number', 1)); }
  const full = (1 << total) - 1;
  if ((pieces.get(wcls) & full) === full && !a.inv.has(wcls)) this.giveWeapon(a, this.db.get(wcls));
  return true;
};
// CustomInventory: run the Pickup state chain on the toucher (Fail = refuse)
W.customPickup = function (a, info) {
  const db = this.db, A = this.actions;
  let id = db.findLabel(info.name, 'pickup');
  if (id < 0) { a.inv.set(info.name, (a.inv.get(info.name) || 0) + 1); return true; } // no Pickup state: an ordinary item
  const ctx = { state: id, info, p: null };
  for (let guard = 0; guard < 256 && id >= 0; guard++) { // CallStateChain
    const st = db.states[id]; ctx.state = id;
    if (st.flowOnly) { if (st.fail) return false; if (st.stop || st.nextId < 0) return true; id = st.nextId; continue; }
    if (st.action) { const r = A.run(a, st, ctx); if (r !== undefined && r >= 0 && r !== id) { id = r; continue; } }
    if (st.next?.fail) return false;
    if (st.nextId < 0 || st.nextId === id) return true;
    id = st.nextId;
  }
  return true;
};

// ---- powerups (Powerup.InitEffect / DoEffect / EndEffect) ----
W.givePower = function (a, info) {
  let dur = this.db.num(info, 'powerup.duration', 0);
  if (dur < 0) dur = -dur * 35;
  const P = a.powers || (a.powers = new Map());
  const cur = P.get(info.name);
  if (cur) {
    if (dur === 0) return true;
    if (cur.tics > 128 && !info.flags['inventory.alwayspickup']) return false;
    if (dur > cur.tics) cur.tics = dur;
    return true;
  }
  const blend = powerColor(info.props['powerup.color']);
  const cm = info.props['powerup.colormap']?.map(Number);
  P.set(info.name, { info, tics: dur, blend, cm: cm && cm.length >= 6 ? cm : cm && cm.length === 3 ? [0, 0, 0, ...cm] : null, order: (this._powOrder = (this._powOrder || 0) + 1) });
  a.inv.set(info.name, 1);
  return true;
};
W.tickPowers = function (a) {
  for (const [k, p] of a.powers) {
    if (p.tics > 0 && --p.tics === 0) {
      a.powers.delete(k); a.inv.delete(k);
      const ds = p.info.props.deathsound?.[0]; if (ds && p.info.isA('powerdamage')) this.audio?.sound(ds, a, 1, 5, false, 0);
    }
  }
  if (!a.powers.size) a.powers = null;
};
W.speedFactor = function (a) { let f = 1; if (a.powers) for (const p of a.powers.values()) if (p.info.isA('powerspeed')) f *= this.db.num(p.info, 'speed', 1.5); return f; };
// current special colormap for the player's view: the newest colormap power that is not blinking off
W.viewColormap = function (a) {
  let best = null;
  if (a?.powers) for (const p of a.powers.values()) {
    if (!p.cm) continue;
    if (p.tics > 0 && p.tics <= 128 && p.tics & 8 && !p.info.flags['inventory.noscreenblink']) continue;
    if (!best || p.order > best.order) best = p;
  }
  return best ? best.cm : null;
};
function powerColor(v) {
  if (!v) return null;
  const name = String(v[0] || '').toLowerCase().replace(/"/g, '');
  if (!name || name === 'none') return null;
  const c = parseColor(name), alpha = v.length > 1 ? parseFloat(v[1]) : 1 / 3;
  return alpha > 0 ? [((c >> 16) & 255) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255, Math.min(1, alpha)] : null;
}
W.takeInv = function (a, cls, n = 1) { if (!a) return; cls = cls.toLowerCase(); const cur = a.inv.get(cls) || 0; const v = Math.max(0, cur - n); if (v) a.inv.set(cls, v); else a.inv.delete(cls); if (a.player) this.player.onTake?.(cls); };
W.clearInv = function (a) { if (a) a.inv.clear(); };
W.hasKey = function (a, lock) { return true; };

// ---- spawning ----
W.acsSpawn = function (cls, x, y, z, tid, ang) { const t = this.spawn(cls, x, y, z, (ang / 256) * 2 * Math.PI); if (!t) return 0; t.tid = tid; this.physics?.settle(t); return 1; };
W.spawnSpot = function (cls, spot, tid, ang, facing, forced) {
  let n = 0;
  const spots = spot ? this.byTid(spot) : this.player ? [this.player.mo] : [];
  for (const s of spots) {
    const t = this.spawn(cls, s.x, s.y, s.z, facing ? s.angle : (ang / 256) * 2 * Math.PI);
    if (!t) continue;
    t.tid = tid; this.physics?.settle(t);
    if (!forced && t.flags.solid && this.physics && !this.physics.checkPosition(t, t.x, t.y)) { t.destroy(); continue; }
    n++;
  }
  return n;
};
W.thingSpawn = function (spot, spawnId, ang, newTid) {
  if (!this._spawnIds) { this._spawnIds = new Map(); for (const [n, c] of Object.entries(this.db.raw)) if (c.props.spawnid) { const id = +c.props.spawnid[0]; if (!this._spawnIds.has(id) || c.src !== 'gzdoom') this._spawnIds.set(id, n); } }
  const cls = this._spawnIds.get(spawnId); if (!cls) return 0;
  let n = 0;
  for (const s of this.byTid(spot)) {
    const t = this.spawn(cls, s.x, s.y, s.z, (ang / 256) * 2 * Math.PI);
    if (!t) continue;
    this.physics?.settle(t);
    if (t.flags.solid && this.physics && !this.physics.checkPosition(t, t.x, t.y)) { t.destroy(); continue; }
    t.tid = newTid; n++;
  }
  return n;
};
// Thing_Hate(hater, hatee, type): point the haters at a target
W.thingHate = function (hater, hatee, type, activator) {
  const haters = hater ? this.byTid(hater) : activator ? [activator] : [];
  const targets = hatee ? this.byTid(hatee).filter((t) => t.alive && t.health > 0) : [];
  for (const h of haters) {
    if (!h.alive || h.health <= 0) continue;
    if (!hatee) { h.hateTid = 0; continue; }
    h.hateTid = hatee; h.hateType = type;
    let best = null, bd = Infinity;
    for (const t of targets) { const d = Math.hypot(t.x - h.x, t.y - h.y); if (d < bd) { bd = d; best = t; } }
    if (best) { h.target = best; h.threshold = 100; h.flags.ambush = false; if (h.flags.dormant) {} else { const see = h.info.label('see'); if (see >= 0 && this.actions.inSequence(h, h.info.label('spawn'))) h.setState(see); } }
  }
  return 1;
};

// ---- actor properties ----
W.setActorProperty = function (t, prop, v) {
  const f = v / FIX, p = t.player;
  switch (prop) {
    case 0: t.health = v; break;
    case 1: t.speed = f; if (p) p.speedMul = f; break;
    case 2: t.damage = v; break;
    case 3: t.alpha = f; break;
    case 4: t.renderStyle = ['none', 'normal', 'fuzzy', 'soultrans', 'optfuzzy', 'stencil', 'translucent', 'add', 'shaded', 'translucentstencil', 'shadow', 'subtract', 'addstencil', 'addshaded'][v] || 'normal'; break;
    case 10: t.flags.ambush = !!v; break;
    case 11: t.flags.invulnerable = !!v; break;
    case 12: if (p) p.jumpZ = f; break;
    case 14: t.flags.frightened = !!v; break;
    case 15: t.gravity = f; break;
    case 16: t.flags.friendly = !!v; break;
    case 19: t.flags.notarget = !!v; break;
    case 23: t.flags.notrigger = !!v; break;
    case 29: t.scaleX = f; break;
    case 30: t.scaleY = f; break;
    case 31: t.flags.dormant = !!v; break;
    case 35: t.height = f; break;
    case 36: t.radius = f; break;
    case 39: if (p) { p.viewHeightDef = f; p.viewHeight = f; } break;
    case 44: t.maxStep = f; break;
    case 45: t.maxDropoff = f; break;
    default: t.props = t.props || {}; t.props[prop] = v;
  }
};
W.getActorProperty = function (t, prop) {
  const p = t.player;
  switch (prop) {
    case 0: return t.health; case 1: return Math.round((p ? p.speedMul : t.speed) * FIX); case 3: return Math.round(t.alpha * FIX);
    case 12: return Math.round((p?.jumpZ ?? 8) * FIX); case 15: return Math.round((t.gravity ?? 1) * FIX);
    case 17: return this.db.num(t.info, 'health', 1000);
    case 29: return Math.round(t.scaleX * FIX); case 30: return Math.round(t.scaleY * FIX);
    case 35: return Math.round(t.height * FIX); case 36: return Math.round(t.radius * FIX);
    case 39: return Math.round((p?.viewHeightDef ?? 41) * FIX);
    default: return t.props?.[prop] ?? 0;
  }
};
W.setActorStateName = function (t, name, exact) {
  const id = t.info.label(name);
  if (id < 0) return false;
  t.setState(id); return true;
};

W.levelInfo = function (k) {
  let total = 0, killed = 0, items = 0;
  for (const a of this.actors) { if (a.countedKill) { total++; if (a.health <= 0) killed++; } if (a.flags.countitem) items++; }
  switch (k) {
    case 2: return this.levelNum || 1; case 3: return this.totalSecrets || 0; case 4: return this.foundSecrets || 0;
    case 5: return items; case 6: return this.foundItems || 0; case 7: return total; case 8: return killed + (this.killedRemoved || 0);
    default: return 0;
  }
};

W.teleport = function (t, tid, tag, fog, keepAngle, keepHeight) {
  if (!t) return false;
  const DEST = ['teleportdest', 'teleportdest2', 'teleportdest3'];
  let dests = [];
  if (tid) dests = this.byTid(tid);
  else if (tag) { const secs = new Set(this.level.sectorsByTag.get(tag) || []); dests = this.actors.filter((a) => a.alive && DEST.includes(a.cls) && secs.has(a.sector)); }
  if (!dests.length) return false;
  const d = dests[Math.floor(Math.random() * dests.length)];
  const s = this.level.sectorAt(d.x, d.y);
  let z = d.cls === 'teleportdest' || d.cls === 'teleportdest3' && false ? this.level.floorZ(s, d.x, d.y) : d.z;
  if (d.cls === 'teleportdest') z = this.level.floorZ(s, d.x, d.y);
  if (keepHeight) z += t.z - t.floorz;
  t.x = d.x; t.y = d.y; t.z = z; t.sector = s;
  if (!keepAngle) t.angle = d.angle;
  t.vx = t.vy = t.vz = 0;
  if (this.physics) { this.physics.checkPosition(t, t.x, t.y); t.floorz = this.physics.tmfloorz; t.ceilingz = this.physics.tmceilingz; if (t.flags.solid) this.physics.linkThing(t); }
  if (t.player) { const p = t.player; p.prev.x = t.x; p.prev.y = t.y; p.calcHeight(true); p.prev.z = p.viewz; p.teleported = true; }
  return true;
};

W.activate = function (t, activator) {
  if (t.flags.dormant) { t.flags.dormant = false; }
  const id = t.info.label('active'); if (id >= 0) t.setState(id);
  if (t.special && !t.flags.ismonster) { this.specials.exec(t.special, t.args, activator, -1, 0, this.acs); }
};
W.deactivate = function (t) { t.flags.dormant = true; const id = t.info.label('inactive'); if (id >= 0) t.setState(id); };

W.damage = function (t, source, amount, type, force) {
  if (!t.alive || t.health <= 0) return;
  if (!force && (t.flags.invulnerable || t.flags.nodamage)) return;
  if (!t.flags.shootable && !force && !t.player) return;
  t.health -= amount;
  if (t.health <= 0) this.kill(t, source, type);
  else if (t.player) t.player.damageCount = Math.min(100, (t.player.damageCount || 0) + amount);
};
W.kill = function (t, source, type) {
  t.flags.shootable = false; t.flags.solid = false; t.flags.corpse = true;
  if (t.powers) { for (const k of t.powers.keys()) t.inv.delete(k); t.powers = null; } // powerups don't outlive their owner
  this.events?.died(t, source);
  if (t.special && t.flags.ismonster) this.specials.exec(t.special, t.args, source || t, -1, 0, this.acs);
  const lbl = type && type !== 'None' ? 'death.' + type.toLowerCase() : 'death';
  const id = t.info.label(lbl);
  if (id >= 0) t.setState(id); else t.destroy();
  if (t.player) this.obituary(t, source, type);
};
// ClientObituary: the killer's Obituary / HitObituary in the message area
W.obituary = function (victim, source, type) {
  const killer = source && source.flags?.missile ? source.target : source;
  let msg = null;
  if (killer && killer !== victim) {
    const P = killer.info.props;
    if (String(type).toLowerCase() === 'melee' && P.hitobituary) msg = P.hitobituary[0];
    else if (P.obituary) msg = P.obituary[0];
  }
  if (!msg) msg = killer === victim ? '$OB_SUICIDE' : '$OB_DEFAULT';
  msg = this.localize(msg);
  if (!msg || msg === 'OB_DEFAULT') msg = '%o died.';
  if (msg === 'OB_SUICIDE') msg = '%o suicides.';
  msg = msg.replace(/%o/gi, 'Player').replace(/%k/gi, killer ? killer.info.displayName || killer.cls : '').replace(/%g/g, 'he').replace(/%h/g, 'him').replace(/%p/g, 'his').replace(/%s/g, 'his');
  this.hud?.pickup?.(msg);
};
W.carry = function (s, dx, dy) { for (const a of this.actors) if (a.alive && a.sector === s && a.z <= a.floorz + 0.5 && !a.flags.nogravity) { a.vx += dx; a.vy += dy; } };
W.exitLevel = function (secret, pos) { this.onExit?.(secret, pos); };

export { Specials };

// ---- combat ----
// AActor::GetMissileDamage(mask, add): plain numbers roll ((random & mask) + add) * damage; expressions are used as-is
W.missileDamage = function (m, mask = 7, add = 1) {
  const dp = m.info.props.damage; if (!dp) return m.damage | 0;
  const v = parseFloat(dp[0]);
  if (!isNaN(v) && /^\s*-?\d+(\.\d+)?\s*$/.test(dp[0])) return mask ? v * ((Math.floor(Math.random() * 256) & mask) + add) : v * add;
  return this.actions.evalArg(m, dp.join(',')) | 0;
};
// a missile meets a shootable thing: PIT_CheckThing damage + blood
W.missileHitThing = function (m, thing) {
  if (!thing || !thing.flags.shootable) return;
  if (m.flags.hittarget) m.target = thing;
  if (m.flags.hittracer) m.tracer = thing;
  const dmg = this.missileDamage(m, 7, 1);
  const type = m.info.props.damagetype?.[0] || 'None';
  if (dmg > 0) {
    const before = thing.health;
    this.damage(thing, m.target || m, dmg, type, false, m);
    if (thing.health < before && !thing.flags.noblood && !m.flags.bloodlessimpact) this.spawnBlood(m.x, m.y, m.z, Math.atan2(m.vy, m.vx) + Math.PI, dmg, thing);
    const pd = m.info.props.poisondamage; if (pd && thing.player) this.poison(thing, m.target, +pd[0], +(pd[1] ?? 0), +(pd[2] ?? 0));
  }
};
W.explodeMissile = function (m, line, thing) {
  if (!m.alive || !m.flags.missile) return;
  if (thing) this.missileHitThing(m, thing);
  if (!m.alive) return;
  // impact lines (and push lines for +PUSHWALL)
  if (line >= 0 && line !== undefined && this.level.m.lineI[line * 12 + 5]) {
    const L = this.level.m, [x1, y1, x2, y2] = this.physics.lineXY(line);
    const side = (m.x - x1) * (y2 - y1) - (m.y - y1) * (x2 - x1) > 0 ? 0 : 1;
    if (m.flags.canpushwalls) this.activateLine(m, line, side, 'push');
    else if (m.flags.activateimpact) this.activateLine(m.target || m, line, side, 'impact');
    void L;
  }
  m.vx = m.vy = m.vz = 0; m.flags.missile = false;
  const id = m.info.label('death');
  const snd = m.info.props.deathsound?.[0]; if (snd) this.audio?.sound(snd, m);
  if (id >= 0) m.setState(id); else m.destroy();
};
// rippers damage everything they pass through
W.ripThing = function (m, t) {
  if (t === m.target) return;
  if (!t.flags.noblood) { const b = this.spawnBlood(m.x, m.y, m.z, m.angle + Math.PI, 0, t); if (b) { b.vx = m.vx / 2; b.vy = m.vy / 2; } }
  this.audio?.sound('misc/ripslop', m, 1, 4, false, 1.001);
  const dmg = this.missileDamage(m, 3, 2);
  this.damage(t, m.target || m, dmg, m.info.props.damagetype?.[0] || 'None', false, m);
  if (t.flags.pushable && !m.flags.cannotpush) { const pf = this.db.num(t.info, 'pushfactor', 0.25); t.vx += m.vx * pf; t.vy += m.vy * pf; }
};
// P_SpawnBlood: the victim's BloodType, sized by damage
W.spawnBlood = function (x, y, z, ang, dmg, t) {
  const cls = t?.info.props.bloodtype?.[0] || 'Blood';
  const b = this.spawn(cls, x, y, z + ((Math.random() * 256 | 0) - (Math.random() * 256 | 0)) / 64, ang);
  if (!b) return null;
  b.vz = 2; b.target = t;
  if (b.tics > 0) { b.tics -= Math.floor(Math.random() * 256) & 3; if (b.tics < 1) b.tics = 1; }
  const sp = b.info.label('spawn'); let adv = dmg <= 12 && dmg >= 9 ? 1 : dmg < 9 ? 2 : 0;
  if (sp >= 0 && adv) { const owner = this.db.states[sp].owner; let id = sp; while (adv-- > 0 && this.db.states[id + 1]?.owner === owner) id++; if (id !== sp) b.setState(id); }
  this.physics?.settle(b);
  return b;
};
// PoisonDamage on players: damage every period tics for duration tics (green screen)
W.poison = function (t, source, dmg, duration, period) {
  const p = t.player; if (!p || !dmg) return;
  if (duration > 0) { p.poison = { dmg, left: duration, period: period > 0 ? period : 1, t: 0, source }; p.poisonCount = Math.min(64, (p.poisonCount || 0) + dmg * duration); }
  else { p.poisonCount = Math.min(100, (p.poisonCount || 0) + dmg); p.poison = { dmg: 1, left: p.poisonCount, period: 1, t: 0, source }; }
};
W.radiusAttack = function (spot, source, dmg, dist, flags = 1, fulldist = 0) {
  for (const t of this.actors) {
    if (!t.alive || !t.flags.shootable || (t === source && !(flags & 1))) continue;
    const d = Math.max(0, Math.hypot(t.x - spot.x, t.y - spot.y) - t.radius);
    if (d >= dist) continue;
    const zd = t.z > spot.z ? t.z - spot.z : spot.z > t.z + t.height ? spot.z - t.z - t.height : 0;
    const dd = Math.max(d, zd);
    if (dd >= dist) continue;
    if (this.physics && !this.physics.checkSight(spot.height ? spot : { ...spot, height: 0 }, t)) continue;
    const k = dd <= fulldist ? 1 : 1 - (dd - fulldist) / Math.max(1, dist - fulldist);
    const n = Math.floor(dmg * k); if (n <= 0) continue;
    this.damage(t, source, n, spot.info?.props.damagetype?.[0] || 'None');
    if (!(flags & 128) && t.mass < 10000) { const an = Math.atan2(t.y - spot.y, t.x - spot.x), th = n * 2.5 / Math.max(50, t.mass); t.vx += Math.cos(an) * th; t.vy += Math.sin(an) * th; }
  }
};
{
  const baseDamage = W.damage;
  W.damage = function (t, source, amount, type = 'None', force) {
    if (!t.alive || t.health <= 0) return;
    for (const f of t.info.props['damagefactor#all'] || []) {
      if (f.length >= 2 && String(f[0]).toLowerCase() === String(type).toLowerCase()) { amount *= parseFloat(f[1]); break; }
      if (f.length === 1) amount *= parseFloat(f[0]);
    }
    const before = t.health;
    baseDamage.call(this, t, source, Math.floor(amount), type, force);
    if (t.health < before) this.events?.damaged(t, source, before - t.health, type);
    if (!t.alive || t.health <= 0) { if (t.health <= 0 && t.countedKill) this.kills = (this.kills || 0) + 1; return; }
    if (t.flags.ismonster && source && source !== t && !t.flags.friendly) { if (!t.target || t.threshold <= 0) { t.target = source.flags?.missile ? source.target : source; t.threshold = 100; } t.flags.ambush = false; }
    const pc = this.db.num(t.info, 'painchance', 0);
    if (!t.flags.nopain && Math.floor(Math.random() * 256) < pc) {
      const id = t.info.label('pain.' + String(type).toLowerCase()) >= 0 ? t.info.label('pain.' + String(type).toLowerCase()) : t.info.label('pain');
      if (id >= 0) { t.flags.justhit = true; t.setState(id); }
    }
    if (t.flags.ismonster) { const see = t.info.label('see'); if (t.state >= 0 && see >= 0 && t.target && this.db.states[t.state].owner && t.info.label('spawn') <= t.state && t.state < see) t.setState(see); }
  };
}

// ---- RandomSpawner (first tick: weighted DropItem pick, copy velocity) ----
W.runRandomSpawner = function (a) {
  const list = (a.info.props['dropitem#all'] || (a.info.props.dropitem ? [a.info.props.dropitem] : [])).map((d) => d.join(' ').replace(/"/g, ' ').trim().split(/[\s,]+/));
  let n = 0; for (const d of list) if (d[0].toLowerCase() !== 'none') n += Math.max(1, +(d[2] ?? 1) || 1);
  a.destroy();
  if (!n) return;
  let r = Math.floor(Math.random() * n), pick = null;
  for (const d of list) { if (d[0].toLowerCase() === 'none') continue; r -= Math.max(1, +(d[2] ?? 1) || 1); if (r < 0) { pick = d; break; } }
  if (!pick || Math.floor(Math.random() * 256) > +(pick[1] ?? 255)) return;
  const m = this.spawn(pick[0], a.x, a.y, a.z, a.angle);
  if (!m) return;
  m.vx = a.vx; m.vy = a.vy; m.vz = a.vz; m.tid = a.tid; m.master = a.master; m.target = a.target; m.tracer = a.tracer;
  m.spawnerDepth = (a.spawnerDepth || 0) + 1;
  if (m.isRandomSpawner && m.spawnerDepth > 4) m.destroy();
};

// ---- item pickups (Inventory touched by the player) ----
W.touchItems = function (p) {
  for (const t of this.actors) {
    if (!t.alive || !t.pickup || t === p) continue;
    const r = t.radius + p.radius;
    if (Math.abs(t.x - p.x) >= r || Math.abs(t.y - p.y) >= r) continue;
    if (t.z > p.z + p.height || t.z + t.height < p.z) continue;
    if (t.flags.noblockmap) continue;
    const info = t.info;
    if (!this.canPickup(p, info)) continue;
    const isNewWeapon = info.isA('weapon') && !p.inv.has(info.name);
    const amount = info.isA('health') ? 1 : t.amount ?? this.db.num(info, 'inventory.amount', 1);
    if (!this.giveInv(p, info.name, amount, { dropped: !!t.flags.dropped })) continue;
    if (!info.flags['inventory.quiet']) {
      const snd = info.props['inventory.pickupsound']?.[0] || 'misc/i_pkup'; this.audio?.sound(snd, p, 1, 3, false, 0);
      const msg = info.props['inventory.pickupmessage']?.[0]; if (msg) this.hud?.pickup?.(this.localize(msg));
      if (!info.flags['inventory.noscreenflash'] && p.player) p.player.bonusCount = 6;
    }
    if (t.special) { this.specials.exec(t.special, t.args, p, -1, 0, this.acs); t.special = 0; }
    if (t.flags.countitem) this.foundItems = (this.foundItems || 0) + 1;
    if (isNewWeapon) this.sbar?.onGrin();
    t.destroy();
  }
};

// ---- armor (BasicArmorPickup / BasicArmorBonus -> BasicArmor) ----
W.giveArmor = function (a, info) {
  const amt = this.db.num(info, 'armor.saveamount', 0) * (a.player && this.skillInfo?.armorfactor || 1);
  const pct = this.db.num(info, 'armor.savepercent', 33.335) / 100;
  const icon = info.props['inventory.icon']?.[0] || '';
  if (info.isA('basicarmorpickup')) {
    if ((a.armor | 0) >= amt) return false;
    a.armor = amt; a.armorSave = pct; a.armorIcon = icon; a.armorMaxAbsorb = this.db.num(info, 'armor.maxabsorb', 0); a.armorClass = info.name;
  } else {
    const max = this.db.num(info, 'armor.maxsaveamount', 200);
    if ((a.armor | 0) >= max) return false;
    if (!a.armor) { a.armorSave = pct; a.armorIcon = icon; a.armorClass = info.name; }
    a.armor = Math.min(max, (a.armor | 0) + amt);
  }
  return true;
};
W.canPickup = function (p, info) {
  if (info.isA('basicarmorpickup')) return (p.armor | 0) < this.db.num(info, 'armor.saveamount', 0) * (this.skillInfo?.armorfactor || 1);
  if (info.isA('basicarmorbonus')) return (p.armor | 0) < this.db.num(info, 'armor.maxsaveamount', 200) || !!info.flags['inventory.alwayspickup'];
  return true;
};
{
  const dmg = W.damage;
  W.damage = function (t, source, amount, type = 'None', force) {
    // PowerDamage on the attacker (passive=false): damage * 4 unless the powerup sets DamageFactor
    const src = source && source.flags?.missile ? source.target : source;
    if (src?.powers && amount > 0 && !force) for (const p of src.powers.values()) if (p.info.isA('powerdamage')) {
      let k = 4; for (const f of p.info.props['damagefactor#all'] || []) { if (f.length === 1 || String(f[0]).toLowerCase() === String(type).toLowerCase()) { k = parseFloat(f[f.length - 1]); break; } }
      const nd = Math.max(1, Math.floor(amount * k)); if (nd > amount) { const as = p.info.props.activesound?.[0]; if (as) this.audio?.sound(as, src, 1, 0, false, 0); } amount = nd;
    }
    if (t.player && t.alive && !force) {
      if (this.skillInfo?.damagefactor) amount *= this.skillInfo.damagefactor;
      if (t.armor > 0 && String(type).toLowerCase() !== 'drowning') {
        let saved = Math.floor(amount * (t.armorSave || 0));
        if (t.armorMaxAbsorb > 0) saved = Math.min(saved, t.armorMaxAbsorb);
        if (t.armor <= saved) { saved = t.armor; t.armorSave = 0; }
        t.armor -= saved; amount -= saved;
        if (!t.armor) t.armorIcon = '';
      }
    }
    const before = t.health;
    dmg.call(this, t, source, amount, type, force);
    if (t.player && t.health < before) this.sbar?.onPain(before - t.health, source);
  };
}
