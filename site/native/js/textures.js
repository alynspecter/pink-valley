// Wall/flat textures -> a handful of WebGL2 texture arrays ("buckets", one per
// power-of-two size), so the whole level draws with one call per bucket.
// Every texture gets a global id; a small RGBA32F lookup texture maps
// id -> (bucket layer, warp, world width, world height) and is rewritten when
// animations advance, so animated walls never touch the vertex buffer.
const MAXDIM = 1024;
const p2 = (n) => { let v = 16; while (v < n && v < MAXDIM) v <<= 1; return v; };

export class Textures {
  constructor(gl) {
    this.gl = gl; this.list = []; this.byName = new Map(); this.buckets = []; this.lookup = null;
    this.anims = []; this.animClock = 0;
  }

  async load(baseUrl) {
    const [json, bin] = await Promise.all([fetch(baseUrl + 'textures.json').then((r) => r.json()), fetch(baseUrl + 'textures.bin').then((r) => r.blob())]);
    this.defs = json; this.bin = bin; this.bitmaps = new Map();
  }

  // id 0 = no texture. Flats may resolve differently from walls.
  id(name, flat = false) {
    if (!name || name === '-') return 0;
    const key = (flat && this.defs.flat[name] ? 'F:' : '') + name;
    if (this.byName.has(key)) return this.byName.get(key);
    const def = (flat && this.defs.flat[name]) || this.defs.tex[name] || this.defs.flat[name];
    if (!def) { this.byName.set(key, 0); return 0; }
    const id = this.list.length + 1;
    this.list.push({ name, key, def, id, w: def.w, h: def.h, warp: 0 });
    this.byName.set(key, id);
    return id;
  }
  get(id) { return this.list[id - 1]; }
  isSky(id) { return id && this.get(id).name === 'F_SKY1'; }

  async blobBitmap(i) {
    if (this.bitmaps.has(i)) return this.bitmaps.get(i);
    const [off, len] = this.defs.blobs[i];
    const p = createImageBitmap(this.bin.slice(off, off + len), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    this.bitmaps.set(i, p); return p;
  }

  // Pull in animation/switch frames for every texture in use, then build arrays.
  async build() {
    const gl = this.gl;
    // animation groups: all frames share one bucket size
    const groups = [];
    for (const a of this.defs.anims) {
      const baseId = this.byName.get((a.flat && this.defs.flat[a.name] ? 'F:' : '') + a.name);
      if (!baseId) continue;
      const frames = a.frames.map(([n, tics]) => [this.id(n, a.flat), tics]).filter(([id]) => id);
      if (frames.length > 1) { this.anims.push({ id: baseId, frames, cur: 0, left: frames[0][1] || 8 }); groups.push([baseId, ...frames.map((f) => f[0])]); }
    }
    for (const s of this.defs.switches) {
      const a = this.byName.get(s.name); if (!a) continue;
      const on = s.on.map(([n]) => this.id(n)).filter(Boolean);
      this.get(a).switchTo = on[0]; groups.push([a, ...on]);
      for (const o of on) if (!this.get(o).switchTo) this.get(o).switchTo = a;
    }
    for (const w of this.defs.warps) { const id = this.byName.get(w.name) || this.byName.get('F:' + w.name); if (id) this.get(id).warp = w.type === 'WARP2' ? 2 : 1; }

    for (const t of this.list) { t.bw = p2(t.def.pw); t.bh = p2(t.def.ph); }
    for (const g of groups) {
      let bw = 0, bh = 0; for (const id of g) { bw = Math.max(bw, this.get(id).bw); bh = Math.max(bh, this.get(id).bh); }
      for (const id of g) { this.get(id).bw = bw; this.get(id).bh = bh; }
    }
    const byDim = new Map();
    for (const t of this.list) { const k = t.bw + 'x' + t.bh; if (!byDim.has(k)) byDim.set(k, []); byDim.get(k).push(t); }

    const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
    const jobs = [];
    for (const [, texs] of byDim) {
      const b = { index: this.buckets.length, w: texs[0].bw, h: texs[0].bh, layers: texs.length, tex: gl.createTexture() };
      this.buckets.push(b);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, b.tex);
      const levels = Math.floor(Math.log2(Math.max(b.w, b.h))) + 1;
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels, gl.RGBA8, b.w, b.h, b.layers);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (aniso) gl.texParameterf(gl.TEXTURE_2D_ARRAY, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 4);
      texs.forEach((t, layer) => { t.bucket = b.index; t.layer = layer; jobs.push(this.render(t).then((img) => ({ b, t, img }))); });
    }
    for (const { b, t, img } of await Promise.all(jobs)) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, b.tex);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, t.layer, b.w, b.h, 1, gl.RGBA, gl.UNSIGNED_BYTE, img);
      img.close?.();
    }
    for (const b of this.buckets) { gl.bindTexture(gl.TEXTURE_2D_ARRAY, b.tex); gl.generateMipmap(gl.TEXTURE_2D_ARRAY); }
    for (const p of this.bitmaps.values()) p.then((bm) => bm.close());
    this.bitmaps.clear();

    // id -> (layer, warp, worldW, worldH)
    this.lookupW = 256; this.lookupH = Math.max(1, Math.ceil((this.list.length + 1) / 256));
    this.lookupData = new Float32Array(this.lookupW * this.lookupH * 4);
    for (const t of this.list) this.setLookup(t.id, t);
    this.lookup = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.lookup);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, this.lookupW, this.lookupH);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.uploadLookup();
  }

  setLookup(id, t) { const o = id * 4; this.lookupData[o] = t.layer; this.lookupData[o + 1] = t.warp; this.lookupData[o + 2] = t.w; this.lookupData[o + 3] = t.h; }
  uploadLookup() {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.lookup);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.lookupW, this.lookupH, gl.RGBA, gl.FLOAT, this.lookupData);
  }

  async render(t) {
    const d = t.def;
    if (d.parts.length === 1 && d.parts[0][1] === 0 && d.parts[0][2] === 0 && !d.parts[0][3]) {
      const bm = await this.blobBitmap(d.parts[0][0]);
      if (bm.width === d.pw && bm.height === d.ph) return createImageBitmap(bm, { resizeWidth: t.bw, resizeHeight: t.bh, resizeQuality: 'high', premultiplyAlpha: 'none' });
    }
    const c = new OffscreenCanvas(d.pw, d.ph), cx = c.getContext('2d');
    for (const [bi, x, y, w, h] of d.parts) { const bm = await this.blobBitmap(bi); if (w) cx.drawImage(bm, x, y, w, h); else cx.drawImage(bm, x, y); }
    return createImageBitmap(c, { resizeWidth: t.bw, resizeHeight: t.bh, resizeQuality: 'high', premultiplyAlpha: 'none' });
  }

  // Advance ANIMDEFS animations by one 35 Hz tic.
  tick() {
    let dirty = false;
    for (const a of this.anims) {
      if (--a.left > 0) continue;
      a.cur = (a.cur + 1) % a.frames.length;
      a.left = a.frames[a.cur][1] || 8;
      this.setLookup(a.id, this.get(a.frames[a.cur][0]));
      dirty = true;
    }
    if (dirty) this.uploadLookup();
  }
}

// A texture at its native size as an ImageBitmap (sky, HUD pictures).
Textures.prototype.bitmapFor = async function (name) {
  const def = this.defs.tex[name] || this.defs.flat[name];
  if (!def) return null;
  const c = new OffscreenCanvas(def.pw, def.ph), cx = c.getContext('2d');
  for (const [bi, x, y, w, h] of def.parts) { const bm = await this.blobBitmap(bi); if (w) cx.drawImage(bm, x, y, w, h); else cx.drawImage(bm, x, y); }
  return createImageBitmap(c);
};
