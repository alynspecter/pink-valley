// WebGL2 renderer. The level is one vertex buffer + one index buffer; a frame
// is a few draw calls per pass (one per texture bucket). Lighting and fog
// reproduce GZDoom's "software" light mode (gl_lightmode 1, gl_fogmode 2).
import { VSTRIDE, PASS } from './level.js';

const WORLD_VS = `#version 300 es
precision highp float; precision highp int;
layout(location=0) in vec3 aPos;
layout(location=1) in vec2 aUV;
layout(location=2) in uvec2 aTexSec;
layout(location=3) in int aRel;
layout(location=4) in uint aFlags;
layout(location=5) in uint aScroll;
uniform mat4 uVP;
uniform highp sampler2D uTexInfo;
uniform highp sampler2D uSectors;
uniform highp sampler2D uScroll;
uniform float uLevelFog;
uniform float uExtraLight;
uniform vec3 uCam;
out vec3 vWorld;
out vec2 vUV;
flat out float vLayer;
flat out float vWarp;
flat out float vLight;
flat out vec3 vColor;
flat out vec4 vFog;
ivec2 at(int i, int w) { return ivec2(i % w, i / w); }
void main() {
  int tex = int(aTexSec.x), sec = int(aTexSec.y);
  vec4 ti = texelFetch(uTexInfo, at(tex, 256), 0);
  vec4 s0 = texelFetch(uSectors, at(sec * 3, 3072), 0);
  vec4 s1 = texelFetch(uSectors, at(sec * 3 + 1, 3072), 0);
  vec4 s2 = texelFetch(uSectors, at(sec * 3 + 2, 3072), 0);
  vec2 sc = texelFetch(uScroll, at(int(aScroll), 4096), 0).xy;
  vUV = aUV + sc / ti.zw;
  vLayer = ti.x; vWarp = ti.y;
  bool foggy = s2.w > 0.5;
  float L;
  if ((aFlags & 2u) != 0u) L = float(aRel);
  else {
    float rel = float(aRel);
    if (!foggy) { if ((aFlags & 4u) != 0u) rel -= 8.0; else if ((aFlags & 8u) != 0u) rel += 8.0; }
    L = s0.x + rel;
  }
  L = clamp(L + uExtraLight, 0.0, 255.0);
  vec3 color = s1.rgb;
  float density = 0.0;
  if (foggy) {
    density = s0.y != 0.0 ? s0.y : (uLevelFog != 0.0 ? uLevelFog : (s0.x < 248.0 ? clamp(255.0 - s0.x, 30.0, 255.0) : 0.0));
  }
  if ((aFlags & 1u) != 0u) { L = 255.0; color = vec3(1.0); density = 0.0; }
  vLight = L; vColor = color;
  vFog = vec4(s2.rgb, density * (-1.442692 / 64000.0));
  vWorld = aPos;
  gl_Position = uVP * vec4(aPos, 1.0);
  if (((aFlags & 16u) != 0u && uCam.z <= aPos.z) || ((aFlags & 32u) != 0u && uCam.z >= aPos.z)) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`;

const WORLD_FS = `#version 300 es
precision highp float; precision highp sampler2DArray;
in vec3 vWorld;
in vec2 vUV;
flat in float vLayer;
flat in float vWarp;
flat in float vLight;
flat in vec3 vColor;
flat in vec4 vFog;
uniform sampler2DArray uTex;
uniform vec3 uCam;
uniform float uGlobVis;
uniform float uTime;
uniform float uAlpha;
uniform float uAlphaTest;
uniform vec4 uCMStart; uniform vec3 uCMRange;
out vec4 frag;
void main() {
  vec2 uv = vUV;
  if (vWarp > 0.5) {
    const float pi = 3.14159265;
    vec2 o = vec2(sin(pi * 2.0 * (uv.y + uTime * 0.125)) * 0.1, sin(pi * 2.0 * (uv.x + uTime * 0.125)) * 0.1);
    uv += o;
  }
  vec4 t = texture(uTex, vec3(uv, vLayer));
  if (t.a <= uAlphaTest) discard;
  if (uCMStart.w > 0.5) { float g = dot(t.rgb, vec3(0.3, 0.56, 0.14)); frag = vec4(clamp(uCMStart.rgb + g * uCMRange, 0.0, 1.0), t.a * uAlpha); return; }
  float dist = distance(vWorld, uCam);
  // R_ZDoomColormap / R_DoomLightingEquation (no banding)
  float vis = min(uGlobVis / max(dist, 0.0001), 24.0 / 32.0);
  float shade = 2.0 - (vLight + 12.0) / 128.0;
  float cm = clamp((shade - vis) * 31.0, 0.0, 31.0);
  vec3 c = t.rgb * vColor * (1.0 - cm / 32.0);
  if (vFog.w != 0.0) c = mix(vFog.rgb, c, exp2(vFog.w * max(16.0, dist)));
  frag = vec4(c, t.a * uAlpha);
}`;

const SKY_VS = `#version 300 es
layout(location=0) in vec3 aPos;
uniform mat4 uVP;
out vec3 vWorld;
void main() { vWorld = aPos; gl_Position = uVP * vec4(aPos, 1.0); }`;
const SKY_FS = `#version 300 es
precision highp float;
in vec3 vWorld;
uniform sampler2D uSky;
uniform vec3 uCam;
uniform vec2 uSkyScale;
out vec4 frag;
void main() {
  vec3 d = normalize(vWorld - uCam);
  float yaw = atan(d.y, d.x);
  float u = -yaw / 6.2831853 * uSkyScale.x;
  float v = clamp(0.5 - d.z * 1.2 * uSkyScale.y, 0.0, 1.0);
  frag = vec4(texture(uSky, vec2(u, v)).rgb, 1.0);
}`;

export function compile(gl, vs, fs) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name] = gl.getUniformLocation(p, a.name); }
  return { p, u };
}

export class Renderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: true, stencil: true, powerPreference: 'high-performance' });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl; this.canvas = canvas;
    gl.getExtension('EXT_color_buffer_float');
    this.worldProg = compile(gl, WORLD_VS, WORLD_FS);
    this.sky = compile(gl, SKY_VS, SKY_FS);
    this.stats = { draws: 0 };
  }

  setLevel(level, textures) {
    const gl = this.gl; this.level = level; this.tx = textures;
    this.vao = gl.createVertexArray(); gl.bindVertexArray(this.vao);
    this.vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, level.vbuf, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, VSTRIDE, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, VSTRIDE, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribIPointer(2, 2, gl.UNSIGNED_SHORT, VSTRIDE, 20);
    gl.enableVertexAttribArray(3); gl.vertexAttribIPointer(3, 1, gl.SHORT, VSTRIDE, 24);
    gl.enableVertexAttribArray(4); gl.vertexAttribIPointer(4, 1, gl.UNSIGNED_SHORT, VSTRIDE, 26);
    gl.enableVertexAttribArray(5); gl.vertexAttribIPointer(5, 1, gl.UNSIGNED_INT, VSTRIDE, 28);
    let total = 0; for (const d of level.drawLists) total += d.idx.length;
    const idx = new Uint32Array(total); let o = 0;
    for (const d of level.drawLists) { d.offset = o; d.count = d.idx.length; idx.set(d.idx, o); o += d.idx.length; d.idx = null; }
    this.ibo = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    level.dirtyLo = Infinity; level.dirtyHi = -1;

    // sector data: 3 RGBA32F texels per sector
    this.secW = 3072; this.secH = Math.ceil((level.nsec * 3) / this.secW) || 1;
    this.secData = new Float32Array(this.secW * this.secH * 4);
    this.secTex = this.dataTexture(this.secW, this.secH);
    this.updateSectors();
    // scroll offsets: sides, then 2 per sector
    this.scrollN = level.m.sides + level.nsec * 2;
    this.scrollH = Math.ceil(this.scrollN / 4096) || 1;
    this.scrollData = new Float32Array(4096 * this.scrollH * 4);
    this.scrollTex = this.dataTexture(4096, this.scrollH);
    this.uploadScroll();
  }

  dataTexture(w, h) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return t;
  }

  updateSectors() {
    const L = this.level, d = this.secData;
    for (let s = 0; s < L.nsec; s++) {
      const o = s * 12, c = L.lightColor[s], f = L.fade[s];
      d[o] = L.light[s]; d[o + 1] = L.fogDensity[s];
      d[o + 4] = ((c >> 16) & 255) / 255; d[o + 5] = ((c >> 8) & 255) / 255; d[o + 6] = (c & 255) / 255;
      d[o + 8] = ((f >> 16) & 255) / 255; d[o + 9] = ((f >> 8) & 255) / 255; d[o + 10] = (f & 255) / 255; d[o + 11] = (f & 0xffffff) ? 1 : 0;
    }
    const gl = this.gl; gl.bindTexture(gl.TEXTURE_2D, this.secTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.secW, this.secH, gl.RGBA, gl.FLOAT, d);
    L.sectorsDirty = false;
  }
  uploadScroll() {
    const gl = this.gl; gl.bindTexture(gl.TEXTURE_2D, this.scrollTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4096, this.scrollH, gl.RGBA, gl.FLOAT, this.scrollData);
  }
  setScroll(slot, x, y) { this.scrollData[slot * 4] = x; this.scrollData[slot * 4 + 1] = y; this.scrollDirty = true; }

  setSky(bitmap, scaleX = 4, scaleY = 1) {
    const gl = this.gl;
    if (!this.skyTex) this.skyTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.skyTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.skyScale = [scaleX, scaleY];
    // average colour for the clear colour
    const c = new OffscreenCanvas(1, 1).getContext('2d'); c.drawImage(bitmap, 0, 0, 1, 1);
    const p = c.getImageData(0, 0, 1, 1).data; this.clearColor = [p[0] / 255, p[1] / 255, p[2] / 255];
  }

  resize() {
    const c = this.canvas, dpr = Math.min(window.devicePixelRatio || 1, this.maxDpr ?? 1);
    const w = Math.round(c.clientWidth * dpr * (this.scale || 1)), h = Math.round(c.clientHeight * dpr * (this.scale || 1));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  }

  // cam: {x,y,z,yaw,pitch} in Doom units/radians
  viewProj(cam) {
    const c = this.canvas, aspect = c.width / Math.max(1, c.height - (this.barH || 0));
    const fovRatio = aspect >= 1.333 ? 1.333 : aspect;
    cam.fovK = (aspect / fovRatio) * 1.05 + 0.05; // tan(half horizontal fov) + margin, for sprite culling
    const fovy = 2 * Math.atan(Math.tan((90 * Math.PI) / 360) / fovRatio);
    const f = 1 / Math.tan(fovy / 2), near = 2, far = 40000;
    const P = [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0];
    // view: Doom (x east, y north, z up) -> GL (x right, y up, -z forward), z stretched by 1.2 around the eye
    const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
    const S = 1.2;
    // right = (sy, -cy, 0); up0 = (0,0,1); fwd0 = (cy, sy, 0)
    // after pitch: fwd = fwd0*cp + up0*sp, up = up0*cp - fwd0*sp
    const r = [sy, -cy, 0];
    const u = [-cy * sp, -sy * sp, cp];
    const fw = [cy * cp, sy * cp, sp];
    // rows of view rotation applied to (x-cx, y-cy, (z-cz)*S)
    const V = [
      r[0], u[0], -fw[0], 0,
      r[1], u[1], -fw[1], 0,
      r[2] * S, u[2] * S, -fw[2] * S, 0,
      0, 0, 0, 1,
    ];
    const tx = -cam.x, ty = -cam.y, tz = -cam.z;
    V[12] = V[0] * tx + V[4] * ty + V[8] * tz; V[13] = V[1] * tx + V[5] * ty + V[9] * tz; V[14] = V[2] * tx + V[6] * ty + V[10] * tz;
    const M = new Float32Array(16);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += P[k * 4 + j] * V[i * 4 + k]; M[i * 4 + j] = s; }
    return M;
  }

  // special colormap (powerups) and extralight (weapon flashes) for every pass
  setLook(prog) {
    const gl = this.gl, cm = this.colormap;
    if (prog.u.uCMStart) { if (cm) { gl.uniform4f(prog.u.uCMStart, cm[0], cm[1], cm[2], 1); gl.uniform3f(prog.u.uCMRange, cm[3] - cm[0], cm[4] - cm[1], cm[5] - cm[2]); } else gl.uniform4f(prog.u.uCMStart, 0, 0, 0, 0); }
    if (prog.u.uExtraLight) gl.uniform1f(prog.u.uExtraLight, (this.extralight || 0) * 8);
  }
  drawSprites(cam, VP) {
    const gl = this.gl, sp = this.sprites, p = sp.prog;
    const n = this.world.emitSprites(cam, sp.vdata, sp.u32);
    this.stats.sprites = n;
    if (!n) return;
    const C = this.world.spriteCounts;
    gl.bindVertexArray(sp.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, sp.vbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, sp.vdata, 0, n * 32);
    gl.useProgram(p.p);
    gl.uniformMatrix4fv(p.u.uVP, false, VP); gl.uniform3f(p.u.uCam, cam.x, cam.y, cam.z);
    gl.uniform1f(p.u.uGlobVis, 40); gl.uniform1f(p.u.uLevelFog, this.level.levelFogDensity);
    gl.uniform1i(p.u.uTex, 0); gl.uniform1i(p.u.uSectors, 2);
    this.setLook(p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, sp.tex);
    if (C.opaque) { gl.uniform1f(p.u.uAlphaTest, 0.5); gl.drawElements(gl.TRIANGLES, C.opaque * 6, gl.UNSIGNED_INT, 0); this.stats.draws++; }
    if (C.trans || C.add) {
      gl.enable(gl.BLEND); gl.depthMask(false); gl.uniform1f(p.u.uAlphaTest, 0.004);
      if (C.trans) { gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.drawElements(gl.TRIANGLES, C.trans * 6, gl.UNSIGNED_INT, C.opaque * 24); this.stats.draws++; }
      if (C.add) { gl.blendFunc(gl.SRC_ALPHA, gl.ONE); gl.drawElements(gl.TRIANGLES, C.add * 6, gl.UNSIGNED_INT, (C.opaque + C.trans) * 24); this.stats.draws++; }
      gl.depthMask(true); gl.disable(gl.BLEND);
    }
  }

  render(cam, time) {
    const gl = this.gl, L = this.level;
    this.resize();
    if (L.dirtyHi > L.dirtyLo) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, L.dirtyLo * VSTRIDE, new Uint8Array(L.vbuf, L.dirtyLo * VSTRIDE, (L.dirtyHi - L.dirtyLo) * VSTRIDE));
      L.dirtyLo = Infinity; L.dirtyHi = -1;
    }
    if (L.sectorsDirty) this.updateSectors();
    if (this.scrollDirty) { this.uploadScroll(); this.scrollDirty = false; }
    const barH = this.barH || 0, vh = this.canvas.height - barH;
    gl.viewport(0, barH, this.canvas.width, vh);
    const cc = this.clearColor || [0, 0, 0];
    gl.clearColor(cc[0], cc[1], cc[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.disable(gl.CULL_FACE);
    const VP = this.viewProj(cam);
    this.stats.draws = 0;
    gl.bindVertexArray(this.vao);

    const w = this.worldProg;
    gl.useProgram(w.p);
    gl.uniformMatrix4fv(w.u.uVP, false, VP);
    gl.uniform3f(w.u.uCam, cam.x, cam.y, cam.z);
    gl.uniform1f(w.u.uGlobVis, 40);
    gl.uniform1f(w.u.uTime, time);
    gl.uniform1f(w.u.uLevelFog, L.levelFogDensity);
    gl.uniform1i(w.u.uTex, 0); gl.uniform1i(w.u.uTexInfo, 1); gl.uniform1i(w.u.uSectors, 2); gl.uniform1i(w.u.uScroll, 3);
    this.setLook(w);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.tx.lookup);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.secTex);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this.scrollTex);
    gl.activeTexture(gl.TEXTURE0);

    const drawPass = (pass) => {
      for (const d of L.drawLists) {
        if (d.pass !== pass || !d.count) continue;
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tx.buckets[d.bucket].tex);
        gl.drawElements(gl.TRIANGLES, d.count, gl.UNSIGNED_INT, d.offset * 4);
        this.stats.draws++;
      }
    };
    gl.uniform1f(w.u.uAlpha, 1); gl.uniform1f(w.u.uAlphaTest, -1);
    drawPass(PASS.OPAQUE);
    gl.uniform1f(w.u.uAlphaTest, 0.5);
    drawPass(PASS.MASKED);

    if (this.skyTex) {
      const s = this.sky; gl.useProgram(s.p);
      gl.uniformMatrix4fv(s.u.uVP, false, VP); gl.uniform3f(s.u.uCam, cam.x, cam.y, cam.z);
      gl.uniform2f(s.u.uSkyScale, this.skyScale[0], this.skyScale[1]);
      gl.uniform1i(s.u.uSky, 0); gl.bindTexture(gl.TEXTURE_2D, this.skyTex);
      for (const d of L.drawLists) if (d.pass === PASS.SKY && d.count) { gl.drawElements(gl.TRIANGLES, d.count, gl.UNSIGNED_INT, d.offset * 4); this.stats.draws++; }
      gl.useProgram(w.p);
    }

    if (this.world && this.models) this.models.draw(this.world, cam, VP, this, this.level);
    if (this.world && this.sprites?.tex) this.drawSprites(cam, VP);
    gl.useProgram(w.p); gl.bindVertexArray(this.vao);

    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    gl.uniform1f(w.u.uAlphaTest, 0.01);
    for (const d of L.drawLists) {
      if (d.pass !== PASS.TRANS || !d.count) continue;
      gl.uniform1f(w.u.uAlpha, 0.5);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tx.buckets[d.bucket].tex);
      gl.drawElements(gl.TRIANGLES, d.count, gl.UNSIGNED_INT, d.offset * 4);
      this.stats.draws++;
    }
    gl.depthMask(true); gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
    const pl = this.world?.player;
    if (pl && this.weaponRenderer) {
      const sec = Math.max(0, pl.mo.sector), Lv = L.light[sec], c = L.lightColor[sec];
      const shade = 2 - (Math.min(255, Lv + (this.extralight || 0) * 8) + 12) / 128, cm = Math.min(31, Math.max(0, (shade - 0.75) * 31));
      this.weaponRenderer.draw(pl.weapons, this.canvas.width, this.canvas.height, barH, 1 - cm / 32,  [((c >> 16) & 255) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255], this.frac ?? 1, this.colormap);
    }
  }
}
