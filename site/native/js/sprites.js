// Sprite frames: fetched per sprite prefix from packed chunks, shelf-packed
// into 2048x2048 layers of one texture array, drawn as camera-facing quads
// built on the CPU each frame (one draw call for all sprites).
const PAGE = 2048;

const SPRITE_VS = `#version 300 es
precision highp float; precision highp int;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aUV;
layout(location=2) in uvec2 aSecFlags;
layout(location=3) in float aAlpha;
uniform mat4 uVP;
uniform highp sampler2D uSectors;
uniform float uLevelFog;
out vec3 vWorld; out vec3 vUV;
flat out float vLight; flat out vec3 vColor; flat out vec4 vFog; flat out float vAlpha;
ivec2 at(int i, int w) { return ivec2(i % w, i / w); }
void main() {
  int sec = int(aSecFlags.x);
  vec4 s0 = texelFetch(uSectors, at(sec * 3, 3072), 0);
  vec4 s1 = texelFetch(uSectors, at(sec * 3 + 1, 3072), 0);
  vec4 s2 = texelFetch(uSectors, at(sec * 3 + 2, 3072), 0);
  bool foggy = s2.w > 0.5;
  float L = s0.x; vec3 color = s1.rgb; float density = 0.0;
  if (foggy) density = s0.y != 0.0 ? s0.y : (uLevelFog != 0.0 ? uLevelFog : (s0.x < 248.0 ? clamp(255.0 - s0.x, 30.0, 255.0) : 0.0));
  if ((aSecFlags.y & 1u) != 0u) { L = 255.0; color = vec3(1.0); density = 0.0; }
  vLight = L; vColor = color; vFog = vec4(s2.rgb, density * (-1.442692 / 64000.0)); vAlpha = aAlpha;
  vWorld = aPos; vUV = aUV;
  gl_Position = uVP * vec4(aPos, 1.0);
}`;
const SPRITE_FS = `#version 300 es
precision highp float; precision highp sampler2DArray;
in vec3 vWorld; in vec3 vUV;
flat in float vLight; flat in vec3 vColor; flat in vec4 vFog; flat in float vAlpha;
uniform sampler2DArray uTex; uniform vec3 uCam; uniform float uGlobVis; uniform float uAlphaTest;
out vec4 frag;
void main() {
  vec4 t = texture(uTex, vUV);
  if (t.a <= uAlphaTest) discard;
  float dist = distance(vWorld, uCam);
  float vis = min(uGlobVis / max(dist, 0.0001), 24.0 / 32.0);
  float shade = 2.0 - (vLight + 12.0) / 128.0;
  float cm = clamp((shade - vis) * 31.0, 0.0, 31.0);
  vec3 c = t.rgb * vColor * (1.0 - cm / 32.0);
  if (vFog.w != 0.0) c = mix(vFog.rgb, c, exp2(vFog.w * max(16.0, dist)));
  frag = vec4(c, t.a * vAlpha);
}`;

export class Sprites {
  constructor(gl, compile) {
    this.gl = gl; this.prog = compile(gl, SPRITE_VS, SPRITE_FS);
    this.frames = new Map(); // prefix -> {letter -> [8 rotations of {u0,v0,u1,v1,layer,w,h,ox,oy,mirror}]}
    this.maxQuads = 8192;
    this.vdata = new Float32Array(this.maxQuads * 4 * 8);
    this.u32 = new Uint32Array(this.vdata.buffer);
    this.vao = gl.createVertexArray(); gl.bindVertexArray(this.vao);
    this.vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.vdata.byteLength, gl.STREAM_DRAW);
    const S = 32;
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, S, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, S, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribIPointer(2, 2, gl.UNSIGNED_SHORT, S, 24);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.FLOAT, false, S, 28);
    const idx = new Uint16Array(0); // quads use their own index buffer (uint32 for >16k verts)
    const qi = new Uint32Array(this.maxQuads * 6);
    for (let q = 0; q < this.maxQuads; q++) qi.set([q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3], q * 6);
    this.ibo = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, qi, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    void idx;
  }

  async loadIndex(url) { this.base = url; this.index = await fetch(url + 'sprites.json').then((r) => r.json()); }

  // Load every frame of the given sprite prefixes into the atlas.
  async load(prefixes) {
    const gl = this.gl;
    const want = [...new Set(prefixes)].filter((p) => this.index[p] && !this.frames.has(p));
    const files = [...new Set(want.map((p) => this.index[p].file))];
    const blobs = new Map(await Promise.all(files.map(async (f) => [f, await fetch(this.base + 'sprites/' + f).then((r) => r.blob())])));
    const items = [];
    for (const p of want) {
      const e = this.index[p], blob = blobs.get(e.file);
      for (const [name, [off, len, w, h, ox, oy]] of Object.entries(e.lumps)) items.push({ p, name, w, h, ox, oy, bm: createImageBitmap(blob.slice(off, off + len), { premultiplyAlpha: 'none' }) });
    }
    // shelf packing, tallest first
    items.sort((a, b) => b.h - a.h || b.w - a.w);
    const pages = this.pages || (this.pages = []);
    let page = pages.length ? pages[pages.length - 1] : null;
    const newPage = () => { page = { x: 0, y: 0, rowH: 0, canvas: null, items: [] }; pages.push(page); };
    if (!page) newPage();
    for (const it of items) {
      const w = Math.min(it.w, PAGE) + 2, h = Math.min(it.h, PAGE) + 2;
      if (page.x + w > PAGE) { page.x = 0; page.y += page.rowH; page.rowH = 0; }
      if (page.y + h > PAGE) newPage();
      it.page = pages.indexOf(page); it.px = page.x + 1; it.py = page.y + 1;
      page.x += w; page.rowH = Math.max(page.rowH, h); page.items.push(it);
    }
    // (re)build the texture array
    if (this.tex) gl.deleteTexture(this.tex);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tex);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, PAGE, PAGE, pages.length);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    for (const [li, pg] of pages.entries()) {
      if (!pg.canvas) { pg.canvas = new OffscreenCanvas(PAGE, PAGE); pg.ctx = pg.canvas.getContext('2d'); }
      for (const it of pg.items) if (!it.drawn) { pg.ctx.drawImage(await it.bm, it.px, it.py); it.drawn = true; (await it.bm).close(); }
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, li, PAGE, PAGE, 1, gl.RGBA, gl.UNSIGNED_BYTE, pg.canvas);
    }
    // frame tables
    const ROT = '0123456789ABCDEFG';
    for (const it of items) {
      if (!this.frames.has(it.p)) this.frames.set(it.p, {});
      const tab = this.frames.get(it.p);
      const info = { u0: it.px / PAGE, v0: it.py / PAGE, u1: (it.px + it.w) / PAGE, v1: (it.py + it.h) / PAGE, layer: it.page, w: it.w, h: it.h, ox: it.ox, oy: it.oy };
      const put = (letter, rotCh, mirror) => {
        const r = ROT.indexOf(rotCh); if (r < 0) return;
        const arr = tab[letter] || (tab[letter] = new Array(8).fill(null));
        if (r === 0) { for (let k = 0; k < 8; k++) if (!arr[k] || arr[k].rot0) arr[k] = { ...info, mirror: false, rot0: true }; }
        else if (r <= 8) arr[r - 1] = { ...info, mirror };
      };
      put(it.name[4], it.name[5], false);
      if (it.name.length >= 8) put(it.name[6], it.name[7], true);
    }
  }

  frame(sprite, letter, rot) { const t = this.frames.get(sprite); if (!t) return null; const r = t[letter]; return r ? r[rot] || r[0] : null; }
}
