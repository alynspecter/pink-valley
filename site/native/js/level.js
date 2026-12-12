// Level state (sector planes, lights) and the static level mesh.
//
// The whole level is built once into a single vertex buffer. Every wall part
// and every floor/ceiling owns a fixed slot in it, so when a door or lift moves
// only the slots of the lines around that sector are rewritten. Index lists are
// grouped by render pass and texture bucket, so drawing the level costs one
// draw call per (pass, bucket) no matter how many walls are visible.
import { LF, SDF, SECF } from './mapdata.js';

export const VSTRIDE = 32; // bytes per vertex
export const PASS = { OPAQUE: 0, MASKED: 1, SKY: 2, TRANS: 3 };
const VFLAG = { FULLBRIGHT: 1, ABSLIGHT: 2, FAKE_H: 4, FAKE_V: 8, FROM_ABOVE: 16, FROM_BELOW: 32 };
const WALL_HORIZ_LIGHT = -8, WALL_VERT_LIGHT = 8;

export class Level {
  constructor(map, textures) {
    this.m = map; this.tx = textures;
    const nsec = map.sectors;
    this.nsec = nsec;
    // live sector state
    this.planes = new Float64Array(nsec * 6); // floor A,B,C, ceil A,B,C   z = A*x + B*y + C
    this.texz = new Float64Array(nsec * 2);
    this.light = new Int32Array(nsec);
    this.lightColor = new Int32Array(nsec);
    this.fade = new Int32Array(nsec);
    this.fogDensity = new Int32Array(nsec);
    this.floorPic = new Int32Array(nsec); this.ceilPic = new Int32Array(nsec);
    this.tag = new Int32Array(nsec); this.secGravity = new Float32Array(nsec);
    for (let s = 0; s < nsec; s++) {
      this.secGravity[s] = map.secF[s * 21 + 16] || 1;
      for (let k = 0; k < 6; k++) this.planes[s * 6 + k] = map.secF[s * 21 + k];
      this.texz[s * 2] = map.secF[s * 21 + 19]; this.texz[s * 2 + 1] = map.secF[s * 21 + 20];
      const I = s * 14;
      this.light[s] = map.secI[I + 2]; this.lightColor[s] = map.secI[I + 3]; this.fade[s] = map.secI[I + 4]; this.fogDensity[s] = map.secI[I + 5];
      this.tag[s] = map.secI[I + 6];
      this.floorPic[s] = textures.id(map.textures[map.secI[I]], true);
      this.ceilPic[s] = textures.id(map.textures[map.secI[I + 1]], true);
    }
    this.levelFogDensity = 0;
    this.sideTex = new Int32Array(map.sides * 3);
    for (let i = 0; i < map.sides; i++) for (let k = 0; k < 3; k++) this.sideTex[i * 3 + k] = textures.id(map.textures[map.sideI[i * 9 + 1 + k]]);
    this.buildTopology();
    this.build3DFloors();
  }

  // ---- helpers ---------------------------------------------------------------
  vx(v) { const m = this.m; return v < m.vertices ? m.verts[v * 2] : m.flatVerts[(v - m.vertices) * 2]; }
  vy(v) { const m = this.m; return v < m.vertices ? m.verts[v * 2 + 1] : m.flatVerts[(v - m.vertices) * 2 + 1]; }
  floorZ(s, x, y) { const p = this.planes, o = s * 6; return p[o] * x + p[o + 1] * y + p[o + 2]; }
  ceilZ(s, x, y) { const p = this.planes, o = s * 6 + 3; return p[o] * x + p[o + 1] * y + p[o + 2]; }
  sideSector(sd) { return this.m.sideI[sd * 9]; }
  lineFront(l) { const sd = this.m.lineI[l * 12 + 2]; return sd >= 0 ? this.sideSector(sd) : -1; }
  lineBack(l) { const sd = this.m.lineI[l * 12 + 3]; return sd >= 0 ? this.sideSector(sd) : -1; }

  buildTopology() {
    const m = this.m;
    this.secLines = Array.from({ length: this.nsec }, () => []);
    for (let l = 0; l < m.lines; l++) {
      const f = this.lineFront(l), b = this.lineBack(l);
      if (f >= 0) this.secLines[f].push(l);
      if (b >= 0 && b !== f) this.secLines[b].push(l);
    }
    this.sectorsByTag = new Map();
    for (let s = 0; s < this.nsec; s++) { const t = this.tag[s]; if (!t) continue; if (!this.sectorsByTag.has(t)) this.sectorsByTag.set(t, []); this.sectorsByTag.get(t).push(s); }
    this.linesById = new Map();
    for (let l = 0; l < m.lines; l++) { const id = m.lineI[l * 12 + 11]; if (id <= 0) continue; if (!this.linesById.has(id)) this.linesById.set(id, []); this.linesById.get(id).push(l); }
    // point-in-sector grid over floor triangles
    let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9;
    for (let i = 0; i < m.vertices; i++) { const x = m.verts[i * 2], y = m.verts[i * 2 + 1]; if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; }
    const C = 256; this.grid = { minx, miny, C, w: Math.ceil((maxx - minx) / C) + 1, h: Math.ceil((maxy - miny) / C) + 1 };
    const cells = Array.from({ length: this.grid.w * this.grid.h }, () => []);
    for (let s = 0; s < this.nsec; s++) {
      for (let t = m.triStart[s]; t < m.triStart[s + 1]; t += 3) {
        const a = m.tris[t], b = m.tris[t + 1], c = m.tris[t + 2];
        const x0 = Math.min(this.vx(a), this.vx(b), this.vx(c)), x1 = Math.max(this.vx(a), this.vx(b), this.vx(c));
        const y0 = Math.min(this.vy(a), this.vy(b), this.vy(c)), y1 = Math.max(this.vy(a), this.vy(b), this.vy(c));
        for (let gy = Math.floor((y0 - miny) / C); gy <= Math.floor((y1 - miny) / C); gy++)
          for (let gx = Math.floor((x0 - minx) / C); gx <= Math.floor((x1 - minx) / C); gx++) cells[gy * this.grid.w + gx].push(t);
      }
    }
    this.gridCells = cells;
    this.triSector = new Int32Array(m.tris.length / 3);
    for (let s = 0; s < this.nsec; s++) for (let t = m.triStart[s]; t < m.triStart[s + 1]; t += 3) this.triSector[t / 3] = s;
  }

  sectorAt(x, y) {
    const g = this.grid, gx = Math.floor((x - g.minx) / g.C), gy = Math.floor((y - g.miny) / g.C);
    if (gx < 0 || gy < 0 || gx >= g.w || gy >= g.h) return -1;
    const m = this.m;
    for (const t of this.gridCells[gy * g.w + gx]) {
      const a = m.tris[t], b = m.tris[t + 1], c = m.tris[t + 2];
      const ax = this.vx(a), ay = this.vy(a), bx = this.vx(b), by = this.vy(b), cx = this.vx(c), cy = this.vy(c);
      const d1 = (x - bx) * (ay - by) - (ax - bx) * (y - by);
      const d2 = (x - cx) * (by - cy) - (bx - cx) * (y - cy);
      const d3 = (x - ax) * (cy - ay) - (cx - ax) * (y - ay);
      const neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0;
      if (!(neg && pos)) return this.triSector[t / 3];
    }
    return -1;
  }

  // ---- 3D floors (Sector_Set3DFloor) -----------------------------------------
  build3DFloors() {
    const m = this.m; this.ffloors = []; this.secFF = Array.from({ length: this.nsec }, () => []);
    for (let l = 0; l < m.lines; l++) {
      if (m.lineI[l * 12 + 5] !== 160) continue;
      const a = m.lineI.subarray(l * 12 + 6, l * 12 + 11);
      let tag = a[0]; const type = a[1], flags = a[2];
      if (m.format === 'hexen' && !(type & 8)) tag += 256 * a[4];
      const control = this.lineFront(l); if (control < 0) continue;
      const alpha = type === 0 ? 255 : (a[3] || 255);
      const solid = (type & 3) === 1;
      for (const t of this.sectorsByTag.get(tag) || []) {
        const ff = { control, target: t, line: l, type, flags, alpha, solid, swimmable: (type & 3) === 2, upperTex: !!(flags & 16), lowerTex: !!(flags & 32), additive: !!(flags & 64) };
        this.ffloors.push(ff); this.secFF[t].push(ff);
      }
    }
    this.controlFF = new Map();
    for (const ff of this.ffloors) { if (!this.controlFF.has(ff.control)) this.controlFF.set(ff.control, []); this.controlFF.get(ff.control).push(ff); }
  }

  // ---- mesh ----------------------------------------------------------------------
  // A surface = fixed vertex slot + how to (re)write it.
  buildMesh() {
    const m = this.m, tx = this.tx;
    const surfs = [];
    this.lineSurfs = Array.from({ length: m.lines }, () => []);
    this.secSurfs = Array.from({ length: this.nsec }, () => []);
    let nverts = 0;
    const add = (s, nv) => { s.base = nverts; s.nv = nv; s.wall = s.kind !== 'floor' && s.kind !== 'ceil' && s.kind !== 'ffplane'; nverts += nv; surfs.push(s); return s; };

    // walls
    for (let l = 0; l < m.lines; l++) {
      const L = l * 12, flags = m.lineI[L + 4];
      for (let side = 0; side < 2; side++) {
        const sd = m.lineI[L + 2 + side]; if (sd < 0) continue;
        const other = m.lineI[L + 3 - side];
        const T = this.sideTex.subarray(sd * 3, sd * 3 + 3); // top, mid, bottom
        if (other < 0) {
          if (side === 0 && T[1]) this.lineSurfs[l].push(add({ kind: 'mid1', line: l, side, sd, tex: T[1] }, 4));
          continue;
        }
        // a missing upper/lower texture against a sky ceiling/floor behind shows the sky (GZDoom SkyTop/SkyBottom)
        const fs = m.sideI[sd * 9], bs = m.sideI[other * 9];
        if (T[0]) this.lineSurfs[l].push(add({ kind: 'upper', line: l, side, sd, tex: T[0] }, 4));
        else if (this.tx.isSky(this.ceilPic[bs]) && !this.tx.isSky(this.ceilPic[fs])) this.lineSurfs[l].push(add({ kind: 'upper', line: l, side, sd, tex: this.ceilPic[bs], skyFill: true }, 4));
        if (T[2]) this.lineSurfs[l].push(add({ kind: 'lower', line: l, side, sd, tex: T[2] }, 4));
        else if (this.tx.isSky(this.floorPic[bs]) && !this.tx.isSky(this.floorPic[fs])) this.lineSurfs[l].push(add({ kind: 'lower', line: l, side, sd, tex: this.floorPic[bs], skyFill: true }, 4));
        if (T[1]) this.lineSurfs[l].push(add({ kind: 'mid2', line: l, side, sd, tex: T[1], alpha: m.lineAlpha[l], wrap: !!(flags & LF.wrapmidtex) || !!(m.sideI[sd * 9 + 8] & SDF.wrapmidtex) }, 4));
      }
    }
    // floors / ceilings (indexed per sector)
    this.secMesh = [];
    for (let s = 0; s < this.nsec; s++) {
      const map = new Map(), local = [], idx = [];
      for (let t = m.triStart[s]; t < m.triStart[s + 1]; t++) {
        const v = m.tris[t]; if (!map.has(v)) { map.set(v, local.length); local.push(v); } idx.push(map.get(v));
      }
      this.secMesh[s] = { local, idx };
      if (!local.length) continue;
      this.secSurfs[s].push(add({ kind: 'floor', sec: s, src: s, plane: 0 }, local.length));
      this.secSurfs[s].push(add({ kind: 'ceil', sec: s, src: s, plane: 1 }, local.length));
    }
    // 3D floors: planes over the target sector + sides along its boundary
    for (const ff of this.ffloors) {
      const t = ff.target, mesh = this.secMesh[t];
      ff.surfs = [];
      if (mesh.local.length) {
        ff.surfs.push(add({ kind: 'ffplane', sec: t, src: ff.control, plane: 1, ff }, mesh.local.length));
        ff.surfs.push(add({ kind: 'ffplane', sec: t, src: ff.control, plane: 0, ff }, mesh.local.length));
      }
      for (const l of this.secLines[t]) {
        const f = this.lineFront(l), b = this.lineBack(l);
        const nb = f === t ? b : f;
        if (nb >= 0 && this.secFF[nb].some((o) => o.control === ff.control)) continue;
        ff.surfs.push(add({ kind: 'ffside', line: l, side: f === t ? 0 : 1, ff }, 4));
      }
    }
    this.surfs = surfs;
    this.nverts = nverts;
    this.vbuf = new ArrayBuffer(nverts * VSTRIDE);
    this.f32 = new Float32Array(this.vbuf); this.u16 = new Uint16Array(this.vbuf); this.i16 = new Int16Array(this.vbuf); this.u32 = new Uint32Array(this.vbuf);
    for (const s of surfs) this.writeSurf(s);
    this.dirtyLo = Infinity; this.dirtyHi = -1;

    // index lists per pass/bucket
    const lists = new Map();
    const push = (pass, bucket, arr) => { const k = pass * 1000 + bucket; if (!lists.has(k)) lists.set(k, { pass, bucket, idx: [] }); const L = lists.get(k).idx; for (const i of arr) L.push(i); };
    for (const s of surfs) {
      const pass = this.surfPass(s), tex = this.surfTex(s);
      if (!tex) continue;
      const bucket = pass === PASS.SKY ? 0 : tx.get(tex).bucket;
      if (s.wall) push(pass, bucket, [s.base, s.base + 1, s.base + 2, s.base, s.base + 2, s.base + 3]);
      else {
        const mesh = this.secMesh[s.sec];
        push(pass, bucket, mesh.idx.map((i) => s.base + i));
      }
    }
    this.drawLists = [...lists.values()].sort((a, b) => a.pass - b.pass || a.bucket - b.bucket);
  }

  surfTex(s) {
    switch (s.kind) {
      case 'floor': return this.floorPic[s.src];
      case 'ceil': return this.ceilPic[s.src];
      case 'ffplane': return s.plane ? this.ceilPic[s.src] : this.floorPic[s.src];
      case 'ffside': {
        const ff = s.ff, m = this.m;
        if (ff.upperTex || ff.lowerTex) { const sd = m.lineI[s.line * 12 + 2 + s.side]; return sd >= 0 ? this.sideTex[sd * 3 + (ff.upperTex ? 0 : 2)] : 0; }
        const msd = m.lineI[ff.line * 12 + 2]; return msd >= 0 ? this.sideTex[msd * 3 + 1] : 0;
      }
      default: return s.tex;
    }
  }
  surfPass(s) {
    const tex = this.surfTex(s);
    if ((s.kind === 'ceil' || s.kind === 'floor' || s.skyFill) && this.tx.isSky(tex)) return PASS.SKY;
    if (s.kind === 'ffplane' || s.kind === 'ffside') return s.ff.alpha < 255 ? PASS.TRANS : PASS.MASKED;
    if (s.kind === 'mid2') return s.alpha < 1 ? PASS.TRANS : PASS.MASKED;
    return PASS.OPAQUE;
  }

  vert(i, x, y, z, u, v, tex, sec, rel, flags, scroll) {
    const f = this.f32, o = i * 8;
    f[o] = x; f[o + 1] = y; f[o + 2] = z; f[o + 3] = u; f[o + 4] = v;
    this.u16[o * 2 + 10] = tex; this.u16[o * 2 + 11] = sec;
    this.i16[o * 2 + 12] = rel; this.u16[o * 2 + 13] = flags;
    this.u32[o + 7] = scroll;
  }

  writeSurf(s) {
    if (s.wall) this.writeWall(s); else this.writeFlat(s);
    if (s.base < this.dirtyLo) this.dirtyLo = s.base;
    if (s.base + s.nv > this.dirtyHi) this.dirtyHi = s.base + s.nv;
  }

  writeFlat(s) {
    const m = this.m, mesh = this.secMesh[s.sec], ceil = s.plane === 1;
    const src = s.src, tex = this.surfTex(s);
    const t = tex ? this.tx.get(tex) : null;
    const F = src * 21, pano = ceil ? 8 : 6, sco = ceil ? 12 : 10;
    const xpan = m.secF[F + pano], ypan = m.secF[F + pano + 1], xs = m.secF[F + sco] || 1, ys = m.secF[F + sco + 1] || 1;
    const rot = (m.secF[F + (ceil ? 15 : 14)] * Math.PI) / 180, cr = Math.cos(rot), sr = Math.sin(rot);
    const I = src * 14, lightSec = s.kind === 'ffplane' ? (ceil ? s.sec : src) : src;
    let rel = m.secI[I + (ceil ? 9 : 8)], flags = 0;
    // GZDoom draws a 3D floor's top only when the eye is above it and its bottom
    // only from below; with no culling here, the shader drops the wrong side.
    if (s.kind === 'ffplane') { rel = 0; flags |= ceil ? VFLAG.FROM_ABOVE : VFLAG.FROM_BELOW; }
    else if (m.secI[I + 10] & (ceil ? SECF.lightceilingabsolute : SECF.lightfloorabsolute)) flags |= VFLAG.ABSLIGHT;
    const W = t ? t.w : 64, H = t ? t.h : 64;
    const scroll = m.sides + src * 2 + (ceil ? 1 : 0);
    for (let k = 0; k < mesh.local.length; k++) {
      const v = mesh.local[k], x = this.vx(v), y = this.vy(v);
      const z = ceil ? this.ceilZ(src, x, y) : this.floorZ(src, x, y);
      // GZDoom flat mapping: (x, -y), rotated, scaled, panned
      const px = x * cr + y * sr, py = x * sr - y * cr;
      this.vert(s.base + k, x, y, z, (px * xs + xpan) / W, (py * ys + ypan) / H, tex, lightSec, rel, flags, scroll);
    }
  }

  wallLight(sd, part, l) {
    const m = this.m, I = sd * 9, sflags = m.sideI[I + 8];
    const tierAbs = [SDF.light_topabsolute, SDF.light_midabsolute, SDF.light_bottomabsolute][part];
    const tier = m.sideI[I + 5 + part];
    let rel, flags = 0;
    if (sflags & tierAbs) { rel = tier; flags |= VFLAG.ABSLIGHT; }
    else if (sflags & SDF.lightabsolute) { rel = m.sideI[I + 4] + tier; flags |= VFLAG.ABSLIGHT; }
    else rel = m.sideI[I + 4] + tier;
    if (!(sflags & SDF.nofakecontrast)) {
      const L = l * 12, v1 = m.lineI[L], v2 = m.lineI[L + 1];
      const dx = m.verts[v2 * 2] - m.verts[v1 * 2], dy = m.verts[v2 * 2 + 1] - m.verts[v1 * 2 + 1];
      if (dx === 0) flags |= VFLAG.FAKE_V; else if (dy === 0) flags |= VFLAG.FAKE_H;
    }
    return [rel, flags];
  }

  writeWall(s) {
    const m = this.m, l = s.line, L = l * 12;
    const lflags = m.lineI[L + 4];
    let v1 = m.lineI[L], v2 = m.lineI[L + 1];
    if (s.side === 1) { const t = v1; v1 = v2; v2 = t; }
    const ax = m.verts[v1 * 2], ay = m.verts[v1 * 2 + 1], bx = m.verts[v2 * 2], by = m.verts[v2 * 2 + 1];
    const len = Math.hypot(bx - ax, by - ay);
    let sd = s.sd, S, O;
    if (s.kind === 'ffside') {
      sd = m.lineI[L + 2 + s.side];
      S = s.ff.target;
    } else S = this.sideSector(sd);
    O = m.lineI[L + 3 - s.side] >= 0 ? this.sideSector(m.lineI[L + 3 - s.side]) : -1;
    const tex = this.surfTex(s), t = tex ? this.tx.get(tex) : null;
    const W = t ? t.w : 64, H = t ? t.h : 64;
    const SF = sd * 14;
    const part = s.kind === 'upper' ? 0 : s.kind === 'lower' ? 2 : 1;
    let offx = m.sideF[SF] + m.sideF[SF + 2 + part * 2], offy = m.sideF[SF + 1] + m.sideF[SF + 3 + part * 2];
    const sx = m.sideF[SF + 8 + part * 2] || 1, sy = m.sideF[SF + 9 + part * 2] || 1;
    const fz = (sec, x, y) => this.floorZ(sec, x, y), cz = (sec, x, y) => this.ceilZ(sec, x, y);
    let top1, top2, bot1, bot2, anchor; // anchor: world z of texture row 0
    let lightSec = S;
    switch (s.kind) {
      case 'mid1':
        top1 = cz(S, ax, ay); top2 = cz(S, bx, by); bot1 = fz(S, ax, ay); bot2 = fz(S, bx, by);
        anchor = lflags & LF.dontpegbottom ? this.texz[S * 2] + H / sy : this.texz[S * 2 + 1];
        break;
      case 'upper':
        top1 = cz(S, ax, ay); top2 = cz(S, bx, by);
        bot1 = Math.max(cz(O, ax, ay), fz(S, ax, ay)); bot2 = Math.max(cz(O, bx, by), fz(S, bx, by));
        if (this.tx.isSky(this.ceilPic[S]) && this.tx.isSky(this.ceilPic[O])) { bot1 = top1; bot2 = top2; }
        anchor = lflags & LF.dontpegtop ? this.texz[S * 2 + 1] : this.texz[O * 2 + 1] + H / sy;
        break;
      case 'lower':
        bot1 = fz(S, ax, ay); bot2 = fz(S, bx, by);
        top1 = Math.min(fz(O, ax, ay), cz(S, ax, ay)); top2 = Math.min(fz(O, bx, by), cz(S, bx, by));
        if (this.tx.isSky(this.floorPic[S]) && this.tx.isSky(this.floorPic[O])) { top1 = bot1; top2 = bot2; }
        anchor = lflags & LF.dontpegbottom ? this.texz[S * 2 + 1] : this.texz[O * 2];
        break;
      case 'mid2': {
        const ot1 = Math.min(cz(S, ax, ay), cz(O, ax, ay)), ot2 = Math.min(cz(S, bx, by), cz(O, bx, by));
        const ob1 = Math.max(fz(S, ax, ay), fz(O, ax, ay)), ob2 = Math.max(fz(S, bx, by), fz(O, bx, by));
        if (s.wrap) { top1 = ot1; top2 = ot2; bot1 = ob1; bot2 = ob2; anchor = lflags & LF.dontpegbottom ? Math.max(this.texz[S * 2], this.texz[O * 2]) + H / sy : Math.min(this.texz[S * 2 + 1], this.texz[O * 2 + 1]); }
        else {
          const texTop = (lflags & LF.dontpegbottom ? Math.max(this.texz[S * 2], this.texz[O * 2]) + H / sy : Math.min(this.texz[S * 2 + 1], this.texz[O * 2 + 1])) + offy / sy;
          const texBot = texTop - H / sy;
          top1 = Math.min(ot1, texTop); top2 = Math.min(ot2, texTop); bot1 = Math.max(ob1, texBot); bot2 = Math.max(ob2, texBot);
          anchor = texTop; offy = 0;
        }
        break;
      }
      case 'ffside': {
        const C = s.ff.control;
        top1 = cz(C, ax, ay); top2 = cz(C, bx, by); bot1 = fz(C, ax, ay); bot2 = fz(C, bx, by);
        const cl1 = cz(S, ax, ay), cl2 = cz(S, bx, by), fl1 = fz(S, ax, ay), fl2 = fz(S, bx, by);
        top1 = Math.min(top1, cl1); top2 = Math.min(top2, cl2); bot1 = Math.max(bot1, fl1); bot2 = Math.max(bot2, fl2);
        // HWWall::DoFFloorBlocks: the side only fills the opening shared by both
        // sectors; elsewhere the line's own upper/lower wall is drawn there, and
        // drawing both on one plane z-fights.
        if (O >= 0) {
          top1 = Math.min(top1, cz(O, ax, ay)); top2 = Math.min(top2, cz(O, bx, by));
          bot1 = Math.max(bot1, fz(O, ax, ay)); bot2 = Math.max(bot2, fz(O, bx, by));
        }
        anchor = this.texz[C * 2 + 1];
        const msd = m.lineI[s.ff.line * 12 + 2];
        if (!s.ff.upperTex && !s.ff.lowerTex && msd >= 0) { offx += m.sideF[msd * 14] + m.sideF[msd * 14 + 4]; offy += m.sideF[msd * 14 + 1] + m.sideF[msd * 14 + 5]; }
        lightSec = C;
        if (O >= 0) { /* seen from the neighbour: light from its side */ lightSec = C; }
        break;
      }
    }
    if (bot1 > top1) bot1 = top1;
    if (bot2 > top2) bot2 = top2;
    const [rel, flags] = s.kind === 'ffside' ? [0, 0] : this.wallLight(sd, part, l);
    const u1 = offx / W, u2 = (offx + len * sx) / W;
    const V = (z) => ((anchor - z) * sy + offy) / H;
    const scroll = sd;
    this.vert(s.base, ax, ay, top1, u1, V(top1), tex, lightSec, rel, flags, scroll);
    this.vert(s.base + 1, bx, by, top2, u2, V(top2), tex, lightSec, rel, flags, scroll);
    this.vert(s.base + 2, bx, by, bot2, u2, V(bot2), tex, lightSec, rel, flags, scroll);
    this.vert(s.base + 3, ax, ay, bot1, u1, V(bot1), tex, lightSec, rel, flags, scroll);
  }

  // Rewrite every surface whose shape depends on sector s.
  sectorChanged(s) {
    const touched = new Set();
    for (const l of this.secLines[s]) for (const sf of this.lineSurfs[l]) touched.add(sf);
    for (const sf of this.secSurfs[s]) touched.add(sf);
    for (const ff of this.secFF[s]) for (const sf of ff.surfs) touched.add(sf);
    for (const ff of this.controlFF.get(s) || []) for (const sf of ff.surfs) touched.add(sf);
    for (const sf of touched) this.writeSurf(sf);
  }

  movePlane(s, ceiling, dz) {
    this.planes[s * 6 + (ceiling ? 5 : 2)] += dz;
    this.texz[s * 2 + (ceiling ? 1 : 0)] += dz;
    this.sectorChanged(s);
  }
}
