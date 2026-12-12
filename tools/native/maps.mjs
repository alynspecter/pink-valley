// Map conversion: UDMF / Hexen-format maps -> one compact binary per map.
// Floors and ceilings come out already triangulated (from GL nodes, or from
// clipping the BSP for maps that only have regular nodes), and slopes
// (explicit planes, vertex heights, Plane_Align) are resolved here once.
import zlib from 'zlib';
import { readWad } from './lib.mjs';
import earcut from 'earcut';

// ---- line flag bits (shared with the engine: site/native/js/mapdata.js) ----
export const LF = {
  blocking: 0, blockmonsters: 1, twosided: 2, dontpegtop: 3, dontpegbottom: 4, secret: 5, blocksound: 6,
  dontdraw: 7, mapped: 8, repeatspecial: 9, playercross: 10, playeruse: 11, monstercross: 12, monsteruse: 13,
  impact: 14, playerpush: 15, monsterpush: 16, missilecross: 17, blockplayers: 18, blockeverything: 19,
  blockprojectiles: 20, blockhitscan: 21, blockuse: 22, blocklandmonsters: 23, blockfloaters: 24,
  jumpover: 25, wrapmidtex: 26, clipmidtex: 27, midtex3d: 28, blocksight: 29, checkswitchrange: 30,
};
export const SF = { lightabsolute: 0, light_topabsolute: 1, light_midabsolute: 2, light_bottomabsolute: 3, nofakecontrast: 4, smoothlighting: 5, clipmidtex: 6, wrapmidtex: 7, nodecals: 8 };
export const SECF = { lightfloorabsolute: 0, lightceilingabsolute: 1, silent: 2, hidden: 3, waterzone: 4, nofallingdamage: 5, noattack: 6, norespawn: 7 };
export const TF = { skill1: 0, skill2: 1, skill3: 2, skill4: 3, skill5: 4, ambush: 5, single: 6, coop: 7, dm: 8, dormant: 9, friend: 10, standing: 11, strifeally: 12, invisible: 13, nocount: 14, countsecret: 15 };

function parseUDMF(text) {
  text = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const out = { vertex: [], linedef: [], sidedef: [], sector: [], thing: [] };
  const blk = /([A-Za-z_]\w*)\s*\{([^}]*)\}/g;
  const kv = /([A-Za-z_]\w*)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]+?)\s*;/g;
  let m;
  while ((m = blk.exec(text))) {
    const list = out[m[1].toLowerCase()];
    if (!list) continue;
    const o = {};
    let k;
    kv.lastIndex = 0;
    while ((k = kv.exec(m[2]))) {
      const v = k[2];
      o[k[1].toLowerCase()] = v[0] === '"' ? v.slice(1, -1).replace(/\\(.)/g, '$1') : v === 'true' ? true : v === 'false' ? false : Number(v);
    }
    list.push(o);
  }
  return out;
}

const str8 = (b, o) => { let s = b.toString('latin1', o, o + 8); const z = s.indexOf('\0'); if (z >= 0) s = s.slice(0, z); return s.toUpperCase(); };

function parseHexen(L) {
  const out = { vertex: [], linedef: [], sidedef: [], sector: [], thing: [] };
  const V = L.VERTEXES, LD = L.LINEDEFS, SD = L.SIDEDEFS, SE = L.SECTORS, TH = L.THINGS;
  for (let o = 0; o + 4 <= V.length; o += 4) out.vertex.push({ x: V.readInt16LE(o), y: V.readInt16LE(o + 2) });
  const act = ['playercross', 'playeruse', 'monstercross', 'impact', 'playerpush', 'missilecross'];
  for (let o = 0; o + 16 <= LD.length; o += 16) {
    const f = LD.readUInt16LE(o + 4);
    const l = {
      v1: LD.readUInt16LE(o), v2: LD.readUInt16LE(o + 2), special: LD[o + 6],
      arg0: LD[o + 7], arg1: LD[o + 8], arg2: LD[o + 9], arg3: LD[o + 10], arg4: LD[o + 11],
      sidefront: LD.readUInt16LE(o + 12), sideback: LD.readUInt16LE(o + 14),
    };
    if (l.sideback === 0xffff) l.sideback = -1;
    if (l.sidefront === 0xffff) l.sidefront = -1;
    const names = ['blocking', 'blockmonsters', 'twosided', 'dontpegtop', 'dontpegbottom', 'secret', 'blocksound', 'dontdraw', 'mapped'];
    names.forEach((n, i) => { if (f & (1 << i)) l[n] = true; });
    if (f & 0x200) l.repeatspecial = true;
    const a = (f >> 10) & 7;
    if (l.special && act[a]) l[act[a]] = true;
    if (f & 0x2000) l.monsteruse = true; // ML_MONSTERSCANACTIVATE
    if (f & 0x4000) l.blockplayers = true;
    if (f & 0x8000) l.blockeverything = true;
    // Hexen-format line ids come from specials
    switch (l.special) {
      case 121: // Line_SetIdentification
        l.id = l.arg0 + 256 * l.arg4;
        if (l.arg1 & 4) l.blockfloaters = true;
        if (l.arg1 & 8) l.clipmidtex = true;
        if (l.arg1 & 16) l.wrapmidtex = true;
        if (l.arg1 & 32) l.midtex3d = true;
        if (l.arg1 & 64) l.checkswitchrange = true;
        l.special = 0; l.arg0 = l.arg1 = l.arg2 = l.arg3 = l.arg4 = 0;
        break;
      case 208: case 215: case 222: l.id = l.arg0; break; // TranslucentLine, Teleport_Line, Scroll_Texture_Model
      case 1: l.id = l.arg3; break; // Polyobj_StartLine
      case 5: l.id = l.arg4; break; // Polyobj_ExplicitLine
      case 156: l.id = l.arg1; break; // Line_SetPortal
      case 181: l.id = l.arg2; break; // Plane_Align
    }
    out.linedef.push(l);
  }
  for (let o = 0; o + 30 <= SD.length; o += 30) {
    out.sidedef.push({ offsetx: SD.readInt16LE(o), offsety: SD.readInt16LE(o + 2), texturetop: str8(SD, o + 4), texturebottom: str8(SD, o + 12), texturemiddle: str8(SD, o + 20), sector: SD.readUInt16LE(o + 28) });
  }
  for (let o = 0; o + 26 <= SE.length; o += 26) {
    out.sector.push({ heightfloor: SE.readInt16LE(o), heightceiling: SE.readInt16LE(o + 2), texturefloor: str8(SE, o + 4), textureceiling: str8(SE, o + 12), lightlevel: SE.readInt16LE(o + 20), special: SE.readInt16LE(o + 22), id: SE.readInt16LE(o + 24) });
  }
  for (let o = 0; o + 20 <= TH.length; o += 20) {
    const f = TH.readUInt16LE(o + 12);
    out.thing.push(Object.assign({ id: TH.readInt16LE(o), x: TH.readInt16LE(o + 2), y: TH.readInt16LE(o + 4), height: TH.readInt16LE(o + 6), angle: TH.readInt16LE(o + 8), type: TH.readInt16LE(o + 10) },
      hexenThingArgs(TH, o),
      { skill1: !!(f & 1), skill2: !!(f & 1), skill3: !!(f & 2), skill4: !!(f & 4), skill5: !!(f & 4), ambush: !!(f & 8), dormant: !!(f & 16), single: !!(f & 256), coop: !!(f & 512), dm: !!(f & 1024) }));
  }
  return out;
}

// Hexen THINGS record (20 bytes): tid, x, y, z, angle, type, flags (7 x int16 = 14 bytes), special (u8), args[5] (u8) = 20.
function hexenThingArgs(TH, o) {
  return { special: TH[o + 14], arg0: TH[o + 15], arg1: TH[o + 16], arg2: TH[o + 17], arg3: TH[o + 18], arg4: TH[o + 19] };
}

// ---------------------------------------------------------------------------
// Floor/ceiling polygons
// ---------------------------------------------------------------------------
function glNodesPolys(Z, nverts, sideSector, lines) {
  const magic = Z.toString('latin1', 0, 4);
  let d = Z.subarray(4);
  if (magic[0] === 'Z') d = zlib.inflateSync(d);
  const xgl3 = magic.endsWith('3'), xgln = magic.endsWith('N');
  let p = 0;
  const u32 = () => { const v = d.readUInt32LE(p); p += 4; return v; };
  const orgVerts = u32(), newVerts = u32();
  const nv = [];
  for (let i = 0; i < newVerts; i++) { nv.push(d.readInt32LE(p) / 65536, d.readInt32LE(p + 4) / 65536); p += 8; }
  const nSub = u32(); const segCount = [];
  for (let i = 0; i < nSub; i++) segCount.push(u32());
  const nSegs = u32(); const segs = [];
  for (let i = 0; i < nSegs; i++) {
    const v1 = d.readUInt32LE(p); let line, side;
    if (xgln) { line = d.readUInt16LE(p + 8); if (line === 0xffff) line = -1; side = d[p + 10]; p += 11; }
    else { line = d.readUInt32LE(p + 8); if (line === 0xffffffff) line = -1; side = d[p + 12]; p += 13; }
    segs.push({ v1, line, side });
  }
  if (orgVerts !== nverts) console.warn('  ZNODES vertex count mismatch', orgVerts, nverts);
  const polys = [];
  let s = 0;
  for (let i = 0; i < nSub; i++) {
    const poly = []; let sector = -1;
    for (let k = 0; k < segCount[i]; k++) {
      const sg = segs[s + k];
      poly.push(sg.v1 < orgVerts ? { v: sg.v1 } : { x: nv[(sg.v1 - orgVerts) * 2], y: nv[(sg.v1 - orgVerts) * 2 + 1] });
      if (sector < 0 && sg.line >= 0) { const l = lines[sg.line]; const sd = sg.side ? l.sideback : l.sidefront; if (sd >= 0) sector = sideSector[sd]; }
    }
    s += segCount[i];
    polys.push({ sector, poly });
  }
  return polys;
}

function bspPolys(L, verts, sideSector, lines) {
  const N = L.NODES, SS = L.SSECTORS, SG = L.SEGS;
  const nodes = [];
  for (let o = 0; o + 28 <= N.length; o += 28) nodes.push({ x: N.readInt16LE(o), y: N.readInt16LE(o + 2), dx: N.readInt16LE(o + 4), dy: N.readInt16LE(o + 6), c0: N.readUInt16LE(o + 24), c1: N.readUInt16LE(o + 26) });
  const subs = [];
  for (let o = 0; o + 4 <= SS.length; o += 4) subs.push({ n: SS.readUInt16LE(o), first: SS.readUInt16LE(o + 2) });
  const segs = [];
  for (let o = 0; o + 12 <= SG.length; o += 12) segs.push({ v1: SG.readUInt16LE(o), v2: SG.readUInt16LE(o + 2), line: SG.readUInt16LE(o + 6), side: SG.readUInt16LE(o + 8) });
  let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9;
  for (let i = 0; i < verts.length; i += 2) { minx = Math.min(minx, verts[i]); maxx = Math.max(maxx, verts[i]); miny = Math.min(miny, verts[i + 1]); maxy = Math.max(maxy, verts[i + 1]); }
  minx -= 64; miny -= 64; maxx += 64; maxy += 64;
  const clip = (poly, x, y, dx, dy, keepFront) => {
    const out = [];
    const sd = (p) => { const s = (p[1] - y) * dx - dy * (p[0] - x); return keepFront ? -s : s; }; // >= 0 keeps
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const da = sd(a), db = sd(b);
      if (da >= -1e-7) out.push(a);
      if ((da > 1e-7 && db < -1e-7) || (da < -1e-7 && db > 1e-7)) { const t = da / (da - db); out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); }
    }
    return out;
  };
  const polys = [];
  const walk = (n, poly) => {
    if (n & 0x8000) {
      const sub = subs[n & 0x7fff]; let sector = -1;
      for (let k = 0; k < sub.n && poly.length >= 3; k++) {
        const sg = segs[sub.first + k];
        const ax = verts[sg.v1 * 2], ay = verts[sg.v1 * 2 + 1], bx = verts[sg.v2 * 2], by = verts[sg.v2 * 2 + 1];
        poly = clip(poly, ax, ay, bx - ax, by - ay, true);
        if (sector < 0) { const l = lines[sg.line]; const sd = sg.side ? l.sideback : l.sidefront; if (sd >= 0) sector = sideSector[sd]; }
      }
      if (poly.length >= 3) polys.push({ sector, poly: poly.map((p) => ({ x: p[0], y: p[1] })) });
      return;
    }
    const nd = nodes[n];
    const a = clip(poly, nd.x, nd.y, nd.dx, nd.dy, true); if (a.length >= 3) walk(nd.c0, a);
    const b = clip(poly, nd.x, nd.y, nd.dx, nd.dy, false); if (b.length >= 3) walk(nd.c1, b);
  };
  walk(nodes.length ? nodes.length - 1 : 0x8000, [[minx, miny], [maxx, miny], [maxx, maxy], [minx, maxy]]);
  return polys;
}

// ---------------------------------------------------------------------------
export function convertMap(name, wadBuf, texIndex) {
  const lumps = readWad(wadBuf);
  const L = {};
  for (const l of lumps.slice(1)) if (!(l.name in L)) L[l.name] = l.data;
  const udmf = !!L.TEXTMAP;
  const M = udmf ? parseUDMF(L.TEXTMAP.toString('latin1')) : parseHexen(L);
  const V = M.vertex, LN = M.linedef, SD = M.sidedef, SE = M.sector, TH = M.thing;
  const tex = (n) => texIndex(n == null ? '-' : String(n).toUpperCase());

  const verts = new Float32Array(V.length * 2);
  V.forEach((v, i) => { verts[i * 2] = v.x; verts[i * 2 + 1] = v.y; });
  const sideSector = SD.map((s) => s.sector);

  // lines
  const lineI = new Int32Array(LN.length * 12), lineAlpha = new Float32Array(LN.length);
  LN.forEach((l, i) => {
    let f = 0; for (const k in LF) if (l[k]) f |= 1 << LF[k];
    if (l.sideback == null) l.sideback = -1;
    if (l.sideback >= 0) f |= 1 << LF.twosided;
    lineI.set([l.v1, l.v2, l.sidefront ?? -1, l.sideback, f, l.special || 0, l.arg0 || 0, l.arg1 || 0, l.arg2 || 0, l.arg3 || 0, l.arg4 || 0, l.id ?? (udmf ? -1 : 0)], i * 12);
    lineAlpha[i] = l.alpha ?? 1;
  });
  // sides
  const sideI = new Int32Array(SD.length * 9), sideF = new Float32Array(SD.length * 14);
  SD.forEach((s, i) => {
    let f = 0; for (const k in SF) if (s[k]) f |= 1 << SF[k];
    sideI.set([s.sector, tex(s.texturetop), tex(s.texturemiddle), tex(s.texturebottom), s.light || 0, s.light_top || 0, s.light_mid || 0, s.light_bottom || 0, f], i * 9);
    sideF.set([s.offsetx || 0, s.offsety || 0, s.offsetx_top || 0, s.offsety_top || 0, s.offsetx_mid || 0, s.offsety_mid || 0, s.offsetx_bottom || 0, s.offsety_bottom || 0,
      s.scalex_top ?? 1, s.scaley_top ?? 1, s.scalex_mid ?? 1, s.scaley_mid ?? 1, s.scalex_bottom ?? 1, s.scaley_bottom ?? 1], i * 14);
  });

  // sector lines (for slopes)
  const secLines = SE.map(() => []);
  LN.forEach((l, i) => {
    const fs = l.sidefront >= 0 ? sideSector[l.sidefront] : -1, bs = l.sideback >= 0 ? sideSector[l.sideback] : -1;
    l.fs = fs; l.bs = bs;
    if (fs >= 0) secLines[fs].push(i);
    if (bs >= 0 && bs !== fs) secLines[bs].push(i);
  });

  // planes: z = A*x + B*y + C  (index 0 floor, 1 ceiling)
  const planes = SE.map((s) => [[0, 0, s.heightfloor || 0], [0, 0, s.heightceiling || 0]]);
  const fromABCD = (a, b, c, d) => [-a / c, -b / c, -d / c];
  SE.forEach((s, i) => {
    if (s.floorplane_c) planes[i][0] = fromABCD(s.floorplane_a || 0, s.floorplane_b || 0, s.floorplane_c, s.floorplane_d || 0);
    if (s.ceilingplane_c) planes[i][1] = fromABCD(s.ceilingplane_a || 0, s.ceilingplane_b || 0, s.ceilingplane_c, s.ceilingplane_d || 0);
  });
  // vertex heights on triangular sectors
  SE.forEach((s, i) => {
    if (secLines[i].length !== 3) return;
    const vs = [];
    for (const li of secLines[i]) for (const v of [LN[li].v1, LN[li].v2]) if (!vs.includes(v)) vs.push(v);
    if (vs.length !== 3) return;
    for (const [pi, key, base] of [[0, 'zfloor', s.heightfloor || 0], [1, 'zceiling', s.heightceiling || 0]]) {
      if (!vs.some((v) => V[v][key] != null)) continue;
      const P = vs.map((v) => [V[v].x, V[v].y, V[v][key] ?? base]);
      const ux = P[1][0] - P[0][0], uy = P[1][1] - P[0][1], uz = P[1][2] - P[0][2];
      const vx = P[2][0] - P[0][0], vy = P[2][1] - P[0][1], vz = P[2][2] - P[0][2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      if (Math.abs(nz) < 1e-9) continue;
      planes[i][pi] = [-nx / nz, -ny / nz, P[0][2] + (nx * P[0][0] + ny * P[0][1]) / nz];
    }
  });
  // Plane_Align
  const zAt = (pl, x, y) => pl[0] * x + pl[1] * y + pl[2];
  const align = (sec, li, which) => {
    const l = LN[li]; if (l.bs < 0) return;
    const x1 = V[l.v1].x, y1 = V[l.v1].y, dx = V[l.v2].x - x1, dy = V[l.v2].y - y1;
    let best = 0, rv = null;
    for (const k of secLines[sec]) for (const v of [LN[k].v1, LN[k].v2]) {
      const dist = Math.abs((y1 - V[v].y) * dx - (x1 - V[v].x) * dy);
      if (dist > best) { best = dist; rv = v; }
    }
    if (!rv && rv !== 0) return;
    const ref = l.fs === sec ? l.bs : l.fs;
    const srcH = SE[sec][which ? 'heightceiling' : 'heightfloor'] || 0, dstH = SE[ref][which ? 'heightceiling' : 'heightfloor'] || 0;
    const v2x = V[rv].x - x1, v2y = V[rv].y - y1, v2z = srcH - dstH;
    let cx = dy * v2z - 0 * v2y, cy = 0 * v2x - dx * v2z, cz = dx * v2y - dy * v2x;
    const len = Math.hypot(cx, cy, cz); if (!len) return;
    cx /= len; cy /= len; cz /= len;
    if ((cz < 0 && which === 0) || (cz > 0 && which === 1)) { cx = -cx; cy = -cy; cz = -cz; }
    const d = -cx * x1 - cy * y1 - cz * dstH;
    planes[sec][which] = fromABCD(cx, cy, cz, d);
  };
  LN.forEach((l, i) => {
    if (l.special !== 181) return;
    l.special = 0; lineI[i * 12 + 5] = 0;
    if (l.bs < 0) return;
    let b = (l.arg0 || 0) & 3; if (b === 1) align(l.fs, i, 0); else if (b === 2) align(l.bs, i, 0);
    b = (l.arg1 || 0) & 3; if (b === 1) align(l.fs, i, 1); else if (b === 2) align(l.bs, i, 1);
  });

  // sectors
  const secI = new Int32Array(SE.length * 14), secF = new Float32Array(SE.length * 21);
  SE.forEach((s, i) => {
    let f = 0; for (const k in SECF) if (s[k]) f |= 1 << SECF[k];
    secI.set([tex(s.texturefloor), tex(s.textureceiling), s.lightlevel ?? 160, s.lightcolor ?? 0xffffff, s.fadecolor ?? 0, s.fogdensity || 0, s.id || 0, s.special || 0,
      s.lightfloor || 0, s.lightceiling || 0, f, s.damageamount || 0, s.floorglowcolor ?? -1, s.ceilingglowcolor ?? -1], i * 14);
    const fp = planes[i][0], cp = planes[i][1];
    secF.set([fp[0], fp[1], fp[2], cp[0], cp[1], cp[2], s.xpanningfloor || 0, s.ypanningfloor || 0, s.xpanningceiling || 0, s.ypanningceiling || 0,
      s.xscalefloor ?? 1, s.yscalefloor ?? 1, s.xscaleceiling ?? 1, s.yscaleceiling ?? 1, s.rotationfloor || 0, s.rotationceiling || 0, s.gravity ?? 1,
      s.floorglowheight || 0, s.ceilingglowheight || 0, s.heightfloor || 0, s.heightceiling || 0], i * 21);
  });

  // things
  const thI = new Int32Array(TH.length * 9), thF = new Float32Array(TH.length * 9);
  TH.forEach((t, i) => {
    let f = 0; for (const k in TF) if (t[k]) f |= 1 << TF[k];
    thI.set([t.type, t.id || 0, f, t.special || 0, t.arg0 || 0, t.arg1 || 0, t.arg2 || 0, t.arg3 || 0, t.arg4 || 0], i * 9);
    thF.set([t.x, t.y, t.height || 0, t.angle || 0, t.scalex ?? t.scale ?? 1, t.scaley ?? t.scale ?? 1, t.alpha ?? 1, t.pitch || 0, t.roll || 0], i * 9);
  });

  // floor polygons -> triangles per sector
  const polys = L.ZNODES ? glNodesPolys(L.ZNODES, V.length, sideSector, LN) : L.NODES ? bspPolys(L, verts, sideSector, LN) : null;
  if (!polys) { var bad = 0, extra = []; return finish(outlineTris(V, LN, SE.length, sideSector)); }
  var extra = []; let bySec = SE.map(() => []); var info2 = {};
  var bad = 0;
  for (const { sector, poly } of polys) {
    if (sector < 0) { bad++; continue; }
    const idx = poly.map((p) => (p.v !== undefined ? p.v : (extra.push(p.x, p.y), V.length + extra.length / 2 - 1)));
    for (let k = 1; k + 1 < idx.length; k++) bySec[sector].push(idx[0], idx[k], idx[k + 1]);
  }
  // Vanilla NODES snap split vertices to whole units, so BSP-cut floor pieces leave
  // hairline cracks against walls and each other (GZDoom never draws with them; it
  // builds its own GL nodes). Prefer exact outline triangulation from the linedefs,
  // keeping the BSP pieces only for sectors whose outline is malformed.
  if (!L.ZNODES) {
    const outline = outlineTris(V, LN, SE.length, sideSector, true);
    const P = (i) => (i < V.length ? [V[i].x, V[i].y] : [extra[(i - V.length) * 2], extra[(i - V.length) * 2 + 1]]);
    const triArea = (t) => { let A = 0; for (let k = 0; k < t.length; k += 3) { const [ax, ay] = P(t[k]), [bx, by] = P(t[k + 1]), [cx, cy] = P(t[k + 2]); A += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2; } return A; };
    let used = 0;
    for (let sct = 0; sct < SE.length; sct++) {
      const o = outline[sct]; if (!o.ok || !o.tris.length) continue;
      const ab = triArea(bySec[sct]), ao = triArea(o.tris);
      if (Math.abs(ao - o.area) > 1 + o.area * 1e-4) continue; // earcut dropped something
      if (ab > 0 && Math.abs(ao - ab) > 64 + ab * 0.02) continue; // disagrees with the BSP
      bySec[sct] = o.tris; used++;
    }
    info2.outlineSectors = used;
  }
  return finish(bySec);
  function finish(bySec) {
  const triStart = new Int32Array(SE.length + 1); let tc = 0;
  bySec.forEach((t, i) => { triStart[i] = tc; tc += t.length; }); triStart[SE.length] = tc;
  const tris = new Uint32Array(tc); { let o = 0; for (const t of bySec) { tris.set(t, o); o += t.length; } }

  const info = { name, format: udmf ? 'udmf' : 'hexen', vertices: V.length, lines: LN.length, sides: SD.length, sectors: SE.length, things: TH.length, triangles: tc / 3, orphanPolys: bad, ...(typeof info2 === 'object' ? info2 : {}) };
  return {
    info,
    arrays: { verts, flatVerts: new Float32Array(extra), lineI, lineAlpha, sideI, sideF, secI, secF, thI, thF, triStart, tris, acs: new Uint8Array(L.BEHAVIOR || []) },
    scriptsSource: L.SCRIPTS ? L.SCRIPTS.toString('latin1') : '',
  };
  }
}

// No nodes at all: trace each sector's boundary loops from its sidedefs and
// triangulate outer loops with their holes.
function outlineTris(V, LN, nsec, sideSector, detail = false) {
  const edges = Array.from({ length: nsec }, () => []);
  for (const l of LN) {
    if (l.sidefront >= 0) edges[sideSector[l.sidefront]].push([l.v1, l.v2]);
    if (l.sideback >= 0) edges[sideSector[l.sideback]].push([l.v2, l.v1]);
  }
  const out = Array.from({ length: nsec }, () => []);
  for (let s = 0; s < nsec; s++) {
    const E = edges[s].filter(([a, b]) => a !== b);
    const from = new Map(); E.forEach((e, i) => { if (!from.has(e[0])) from.set(e[0], []); from.get(e[0]).push(i); });
    const used = new Uint8Array(E.length); const loops = []; let ok = true;
    for (let i = 0; i < E.length; i++) {
      if (used[i]) continue;
      const loop = []; let cur = i;
      while (cur >= 0 && !used[cur]) {
        used[cur] = 1; loop.push(E[cur][0]);
        const [a, b] = E[cur]; const cands = (from.get(b) || []).filter((k) => !used[k]);
        if (!cands.length) { if (b !== loop[0]) ok = false; cur = -1; break; }
        const dx = V[b].x - V[a].x, dy = V[b].y - V[a].y; let best = -1, bestAng = Infinity;
        for (const k of cands) { const ex = V[E[k][1]].x - V[b].x, ey = V[E[k][1]].y - V[b].y; const ang = Math.atan2(dx * ey - dy * ex, dx * ex + dy * ey); if (ang < bestAng) { bestAng = ang; best = k; } }
        cur = best;
        if (E[cur][0] === loop[0] && E[cur - 0][1] === loop[0]) {}
      }
      if (loop.length >= 3) loops.push(loop);
    }
    const area = (lp) => { let a = 0; for (let k = 0; k < lp.length; k++) { const p = V[lp[k]], q = V[lp[(k + 1) % lp.length]]; a += p.x * q.y - q.x * p.y; } return a / 2; };
    const inside = (pt, lp) => { let c = false; for (let k = 0, j = lp.length - 1; k < lp.length; j = k++) { const a = V[lp[k]], b = V[lp[j]]; if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) c = !c; } return c; };
    const outers = loops.filter((lp) => area(lp) < 0).map((lp) => ({ lp, holes: [] }));
    for (const lp of loops.filter((lp) => area(lp) > 0)) {
      const o = outers.filter((o) => inside(V[lp[0]], o.lp)).sort((a, b) => Math.abs(area(a.lp)) - Math.abs(area(b.lp)))[0];
      if (o) o.holes.push(lp); else ok = false;
    }
    let total = 0; for (const { lp, holes } of outers) { total += Math.abs(area(lp)); for (const h of holes) total -= Math.abs(area(h)); }
    for (const { lp, holes } of outers) {
      const ids = [...lp]; const coords = []; const holeIdx = [];
      for (const h of holes) { holeIdx.push(ids.length); ids.push(...h); }
      for (const v of ids) coords.push(V[v].x, V[v].y);
      for (const t of earcut(coords, holeIdx)) out[s].push(ids[t]);
    }
    if (detail) out[s] = { tris: out[s], ok, area: total };
  }
  return out;
}

// Container: 'PVMP' + u32 header length + JSON header + 4-aligned typed arrays
export function packArrays(header, arrays) {
  const sections = []; let off = 0; const bufs = [];
  for (const [k, a] of Object.entries(arrays)) {
    const b = Buffer.from(a.buffer, a.byteOffset, a.byteLength);
    sections.push({ name: k, type: a.constructor.name, offset: off, length: a.length });
    bufs.push(b); const pad = (4 - (b.length % 4)) % 4; if (pad) bufs.push(Buffer.alloc(pad));
    off += b.length + pad;
  }
  let hj = Buffer.from(JSON.stringify({ ...header, sections }), 'utf8');
  const hpad = (4 - ((8 + hj.length) % 4)) % 4; hj = Buffer.concat([hj, Buffer.alloc(hpad, 32)]);
  const head = Buffer.alloc(8); head.write('PVMP', 0, 'latin1'); head.writeUInt32LE(hj.length, 4);
  return Buffer.concat([head, hj, ...bufs]);
}
