// Shared readers/writers for the native-engine asset converter:
// zip (pk3), WAD, Doom picture format, PNG encode and PNG header parsing.
import zlib from 'zlib';

export function readZip(buf) {
  const sig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const eocd = buf.lastIndexOf(sig);
  if (eocd < 0) throw new Error('not a zip');
  const n = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const usize = buf.readUInt32LE(off + 24);
    const nl = buf.readUInt16LE(off + 28), el = buf.readUInt16LE(off + 30), cl = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('latin1', off + 46, off + 46 + nl);
    off += 46 + nl + el + cl;
    if (name.endsWith('/')) continue;
    entries.set(name, {
      name, size: usize,
      get() {
        const s = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
        const raw = buf.subarray(s, s + csize);
        return method === 0 ? raw : zlib.inflateRawSync(raw);
      },
    });
  }
  return entries;
}

export function readWad(buf) {
  const n = buf.readInt32LE(4), dir = buf.readInt32LE(8);
  const lumps = [];
  for (let i = 0; i < n; i++) {
    const p = buf.readInt32LE(dir + 16 * i), s = buf.readInt32LE(dir + 16 * i + 4);
    let name = buf.toString('latin1', dir + 16 * i + 8, dir + 16 * i + 16);
    const z = name.indexOf('\0'); if (z >= 0) name = name.slice(0, z);
    lumps.push({ name: name.toUpperCase(), data: buf.subarray(p, p + s) });
  }
  return lumps;
}

// Doom picture -> {w,h,ox,oy,rgba}
export function decodeDoomPic(d, pal) {
  const w = d.readInt16LE(0), h = d.readInt16LE(2), ox = d.readInt16LE(4), oy = d.readInt16LE(6);
  if (w <= 0 || h <= 0 || w > 4096 || h > 4096) return null;
  const rgba = Buffer.alloc(w * h * 4);
  for (let x = 0; x < w; x++) {
    let p = d.readUInt32LE(8 + 4 * x);
    let top = -1;
    for (let guard = 0; guard < 512 && p < d.length; guard++) {
      let row = d[p]; if (row === 255) break;
      if (row <= top) row += top; // tall patches
      top = row;
      const len = d[p + 1];
      for (let k = 0; k < len; k++) {
        const y = row + k; if (y >= h) break;
        const c = d[p + 3 + k], o = (y * w + x) * 4;
        rgba[o] = pal[c * 3]; rgba[o + 1] = pal[c * 3 + 1]; rgba[o + 2] = pal[c * 3 + 2]; rgba[o + 3] = 255;
      }
      p += len + 4;
    }
  }
  return { w, h, ox, oy, rgba };
}

export function decodeFlat(d, pal) {
  const n = d.length >= 4096 ? 64 : Math.sqrt(d.length) | 0;
  const rgba = Buffer.alloc(n * n * 4);
  for (let i = 0; i < n * n; i++) { const c = d[i]; rgba[i * 4] = pal[c * 3]; rgba[i * 4 + 1] = pal[c * 3 + 1]; rgba[i * 4 + 2] = pal[c * 3 + 2]; rgba[i * 4 + 3] = 255; }
  return { w: n, h: n, ox: 0, oy: 0, rgba };
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

export function encodePNG(w, h, rgba, ox = 0, oy = 0) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (ox || oy) { const g = Buffer.alloc(8); g.writeInt32BE(ox, 0); g.writeInt32BE(oy, 4); parts.push(chunk('grAb', g)); }
  parts.push(chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// PNG / JPEG header: {w,h,ox,oy}
export function imageInfo(b) {
  if (b[0] === 0x89 && b[1] === 0x50) {
    const info = { w: b.readUInt32BE(16), h: b.readUInt32BE(20), ox: 0, oy: 0, png: true };
    let p = 8;
    while (p + 8 <= b.length) {
      const len = b.readUInt32BE(p), type = b.toString('latin1', p + 4, p + 8);
      if (type === 'grAb') { info.ox = b.readInt32BE(p + 8); info.oy = b.readInt32BE(p + 12); }
      if (type === 'IDAT' || type === 'IEND') break;
      p += 12 + len;
    }
    return info;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let p = 2;
    while (p < b.length) {
      if (b[p] !== 0xff) { p++; continue; }
      const m = b[p + 1], len = b.readUInt16BE(p + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: b.readUInt16BE(p + 7), h: b.readUInt16BE(p + 5), ox: 0, oy: 0 };
      p += 2 + len;
    }
  }
  return null;
}

// TEXTURE1/2 + PNAMES (ZDoom maptexture_t with scale bytes)
export function parseTextureX(tx, pnamesBuf) {
  const np = pnamesBuf.readInt32LE(0), pnames = [];
  for (let i = 0; i < np; i++) { let s = pnamesBuf.toString('latin1', 4 + 8 * i, 12 + 8 * i); const z = s.indexOf('\0'); if (z >= 0) s = s.slice(0, z); pnames.push(s.toUpperCase()); }
  const n = tx.readInt32LE(0), out = [];
  for (let i = 0; i < n; i++) {
    const o = tx.readInt32LE(4 + 4 * i);
    let name = tx.toString('latin1', o, o + 8); const z = name.indexOf('\0'); if (z >= 0) name = name.slice(0, z);
    const sx = tx[o + 10], sy = tx[o + 11];
    const w = tx.readInt16LE(o + 12), h = tx.readInt16LE(o + 14), pc = tx.readInt16LE(o + 20);
    const patches = [];
    for (let k = 0; k < pc; k++) {
      const q = o + 22 + 10 * k;
      patches.push({ x: tx.readInt16LE(q), y: tx.readInt16LE(q + 2), name: pnames[tx.readInt16LE(q + 4)] });
    }
    out.push({ name: name.toUpperCase(), w, h, scaleX: sx ? sx / 8 : 1, scaleY: sy ? sy / 8 : 1, patches });
  }
  return out;
}

export const lumpName = (path) => path.split('/').pop().replace(/\.[^.]*$/, '').toUpperCase();
