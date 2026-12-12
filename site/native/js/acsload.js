// BEHAVIOR (ACSe / ACSE / old ACS) loader and decoder.
import { OPS } from './acsops.js';
export const OP = Object.fromEntries(OPS.map((o, i) => [o[0], i]));

export function loadBehavior(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tag = String.fromCharCode(...u8.subarray(0, 4));
  if (tag !== 'ACS\0' && tag !== 'ACSE' && tag !== 'ACSe') throw new Error('not ACS');
  const dirofs = dv.getUint32(4, true);
  const B = { u8, dv, scripts: new Map(), named: [], strings: [], mapVars: new Int32Array(128), arrays: [], functions: [], compact: false };
  let chunksStart = -1, chunksEnd = u8.length;
  if (tag === 'ACS\0') {
    const pre = String.fromCharCode(...u8.subarray(dirofs - 4, dirofs));
    if (pre === 'ACSE' || pre === 'ACSe') { B.compact = pre === 'ACSe'; chunksStart = dv.getUint32(dirofs - 8, true); chunksEnd = dirofs - 8; }
    else { // Hexen format
      const n = dv.getUint32(dirofs, true);
      for (let i = 0; i < n; i++) {
        const o = dirofs + 4 + i * 12, num = dv.getUint32(o, true), addr = dv.getUint32(o + 4, true), argc = dv.getUint32(o + 8, true);
        B.scripts.set(num % 1000, { num: num % 1000, type: Math.floor(num / 1000), addr, argc, vars: 20 });
      }
      let so = dirofs + 4 + n * 12; const ns = dv.getUint32(so, true);
      for (let i = 0; i < ns; i++) B.strings.push(cstr(u8, dv.getUint32(so + 4 + i * 4, true)));
      return B;
    }
  } else { B.compact = tag === 'ACSe'; chunksStart = dirofs; }
  const chunks = [];
  for (let p = chunksStart; p + 8 <= chunksEnd;) { const id = String.fromCharCode(...u8.subarray(p, p + 4)); const len = dv.getUint32(p + 4, true); chunks.push({ id, o: p + 8, len }); p += 8 + len; }
  const get = (id) => chunks.filter((c) => c.id === id);
  for (const c of get('SPTR')) for (let o = c.o; o < c.o + c.len; o += 8) {
    const num = dv.getInt16(o, true), type = u8[o + 2], argc = u8[o + 3], addr = dv.getUint32(o + 4, true);
    B.scripts.set(num, { num, type, addr, argc, vars: 20, flags: 0 });
  }
  for (const c of get('SFLG')) for (let o = c.o; o < c.o + c.len; o += 4) { const s = B.scripts.get(dv.getInt16(o, true)); if (s) s.flags = dv.getUint16(o + 2, true); }
  for (const c of get('SVCT')) for (let o = c.o; o < c.o + c.len; o += 4) { const s = B.scripts.get(dv.getInt16(o, true)); if (s) s.vars = dv.getUint16(o + 2, true); }
  for (const c of get('SNAM')) { const n = dv.getUint32(c.o, true); for (let i = 0; i < n; i++) B.named.push(cstr(u8, c.o + dv.getUint32(c.o + 4 + i * 4, true))); }
  for (const c of [...get('STRL'), ...get('STRE')]) {
    const n = dv.getUint32(c.o + 4, true);
    for (let i = 0; i < n; i++) {
      const off = c.o + dv.getUint32(c.o + 12 + i * 4, true);
      B.strings[i] = c.id === 'STRE' ? decryptStr(u8, off, dv.getUint32(c.o + 12 + i * 4, true)) : cstr(u8, off);
    }
  }
  for (const c of get('MINI')) { const first = dv.getUint32(c.o, true); for (let o = c.o + 4, i = first; o < c.o + c.len; o += 4, i++) B.mapVars[i] = dv.getInt32(o, true); }
  for (const c of get('ARAY')) for (let o = c.o; o < c.o + c.len; o += 8) B.arrays[dv.getUint32(o, true)] = new Int32Array(dv.getUint32(o + 4, true));
  for (const c of get('AINI')) { const a = B.arrays[dv.getUint32(c.o, true)]; for (let o = c.o + 4, i = 0; o < c.o + c.len && a; o += 4, i++) a[i] = dv.getInt32(o, true); }
  for (const c of get('FUNC')) for (let o = c.o; o < c.o + c.len; o += 8) B.functions.push({ argc: u8[o], locals: u8[o + 1], hasRet: u8[o + 2], addr: dv.getUint32(o + 4, true) });
  // named scripts have negative numbers -1, -2, ...
  for (const s of B.scripts.values()) if (s.num < 0) s.name = B.named[-s.num - 1];
  B.chunkIds = chunks.map((c) => c.id);
  // map variables referring to strings are tagged via MSTR; arrays via ASTR (strings already global here)
  return B;
}

function cstr(u8, o) { let e = o; while (u8[e]) e++; return new TextDecoder('latin1').decode(u8.subarray(o, e)); }
function decryptStr(u8, o, key) { let s = ''; for (let i = 0; ; i++) { const c = u8[o + i] ^ ((key * 157135 + i / 2) & 0xff); if (!c) break; s += String.fromCharCode(c); } return s; }

// Read one instruction at pc; returns {op, args, next}.
export function decodeAt(B, pc) {
  const u8 = B.u8, dv = B.dv;
  let op;
  if (B.compact) { op = u8[pc++]; if (op >= 240) op = 240 + ((op - 240) << 8) + u8[pc++]; }
  else { op = dv.getInt32(pc, true); pc += 4; }
  const fmt = OPS[op]?.[1];
  const args = [];
  if (fmt === undefined || fmt === '?') return { op, args, next: pc, bad: true };
  if (fmt === 'N') { const n = u8[pc]; for (let i = 0; i < n; i++) args.push(u8[pc + 1 + i]); return { op, args, next: pc + 1 + n }; }
  if (fmt === 'T') {
    pc = (pc + 3) & ~3; const n = dv.getInt32(pc, true); const tab = [];
    for (let i = 0; i < n; i++) tab.push([dv.getInt32(pc + 4 + i * 8, true), dv.getInt32(pc + 8 + i * 8, true)]);
    return { op, args: tab, next: pc + 4 + n * 8 };
  }
  for (const f of fmt) {
    if (f === 'W') { args.push(dv.getInt32(pc, true)); pc += 4; }
    else if (f === 'b') { args.push(u8[pc++]); }
    else if (f === 'B') { if (B.compact) args.push(u8[pc++]); else { args.push(dv.getInt32(pc, true)); pc += 4; } }
    else if (f === 'S') { if (B.compact) { args.push(dv.getUint16(pc, true)); pc += 2; } else { args.push(dv.getInt32(pc, true)); pc += 4; } }
  }
  return { op, args, next: pc };
}
