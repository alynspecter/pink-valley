// Movement and collision, following GZDoom's P_TryMove / P_XYMovement /
// P_ZMovement closely enough to feel the same (friction 0.90625, 24 unit
// steps, gravity 1/tic^2, wall sliding, 3D floors, solid things).
import { LF } from './mapdata.js';

export const FRICTION = 0.90625, STOPSPEED = 1 / 16, MAXSTEP = 24, GRAVITY = 1;
const BM = 128;

export class Physics {
  constructor(level, world) {
    this.L = level; this.W = world; this.m = level.m;
    this.validcount = 1; this.lineStamp = new Int32Array(this.m.lines);
    this.buildBlockmap();
  }

  buildBlockmap() {
    const m = this.m, g = this.L.grid;
    this.bx = g.minx - BM; this.by = g.miny - BM;
    this.bw = Math.ceil((g.w * g.C + 2 * BM) / BM) + 1; this.bh = Math.ceil((g.h * g.C + 2 * BM) / BM) + 1;
    const cells = Array.from({ length: this.bw * this.bh }, () => []);
    for (let l = 0; l < m.lines; l++) {
      const v1 = m.lineI[l * 12], v2 = m.lineI[l * 12 + 1];
      const x1 = m.verts[v1 * 2], y1 = m.verts[v1 * 2 + 1], x2 = m.verts[v2 * 2], y2 = m.verts[v2 * 2 + 1];
      const cx0 = Math.floor((Math.min(x1, x2) - this.bx) / BM), cx1 = Math.floor((Math.max(x1, x2) - this.bx) / BM);
      const cy0 = Math.floor((Math.min(y1, y2) - this.by) / BM), cy1 = Math.floor((Math.max(y1, y2) - this.by) / BM);
      for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
        // only cells the segment actually crosses (box test is enough at 128)
        cells[cy * this.bw + cx].push(l);
      }
    }
    this.cells = cells.map((c) => Int32Array.from(c));
    this.thingCells = Array.from({ length: this.bw * this.bh }, () => []);
  }

  // ---- thing blockmap (rebuilt lazily for solid things) ----
  linkThing(a) {
    const c = this.cellOf(a.x, a.y); if (c === a._cell) return;
    if (a._cell >= 0 && a._cell !== undefined) { const L = this.thingCells[a._cell]; const i = L.indexOf(a); if (i >= 0) L.splice(i, 1); }
    a._cell = c; if (c >= 0) this.thingCells[c].push(a);
  }
  unlinkThing(a) { if (a._cell >= 0) { const L = this.thingCells[a._cell]; const i = L.indexOf(a); if (i >= 0) L.splice(i, 1); } a._cell = -1; }
  cellOf(x, y) { const cx = Math.floor((x - this.bx) / BM), cy = Math.floor((y - this.by) / BM); return cx < 0 || cy < 0 || cx >= this.bw || cy >= this.bh ? -1 : cy * this.bw + cx; }

  lineXY(l) { const m = this.m, v1 = m.lineI[l * 12], v2 = m.lineI[l * 12 + 1]; return [m.verts[v1 * 2], m.verts[v1 * 2 + 1], m.verts[v2 * 2], m.verts[v2 * 2 + 1]]; }

  // Floor/ceiling at a point for an actor occupying [z, z+h] (3D floors aware).
  planesAt(sec, x, y, z, h, out) {
    const L = this.L;
    let fz = L.floorZ(sec, x, y), cz = L.ceilZ(sec, x, y);
    const ffs = L.secFF[sec];
    if (ffs.length) {
      const mid = z + h / 2;
      for (const ff of ffs) {
        if (!ff.solid) continue;
        const top = L.ceilZ(ff.control, x, y), bot = L.floorZ(ff.control, x, y);
        if (mid >= (top + bot) / 2) { if (top > fz) fz = top; } else if (bot < cz) cz = bot;
      }
    }
    out.f = fz; out.c = cz; return out;
  }

  // P_CheckPosition: can actor stand at (x,y)? Fills this.tm*.
  checkPosition(a, x, y) {
    const L = this.L, m = this.m, r = a.radius;
    const sec = L.sectorAt(x, y);
    if (sec < 0) { this.blockLine = -1; return false; }
    const p = this.planesAt(sec, x, y, a.z, a.height, this._p || (this._p = {}));
    let floorz = p.f, ceilz = p.c, dropoff = p.f;
    this.blockLine = -1; this.blockThing = null; this.crossed = [];
    const x0 = x - r, x1 = x + r, y0 = y - r, y1 = y + r;
    const stamp = ++this.validcount;
    const cx0 = Math.floor((x0 - this.bx) / BM), cx1 = Math.floor((x1 - this.bx) / BM), cy0 = Math.floor((y0 - this.by) / BM), cy1 = Math.floor((y1 - this.by) / BM);
    const isPlayer = !!a.player, isMonster = !!a.flags.ismonster, isMissile = !!a.flags.missile;
    const pp = this._q || (this._q = {});
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
      if (cx < 0 || cy < 0 || cx >= this.bw || cy >= this.bh) continue;
      for (const l of this.cells[cy * this.bw + cx]) {
        if (this.lineStamp[l] === stamp) continue; this.lineStamp[l] = stamp;
        const [lx1, ly1, lx2, ly2] = this.lineXY(l);
        if (Math.max(lx1, lx2) <= x0 || Math.min(lx1, lx2) >= x1 || Math.max(ly1, ly2) <= y0 || Math.min(ly1, ly2) >= y1) continue;
        if (!boxOnLine(x0, y0, x1, y1, lx1, ly1, lx2, ly2)) continue;
        const flags = m.lineI[l * 12 + 4];
        const back = L.lineBack(l);
        if (back < 0) { this.blockLine = l; return false; }
        if (!a.flags.noclip) {
          if (flags & LF.blockeverything) { this.blockLine = l; return false; }
          if (isPlayer && (flags & (LF.blocking | LF.blockplayers))) { this.blockLine = l; return false; }
          if (!isPlayer && !isMissile && (flags & LF.blocking)) { this.blockLine = l; return false; }
          if (isMonster && (flags & LF.blockmonsters)) { this.blockLine = l; return false; }
          if (isMissile && (flags & LF.blockprojectiles)) { this.blockLine = l; return false; }
        }
        // opening at the closest point of the line to the actor
        const front = L.lineFront(l);
        const [qx, qy] = closestOnSeg(x, y, lx1, ly1, lx2, ly2);
        this.planesAt(front, qx, qy, a.z, a.height, pp); const f1 = pp.f, c1 = pp.c;
        this.planesAt(back, qx, qy, a.z, a.height, pp); const f2 = pp.f, c2 = pp.c;
        const top = Math.min(c1, c2), bot = Math.max(f1, f2), low = Math.min(f1, f2);
        if (top < ceilz) ceilz = top;
        if (bot > floorz) floorz = bot;
        if (low < dropoff) dropoff = low;
        if (m.lineI[l * 12 + 5]) this.crossed.push(l);
      }
    }
    this.tmfloorz = floorz; this.tmceilingz = ceilz; this.tmdropoff = dropoff; this.tmsector = sec;
    // things
    if (a.flags.solid || isPlayer || isMissile) {
      for (let cy = cy0 - 1; cy <= cy1 + 1; cy++) for (let cx = cx0 - 1; cx <= cx1 + 1; cx++) {
        if (cx < 0 || cy < 0 || cx >= this.bw || cy >= this.bh) continue;
        for (const t of this.thingCells[cy * this.bw + cx]) {
          if (t === a || !t.alive || !t.flags.solid || t === a.target && isMissile) continue;
          const bl = t.radius + r;
          if (Math.abs(t.x - x) >= bl || Math.abs(t.y - y) >= bl) continue;
          // z overlap (GZDoom: things can be stepped onto / passed over)
          if (a.z >= t.z + t.height) { if (t.z + t.height > floorz) floorz = t.z + t.height; continue; }
          if (a.z + a.height <= t.z) { if (t.z < ceilz) ceilz = t.z; continue; }
          if (t.z + t.height - a.z <= MAXSTEP && !isMissile && t.z + t.height > floorz) { floorz = t.z + t.height; continue; }
          this.blockThing = t; return false;
        }
      }
      this.tmfloorz = floorz; this.tmceilingz = ceilz;
    }
    return true;
  }

  // place a freshly spawned actor: floor/ceiling and thing blockmap
  settle(a) {
    if (this.checkPosition(a, a.x, a.y) || true) { a.floorz = this.tmfloorz ?? a.z; a.ceilingz = this.tmceilingz ?? a.z + a.height; a.sector = this.tmsector ?? a.sector; }
    if (a.flags.solid) this.linkThing(a);
  }

  // P_TryMove
  tryMove(a, x, y) {
    if (!this.checkPosition(a, x, y)) return false;
    if (!a.flags.noclip) {
      if (this.tmceilingz - this.tmfloorz < a.height) return false;
      if (this.tmceilingz - a.z < a.height && !a.flags.nogravity) return false;
      if (this.tmfloorz - a.z > (a.maxStep ?? MAXSTEP)) return false;
      if (a.flags.ismonster && !a.flags.dropoff && !a.flags.float && this.tmfloorz - this.tmdropoff > (a.maxDropoff ?? 24)) return false;
    }
    const ox = a.x, oy = a.y;
    a.x = x; a.y = y; a.floorz = this.tmfloorz; a.ceilingz = this.tmceilingz; a.sector = this.tmsector;
    if (a.flags.solid) this.linkThing(a);
    // crossing specials
    if (a.player || a.flags.ismonster || a.flags.missile) for (const l of this.crossed) {
      const [x1, y1, x2, y2] = this.lineXY(l);
      const s0 = side(ox, oy, x1, y1, x2, y2), s1 = side(x, y, x1, y1, x2, y2);
      if (s0 !== s1) this.W.crossLine?.(a, l, s0);
    }
    return true;
  }

  // XY movement with wall sliding (P_XYMovement + P_SlideMove, simplified)
  xyMovement(a) {
    let vx = a.vx, vy = a.vy;
    const maxmove = 30;
    const speed = Math.hypot(vx, vy);
    if (speed > maxmove) { vx *= maxmove / speed; vy *= maxmove / speed; }
    let steps = Math.max(1, Math.ceil(Math.max(Math.abs(vx), Math.abs(vy)) / (a.radius > 8 ? a.radius / 2 : 4)));
    const sx = vx / steps, sy = vy / steps;
    for (let i = 0; i < steps; i++) {
      if (this.tryMove(a, a.x + sx, a.y + sy)) continue;
      if (a.flags.missile) { this.W.explodeMissile?.(a, this.blockLine, this.blockThing); return; }
      if (this.blockThing && a.flags.ismonster) { a.vx = a.vy = 0; break; }
      // slide along the blocking line
      const l = this.blockLine;
      if (l >= 0) {
        const [x1, y1, x2, y2] = this.lineXY(l); const lx = x2 - x1, ly = y2 - y1, ll = Math.hypot(lx, ly) || 1;
        const ux = lx / ll, uy = ly / ll; const rem = (steps - i);
        const dot = (sx * ux + sy * uy);
        const mx = ux * dot * rem, my = uy * dot * rem;
        if (this.tryMove(a, a.x + mx, a.y + my)) { a.vx = ux * (a.vx * ux + a.vy * uy); a.vy = uy * (a.vx * ux + a.vy * uy); break; }
      }
      // stairstep fallback
      if (this.tryMove(a, a.x + sx * (steps - i), a.y)) { a.vy = 0; break; }
      if (this.tryMove(a, a.x, a.y + sy * (steps - i))) { a.vx = 0; break; }
      a.vx = a.vy = 0; break;
    }
    // friction
    if (a.flags.nofriction) return;
    if (a.z > a.floorz && !a.flags.nogravity && !a.flags.float) return; // airborne: no friction
    if (a.flags.missile || a.flags.skullfly) return;
    if (Math.abs(a.vx) < STOPSPEED && Math.abs(a.vy) < STOPSPEED && !(a.player && a.player.moving)) { a.vx = a.vy = 0; return; }
    a.vx *= FRICTION; a.vy *= FRICTION;
  }

  zMovement(a) {
    // refresh floor/ceiling under the actor
    if (!a.flags.noclip) { this.checkPosition(a, a.x, a.y); a.floorz = this.tmfloorz; a.ceilingz = this.tmceilingz; a.sector = this.tmsector; }
    a.z += a.vz;
    if (a.z <= a.floorz) {
      if (a.vz < 0) { if (a.player && a.vz < -8) a.player.landed = a.vz; if (a.flags.missile) { this.W.explodeMissile?.(a, -1, null); return; } a.vz = 0; }
      a.z = a.floorz;
    } else if (!a.flags.nogravity) {
      const g = (this.L.gravity ?? 1) * (a.gravity ?? 1) * GRAVITY;
      a.vz -= a.vz === 0 && a.z - a.floorz < 0.01 ? 0 : g;
      if (a.vz === 0) a.vz = -g;
    }
    if (a.z + a.height > a.ceilingz) {
      if (a.vz > 0) { a.vz = 0; if (a.flags.missile) { this.W.explodeMissile?.(a, -1, null); return; } }
      a.z = Math.max(a.floorz, a.ceilingz - a.height);
    }
  }

  // Trace from (x,y) along (dx,dy) for `range`; returns first line with a special or blocking.
  useTrace(a, range) {
    const ang = a.angle, dx = Math.cos(ang), dy = Math.sin(ang);
    const x2 = a.x + dx * range, y2 = a.y + dy * range;
    const hits = [];
    const stamp = ++this.validcount;
    const cx0 = Math.floor((Math.min(a.x, x2) - this.bx) / BM), cx1 = Math.floor((Math.max(a.x, x2) - this.bx) / BM);
    const cy0 = Math.floor((Math.min(a.y, y2) - this.by) / BM), cy1 = Math.floor((Math.max(a.y, y2) - this.by) / BM);
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
      if (cx < 0 || cy < 0 || cx >= this.bw || cy >= this.bh) continue;
      for (const l of this.cells[cy * this.bw + cx]) {
        if (this.lineStamp[l] === stamp) continue; this.lineStamp[l] = stamp;
        const [lx1, ly1, lx2, ly2] = this.lineXY(l);
        const t = segIntersect(a.x, a.y, x2, y2, lx1, ly1, lx2, ly2);
        if (t !== null) hits.push([t, l]);
      }
    }
    hits.sort((p, q) => p[0] - q[0]);
    const eye = a.z + (a.player?.viewHeight ?? a.height / 2);
    for (const [t, l] of hits) {
      const sp = this.m.lineI[l * 12 + 5];
      const sideHit = side(a.x, a.y, ...this.lineXY(l));
      if (sp) return { line: l, side: sideHit };
      const back = this.L.lineBack(l);
      if (back < 0) return null;
      if (this.m.lineI[l * 12 + 4] & LF.blockuse) return null;
      // opening check: blocked if eye level is outside the opening
      const px = a.x + (x2 - a.x) * t, py = a.y + (y2 - a.y) * t;
      const f = Math.max(this.L.floorZ(this.L.lineFront(l), px, py), this.L.floorZ(back, px, py));
      const c = Math.min(this.L.ceilZ(this.L.lineFront(l), px, py), this.L.ceilZ(back, px, py));
      if (c - f <= 0) return null;
    }
    return null;
  }
}

Physics.prototype.traceLines = function (x1, y1, x2, y2) {
  const hits = []; const stamp = ++this.validcount;
  const cx0 = Math.floor((Math.min(x1, x2) - this.bx) / BM), cx1 = Math.floor((Math.max(x1, x2) - this.bx) / BM);
  const cy0 = Math.floor((Math.min(y1, y2) - this.by) / BM), cy1 = Math.floor((Math.max(y1, y2) - this.by) / BM);
  // walk only the cells the segment passes through (DDA over the cell box rows)
  for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
    if (cx < 0 || cy < 0 || cx >= this.bw || cy >= this.bh) continue;
    if (cx1 - cx0 > 1 && cy1 - cy0 > 1) { // skip cells far from the segment
      const mx = this.bx + (cx + 0.5) * BM, my = this.by + (cy + 0.5) * BM;
      const dx = x2 - x1, dy = y2 - y1, l = Math.hypot(dx, dy) || 1;
      if (Math.abs((mx - x1) * dy - (my - y1) * dx) / l > BM * 0.75) continue;
    }
    for (const l of this.cells[cy * this.bw + cx]) {
      if (this.lineStamp[l] === stamp) continue; this.lineStamp[l] = stamp;
      const [lx1, ly1, lx2, ly2] = this.lineXY(l);
      const t = segIntersect(x1, y1, x2, y2, lx1, ly1, lx2, ly2);
      if (t !== null) hits.push([t, l]);
    }
  }
  return hits.sort((p, q) => p[0] - q[0]);
};

// P_CheckSight: eye of a to the body of b, through line openings.
Physics.prototype.checkSight = function (a, b) {
  const L = this.L, m = this.m;
  const z0 = a.z + a.height * 0.75, x1 = a.x, y1 = a.y, x2 = b.x, y2 = b.y;
  let top = b.z + b.height - z0, bot = b.z - z0; // slopes * dist
  const D = Math.hypot(x2 - x1, y2 - y1) || 1;
  let topS = top / D, botS = bot / D;
  for (const [t, l] of this.traceLines(x1, y1, x2, y2)) {
    const back = L.lineBack(l);
    if (back < 0 || (m.lineI[l * 12 + 4] & LF.blocksight)) return false;
    const px = x1 + (x2 - x1) * t, py = y1 + (y2 - y1) * t, front = L.lineFront(l);
    const fz = Math.max(L.floorZ(front, px, py), L.floorZ(back, px, py));
    const cz = Math.min(L.ceilZ(front, px, py), L.ceilZ(back, px, py));
    if (cz <= fz) return false;
    const d = t * D || 1e-3;
    const fs = (fz - z0) / d, cs = (cz - z0) / d;
    if (fs > botS) botS = fs; if (cs < topS) topS = cs;
    if (topS <= botS) return false;
  }
  return true;
};

// Hitscan: first wall or shootable thing along the ray. Returns {x,y,z,thing?}.
Physics.prototype.lineAttack = function (a, ang, range, z0, pitch) {
  const L = this.L, m = this.m;
  const dx = Math.cos(ang), dy = Math.sin(ang), slope = -Math.tan(pitch || 0);
  const x2 = a.x + dx * range, y2 = a.y + dy * range;
  let best = { t: 1, x: x2, y: y2, z: z0 + slope * range };
  for (const [t, l] of this.traceLines(a.x, a.y, x2, y2)) {
    const d = t * range, px = a.x + dx * d, py = a.y + dy * d, pz = z0 + slope * d;
    const back = L.lineBack(l), front = L.lineFront(l);
    let stop = back < 0 || !!(m.lineI[l * 12 + 4] & LF.blockhitscan);
    if (!stop) {
      const fz = Math.max(L.floorZ(front, px, py), L.floorZ(back, px, py)), cz = Math.min(L.ceilZ(front, px, py), L.ceilZ(back, px, py));
      stop = pz < fz || pz > cz;
    }
    if (stop) { best = { t, x: px - dx * 4, y: py - dy * 4, z: pz }; break; }
  }
  // things (ray vs circle) closer than the wall
  for (const t of this.W.actors) {
    if (!t.alive || t === a || !t.flags.shootable) continue;
    const ox = t.x - a.x, oy = t.y - a.y, along = ox * dx + oy * dy;
    if (along <= 0 || along / range >= best.t) continue;
    const perp = Math.abs(ox * dy - oy * dx); if (perp > t.radius) continue;
    const d = along - Math.sqrt(Math.max(0, t.radius * t.radius - perp * perp)), hz = z0 + slope * d;
    if (hz < t.z || hz > t.z + t.height) continue;
    best = { t: d / range, x: a.x + dx * d, y: a.y + dy * d, z: hz, thing: t };
  }
  return best;
};

function side(x, y, x1, y1, x2, y2) { return (x - x1) * (y2 - y1) - (y - y1) * (x2 - x1) > 0 ? 0 : 1; }
function boxOnLine(x0, y0, x1, y1, lx1, ly1, lx2, ly2) {
  const dx = lx2 - lx1, dy = ly2 - ly1;
  const s = (x, y) => (x - lx1) * dy - (y - ly1) * dx;
  const a = s(x0, y0), b = s(x1, y0), c = s(x0, y1), d = s(x1, y1);
  return !((a > 0 && b > 0 && c > 0 && d > 0) || (a < 0 && b < 0 && c < 0 && d < 0));
}
function closestOnSeg(x, y, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
  let t = l2 ? ((x - x1) * dx + (y - y1) * dy) / l2 : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
  return [x1 + dx * t, y1 + dy * t];
}
function segIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const rx = bx - ax, ry = by - ay, sx = dx - cx, sy = dy - cy;
  const den = rx * sy - ry * sx; if (Math.abs(den) < 1e-9) return null;
  const t = ((cx - ax) * sy - (cy - ay) * sx) / den, u = ((cx - ax) * ry - (cy - ay) * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : null;
}
