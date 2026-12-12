// Action specials (P_ExecuteSpecial) and the thinkers they create:
// floor/ceiling movers, light faders, texture scrollers.
import { LF } from './mapdata.js';

const FIX = 65536;

export class Specials {
  constructor(world) {
    this.W = world; this.L = world.level;
    this.movers = new Map(); // key sector*2+ceil -> mover
    this.thinkers = [];
    this.scrollers = []; this.scrollAcc = new Map();
    this.damage = new Map();
  }

  tagBusy(tag) { for (const s of this.L.sectorsByTag.get(tag) || []) if (this.movers.has(s * 2) || this.movers.has(s * 2 + 1)) return true; return false; }
  sectors(tag) { return this.L.sectorsByTag.get(tag) || []; }

  // ---- plane helpers -------------------------------------------------------
  planeZ(s, ceil) { const p = this.L.planes, o = s * 6 + (ceil ? 3 : 0); return p[o + 2] + (p[o] || p[o + 1] ? 0 : 0); } // flat planes: C is the height
  neighbours(s) { const L = this.L, out = new Set(); for (const l of L.secLines[s]) { const f = L.lineFront(l), b = L.lineBack(l); if (b < 0) continue; out.add(f === s ? b : f); } out.delete(s); return [...out]; }
  lowestFloor(s) { let z = this.planeZ(s, false); for (const n of this.neighbours(s)) z = Math.min(z, this.planeZ(n, false)); return z; }
  highestFloor(s) { let z = -Infinity; for (const n of this.neighbours(s)) z = Math.max(z, this.planeZ(n, false)); return z === -Infinity ? this.planeZ(s, false) : z; }
  nextLowerFloor(s) { const h = this.planeZ(s, false); let z = -Infinity; for (const n of this.neighbours(s)) { const f = this.planeZ(n, false); if (f < h && f > z) z = f; } return z === -Infinity ? h : z; }
  nextHigherFloor(s) { const h = this.planeZ(s, false); let z = Infinity; for (const n of this.neighbours(s)) { const f = this.planeZ(n, false); if (f > h && f < z) z = f; } return z === Infinity ? h : z; }
  lowestCeiling(s) { let z = Infinity; for (const n of this.neighbours(s)) z = Math.min(z, this.planeZ(n, true)); return z === Infinity ? this.planeZ(s, true) : z; }

  move(s, ceil, dest, speed) {
    const key = s * 2 + (ceil ? 1 : 0);
    if (this.movers.has(key)) return false;
    const cur = this.planeZ(s, ceil);
    if (dest === cur) return false;
    this.movers.set(key, { s, ceil, dest, speed: Math.abs(speed) || 1 });
    return true;
  }
  instant(s, ceil, dest) { const cur = this.planeZ(s, ceil); if (dest !== cur) this.L.movePlane(s, ceil, dest - cur); }

  tick() {
    for (const [key, m] of this.movers) {
      const cur = this.planeZ(m.s, m.ceil);
      let dz = m.dest - cur;
      if (Math.abs(dz) > m.speed) dz = Math.sign(dz) * m.speed;
      this.L.movePlane(m.s, m.ceil, dz);
      if (Math.abs(this.planeZ(m.s, m.ceil) - m.dest) < 1e-6) { this.movers.delete(key); this.W.audio?.sectorStop?.(m.s); }
    }
    for (let i = 0; i < this.thinkers.length; i++) if (this.thinkers[i]() === false) { this.thinkers.splice(i--, 1); }
    if (this.scrollers.length) {
      const r = this.W.renderer;
      for (const sc of this.scrollers) {
        const acc = this.scrollAcc.get(sc.slot) || [0, 0];
        acc[0] += sc.dx; acc[1] += sc.dy; this.scrollAcc.set(sc.slot, acc);
        r?.setScroll(sc.slot, acc[0], acc[1]);
        if (sc.carry) this.W.carry(sc.sector, sc.cdx, sc.cdy);
      }
    }
    // sector damage
    const p = this.W.player?.mo;
    if (p && this.damage.size && (this.W.tic & 31) === 0) {
      const d = this.damage.get(p.sector);
      if (d && p.z <= p.floorz + 0.5) this.W.damage(p, null, d.amount, d.type);
    }
  }

  lineIds(id) { return this.L.linesById?.get(id) || []; }

  // ---- P_ExecuteSpecial ----------------------------------------------------
  exec(sp, a, activator, line = -1, side = 0, vm = null) {
    const W = this.W, L = this.L;
    a = [a[0] | 0, a[1] | 0, a[2] | 0, a[3] | 0, a[4] | 0];
    const SPD = (v) => v / 8; // speed units: 1/8 map unit per tic
    const tagged = (tag) => (tag ? this.sectors(tag) : line >= 0 ? [L.lineBack(line)].filter((s) => s >= 0) : []);
    let ok = 0;
    switch (sp) {
      case 0: return 0;
      case 10: for (const s of tagged(a[0])) ok |= this.move(s, true, this.planeZ(s, false), SPD(a[1])); return ok; // Door_Close
      case 11: for (const s of tagged(a[0])) ok |= this.move(s, true, this.lowestCeiling(s) - 4, SPD(a[1])); return ok; // Door_Open
      case 12: case 13: { // Door_Raise / Door_LockedRaise
        const delay = sp === 12 ? a[2] : a[2];
        if (sp === 13 && a[3] && !W.hasKey(activator, a[3])) return 0;
        for (const s of tagged(a[0])) {
          if (!this.move(s, true, this.lowestCeiling(s) - 4, SPD(a[1]))) continue; ok = 1;
          let wait = -1;
          this.thinkers.push(() => {
            if (this.movers.has(s * 2 + 1)) return true;
            if (wait < 0) wait = delay || 150;
            if (--wait > 0) return true;
            this.move(s, true, this.planeZ(s, false), SPD(a[1])); return false;
          });
        }
        return ok;
      }
      case 15: W.autosave?.(); return 1; // Autosave
      case 19: for (const t of W.tidOrActivator(a[0], activator)) { t.vx = t.vy = t.vz = 0; } return 1; // Thing_Stop
      case 20: for (const s of tagged(a[0])) ok |= this.move(s, false, this.planeZ(s, false) - a[2], SPD(a[1])); return ok; // Floor_LowerByValue
      case 21: for (const s of tagged(a[0])) ok |= this.move(s, false, this.lowestFloor(s), SPD(a[1])); return ok; // Floor_LowerToLowest
      case 22: for (const s of tagged(a[0])) ok |= this.move(s, false, this.nextLowerFloor(s), SPD(a[1])); return ok; // Floor_LowerToNearest
      case 23: for (const s of tagged(a[0])) ok |= this.move(s, false, this.planeZ(s, false) + a[2], SPD(a[1])); return ok; // Floor_RaiseByValue
      case 24: for (const s of tagged(a[0])) ok |= this.move(s, false, this.highestFloor(s), SPD(a[1])); return ok; // Floor_RaiseToHighest
      case 25: for (const s of tagged(a[0])) ok |= this.move(s, false, this.nextHigherFloor(s), SPD(a[1])); return ok; // Floor_RaiseToNearest
      case 40: for (const s of tagged(a[0])) ok |= this.move(s, true, this.planeZ(s, true) - a[2], SPD(a[1])); return ok; // Ceiling_LowerByValue
      case 41: for (const s of tagged(a[0])) ok |= this.move(s, true, this.planeZ(s, true) + a[2], SPD(a[1])); return ok; // Ceiling_RaiseByValue
      case 54: for (const s of tagged(a[0])) { L.secFlags && (L.secFlags[s] = (L.secFlags[s] | a[1]) & ~a[2]); } return 1; // Sector_ChangeFlags
      case 55: W.setLineBlocking(a[0], a[1], a[2]); return 1; // Line_SetBlocking(id, set, clear)
      case 66: for (const s of tagged(a[0])) this.instant(s, false, this.planeZ(s, false) - a[2] * 8); return 1; // Floor_LowerInstant (height*8)
      case 67: for (const s of tagged(a[0])) this.instant(s, false, this.planeZ(s, false) + a[2] * 8); return 1; // Floor_RaiseInstant
      case 70: case 71: return W.teleport(activator, a[0], a[2], sp === 71 ? false : true, !!a[1] , !!a[3]) ? 1 : 0; // Teleport / Teleport_NoFog
      case 76: { // TeleportOther(tid, desttid, fog)
        let n = 0; for (const t of W.byTid(a[0])) n += W.teleport(t, a[1], 0, !!a[2], false, false) ? 1 : 0; return n;
      }
      case 80: { // ACS_Execute(script, map, a1, a2, a3)
        if (!W.acs) return 0;
        if (a[1] && a[1] !== W.levelNum) { W.deferScript?.(a); return 1; }
        return W.acs.start(a[0], activator, line, side, [a[2], a[3], a[4]]) ? 1 : 0;
      }
      case 81: W.acs?.suspend(a[0]); return 1;
      case 82: W.acs?.terminate(a[0]); return 1;
      case 83: if (!W.acs) return 0; { const sc = W.acs.findScript(a[0]); if (!sc) return 0; if (a[3] && !W.hasKey(activator, a[3])) return 0; return W.acs.start(sc, activator, line, side, [a[2], 0, 0]) ? 1 : 0; }
      case 84: return W.acs?.start(a[0], activator, line, side, [a[2], a[3], a[4]], true) ? 1 : 0; // ACS_ExecuteWithResult-ish
      case 112: for (const s of this.sectors(a[0])) L.light[s] = a[1]; L.sectorsDirty = true; return 1; // Light_ChangeToValue
      case 113: { // Light_Fade(tag, value, tics)
        for (const s of this.sectors(a[0])) {
          const from = L.light[s], to = a[1], tics = Math.max(1, a[2]); let t = 0;
          this.lightThinker(s, () => { t++; L.light[s] = Math.round(from + (to - from) * Math.min(1, t / tics)); L.sectorsDirty = true; return t < tics; });
        }
        return 1;
      }
      case 117: for (const s of this.sectors(a[0])) this.lightThinker(s, null); return 1; // Light_Stop
      case 119: for (const t of W.tidOrActivator(a[0], activator)) W.damage(t, null, a[1] || 10000, 'None'); return 1; // Thing_Damage
      case 127: for (const t of W.tidOrActivator(a[0], activator)) { t.special = a[1]; t.args = [a[2], a[3], a[4], 0, 0]; } return 1; // Thing_SetSpecial
      case 130: for (const t of W.byTid(a[0])) W.activate(t, activator); return 1;
      case 131: for (const t of W.byTid(a[0])) W.deactivate(t, activator); return 1;
      case 132: for (const t of W.tidOrActivator(a[0], activator)) if (!t.player) t.destroy(); return 1; // Thing_Remove
      case 133: for (const t of W.byTid(a[0])) W.damage(t, null, 1000000, 'None', true); return 1; // Thing_Destroy
      case 135: case 137: { const n = W.thingSpawn(a[0], a[1], a[2], a[3]); if (n && sp === 135) for (const t of W.byTid(a[0])) W.spawn('TeleportFog', t.x, t.y, t.z, 0); return n ? 1 : 0; } // Thing_Spawn, Thing_SpawnNoFog
      case 140: return 1; // Sector_ChangeSound (sound sequences)
      case 156: case 182: case 160: case 1: case 8: return 0;
      case 157: if (a[0] === 0) { L.levelFogDensity = a[1]; L.sectorsDirty = true; } else if (a[0] === 1) L.outsideFogDensity = a[1]; return 1; // SetGlobalFogParameter
      case 177: return W.thingHate(a[0], a[1], a[2], activator); // Thing_Hate
      case 212: for (const s of this.sectors(a[0])) L.lightColor[s] = (a[1] << 16) | (a[2] << 8) | a[3]; L.sectorsDirty = true; return 1; // Sector_SetColor (desat a4 ignored)
      case 213: for (const s of this.sectors(a[0])) L.fade[s] = (a[1] << 16) | (a[2] << 8) | a[3]; L.sectorsDirty = true; return 1; // Sector_SetFade
      case 214: this.setSectorDamage(a[0], a[1], a[2] ? 'Slime' : 'None', 0, 0); return 1; // Sector_SetDamage
      case 215: return 0; // Teleport_Line
      case 221: { // Scroll_Texture_Both(lineid, left, right, down, up)
        const dx = (a[1] - a[2]) / 64, dy = (a[4] - a[3]) / 64;
        for (const l of this.lineIds(a[0])) { const sd = L.m.lineI[l * 12 + 2]; if (sd >= 0) this.setScroller(sd, dx, dy); }
        return 1;
      }
      case 223: { // Scroll_Floor(tag, x, y, type)
        const dx = a[1] / 32, dy = a[2] / 32;
        for (const s of this.sectors(a[0])) {
          if (a[3] === 0 || a[3] === 2) this.setScroller(L.m.sides + s * 2, -dx, dy);
          if (a[3] === 1 || a[3] === 2) this.scrollers.push({ slot: -1, dx: 0, dy: 0, carry: true, sector: s, cdx: dx * 0.09375, cdy: dy * 0.09375 });
        }
        return 1;
      }
      case 100: case 101: { // Scroll_Texture_Left/Right(speed)
        if (line < 0) return 0; const sd = L.m.lineI[line * 12 + 2]; this.setScroller(sd, (sp === 100 ? 1 : -1) * a[0] / 64, 0); return 1;
      }
      case 238: for (const s of tagged(a[0])) ok |= this.move(s, false, this.lowestCeiling(s), SPD(a[1])); return ok; // Floor_RaiseToLowestCeiling
      case 243: W.exitLevel(false, a[0]); return 1;
      case 244: W.exitLevel(true, a[0]); return 1;
      case 247: for (const s of tagged(a[0])) { const z = this.nextLowerFloor(s), d = this.planeZ(s, false) - z; ok |= this.move(s, false, z, SPD(a[1])); this.move(s, true, this.planeZ(s, true) - d, SPD(a[1])); } return ok; // Elevator_LowerToNearest
      case 248: { const t = activator; if (!t) return 0; const max = a[1] || W.db.num(t.info, 'health', 100); if (t.health < max) { t.health = Math.min(max, t.health + a[0]); return 1; } return 0; } // HealThing
      default:
        if (!this.warned) this.warned = new Set();
        if (!this.warned.has(sp)) { this.warned.add(sp); console.warn('special not implemented', sp, a); }
        return 0;
    }
  }

  lightThinker(s, fn) {
    if (!this.lights) this.lights = new Map();
    const old = this.lights.get(s); if (old) old.dead = true;
    if (!fn) { this.lights.delete(s); return; }
    const t = { dead: false }; this.lights.set(s, t);
    this.thinkers.push(() => (t.dead ? false : fn()));
  }

  setScroller(slot, dx, dy) {
    const ex = this.scrollers.find((s) => s.slot === slot);
    if (ex) { ex.dx = dx; ex.dy = dy; if (!dx && !dy) this.scrollers.splice(this.scrollers.indexOf(ex), 1); return; }
    if (dx || dy) this.scrollers.push({ slot, dx, dy });
  }

  setSectorDamage(tag, amount, type, interval, leak) {
    for (const s of this.sectors(tag)) { if (amount) this.damage.set(s, { amount, type }); else this.damage.delete(s); }
  }
}

// P_TestActivateLine (simplified for UDMF activation flags)
const TELEPORTS = new Set([70, 71, 215]);
export function lineActivation(flags, how, actor, special = 0) {
  const isPlayer = !!actor?.player, f = actor?.flags || {};
  switch (how) {
    case 'use': return isPlayer ? !!(flags & LF.playeruse) : !!(flags & LF.monsteruse) && !!f.canusewalls && !(flags & LF.secret);
    case 'cross':
      if (isPlayer) return !!(flags & LF.playercross);
      if (f.activatemcross) return !!(flags & LF.monstercross);
      if (f.activatepcross) return !!(flags & LF.missilecross);
      return TELEPORTS.has(special) && !!(flags & LF.monstercross); // BOOM compatibility hack
    case 'impact': return !!(flags & LF.impact);
    case 'push': return isPlayer ? !!(flags & LF.playerpush) : !!(flags & LF.monsterpush) && !!f.canpushwalls;
  }
  return false;
}
export { FIX };
