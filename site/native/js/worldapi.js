// World services used by ACS and action specials.
import { World } from './world.js';
import { lineActivation, Specials } from './specials.js';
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
  if (!sp || !lineActivation(flags, how, actor)) return false;
  if (how === 'use' && side !== 0) return false;
  const args = Array.from(m.lineI.subarray(o + 6, o + 11));
  const ok = this.specials.exec(sp, args, actor, l, side, this.acs);
  if (!(flags & LF.repeatspecial)) m.lineI[o + 5] = 0;
  if (how === 'use' && ok) this.switchTexture?.(l);
  return ok;
};
W.crossLine = function (actor, l, side) { this.activateLine(actor, l, side, 'cross'); };

// ---- inventory ----
W.countInv = function (a, cls) { if (!a) return 0; if (cls.toLowerCase() === 'health') return a.health; return a.inv.get(cls.toLowerCase()) || 0; };
W.giveInv = function (a, cls, n = 1) {
  if (!a) return; cls = cls.toLowerCase(); const info = this.db.get(cls);
  if (cls === 'health') { a.health += n; return; }
  if (info && info.isA('health')) {
    const amt = this.db.num(info, 'inventory.amount', 1) * n * (a.player && this.skillInfo?.healthfactor || 1);
    const max = info.props['inventory.maxamount'] ? this.db.num(info, 'inventory.maxamount', 0) : this.db.num(a.info, 'health', 100);
    if (a.health < max) a.health = Math.min(max, a.health + amt);
    return;
  }
  if (info && (info.isA('basicarmorpickup') || info.isA('basicarmorbonus'))) { this.giveArmor(a, info); return; }
  if (info && a.player && info.isA('ammo') && this.skillInfo?.ammofactor && n > 0) n = Math.floor(n * this.skillInfo.ammofactor);
  const max = info ? this.db.num(info, 'inventory.maxamount', info.isA('weapon') ? 1 : info.isA('powerupgiver') ? 25 : 1) : 0x7fffffff;
  const cur = a.inv.get(cls) || 0;
  a.inv.set(cls, Math.min(max || 0x7fffffff, cur + n) || cur + n);
  if (info && a.player) this.player.onGive?.(info, n);
};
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
W.thingSpawn = function (spot, spawnId, ang, newTid) { return 0; };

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
  else if (t.player) this.hud?.flash?.(amount);
};
W.kill = function (t, source, type) {
  t.flags.shootable = false; t.flags.solid = false; t.flags.corpse = true;
  this.events?.died(t, source);
  if (t.special && t.flags.ismonster) this.specials.exec(t.special, t.args, source || t, -1, 0, this.acs);
  const lbl = type && type !== 'None' ? 'death.' + type.toLowerCase() : 'death';
  const id = t.info.label(lbl);
  if (id >= 0) t.setState(id); else t.destroy();
  if (t.player) this.hud?.print?.('You died.');
};
W.carry = function (s, dx, dy) { for (const a of this.actors) if (a.alive && a.sector === s && a.z <= a.floorz + 0.5 && !a.flags.nogravity) { a.vx += dx; a.vy += dy; } };
W.exitLevel = function (secret, pos) { this.onExit?.(secret, pos); };

export { Specials };

// ---- combat ----
W.explodeMissile = function (m, line, thing) {
  if (!m.alive || !m.flags.missile) return;
  m.vx = m.vy = m.vz = 0; m.flags.missile = false;
  if (thing && thing.flags.shootable) {
    const dmgProp = m.info.props.damage;
    let dmg = 0;
    if (dmgProp) { const v = parseFloat(dmgProp[0]); if (!isNaN(v)) dmg = v * (1 + Math.floor(Math.random() * 8)); else dmg = this.actions.evalArg(m, dmgProp[0]) | 0; }
    const type = m.info.props.damagetype?.[0] || 'None';
    if (dmg) this.damage(thing, m.target || m, dmg, type);
  }
  const id = m.info.label('death');
  const snd = m.info.props.deathsound?.[0]; if (snd) this.audio?.sound(snd, m);
  if (id >= 0) m.setState(id); else m.destroy();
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
    const info = t.info;
    if (info.isA('health')) {
      const max = info.props['inventory.maxamount'] ? this.db.num(info, 'inventory.maxamount', 0) : this.db.num(p.info, 'health', 100);
      if (p.health >= max && !info.flags['inventory.alwayspickup']) continue;
    }
    if (!this.canPickup(p, info)) continue;
    const isNewWeapon = info.isA('weapon') && !p.inv.has(info.name);
    const amount = info.isA('health') ? 1 : this.db.num(info, 'inventory.amount', 1);
    this.giveInv(p, info.name, amount);
    const snd = info.props['inventory.pickupsound']?.[0] || 'misc/i_pkup'; this.audio?.sound(snd, p, 1, 3);
    const msg = info.props['inventory.pickupmessage']?.[0]; if (msg) this.hud?.pickup?.(this.localize(msg));
    if (t.special) { this.specials.exec(t.special, t.args, p, -1, 0, this.acs); t.special = 0; }
    this.hud?.flashPickup?.(); if (isNewWeapon) this.sbar?.onGrin();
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
    a.armor = amt; a.armorSave = pct; a.armorIcon = icon; a.armorMaxAbsorb = this.db.num(info, 'armor.maxabsorb', 0);
  } else {
    const max = this.db.num(info, 'armor.maxsaveamount', 200);
    if ((a.armor | 0) >= max) return false;
    if (!a.armor) { a.armorSave = pct; a.armorIcon = icon; }
    a.armor = Math.min(max, (a.armor | 0) + amt);
  }
  return true;
};
W.canPickup = function (p, info) {
  if (info.isA('basicarmorpickup')) return (p.armor | 0) < this.db.num(info, 'armor.saveamount', 0) * (this.skillInfo?.armorfactor || 1);
  if (info.isA('basicarmorbonus')) return (p.armor | 0) < this.db.num(info, 'armor.maxsaveamount', 200) || !!info.flags['inventory.alwayspickup'];
  if (info.isA('ammo')) { const max = this.db.num(info, 'inventory.maxamount', 0); return !max || (p.inv.get(info.name) || 0) < max; }
  return true;
};
{
  const dmg = W.damage;
  W.damage = function (t, source, amount, type = 'None', force) {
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
