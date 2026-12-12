// Actors: spawning from map things, the 35 Hz state machine, and sprite
// quad emission. Action functions live in actions.js.
import { TF } from './mapdata.js';

export const TICRATE = 35;
const DEG = Math.PI / 180;

export class Actor {
  constructor(world, info, x, y, z) {
    this.world = world; this.info = info; this.cls = info.name;
    this.x = x; this.y = y; this.z = z; this.vx = 0; this.vy = 0; this.vz = 0;
    this.angle = 0; this.pitch = 0;
    const N = (k, d) => world.db.num(info, k, d);
    this.radius = N('radius', 20); this.height = N('height', 16);
    const sc = info.props.scale ? parseFloat(info.props.scale[0]) : 1;
    this.scaleX = info.props.xscale ? parseFloat(info.props.xscale[0]) : sc;
    this.scaleY = info.props.yscale ? parseFloat(info.props.yscale[0]) : sc;
    this.alpha = N('alpha', 1); this.health = N('health', 1000); this.speed = N('speed', 0);
    this.flags = { ...info.flags };
    const rs = (info.props.renderstyle?.[0] || 'normal').toLowerCase();
    this.renderStyle = rs;
    this.vars = {};
    for (const [k, t] of Object.entries(info.vars)) this.vars[k] = t === 'actor' ? null : 0;
    this.inv = new Map();
    this.state = -1; this.tics = 0; this.sprite = 'TNT1'; this.frame = 'A'; this.bright = false;
    this.sector = world.level.sectorAt(x, y);
    this.tid = 0; this.special = 0; this.args = [0, 0, 0, 0, 0];
    this.alive = true;
  }

  // GZDoom SetState: enter state, run its action, chain through 0-tic states.
  setState(id, noAction = false) {
    const db = this.world.db;
    if (this._depth > 8) return true; // action recursion guard
    this._depth = (this._depth || 0) + 1;
    try { return this._setState(id, noAction, db); } finally { this._depth--; }
  }
  _setState(id, noAction, db) {
    for (let guard = 0; guard < 1000; guard++) {
      if (id < 0) { this.destroy(); return false; }
      let st = db.states[id];
      while (st.flowOnly) { id = st.nextId; if (id < 0) { this.destroy(); return false; } st = db.states[id]; }
      this.state = id;
      if (st.sprite !== '####' && st.sprite !== '----') this.sprite = st.sprite;
      if (st.frame !== '#') this.frame = st.frame;
      this.bright = !!st.bright;
      this.tics = typeof st.tics === 'object' ? st.tics.random[0] + Math.floor(Math.random() * (st.tics.random[1] - st.tics.random[0] + 1)) : st.tics;
      if (!noAction && st.action) {
        const jumped = this.world.runAction(this, st);
        if (!this.alive) return false;
        if (jumped !== undefined && jumped !== null && jumped !== id) { id = jumped; continue; }
      }
      if (this.tics !== 0) return true;
      id = st.nextId;
    }
    return true;
  }

  tick() {
    if (this.tics === -1) return;
    if (--this.tics <= 0) this.setState(this.world.db.states[this.state].nextId);
  }

  destroy() { this.alive = false; }
}

export class World {
  constructor(db, level, sprites) {
    this.db = db; this.level = level; this.sprites = sprites;
    this.actors = []; this.tic = 0; this.skill = 3;
    this.actions = null; // set by actions.js
  }

  spawn(clsName, x, y, z, angle = 0) {
    const info = typeof clsName === 'string' ? this.db.get(this.db.replacement.get(clsName.toLowerCase()) || clsName) : clsName;
    if (!info) return null;
    const a = new Actor(this, info, x, y, z);
    a.angle = angle;
    a.reactionTime = this.db.num(info, 'reactiontime', 8); a.moveCount = 0; a.threshold = 0;
    a.mass = this.db.num(info, 'mass', 100);
    if (a.flags.countkill) a.countedKill = true;
    if (info.isA('randomspawner')) a.isRandomSpawner = true;
    if (info.isA('inventory') && !info.flags.nointeraction) a.pickup = true;
    if (this.loadClassSprites && !a.isRandomSpawner) this.loadClassSprites(info);
    this.actors.push(a);
    if (this.physics) this.physics.settle(a);
    const sp = info.label('spawn');
    a.setState(sp >= 0 ? sp : -1);
    return a;
  }

  spawnMapThings(map) {
    const skillBit = [TF.skill1, TF.skill2, TF.skill3, TF.skill4, TF.skill5][this.skill - 1];
    let n = 0, missing = new Map();
    for (let i = 0; i < map.things; i++) {
      const I = i * 9, type = map.thI[I], flags = map.thI[I + 2];
      if (type >= 1 && type <= 4 || type === 11) continue; // player / dm starts
      if (!(flags & skillBit)) continue;
      if ((flags & (TF.single | TF.coop | TF.dm)) && !(flags & TF.single)) continue;
      const info = this.db.forEdNum(type);
      if (!info) { missing.set(type, (missing.get(type) || 0) + 1); continue; }
      const F = i * 9, x = map.thF[F], y = map.thF[F + 1];
      const s = this.level.sectorAt(x, y);
      const fz = s >= 0 ? this.level.floorZ(s, x, y) : 0;
      let z = fz + map.thF[F + 2];
      if (info.flags.spawnceiling && s >= 0) z = this.level.ceilZ(s, x, y) - this.db.num(info, 'height', 16) - map.thF[F + 2];
      const a = this.spawn(info, x, y, z, map.thF[F + 3] * DEG);
      if (!a) continue;
      a.tid = map.thI[I + 1]; a.special = map.thI[I + 3]; a.args = Array.from(map.thI.subarray(I + 4, I + 9));
      if (map.thF[F + 4] !== 1) a.scaleX *= map.thF[F + 4];
      if (map.thF[F + 5] !== 1) a.scaleY *= map.thF[F + 5];
      if (flags & TF.ambush) a.flags.ambush = true;
      if (flags & TF.dormant) a.flags.dormant = true;
      if (flags & TF.invisible) a.flags.invisible = true;
      n++;
    }
    return { spawned: n, missing: [...missing] };
  }

  spritePrefixes() {
    // every sprite any spawned actor's class can show (whole state table of its classes)
    const set = new Set(); const seen = new Set();
    for (const a of this.actors) {
      for (let c = a.info; c && !seen.has(c.name); c = c.parent) {
        seen.add(c.name);
        const raw = this.db.raw[c.name];
        for (const f of raw.frames) if (f.sprite && f.sprite.length === 4) set.add(f.sprite);
      }
    }
    return [...set];
  }

  tickAll() {
    this.tic++;
    const list = this.actors;
    const P = this.physics;
    for (let i = 0; i < list.length; i++) {
      const a = list[i]; if (!a.alive) continue;
      if (a.isRandomSpawner) { this.runRandomSpawner(a); continue; }
      if (P && !a.player && (a.vx || a.vy || a.vz || (a.z > a.floorz && !a.flags.nogravity))) {
        if (a.vx || a.vy) P.xyMovement(a);
        if (a.alive && a.flags.missile && !a.vx && !a.vy && !a.vz) {} else if (a.alive) P.zMovement(a);
        if (!a.alive) continue;
      }
      if (a.flags.dormant && a.flags.ismonster) continue;
      a.tick();
    }
    if (this.tic % 35 === 0) this.actors = list.filter((a) => a.alive);
  }

  runAction(actor, st) { return this.actions ? this.actions.run(actor, st) : undefined; }

  // Fill the sprite vertex buffer. Returns quad count.
  emitSprites(cam, out, u32) {
    const sp = this.sprites, cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
    const rx = sy, ry = -cy; // camera right
    let q = 0; const max = sp.maxQuads;
    for (const a of this.actors) {
      if (!a.alive || a.player || a.modelDrawn || a.sprite === 'TNT1' || a.flags.invisible || a.renderStyle === 'none') continue;
      const dx = a.x - cam.x, dy = a.y - cam.y;
      if (dx * cy + dy * sy < -64) continue; // behind the camera
      const ang = Math.atan2(dy, dx);
      let rot = Math.floor(((ang - a.angle) / DEG + 180 + 22.5) / 45) & 7;
      const f = sp.frame(a.sprite, a.frame, rot);
      if (!f) continue;
      if (q >= max) break;
      const sx = a.scaleX, sY = a.scaleY;
      const left = -f.ox * sx, right = (f.w - f.ox) * sx;
      const top = a.z + f.oy * sY, bot = top - f.h * sY;
      const x0 = a.x + rx * left, y0 = a.y + ry * left, x1 = a.x + rx * right, y1 = a.y + ry * right;
      let u0 = f.u0, u1 = f.u1; if (f.mirror) { const t = u0; u0 = u1; u1 = t; }
      const sec = a.sector < 0 ? 0 : a.sector, flags = a.bright ? 1 : 0, alpha = a.alpha;
      const o = q * 32;
      const V = (k, x, y, z, u, v) => { const b = o + k * 8; out[b] = x; out[b + 1] = y; out[b + 2] = z; out[b + 3] = u; out[b + 4] = v; out[b + 5] = f.layer; u32[b + 6] = sec | (flags << 16); out[b + 7] = alpha; };
      V(0, x0, y0, top, u0, f.v0); V(1, x1, y1, top, u1, f.v0); V(2, x1, y1, bot, u1, f.v1); V(3, x0, y0, bot, u0, f.v1);
      q++;
    }
    return q;
  }
}
