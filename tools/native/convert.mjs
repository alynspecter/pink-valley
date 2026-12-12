// Native-engine asset converter.
//   node tools/native/convert.mjs ["C:/path/to/Pink Valley"]
// Reads the original mod (THE_PINK_VALLEY - ENG.pk3 + freedoom2.wad) and writes
// site/native/data/: maps/*.pvm (deflated binary maps), textures.bin/.json.
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { readZip, readWad, decodeDoomPic, decodeFlat, encodePNG, imageInfo, parseTextureX, lumpName } from './lib.mjs';
import { convertMap, packArrays } from './maps.mjs';
import { parseTrnslate } from './translations.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = process.argv[2] || 'C:/Users/Azure/Documents/Pink Valley';
const OUT = path.resolve(HERE, '../../site/native/data');
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
fs.mkdirSync(path.join(OUT, 'maps'), { recursive: true });

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

const mod = readZip(fs.readFileSync(path.join(SRC, 'THE_PINK_VALLEY - ENG.pk3')));
const iwadLumps = readWad(fs.readFileSync(path.join(SRC, 'freedoom2.wad')));
const PAL = iwadLumps.find((l) => l.name === 'PLAYPAL').data;
log('loaded', mod.size, 'mod entries,', iwadLumps.length, 'iwad lumps');

// ---- namespaces --------------------------------------------------------------
const modNS = {};
for (const [p, e] of mod) {
  if (!p.includes('/')) continue;
  const ns = p.split('/')[0].toUpperCase();
  (modNS[ns] ||= new Map()).set(lumpName(p), e);
}
const iwadNS = { P: new Map(), F: new Map(), S: new Map(), G: new Map() };
{
  let cur = 'G';
  for (const l of iwadLumps) {
    const m = /^(P|PP|F|FF|S|SS)_(START|END)$/.exec(l.name);
    if (m) { cur = m[2] === 'START' ? m[1][0] : 'G'; continue; }
    if (/^P\d_(START|END)$|^F\d_(START|END)$/.test(l.name)) continue;
    if (l.data.length) iwadNS[cur].set(l.name, l);
  }
}
const modLump = (n) => mod.get(n)?.get();
const iwadLump = (n) => iwadLumps.find((l) => l.name === n)?.data;

// ---- image blobs ---------------------------------------------------------------
const blobs = []; const blobKey = new Map();
function addBlob(key, make) {
  if (blobKey.has(key)) return blobKey.get(key);
  const r = make(); if (!r) { blobKey.set(key, -1); return -1; }
  blobs.push(r); blobKey.set(key, blobs.length - 1); return blobs.length - 1;
}
function modImage(ns, name) {
  const e = modNS[ns]?.get(name); if (!e) return -1;
  return addBlob(`mod:${ns}:${name}`, () => {
    const b = e.get(); const info = imageInfo(b);
    if (info) return { bytes: b, ...info };
    const pic = ns === 'FLATS' && b.length === 4096 ? decodeFlat(b, PAL) : decodeDoomPic(b, PAL);
    return pic && { bytes: encodePNG(pic.w, pic.h, pic.rgba, pic.ox, pic.oy), w: pic.w, h: pic.h, ox: pic.ox, oy: pic.oy };
  });
}
function iwadImage(ns, name) {
  const l = iwadNS[ns].get(name); if (!l) return -1;
  return addBlob(`iwad:${ns}:${name}`, () => {
    const pic = ns === 'F' ? decodeFlat(l.data, PAL) : decodeDoomPic(l.data, PAL);
    return pic && { bytes: encodePNG(pic.w, pic.h, pic.rgba, pic.ox, pic.oy), w: pic.w, h: pic.h, ox: pic.ox, oy: pic.oy };
  });
}
function patch(name) {
  for (const ns of ['TEXTURES', 'SPRITES', 'GRAPHICS', 'FLATS']) { const b = modImage(ns, name); if (b >= 0) return b; }
  for (const ns of ['P', 'S', 'F', 'G']) { const b = iwadImage(ns, name); if (b >= 0) return b; }
  return -1;
}

// ---- texture definitions ------------------------------------------------------------
const modTexX = new Map(), iwadTexX = new Map(), iwadTexOrder = [];
for (const n of ['TEXTURE1', 'TEXTURE2']) {
  const b = modLump(n); if (b) for (const t of parseTextureX(b, modLump('PNAMES'))) modTexX.set(t.name, t);
  const ib = iwadLump(n); if (ib) for (const t of parseTextureX(ib, iwadLump('PNAMES'))) { iwadTexX.set(t.name, t); iwadTexOrder.push(t.name); }
}
const modTexLump = new Map();
{
  const txt = modLump('TEXTURES')?.toString('latin1') || '';
  const re = /texture\s+"?([\w-]+)"?\s*,\s*(\d+)\s*,\s*(\d+)\s*\{([^}]*)\}/gi; let m;
  while ((m = re.exec(txt))) {
    const patches = [...m[4].matchAll(/patch\s+"?([\w-]+)"?\s*,\s*(-?\d+)\s*,\s*(-?\d+)/gi)].map((p) => ({ name: p[1].toUpperCase(), x: +p[2], y: +p[3] }));
    modTexLump.set(m[1].toUpperCase(), { name: m[1].toUpperCase(), w: +m[2], h: +m[3], scaleX: 1, scaleY: 1, patches });
  }
}
// HIRES/ also replaces individual patches, drawn at the original patch size
const withHires = (name, b) => {
  const hb = modImage('HIRES', name);
  if (hb < 0) return b >= 0 ? [b] : null;
  return b >= 0 ? [hb, blobs[b].w, blobs[b].h] : [hb];
};
const composite = (t, patchFn) => {
  const parts = [];
  for (const p of t.patches) { const r = withHires(p.name, patchFn(p.name)); if (r) parts.push(r.length === 3 ? [r[0], p.x, p.y, r[1], r[2]] : [r[0], p.x, p.y]); }
  return { w: t.w / t.scaleX, h: t.h / t.scaleY, pw: t.w, ph: t.h, parts };
};
const direct = (b) => b < 0 ? null : { w: blobs[b].w, h: blobs[b].h, pw: blobs[b].w, ph: blobs[b].h, parts: [[b, 0, 0]] };
const iwadPatch = (n) => { for (const ns of ['P', 'S', 'F', 'G']) { const b = iwadImage(ns, n); if (b >= 0) return b; } return -1; };
const src = {
  modTex: (n) => direct(modImage('TEXTURES', n)),
  modFlat: (n) => direct(modImage('FLATS', n)),
  modLumpTex: (n) => modTexLump.has(n) ? composite(modTexLump.get(n), patch) : null,
  modTexX: (n) => modTexX.has(n) ? composite(modTexX.get(n), patch) : null,
  iwadTexX: (n) => iwadTexX.has(n) ? composite(iwadTexX.get(n), iwadPatch) : null,
  iwadFlat: (n) => direct(iwadImage('F', n)),
};
const WALL_ORDER = ['modTex', 'modLumpTex', 'modTexX', 'modFlat', 'iwadTexX', 'iwadFlat'];
const FLAT_ORDER = ['modFlat', 'modTex', 'modLumpTex', 'modTexX', 'iwadFlat', 'iwadTexX'];
function resolve(name, flat) {
  if (!name || name === '-') return null;
  for (const k of flat ? FLAT_ORDER : WALL_ORDER) {
    const d = src[k](name);
    if (d && d.parts.length) {
      const hb = modImage('HIRES', name);
      if (hb >= 0) { d.pw = blobs[hb].w; d.ph = blobs[hb].h; d.parts = [[hb, 0, 0]]; d.hires = true; }
      d.src = k; return d;
    }
  }
  return null;
}

// ---- maps -----------------------------------------------------------------------------
const used = new Set(['SKY1']);
// every texture the mod ships (scripts can switch to any of them, e.g. ChangeSky)
for (const ns of ['TEXTURES', 'FLATS']) for (const n of modNS[ns]?.keys() || []) used.add(n);
for (const n of modTexX.keys()) used.add(n);
for (const n of modTexLump.keys()) used.add(n);
const mapInfo = [];
const mapEntries = [...mod.keys()].filter((p) => /^MAPS\/.+\.wad$/i.test(p) && mod.get(p).size > 12);
for (const p of mapEntries) {
  const name = lumpName(p);
  if (ONLY && !ONLY.includes(name)) continue;
  const names = ['-']; const idx = new Map([['-', 0]]);
  const texIndex = (n) => { n = n || '-'; if (!idx.has(n)) { idx.set(n, names.length); names.push(n); used.add(n); } return idx.get(n); };
  const r = convertMap(name, Buffer.from(mod.get(p).get()), texIndex);
  const bin = packArrays({ ...r.info, textures: names }, r.arrays);
  const z = zlib.deflateRawSync(bin, { level: 9 });
  fs.writeFileSync(path.join(OUT, 'maps', name + '.pvm'), z);
  fs.writeFileSync(path.join(OUT, 'maps', name + '.acs.txt'), r.scriptsSource);
  mapInfo.push({ ...r.info, bytes: z.length });
  log(name, JSON.stringify(r.info), (z.length / 1e6).toFixed(2) + 'MB');
}

// ---- animations (ANIMDEFS + iwad ANIMATED/SWITCHES) ---------------------------------
const anims = [], warps = [], switches = [];
{
  const toks = (modLump('ANIMDEFS')?.toString('latin1') || '').replace(/\/\/[^\n]*/g, '').split(/\s+/).filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i].toUpperCase();
    if (t === 'WARP' || t === 'WARP2') { warps.push({ type: t, name: toks[i + 2].toUpperCase() }); used.add(toks[i + 2].toUpperCase()); i += 2; }
    else if (t === 'TEXTURE' || t === 'FLAT') {
      const a = { flat: t === 'FLAT', name: toks[++i].toUpperCase(), frames: [] };
      while (toks[i + 1] && toks[i + 1].toUpperCase() === 'PIC') {
        const f = toks[i + 2].toUpperCase(); let tics = 0;
        if (toks[i + 3]?.toUpperCase() === 'TICS') { tics = +toks[i + 4]; i += 4; } else if (toks[i + 3]?.toUpperCase() === 'RAND') { tics = +toks[i + 4]; i += 5; } else i += 2;
        a.frames.push([f, tics]);
      }
      anims.push(a);
    } else if (t === 'SWITCH') {
      const s = { name: toks[++i].toUpperCase(), on: [], off: [] };
      while (toks[i + 1] && /^(ON|OFF)$/i.test(toks[i + 1])) {
        const which = toks[++i].toLowerCase();
        if (/^SOUND$/i.test(toks[i + 1])) { s.sound = toks[i + 2]; i += 2; }
        while (toks[i + 1] && /^PIC$/i.test(toks[i + 1])) { s[which].push([toks[i + 2].toUpperCase(), +toks[i + 4]]); i += 4; }
      }
      switches.push(s);
    }
  }
  // iwad ANIMATED (only sequences that touch used textures)
  const A = iwadLump('ANIMATED');
  const flatOrder = [...iwadNS.F.keys()];
  if (A) for (let o = 0; o + 23 <= A.length && A[o] !== 255; o += 23) {
    const isTex = A[o] & 1; const last = A.toString('latin1', o + 1, o + 10).replace(/\0.*$/, '').toUpperCase(); const first = A.toString('latin1', o + 10, o + 19).replace(/\0.*$/, '').toUpperCase();
    const speed = A.readInt32LE(o + 19); const order = isTex ? iwadTexOrder : flatOrder;
    const a = order.indexOf(first), b = order.indexOf(last); if (a < 0 || b < a) continue;
    const seq = order.slice(a, b + 1);
    if (!seq.some((n) => used.has(n)) || anims.some((x) => seq.includes(x.name))) continue;
    for (const n of seq) anims.push({ flat: !isTex, name: n, frames: seq.slice(seq.indexOf(n)).concat(seq.slice(0, seq.indexOf(n))).map((f) => [f, speed]), cycle: true });
  }
  const S = iwadLump('SWITCHES');
  if (S) for (let o = 0; o + 20 <= S.length; o += 20) {
    const a = S.toString('latin1', o, o + 9).replace(/\0.*$/, '').toUpperCase(), b = S.toString('latin1', o + 9, o + 18).replace(/\0.*$/, '').toUpperCase();
    if (!a || S.readInt16LE(o + 18) === 0) break;
    if (used.has(a) || used.has(b)) switches.push({ name: a, on: [[b, 0]], off: [], pair: true });
  }
  for (const a of anims) for (const [f] of a.frames) used.add(f);
  for (const s of switches) { used.add(s.name); for (const [f] of s.on) used.add(f); }
}

// ---- textures ---------------------------------------------------------------------------
const tex = {}, flat = {}, missing = [];
for (const n of used) {
  if (n === '-') continue;
  const w = resolve(n, false), f = resolve(n, true);
  if (w) tex[n] = w;
  if (f && (!w || f.src !== w.src)) flat[n] = f;
  if (!w && !f) missing.push(n);
}
let off = 0; const blobIndex = []; const parts = [];
for (const b of blobs) { blobIndex.push([off, b.bytes.length, b.w, b.h, b.ox || 0, b.oy || 0]); parts.push(b.bytes); off += b.bytes.length; }
fs.writeFileSync(path.join(OUT, 'textures.bin'), Buffer.concat(parts));
const strip = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { w: v.w, h: v.h, pw: v.pw, ph: v.ph, parts: v.parts }]));
fs.writeFileSync(path.join(OUT, 'textures.json'), JSON.stringify({ blobs: blobIndex, tex: strip(tex), flat: strip(flat), anims, warps, switches }));
log('textures', Object.keys(tex).length, 'walls,', Object.keys(flat).length, 'flat-only,', blobs.length, 'images,', (off / 1e6).toFixed(2) + 'MB; missing:', missing.join(' '));

// ---- map list from ZMAPINFO ---------------------------------------------------------------
{
  const txt = modLump('ZMAPINFO').toString('latin1');
  const re = /^\s*map\s+(\S+)\s+"([^"]*)"\s*\{([^}]*)\}/gim; let m; const list = [];
  while ((m = re.exec(txt))) {
    const props = {};
    for (const line of m[3].split('\n')) { const k = /^\s*(\w+)\s*(?:=\s*(.*?))?\s*$/.exec(line); if (k && k[1]) props[k[1].toLowerCase()] = k[2] ?? true; }
    list.push({ lump: m[1], title: m[2], ...props, ...(mapInfo.find((i) => i.name.toUpperCase() === m[1].toUpperCase()) || {}) });
  }
  fs.writeFileSync(path.join(OUT, 'maps.json'), JSON.stringify(list, null, 1));
}
log('done');

// ---- actors (DECORATE / ZScript) and sprites ---------------------------------------------------
{
  const { parseDecorate, parseZScript, parseEdNums } = await import('./actors.mjs');
  const gz = readZip(fs.readFileSync(path.join(SRC, 'gzdoom.pk3')));
  const classes = {}; const ednums = {};
  const gzFiles = [...gz.keys()].filter((p) => /^zscript\/actors\/(actor\.zs|shared\/|inventory\/|player\/|doom\/(?!id24|dehacked))/i.test(p) && p.endsWith('.zs'));
  for (const p of gzFiles) parseZScript(gz.get(p).get().toString('latin1'), classes, 'gzdoom');
  for (const p of ['mapinfo/doomitems.txt', 'mapinfo/common.txt']) if (gz.get(p)) parseEdNums(gz.get(p).get().toString('latin1'), ednums);
  const modBase = Object.keys(classes).length;
  for (const n of ['DECORATE', 'DECORATE ', 'decorate.txt']) if (mod.get(n)) parseDecorate(mod.get(n).get().toString('latin1'), classes);
  parseZScript(modLump('ZSCRIPT').toString('latin1'), classes, 'mod');
  parseEdNums(modLump('ZMAPINFO').toString('latin1'), ednums);
  for (const [k, c] of Object.entries(classes)) if (c.ednum > 0) ednums[c.ednum] = k;
  // sprites: every sprite prefix used by any state, packed in ~2 MB chunks
  const prefixes = new Set();
  for (const c of Object.values(classes)) for (const f of c.frames) if (f.sprite && /^[A-Z0-9_\[\]\\]{4}$/.test(f.sprite) && f.sprite !== 'TNT1' && f.sprite !== '####') prefixes.add(f.sprite);
  const sprLumps = new Map(); // prefix -> [[name, source]]
  const addSpr = (name, src) => { const p = name.slice(0, 4); if (!prefixes.has(p)) return; if (!sprLumps.has(p)) sprLumps.set(p, new Map()); if (!sprLumps.get(p).has(name)) sprLumps.get(p).set(name, src); };
  for (const n of modNS.SPRITES?.keys() || []) addSpr(n, ['mod', n]);
  for (const n of iwadNS.S.keys()) addSpr(n, ['iwad', n]);
  fs.mkdirSync(path.join(OUT, 'sprites'), { recursive: true });
  for (const f of fs.readdirSync(path.join(OUT, 'sprites'))) fs.unlinkSync(path.join(OUT, 'sprites', f));
  const sprIndex = {}; let chunk = [], chunkBytes = 0, chunkNo = 0, total = 0;
  const flush = () => {
    if (!chunk.length) return;
    const file = `s${chunkNo}.bin`; let off = 0; const bufs = [];
    for (const [prefix, lumps] of chunk) {
      sprIndex[prefix] = { file, lumps: {} };
      for (const [name, bytes, info] of lumps) { sprIndex[prefix].lumps[name] = [off, bytes.length, info.w, info.h, info.ox, info.oy]; bufs.push(bytes); off += bytes.length; }
    }
    fs.writeFileSync(path.join(OUT, 'sprites', file), Buffer.concat(bufs)); total += off;
    chunk = []; chunkBytes = 0; chunkNo++;
  };
  for (const [prefix, lumps] of [...sprLumps].sort()) {
    const list = [];
    for (const [name, [where, n]] of lumps) {
      let bytes, info;
      if (where === 'mod') { bytes = modNS.SPRITES.get(n).get(); info = imageInfo(bytes); if (!info) { const pic = decodeDoomPic(bytes, PAL); if (!pic) continue; bytes = encodePNG(pic.w, pic.h, pic.rgba, pic.ox, pic.oy); info = pic; } }
      else { const pic = decodeDoomPic(iwadNS.S.get(n).data, PAL); if (!pic) continue; bytes = encodePNG(pic.w, pic.h, pic.rgba, pic.ox, pic.oy); info = pic; }
      list.push([name, bytes, info]); chunkBytes += bytes.length;
    }
    chunk.push([prefix, list]);
    if (chunkBytes > 2e6) flush();
  }
  flush();
  // strip GZDoom function bodies we never run, keep mod ones for porting
  for (const c of Object.values(classes)) if (c.src === 'gzdoom') delete c.funcs;
  fs.writeFileSync(path.join(OUT, 'actors.json'), JSON.stringify({ classes, ednums }));
  fs.writeFileSync(path.join(OUT, 'sprites.json'), JSON.stringify(sprIndex));
  log('actors', Object.keys(classes).length, `(${modBase} from gzdoom.pk3),`, Object.keys(ednums).length, 'ednums;', sprLumps.size, 'sprite prefixes,', chunkNo, 'chunks,', (total / 1e6).toFixed(1) + 'MB');
}

// ---- sounds (SNDINFO) and music --------------------------------------------------------------
{
  const gz = readZip(fs.readFileSync(path.join(SRC, 'gzdoom.pk3')));
  const defs = {}, randoms = {}, player = {};
  const parseSndinfo = (text) => {
    text = text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    text = text.replace(/(\$random\s+\S+\s*)\{([^}]*)\}/gi, (m, h, body) => h + ' { ' + body.replace(/\s+/g, ' ') + ' }');
    for (const line of text.split(/\r?\n/)) {
      const toks = [...line.matchAll(/"([^"]*)"|\{|\}|[^\s{}"]+/g)].map((m) => (m[1] !== undefined ? m[1] : m[0]));
      if (!toks.length) continue;
      const lt = toks[0].toLowerCase();
      if (lt === '$random') randoms[toks[1].toLowerCase()] = toks.slice(3, -1).map((x) => x.toLowerCase());
      else if (lt === '$playersound') { const l = toks[4]; if (l) player[toks[3].toLowerCase()] = l; }
      else if (lt === '$playersounddup') player[toks[3].toLowerCase()] = { dup: toks[4].toLowerCase() };
      else if (lt === '$alias') defs[toks[1].toLowerCase()] = { alias: toks[2].toLowerCase() };
      else if (lt === '$limit' || lt === '$volume' || lt === '$attenuation') (defs[toks[1].toLowerCase()] ||= {})[lt.slice(1)] = +toks[2];
      else if (lt.startsWith('$')) continue;
      else if (toks.length >= 2) (defs[lt] ||= {}).lump = toks[1];
    }
  };
  for (const p of ['sndinfo.txt', 'filter/game-doomchex/sndinfo.txt']) if (gz.get(p)) parseSndinfo(gz.get(p).get().toString('latin1'));
  parseSndinfo(modLump('SNDINFO').toString('latin1'));
  // resolve lumps: mod sounds/ namespace, then mod root, then iwad (DMX -> WAV)
  const dmxToWav = (b) => {
    if (b.readUInt16LE(0) !== 3) return null;
    const rate = b.readUInt16LE(2), n = b.readUInt32LE(4) - 32, pcm = b.subarray(24, 24 + n);
    const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate, 28); h.writeUInt16LE(1, 32); h.writeUInt16LE(8, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([h, pcm]);
  };
  const dir = path.join(OUT, 'sounds'); fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
  const files = new Map(); let bytes = 0, missing = [];
  const fileFor = (lump) => {
    const key = lump.toUpperCase(); if (files.has(key)) return files.get(key);
    let b = modNS.SOUNDS?.get(key)?.get() || modLump(lump), out = null;
    if (!b) { const d = iwadLump(key); if (d) b = dmxToWav(Buffer.from(d)) || Buffer.from(d); }
    if (b && b.length) {
      const ext = b.subarray(0, 4).toString('latin1') === 'OggS' ? 'ogg' : b.subarray(0, 4).toString('latin1') === 'RIFF' ? 'wav' : b.subarray(0, 4).toString('latin1') === 'fLaC' ? 'flac' : 'mp3';
      out = `${files.size}.${ext}`; fs.writeFileSync(path.join(dir, out), b); bytes += b.length;
    } else missing.push(lump);
    files.set(key, out); return out;
  };
  const sounds = {};
  for (const [name, d] of Object.entries(defs)) {
    if (d.alias) { sounds[name] = { alias: d.alias }; continue; }
    if (!d.lump || d.lump.toLowerCase() === 'none') continue;
    const f = fileFor(d.lump); if (!f) continue;
    sounds[name] = { f, ...(d.limit ? { limit: d.limit } : {}), ...(d.volume ? { vol: d.volume } : {}), ...(d.attenuation !== undefined ? { attn: d.attenuation } : {}) };
  }
  const players = {};
  for (const [n, l] of Object.entries(player)) { if (typeof l === 'object') players[n] = l; else if (l.toLowerCase() !== 'none') { const f = fileFor(l); if (f) players[n] = { f }; } }
  fs.writeFileSync(path.join(OUT, 'sounds.json'), JSON.stringify({ sounds, randoms, players }));
  // music: reuse the Ogg pack built for the GZDoom port
  const mdir = path.join(OUT, 'music'); fs.mkdirSync(mdir, { recursive: true });
  const packPath = path.resolve(HERE, '../../site/data/pv-music.pk3');
  const music = {}; let mbytes = 0;
  if (fs.existsSync(packPath)) {
    const pk = readZip(fs.readFileSync(packPath));
    for (const [p, e] of pk) {
      if (!p.toLowerCase().startsWith('music/') || p.endsWith('/')) continue;
      const name = p.slice(6).toUpperCase(), b = e.get(); if (!b.length) continue;
      const file = name.replace(/[^A-Z0-9_]/g, '_') + '.ogg';
      fs.writeFileSync(path.join(mdir, file), b); music[name] = file; mbytes += b.length;
    }
  }
  fs.writeFileSync(path.join(OUT, 'music.json'), JSON.stringify(music));
  log('sounds', Object.keys(sounds).length, 'names,', files.size, 'files,', (bytes / 1e6).toFixed(1) + 'MB;', 'missing', missing.length, missing.slice(0, 8).join(' '), '| music', Object.keys(music).length, 'tracks', (mbytes / 1e6).toFixed(1) + 'MB');
}

// ---- LANGUAGE (English strings; GZDoom base first, then the mod) -----------------------------
{
  const gz = readZip(fs.readFileSync(path.join(SRC, 'gzdoom.pk3')));
  const lang = {};
  const parse = (text) => {
    text = text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    let on = true;
    const re = /\[([^\]]*)\]|([A-Za-z0-9_$.]+)\s*=\s*((?:"(?:[^"\\]|\\.)*"\s*)+);/g; let m;
    while ((m = re.exec(text))) {
      if (m[1] !== undefined) { const ids = m[1].toLowerCase().split(/\s+/); on = ids.some((x) => x === 'enu' || x === 'en' || x === 'default' || x === '*'); continue; }
      if (!on) continue;
      const val = [...m[3].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]).join('').replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      lang[m[2].toUpperCase()] = val;
    }
  };
  // language.csv: Identifier, Remarks, Filter, default(English), ...; game filters override
  {
    const t = gz.get('language.csv').get().toString('utf8'), rows = []; let row = [], f = '', q = false;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
      else if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; } else if (c === '\n') { row.push(f.replace(/\r$/, '')); rows.push(row); row = []; f = ''; } else f += c;
    }
    const head = rows[0].map((h) => h.trim().toLowerCase()), iId = head.indexOf('identifier'), iF = head.indexOf('filter'), iD = head.indexOf('default');
    const later = [];
    for (const r of rows.slice(1)) {
      const id = (r[iId] || '').trim(); if (!id) continue;
      const filt = (r[iF] || '').trim().toLowerCase(), val = (r[iD] || '').replace(/\r/g, '').replace(/\\n/g, '\n');
      if (!filt) lang[id.toUpperCase()] = val; else if (/doom/.test(filt)) later.push([id.toUpperCase(), val]);
    }
    for (const [k, v] of later) lang[k] = v;
  }
  if (gz.get('language.def')) parse(gz.get('language.def').get().toString('latin1'));
  for (const [p, e] of mod) if (/(^|\/)language(\.[a-z]+)?$/i.test(p)) parse(e.get().toString('latin1'));
  fs.writeFileSync(path.join(OUT, 'language.json'), JSON.stringify(lang));
  // TRNSLATE palette-range translations (A_SetTranslation) + the palette they index
  { const tr = modLump('TRNSLATE'); fs.writeFileSync(path.join(OUT, 'translations.json'), JSON.stringify({ palette: [...PAL.subarray(0, 768)], tables: tr ? parseTrnslate(tr.toString('latin1')) : {} })); }
  log('language', Object.keys(lang).length, 'strings');
}

// ---- HUD / menu graphics and fonts ------------------------------------------------------------
{
  const gz = readZip(fs.readFileSync(path.join(SRC, 'gzdoom.pk3')));
  const dir = path.join(OUT, 'gfx'); fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
  const gfx = {};
  const put = (name, b) => {
    name = name.toUpperCase().replace(/\.(PNG|LMP)$/, '');
    if (!b || !b.length || gfx[name]) return;
    let out, info = imageInfo(b);
    if (info && info.png) out = b;
    else { const pic = decodeDoomPic(Buffer.from(b), PAL); if (!pic) return; out = encodePNG(pic.w, pic.h, pic.rgba, pic.ox, pic.oy); info = pic; }
    fs.writeFileSync(path.join(dir, name + '.png'), out);
    gfx[name] = [info.w, info.h, info.ox, info.oy];
  };
  for (const [p, e] of mod) if (/^graphics\/[^/]+$/i.test(p)) put(lumpName(p), e.get());
  for (const n of ['stfbany', 'stkeys6', 'stkeys7', 'stkeys8']) { const e = gz.get('graphics/' + n + '.png'); if (e) put(n, e.get()); }
  // inventory icons (sprites / graphics)
  const actors = JSON.parse(fs.readFileSync(path.join(OUT, 'actors.json')));
  for (const c of Object.values(actors.classes)) {
    const ic = c.props['inventory.icon']?.[0]; if (!ic) continue;
    const n = ic.toUpperCase(); if (gfx[n]) continue;
    const e = modNS.SPRITES?.get(n) || modNS.GRAPHICS?.get(n);
    if (e) put(n, e.get()); else { const l = iwadNS.S.get(n); if (l) put(n, l.data); }
  }
  // FON2 fonts -> atlas PNG + metrics
  const fon2 = (b) => {
    const height = b.readUInt16LE(4), first = b[6], last = b[7], constW = b[8], palSize = b[10] + 1, flags = b[11];
    let p = 12; if (flags & 1) p += 2;
    const n = last - first + 1, widths = [];
    if (constW) { const w = b.readUInt16LE(p); p += 2; for (let i = 0; i < n; i++) widths.push(w); }
    else for (let i = 0; i < n; i++) { widths.push(b.readUInt16LE(p)); p += 2; }
    const raw = b.subarray(p, p + palSize * 3); p += palSize * 3;
    // GZDoom treats FON2 colours as a luminance ramp it remaps to a text colour; store it as gray
    const lum = (i) => raw[i * 3] * 0.299 + raw[i * 3 + 1] * 0.587 + raw[i * 3 + 2] * 0.114;
    let lo = 1e9, hi = -1; for (let i = 1; i < palSize; i++) { lo = Math.min(lo, lum(i)); hi = Math.max(hi, lum(i)); }
    const pal = Buffer.alloc(palSize * 3);
    for (let i = 1; i < palSize; i++) { const g = Math.round(64 + (191 * (lum(i) - lo)) / Math.max(1, hi - lo)); pal[i * 3] = pal[i * 3 + 1] = pal[i * 3 + 2] = g; }
    const total = widths.reduce((s, w) => s + w, 0), W = Math.max(1, total + n), rgba = Buffer.alloc(W * height * 4);
    const chars = {}; let x = 0;
    for (let i = 0; i < n; i++) {
      const w = widths[i]; if (!w) continue;
      const px = Buffer.alloc(w * height); let o = 0;
      while (o < px.length) { const c = b.readInt8(p++); if (c >= 0) { for (let k = 0; k <= c && o < px.length; k++) px[o++] = b[p++]; } else if (c !== -128) { const v = b[p++]; for (let k = 0; k < 1 - c && o < px.length; k++) px[o++] = v; } }
      for (let yy = 0; yy < height; yy++) for (let xx = 0; xx < w; xx++) { const c = px[yy * w + xx]; if (!c) continue; const q = (yy * W + x + xx) * 4; rgba[q] = pal[c * 3]; rgba[q + 1] = pal[c * 3 + 1]; rgba[q + 2] = pal[c * 3 + 2]; rgba[q + 3] = 255; }
      chars[first + i] = [x, w]; x += w + 1;
    }
    return { png: encodePNG(W, height, rgba), meta: { height, chars, space: widths[32 - first] || Math.max(4, height / 3 | 0) } };
  };
  const fonts = {};
  for (const [id, lump] of [['BIGFONT', 'DBIGFONT'], ['SMALLFONT', 'SMALLFNT']]) {
    const b = modLump(lump); if (!b) continue;
    const f = fon2(Buffer.from(b)); fs.writeFileSync(path.join(dir, 'FONT_' + id + '.png'), f.png); fonts[id] = f.meta;
  }
  // gzdoom INDEXFONT: 4x6 cell sheet starting at '0'
  { const e = gz.get('fonts/indexfont/0030.png'); if (e) { const b = e.get(), info = imageInfo(b); fs.writeFileSync(path.join(dir, 'FONT_INDEXFONT.png'), b); const chars = {}; const cols = info.w / 4; for (let i = 0; i < cols * (info.h / 6); i++) chars[0x30 + i] = [(i % cols) * 4, 4, ((i / cols) | 0) * 6]; fonts.INDEXFONT = { height: 6, chars, space: 4, cell: true }; } }
  // HUDFONT_DOOM: STTNUM0-9, STTMINUS, STTPRCNT
  fonts.HUDFONT_DOOM = { glyphs: Object.fromEntries([...'0123456789'].map((d) => [d.charCodeAt(0), 'STTNUM' + d]).concat([[45, 'STTMINUS'], [37, 'STTPRCNT']])) };
  fs.writeFileSync(path.join(OUT, 'gfx.json'), JSON.stringify({ gfx, fonts }));
  log('gfx', Object.keys(gfx).length, 'images; fonts', Object.keys(fonts).join(' '));
}

// ---- skills (ZMAPINFO) -------------------------------------------------------------------------
{
  const text = modLump('ZMAPINFO').toString('latin1').replace(/\/\/.*$/gm, '');
  const skills = [];
  for (const m of text.matchAll(/^\s*skill\s+(\w+)\s*\{([^}]*)\}/gim)) {
    const s = { id: m[1] };
    for (const l of m[2].split(/\r?\n/)) {
      const kv = /^\s*(\w+)\s*(?:=\s*(.+?))?\s*$/.exec(l); if (!kv) continue;
      const k = kv[1].toLowerCase(); let v = kv[2] === undefined ? true : kv[2].replace(/^"|"$/g, '');
      if (k === 'spawnfilter') v = { baby: 1, easy: 2, normal: 3, hard: 4, nightmare: 5 }[String(v).toLowerCase()] || +v;
      else if (/factor$/.test(k)) v = +v;
      s[k] = v;
    }
    skills.push(s);
  }
  fs.writeFileSync(path.join(OUT, 'skills.json'), JSON.stringify(skills));
  log('skills', skills.map((s) => s.name).join(' | '));
}

// ---- 3D models (MODELDEF + OBJ) -------------------------------------------------------------
{
  const text = modLump('Modeldef.txt').toString('latin1').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const toks = [...text.matchAll(/"([^"]*)"|\{|\}|[^\s{}"]+/g)].map((m) => (m[1] !== undefined ? { s: m[1], q: true } : { s: m[0] }));
  const byPath = new Map(); for (const [p, e] of mod) byPath.set(p.toLowerCase(), e);
  const find = (dir, name) => byPath.get((dir ? dir.replace(/\/?$/, '/') : '') + name.toLowerCase()) || byPath.get(name.toLowerCase());
  const dir = path.join(OUT, 'models'); fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
  const meshes = new Map(), skins = new Map(), defs = {};
  const objToBin = (txt) => {
    const v = [], vt = [], out = [];
    for (const line of txt.split(/\r?\n/)) {
      const p = line.trim().split(/\s+/);
      if (p[0] === 'v') v.push([+p[1], +p[2], -(+p[3])]); // RealignVector: z *= -1
      else if (p[0] === 'vt') vt.push([+p[1], 1 - (+p[2] || 0)]); // FixUV
      else if (p[0] === 'f') {
        const idx = p.slice(1).map((s) => { const [a, b] = s.split('/'); const ai = +a, bi = +b; return [ai < 0 ? v.length + ai : ai - 1, b ? (bi < 0 ? vt.length + bi : bi - 1) : -1]; });
        for (let k = 1; k + 1 < idx.length; k++) for (const [vi, ti] of [idx[0], idx[k], idx[k + 1]]) { const P = v[vi] || [0, 0, 0], T = vt[ti] || [0, 0]; out.push(P[0], P[1], P[2], T[0], T[1]); }
      }
    }
    return Buffer.from(new Float32Array(out).buffer);
  };
  let i = 0;
  while (i < toks.length) {
    if (toks[i].s.toLowerCase() !== 'model') { i++; continue; }
    const cls = toks[i + 1].s.toLowerCase(); i += 2;
    if (toks[i]?.s !== '{') continue; i++;
    const d = { path: '', models: {}, skins: {}, scale: [1, 1, 1], offset: [0, 0, 0], angle: 0, pitch: 0, roll: 0, flags: [], frames: [] };
    while (i < toks.length && toks[i].s !== '}') {
      const k = toks[i++].s.toLowerCase(), num = () => +toks[i++].s;
      if (k === 'path') d.path = toks[i++].s;
      else if (k === 'model') { const n = num(); d.models[n] = toks[i++].s; }
      else if (k === 'skin') { const n = num(); d.skins[n] = toks[i++].s; }
      else if (k === 'scale') d.scale = [num(), num(), num()];
      else if (k === 'offset') d.offset = [num(), num(), num()];
      else if (k === 'zoffset') d.offset[2] = num();
      else if (k === 'angleoffset') d.angle = num();
      else if (k === 'pitchoffset') d.pitch = num();
      else if (k === 'rolloffset') d.roll = num();
      else if (k === 'frameindex') { const spr = toks[i++].s.toUpperCase(), fr = toks[i++].s.toUpperCase(); d.frames.push([spr, fr, num(), num()]); }
      else if (/^[a-z_]+$/.test(k)) d.flags.push(k);
    }
    i++;
    // meshes + skins for model slot 0 (all the mod uses)
    const slots = {};
    for (const [n, file] of Object.entries(d.models)) {
      const key = (d.path + '/' + file).toLowerCase();
      if (!meshes.has(key)) { const e = find(d.path, file); meshes.set(key, e ? (() => { const id = `m${meshes.size}.bin`; const b = objToBin(e.get().toString('latin1')); fs.writeFileSync(path.join(dir, id), b); return { id, tris: b.length / 60 }; })() : null); }
      const sk = d.skins[n]; let skin = null;
      if (sk) { const skey = (d.path + '/' + sk).toLowerCase(); if (!skins.has(skey)) { const e = find(d.path, sk); let id = null; if (e) { const b = e.get(); const ext = b[0] === 0x89 ? 'png' : b[0] === 0xff ? 'jpg' : 'png'; id = `s${skins.size}.${ext}`; fs.writeFileSync(path.join(dir, id), b); } skins.set(skey, id); } skin = skins.get(skey); }
      if (meshes.get(key)) slots[n] = { mesh: meshes.get(key).id, skin };
    }
    (defs[cls] ||= []).push({ slots, scale: d.scale, offset: d.offset, angle: d.angle, pitch: d.pitch, roll: d.roll, flags: d.flags, frames: d.frames });
  }
  fs.writeFileSync(path.join(OUT, 'models.json'), JSON.stringify(defs));
  const bytes = fs.readdirSync(dir).reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0);
  log('models', Object.keys(defs).length, 'classes,', [...meshes.values()].filter(Boolean).length, 'meshes,', [...skins.values()].filter(Boolean).length, 'skins,', (bytes / 1e6).toFixed(1) + 'MB; missing meshes', [...meshes].filter(([, v]) => !v).map(([k]) => k).join(' '), '| missing skins', [...skins].filter(([, v]) => !v).map(([k]) => k).join(' '));
}
