// MODELDEF models (OBJ, converted to triangle lists). Placement follows GZDoom's
// RenderModel() matrix chain; lighting is the same software-light formula as
// sprites. Instances of the same mesh+skin are drawn with one instanced call.

const VS = `#version 300 es
precision highp float; precision highp int;
layout(location=0) in vec3 aPos;
layout(location=1) in vec2 aUV;
layout(location=2) in vec4 aM0; layout(location=3) in vec4 aM1; layout(location=4) in vec4 aM2; layout(location=5) in vec4 aM3;
layout(location=6) in vec2 aSecAlpha;
uniform mat4 uVP; uniform highp sampler2D uSectors; uniform float uLevelFog; uniform float uExtraLight;
out vec3 vWorld; out vec2 vUV;
flat out float vLight; flat out vec3 vColor; flat out vec4 vFog; flat out float vAlpha;
ivec2 at(int i, int w) { return ivec2(i % w, i / w); }
void main() {
  int sec = int(aSecAlpha.x);
  vec4 s0 = texelFetch(uSectors, at(sec * 3, 3072), 0);
  vec4 s1 = texelFetch(uSectors, at(sec * 3 + 1, 3072), 0);
  vec4 s2 = texelFetch(uSectors, at(sec * 3 + 2, 3072), 0);
  float L = clamp(s0.x + uExtraLight, 0.0, 255.0); float density = 0.0;
  if (s2.w > 0.5) density = s0.y != 0.0 ? s0.y : (uLevelFog != 0.0 ? uLevelFog : (s0.x < 248.0 ? clamp(255.0 - s0.x, 30.0, 255.0) : 0.0));
  vLight = L; vColor = s1.rgb; vFog = vec4(s2.rgb, density * (-1.442692 / 64000.0)); vAlpha = aSecAlpha.y;
  vec4 w = mat4(aM0, aM1, aM2, aM3) * vec4(aPos, 1.0);
  vWorld = w.xyz; vUV = aUV;
  gl_Position = uVP * w;
}`;
const FS = `#version 300 es
precision highp float;
in vec3 vWorld; in vec2 vUV;
flat in float vLight; flat in vec3 vColor; flat in vec4 vFog; flat in float vAlpha;
uniform sampler2D uTex; uniform vec3 uCam; uniform float uGlobVis;
uniform vec4 uCMStart; uniform vec3 uCMRange;
out vec4 frag;
void main() {
  vec4 t = texture(uTex, vUV);
  if (t.a < 0.5) discard;
  if (uCMStart.w > 0.5) { float g = dot(t.rgb, vec3(0.3, 0.56, 0.14)); frag = vec4(clamp(uCMStart.rgb + g * uCMRange, 0.0, 1.0), t.a * vAlpha); return; }
  float dist = distance(vWorld, uCam);
  float vis = min(uGlobVis / max(dist, 0.0001), 24.0 / 32.0);
  float shade = 2.0 - (vLight + 12.0) / 128.0;
  float cm = clamp((shade - vis) * 31.0, 0.0, 31.0);
  vec3 c = t.rgb * vColor * (1.0 - cm / 32.0);
  if (vFog.w != 0.0) c = mix(vFog.rgb, c, exp2(vFog.w * max(16.0, dist)));
  frag = vec4(c, t.a * vAlpha);
}`;

const D2R = Math.PI / 180;
// column-major 4x4 helpers (VSMatrix semantics: every op multiplies on the right)
const mul = (a, b) => { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; } return o; };
const T = (x, y, z) => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
const S = (x, y, z) => new Float32Array([x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1]);
const R = (deg, x, y, z) => { // glRotate
  const a = deg * D2R, c = Math.cos(a), s = Math.sin(a), t = 1 - c;
  return new Float32Array([t * x * x + c, t * x * y + s * z, t * x * z - s * y, 0, t * x * y - s * z, t * y * y + c, t * y * z + s * x, 0, t * x * z + s * y, t * y * z - s * x, t * z * z + c, 0, 0, 0, 0, 1]);
};
// GZDoom GL space (x, height, y) -> Doom (x, y, z)
const GL2DOOM = new Float32Array([1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1]);

export class Models {
  constructor(gl, compile, base) {
    this.gl = gl; this.base = base; this.prog = compile(gl, VS, FS);
    this.defs = {}; this.meshes = new Map(); this.skins = new Map();
    this.inst = new Float32Array(18 * 256); this.instBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf); gl.bufferData(gl.ARRAY_BUFFER, this.inst.byteLength, gl.DYNAMIC_DRAW);
    this.stats = 0;
  }
  async load() { this.defs = await fetch(this.base + 'models.json').then((r) => r.json()); }

  // model frame for an actor's current sprite/frame (GZDoom FindModelFrame: exact class)
  frameFor(a) {
    const list = this.defs[a.cls]; if (!list) return null;
    for (const d of list) for (const f of d.frames) if (f[0] === a.sprite && f[1] === a.frame) { const slot = d.slots[f[2]]; return slot ? { d, slot } : null; }
    return null;
  }
  hasModels(cls) { return !!this.defs[cls]; }
  // fetch meshes/skins used by a class (called when the class spawns)
  loadClass(cls) {
    for (const d of this.defs[cls] || []) for (const s of Object.values(d.slots)) { this.mesh(s.mesh); if (s.skin) this.skin(s.skin); }
  }
  mesh(id) {
    let m = this.meshes.get(id); if (m) return m.ready ? m : null;
    m = { ready: false }; this.meshes.set(id, m);
    fetch(this.base + 'models/' + id).then((r) => r.arrayBuffer()).then((ab) => {
      const gl = this.gl; m.count = ab.byteLength / 20;
      m.vao = gl.createVertexArray(); gl.bindVertexArray(m.vao);
      m.vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, m.vbo); gl.bufferData(gl.ARRAY_BUFFER, ab, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
      for (let i = 0; i < 4; i++) { gl.enableVertexAttribArray(2 + i); gl.vertexAttribPointer(2 + i, 4, gl.FLOAT, false, 72, i * 16); gl.vertexAttribDivisor(2 + i, 1); }
      gl.enableVertexAttribArray(6); gl.vertexAttribPointer(6, 2, gl.FLOAT, false, 72, 64); gl.vertexAttribDivisor(6, 1);
      gl.bindVertexArray(null); m.ready = true;
    }).catch(() => {});
    return null;
  }
  skin(id) {
    let s = this.skins.get(id); if (s) return s.ready ? s : null;
    s = { ready: false }; this.skins.set(id, s);
    fetch(this.base + 'models/' + id).then((r) => r.blob()).then((b) => createImageBitmap(b)).then((bmp) => {
      const gl = this.gl; s.tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, s.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      s.ready = true;
    }).catch(() => {});
    return null;
  }

  // GZDoom RenderModel(): object -> world matrix, then converted to Doom axes
  matrix(a, d) {
    const deg = (a.angle || 0) / D2R, pitch = -((a.pitch || 0) / D2R), roll = (a.roll || 0) / D2R;
    const sx = a.scaleX * d.scale[0], sy = a.scaleX * d.scale[1], sz = a.scaleY * d.scale[2];
    let m = T(a.x, a.z, a.y);
    m = mul(m, R(-deg, 0, 1, 0)); m = mul(m, R(pitch, 0, 0, 1)); m = mul(m, R(-roll, 1, 0, 0));
    m = mul(m, S(sx, sz, sy));
    m = mul(m, T(d.offset[0] / d.scale[0], d.offset[2] / d.scale[2], d.offset[1] / d.scale[1]));
    m = mul(m, R(-d.angle, 0, 1, 0)); m = mul(m, R(d.pitch, 0, 0, 1)); m = mul(m, R(-d.roll, 1, 0, 0));
    m = mul(m, S(1, 1 / 1.2, 1)); // pixel-stretch compensation (getAspectFactor 1 / pixelstretch 1.2)
    return mul(GL2DOOM, m);
  }

  // draw all visible model actors; returns the set of actors drawn (sprites skip them)
  draw(world, cam, VP, renderer, level) {
    const gl = this.gl, p = this.prog, groups = new Map();
    const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
    for (const a of world.actors) {
      a.modelDrawn = false;
      if (!a.alive || a.player || !this.defs[a.cls] || a.flags.invisible || a.renderStyle === 'none') continue;
      const mf = this.frameFor(a); if (!mf) continue;
      a.modelDrawn = true;
      const dx = a.x - cam.x, dy = a.y - cam.y;
      if (dx * cy + dy * sy < -512) continue;
      const mesh = this.mesh(mf.slot.mesh), skin = mf.slot.skin ? this.skin(mf.slot.skin) : null;
      if (!mesh || !skin) continue;
      const key = mf.slot.mesh + '|' + mf.slot.skin;
      let g = groups.get(key); if (!g) { g = { mesh, skin, list: [] }; groups.set(key, g); }
      if (!a.modelMat || a.modelMatKey !== a.x + ',' + a.y + ',' + a.z + ',' + a.angle + ',' + (a.pitch || 0) + ',' + (a.roll || 0) + mf.d.frames.length) {
        a.modelMat = this.matrix(a, mf.d); a.modelMatKey = a.x + ',' + a.y + ',' + a.z + ',' + a.angle + ',' + (a.pitch || 0) + ',' + (a.roll || 0) + mf.d.frames.length;
      }
      g.list.push(a);
    }
    this.stats = 0;
    if (!groups.size) return;
    gl.useProgram(p.p);
    gl.uniformMatrix4fv(p.u.uVP, false, VP); gl.uniform3f(p.u.uCam, cam.x, cam.y, cam.z);
    gl.uniform1f(p.u.uGlobVis, 40); gl.uniform1f(p.u.uLevelFog, level.levelFogDensity); renderer.setLook?.(p);
    gl.uniform1i(p.u.uTex, 0); gl.uniform1i(p.u.uSectors, 2);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, renderer.secTex); gl.activeTexture(gl.TEXTURE0);
    // one upload for every instance this frame (orphaned buffer), then each group points
    // its per-instance attributes at its own slice: no buffer reuse between draws, so no stalls
    let total = 0; for (const g of groups.values()) total += g.list.length;
    if (this.inst.length < total * 18) this.inst = new Float32Array(total * 18 * 2);
    let k = 0;
    for (const g of groups.values()) { g.base = k; for (const a of g.list) { this.inst.set(a.modelMat, k * 18); this.inst[k * 18 + 16] = a.sector < 0 ? 0 : a.sector; this.inst[k * 18 + 17] = a.alpha ?? 1; k++; } }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.inst.subarray(0, total * 18), gl.STREAM_DRAW);
    for (const g of groups.values()) {
      gl.bindVertexArray(g.mesh.vao);
      const off = g.base * 72;
      for (let i = 0; i < 4; i++) gl.vertexAttribPointer(2 + i, 4, gl.FLOAT, false, 72, off + i * 16);
      gl.vertexAttribPointer(6, 2, gl.FLOAT, false, 72, off + 64);
      gl.bindTexture(gl.TEXTURE_2D, g.skin.tex);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, g.mesh.count, g.list.length);
      this.stats += g.list.length; renderer.stats.draws++;
    }
    gl.bindVertexArray(null);
  }
}
