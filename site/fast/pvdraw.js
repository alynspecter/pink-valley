// Pink Valley batched renderer: the JavaScript half of tools/engine/pv/pv_fast.cpp.
//
// GZDoom computes every wall, floor and sprite (positions, texture coordinates,
// light and fog values, using its own code); this file only draws them, with a
// handful of WebGL calls per frame, into GZDoom's own WebGL context. The
// shaders are GZDoom's main.vp/main.fp light, fog, glow, warp and clip-plane
// code, ported line by line.
//
// GL state contract: everything this file changes is put back before it
// returns (bindings and enables are read back cheaply; depth func/mask and
// culling go back to GZDoom's defaults; pv_fast.cpp makes GZDoom re-send its
// blend mode). Stencil state belongs to GZDoom's portal code and is left alone.
'use strict';

(function () {
  const REC = 32, REC_TEX = 8;    // floats / RGBA32F texels per surface record (PVCapture::Write)
  const RPR = 256;                // records per row of the record texture
  const REC_W = RPR * REC_TEX;
  const TI_PER_ROW = 512;         // texture info: 2 texels per texture id
  const PASS_OPAQUE = 0, PASS_MASKED = 1, PASS_SKY = 2, PASS_TRANS = 3, PASS_ADD = 4, PASS_SPLIT = 8;
  const MAX_SPRITES = 16384;
  // sprite atlas: cells start on 16-texel boundaries and keep a 16-texel
  // margin, so mip levels 1..4 of one sprite never mix with a neighbour's.
  // It starts with 2 pages and grows 2 at a time when full.
  const ATLAS = 2048, ATLAS_PAGES = 2, ATLAS_MAX_PAGES = 16, AMIPS = 4;
  // PVFrame int/float indices (pv_fast.cpp)
  const FR = {
    proj: 0, view: 16, cam: 32, globvis: 36, fogradial: 37, banded: 38, sprVerts: 39, nSprOpaque: 40, nSprTrans: 41,
    sprRecs: 42, sprRecBase: 43, sprBlend: 44, recs: 45, nRecs: 46, recsDirty: 47, texfilter: 48, timer: 49, extralight: 50,
    clip: 51, mirror: 55, pass: 56, depth: 57, dynVerts: 58, nDynVerts: 59, dynIdx: 60, nDynIdx: 61, dynGroups: 62,
    nDynGroups: 63, dynRecs: 64, nDynRecs: 65, dynSerial: 66, recRuns: 67, nRecRuns: 68, vertRuns: 69, nVertRuns: 70,
    verts: 71, animMap: 72, nAnimMap: 73, animSerial: 74, visIdx: 75, nVisIdx: 76, visGroups: 77, visSerial: 78,
    sprFirst: 79, sprCount: 80, aniso: 81, nSprRecs: 82,
  };

  let gl = null;
  let R = null;                   // GL resources, created on the first level

  // ---------------------------------------------------------------- shaders
  const WORLD_VS = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
layout(location=0) in vec3 aPos;
layout(location=1) in vec2 aUV;
layout(location=2) in float aSurf;
uniform mat4 uProj, uView;
uniform sampler2D uRecs, uTexInfo;
uniform float uExtraLight;
uniform vec4 uClipLine;
out vec3 vUVC;                    // texture coordinate, clip line distance
out vec4 vPixelPos;
out vec4 vDist;                   // glow top/bottom distance, split top/bottom distance
flat out vec4 vColor, vLightParms, vFog, vObj, vAdd, vRect, vGlowTop, vGlowBottom, vMode;
flat out float vLayer;
flat out vec3 vDyn;               // sprite light color (GZDoom's uDynLightColor)
flat out vec4 vBright;            // sprite brightmap: atlas rect
flat out float vBrightLayer;      // its atlas page, -1 = no brightmap
ivec2 recAt(int r) { return ivec2((r % ${RPR}) * ${REC_TEX}, r / ${RPR}); }
void main() {
  ivec2 b = recAt(int(aSurf + 0.5));
  vec4 t = texelFetch(uRecs, b + ivec2(5, 0), 0);
  int flags = int(t.w + 0.5);
  if ((flags & 8) != 0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }   // replaced by a dynamic surface
  vColor = texelFetch(uRecs, b, 0);
  vec4 lp = texelFetch(uRecs, b + ivec2(1, 0), 0);
  if (lp.w >= 512.0) {            // software light level: 1024 + level (+ extralight unless already included)
    float l = lp.w - 1024.0;
    if ((flags & 128) == 0) l += uExtraLight;
    lp.w = clamp(l, 0.0, 255.0) / 255.0;
  }
  vLightParms = lp;
  vFog = texelFetch(uRecs, b + ivec2(2, 0), 0);
  vObj = texelFetch(uRecs, b + ivec2(3, 0), 0);
  vAdd = texelFetch(uRecs, b + ivec2(4, 0), 0);
  vec4 m0 = texelFetch(uRecs, b + ivec2(6, 0), 0);   // texture matrix row 0, extension record
  vec4 m1 = texelFetch(uRecs, b + ivec2(7, 0), 0);   // texture matrix row 1, warp speed
  int tid = int(t.x + 0.5);
  ivec2 tb = ivec2((tid % ${TI_PER_ROW}) * 2, tid / ${TI_PER_ROW});
  vec4 ti0 = texelFetch(uTexInfo, tb, 0), ti1 = texelFetch(uTexInfo, tb + ivec2(1, 0), 0);
  vLayer = ti0.x;
  vRect = vec4(ti0.yz, ti1.xy);
  vMode = vec4(t.y, t.z, t.w, m1.w);                 // texture mode, alpha threshold, flags, warp speed
  vec2 uv = vec2(dot(m0.xyz, vec3(aUV, 1.0)), dot(m1.xyz, vec3(aUV, 1.0)));
  vDist = vec4(1.0e7);
  vGlowTop = vec4(0.0); vGlowBottom = vec4(0.0);
  vDyn = vec3(0.0);
  vBright = vec4(0.0); vBrightLayer = -1.0;
  int ext = int(floor(m0.w + 0.5));
  if (ext >= 0) {
    ivec2 e = recAt(ext);
    vGlowTop = texelFetch(uRecs, e, 0);
    vGlowBottom = texelFetch(uRecs, e + ivec2(1, 0), 0);
    if (vGlowTop.a > 0.0 || vGlowBottom.a > 0.0) {
      vec4 gt = texelFetch(uRecs, e + ivec2(2, 0), 0), gb = texelFetch(uRecs, e + ivec2(3, 0), 0);
      vDist.x = (gt.w + gt.x * aPos.x + gt.y * aPos.z) * gt.z - aPos.y;
      vDist.y = aPos.y - (gb.w + gb.x * aPos.x + gb.y * aPos.z) * gb.z;
    }
    vec4 e6 = texelFetch(uRecs, e + ivec2(6, 0), 0);
    vDyn = e6.rgb;
    int bid = int(e6.w + 0.5) - 1;
    if (bid >= 0) {
      ivec2 bb = ivec2((bid % ${TI_PER_ROW}) * 2, bid / ${TI_PER_ROW});
      vec4 b0 = texelFetch(uTexInfo, bb, 0), b1 = texelFetch(uTexInfo, bb + ivec2(1, 0), 0);
      if (b1.x > 0.0) { vBright = vec4(b0.yz, b1.xy); vBrightLayer = b0.x; }   // (no room in the atlas: none)
    }
    vec4 st = texelFetch(uRecs, e + ivec2(4, 0), 0), sb = texelFetch(uRecs, e + ivec2(5, 0), 0);
    if (sb.z != 0.0) {
      vDist.z = (st.w + st.x * aPos.x + st.y * aPos.z) * st.z - aPos.y;
      vDist.w = aPos.y - (sb.w + sb.x * aPos.x + sb.y * aPos.z) * sb.z;
    }
  }
  float clip = uClipLine.x > -1000000.0 ? -((aPos.z - uClipLine.y) * uClipLine.z + (uClipLine.x - aPos.x) * uClipLine.w) + 1.0 / 32768.0 : 1.0;
  vUVC = vec3(uv, clip);
  vec4 eye = uView * vec4(aPos, 1.0);
  vPixelPos = vec4(aPos, -eye.z / eye.w);
  gl_Position = uProj * eye;
}`;

  // opts: alpha (alpha test), clip (clip line and light split planes), depth (depth only)
  const WORLD_FS = (opts) => `#version 300 es
precision highp float; precision highp int; precision highp sampler2DArray;
in vec3 vUVC;
in vec4 vPixelPos;
in vec4 vDist;
flat in vec4 vColor, vLightParms, vFog, vObj, vAdd, vRect, vGlowTop, vGlowBottom, vMode;
flat in float vLayer;
flat in vec3 vDyn;
flat in vec4 vBright;
flat in float vBrightLayer;
uniform sampler2DArray uTex;
uniform vec3 uCam;
uniform float uGlobVis, uTimer;
uniform int uFogRadial, uBanded, uSprite;
out vec4 fragColor;

float grayscale(vec4 c) { return dot(c.rgb, vec3(0.3, 0.56, 0.14)); }
vec4 desaturate(vec4 c) {
  if (vAdd.a != 0.0) { float g = grayscale(c); return mix(c, vec4(g, g, g, c.a), vAdd.a); }
  return c;
}

// func_warp1.fp / func_warp2.fp
vec2 warp(vec2 st, int flags) {
  const float pi2 = 6.28318530717958647692;
  float t = uTimer * vMode.w;
  if ((flags & 16) != 0) {
    return st + vec2(sin(pi2 * (st.y + t * 0.125)), sin(pi2 * (st.x + t * 0.125))) * 0.1;
  }
  if ((flags & 32) != 0) {
    vec2 o;
    o.y = 0.5 + sin(pi2 * (st.y + t * 0.61 + 900.0 / 8192.0)) + sin(pi2 * (st.x * 2.0 + t * 0.36 + 300.0 / 8192.0));
    o.x = 0.5 + sin(pi2 * (st.y + t * 0.49 + 700.0 / 8192.0)) + sin(pi2 * (st.x * 2.0 + t * 0.49 + 1200.0 / 8192.0));
    return st + o * 0.025;
  }
  return st;
}

vec4 getTexel(vec2 st) {
  vec2 uv = st;
  if (uSprite == 1) {
    uv = vRect.xy + clamp(uv, 0.0, 1.0) * vRect.zw;
  } else {
    int cf = int(vMode.z + 0.5);
    if ((cf & 48) != 0) { st = warp(st, cf); uv = st; }
    vec2 ts = vec2(textureSize(uTex, 0).xy);
    if ((cf & 1) != 0) uv.x = clamp(uv.x, 0.5 / ts.x, 1.0 - 0.5 / ts.x);
    if ((cf & 2) != 0) uv.y = clamp(uv.y, 0.5 / ts.y, 1.0 - 0.5 / ts.y);
  }
  vec4 texel = texture(uTex, vec3(uv, vLayer));
  int tm = int(vMode.x + 0.5);
  if (tm == 1) texel.rgb = vec3(1.0);
  else if (tm == 2) texel.a = 1.0;
  else if (tm == 3) texel = vec4(1.0 - texel.r, 1.0 - texel.b, 1.0 - texel.g, texel.a);
  else if (tm == 4) { float g = grayscale(texel); texel = vec4(1.0, 1.0, 1.0, g * texel.a); }
  else if (tm == 5) { if (st.t < 0.0 || st.t > 1.0) texel.a = 0.0; }
  else if (tm == 6) texel = vec4(1.0 - texel.r, 1.0 - texel.b, 1.0 - texel.g, 1.0);
  texel.rgb += vAdd.rgb;
  texel *= vObj;
  return desaturate(texel);
}

float R_DoomLightingEquation(float light) {
  float z = uFogRadial == 1 ? distance(vPixelPos.xyz, uCam) : vPixelPos.w;
  float L = light * 255.0;
  float vis = min(uGlobVis / z, 24.0 / 32.0);
  float shade = 2.0 - (L + 12.0) / 128.0;
  float colormap = (shade - vis) * 31.0;
  if (uBanded == 1) colormap = floor(colormap) + 0.5;
  return clamp(colormap, 0.0, 31.0) / 32.0;
}

void main() {
${opts.clip ? '  if (vUVC.z < 0.0 || vDist.z < 0.0 || vDist.w < 0.0) discard;' : ''}
${opts.depth ? '  fragColor = vec4(0.0); return;' : ''}
  vec4 base = getTexel(vUVC.xy);
${opts.alpha ? '  if (base.a <= vMode.y) discard;' : ''}
  int fogf = int(vFog.w + 0.5);
  float fogdist = 0.0, fogfactor = 0.0;
  if ((fogf & 1) != 0) {
    fogdist = max(16.0, uFogRadial == 1 ? distance(vPixelPos.xyz, uCam) : vPixelPos.w);
    fogfactor = exp2(vLightParms.z * fogdist);
  }
  vec4 color = vColor;
  if (vLightParms.w >= 0.0) {
    color.rgb *= 1.0 - R_DoomLightingEquation(vLightParms.w);
  } else if ((fogf & 3) == 1) {
    if (fogdist < vLightParms.x) color.rgb *= vLightParms.y - (fogdist / vLightParms.x) * (vLightParms.y - 1.0);
    color.rgb = mix(vec3(0.0), color.rgb, fogfactor);
  }
  // glowing flats light the walls next to them
  if (vGlowTop.a > 0.0 && vDist.x < vGlowTop.a) color.rgb += desaturate(vGlowTop * (1.0 - vDist.x / vGlowTop.a)).rgb;
  if (vGlowBottom.a > 0.0 && vDist.y < vGlowBottom.a) color.rgb += desaturate(vGlowBottom * (1.0 - vDist.y / vGlowBottom.a)).rgb;
  color = min(color, 1.0);
  // brightmaps (sprites only: GLDEFS brightmaps are sprite brightmaps here)
  if (uSprite == 1 && vBrightLayer >= 0.0)
    color.rgb = min(color.rgb + texture(uTex, vec3(vBright.xy + clamp(vUVC.xy, 0.0, 1.0) * vBright.zw, vBrightLayer)).rgb, 1.0);
  // material_normal.fp ProcessMaterialLight (surfaces lit by lights are GZDoom's own)
  vec4 frag = vec4(base.rgb * clamp(color.rgb + desaturate(vec4(vDyn, 0.0)).rgb, 0.0, 1.4), base.a * vColor.a);
  if ((fogf & 3) == 3) frag.rgb = mix(vFog.rgb, frag.rgb, fogfactor);
  fragColor = frag;
}`;

  function compile(vs, fs) {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('pvdraw shader: ' + gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('pvdraw link: ' + gl.getProgramInfoLog(p));
    const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, a.name); }
    return { p, u };
  }

  // ------------------------------------------------------------ GL state
  function saveState() {
    const s = {
      prog: gl.getParameter(gl.CURRENT_PROGRAM),
      vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
      abuf: gl.getParameter(gl.ARRAY_BUFFER_BINDING),
      active: gl.getParameter(gl.ACTIVE_TEXTURE),
      units: [],
      blend: gl.isEnabled(gl.BLEND), cull: gl.isEnabled(gl.CULL_FACE), depth: gl.isEnabled(gl.DEPTH_TEST),
      poly: gl.isEnabled(gl.POLYGON_OFFSET_FILL),
      polyF: gl.getParameter(gl.POLYGON_OFFSET_FACTOR), polyU: gl.getParameter(gl.POLYGON_OFFSET_UNITS),
    };
    for (let u = 0; u < 3; u++) {
      gl.activeTexture(gl.TEXTURE0 + u);
      s.units.push([gl.getParameter(gl.TEXTURE_BINDING_2D), gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY), gl.getParameter(gl.SAMPLER_BINDING)]);
    }
    return s;
  }
  function restoreState(s) {
    for (let u = 0; u < 3; u++) {
      gl.activeTexture(gl.TEXTURE0 + u);
      gl.bindTexture(gl.TEXTURE_2D, s.units[u][0]);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, s.units[u][1]);
      gl.bindSampler(u, s.units[u][2]);
    }
    gl.activeTexture(s.active);
    gl.bindVertexArray(s.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, s.abuf);
    gl.useProgram(s.prog);
    const en = (cap, on) => (on ? gl.enable(cap) : gl.disable(cap));
    en(gl.BLEND, s.blend); en(gl.CULL_FACE, s.cull); en(gl.DEPTH_TEST, s.depth);
    en(gl.POLYGON_OFFSET_FILL, s.poly); gl.polygonOffset(s.polyF, s.polyU);
    gl.frontFace(gl.CCW); gl.cullFace(gl.BACK);
    gl.depthMask(true); gl.depthFunc(gl.LESS);
    gl.colorMask(true, true, true, true);
  }
  function withUnpack(fn) {
    const a = gl.getParameter(gl.UNPACK_ALIGNMENT), rl = gl.getParameter(gl.UNPACK_ROW_LENGTH);
    const fy = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL), pm = gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL);
    const pub = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4); gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if (pub) gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    try { fn(); } finally {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, a); gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rl);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, fy); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, pm);
      if (pub) gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, pub);
    }
  }

  // ---------------------------------------------------------------- resources
  const F32 = () => Module.HEAPF32, I32 = () => Module.HEAP32, U8 = () => Module.HEAPU8, U32 = () => Module.HEAPU32;

  // GZDoom TexFilter[] (gles_samplers.cpp): min, mag, mipmapped
  function filterFor(f) {
    const T = [[gl.NEAREST, gl.NEAREST, 0], [gl.NEAREST_MIPMAP_NEAREST, gl.NEAREST, 1], [gl.LINEAR, gl.LINEAR, 0],
      [gl.LINEAR_MIPMAP_NEAREST, gl.LINEAR, 1], [gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, 1], [gl.NEAREST_MIPMAP_LINEAR, gl.NEAREST, 1],
      [gl.LINEAR_MIPMAP_LINEAR, gl.NEAREST, 1]];
    return T[f] || T[4];
  }

  function makeFloatTex(w, h) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return t;
  }

  function vertexLayout(vao, vbo) {
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 24, 20);
  }

  function init() {
    R = {
      world: compile(WORLD_VS, WORLD_FS({})),
      worldClip: compile(WORLD_VS, WORLD_FS({ clip: true })),
      masked: compile(WORLD_VS, WORLD_FS({ alpha: true, clip: true })),
      depth: compile(WORLD_VS, WORLD_FS({ depth: true })),
      depthClip: compile(WORLD_VS, WORLD_FS({ depth: true, clip: true })),
      vao: gl.createVertexArray(), vbo: gl.createBuffer(), ibo: gl.createBuffer(),
      dvao: gl.createVertexArray(), dvbo: gl.createBuffer(), dibo: gl.createBuffer(),
      svao: gl.createVertexArray(), svbo: gl.createBuffer(), sibo: gl.createBuffer(),
      atlas: null, atlasPages: 0, shelves: [], spriteIds: [], texfilter: -1, aniso: -1,
      anisoExt: gl.getExtension('EXT_texture_filter_anisotropic'), anisoMax: 1,
      buckets: new Map(), layer: [], texLoaded: 0, texInfo: null, tiData: null, tiRows: 0,
      recTex: null, recData: null, recRows: 0, groups: [], dgroups: [],
      dynSerial: -1, animSerial: -1, sprOwner: 0,
      vis: [], curVis: null,
      stats: { draws: 0, recUploads: 0, vertUploads: 0, visUploads: 0 },
    };
    vertexLayout(R.vao, R.vbo);
    vertexLayout(R.dvao, R.dvbo);
    vertexLayout(R.svao, R.svbo);
    // sprite quads: 0 1 2, 2 1 3 (GZDoom draws them as triangle strips)
    const q = new Uint32Array(MAX_SPRITES * 6);
    for (let i = 0; i < MAX_SPRITES; i++) { const b = i * 4, o = i * 6; q[o] = b; q[o + 1] = b + 1; q[o + 2] = b + 2; q[o + 3] = b + 2; q[o + 4] = b + 1; q[o + 5] = b + 3; }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, R.sibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, q, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, R.svbo);
    gl.bufferData(gl.ARRAY_BUFFER, MAX_SPRITES * 4 * 24, gl.DYNAMIC_DRAW);
    gl.bindVertexArray(null);

    if (R.anisoExt) R.anisoMax = gl.getParameter(R.anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
    makeAtlas(ATLAS_PAGES);
  }

  // ------------------------------------------------------------ texture info
  function setTexInfo(id, a, b, c, d, e, f, g, h) {
    const row = Math.floor(id / TI_PER_ROW);
    if (row >= R.tiRows) {
      const rows = Math.max(16, row * 2 + 1);
      const data = new Float32Array(TI_PER_ROW * 2 * 4 * rows);
      if (R.tiData) data.set(R.tiData);
      R.tiData = data; R.tiRows = rows;
      if (R.texInfo) gl.deleteTexture(R.texInfo);
      R.texInfo = makeFloatTex(TI_PER_ROW * 2, rows);
    }
    const o = id * 8, t = R.tiData;
    t[o] = a; t[o + 1] = b; t[o + 2] = c; t[o + 3] = d; t[o + 4] = e; t[o + 5] = f; t[o + 6] = g; t[o + 7] = h;
    R.tiDirty = true;
  }
  function uploadTexInfo() {
    if (!R.tiDirty) return;
    gl.bindTexture(gl.TEXTURE_2D, R.texInfo);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TI_PER_ROW * 2, R.tiRows, gl.RGBA, gl.FLOAT, R.tiData);
    R.tiDirty = false;
  }

  function texPixels(id) {
    const p = Module._pv_texpixels(id);
    if (!p) return null;
    const ti = Module._pv_texinfo(id) >> 2;
    const w = I32()[ti], h = I32()[ti + 1];
    return { w, h, data: U8().subarray(p, p + w * h * 4) };
  }

  function makeAtlas(pages) {
    if (R.atlas) gl.deleteTexture(R.atlas);
    R.atlas = gl.createTexture(); R.atlasPages = pages; R.shelves = []; R.atlasUsed = 0;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, R.atlas);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, AMIPS + 1, gl.RGBA8, ATLAS, ATLAS, pages);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (R.texfilter >= 0) setFilter(R.atlas);
  }

  // sprite atlas: skyline packing on the 16-texel grid (R.shelves[page] holds
  // the height of each column of cells). A cell is the sprite plus its margin;
  // it goes where its top ends lowest, wasting the least space under it, on
  // the first page it fits.
  const AUNITS = ATLAS >> AMIPS;
  const cellSize = (n) => (((n + (1 << AMIPS) - 1) >> AMIPS) + 1) << AMIPS;
  function atlasAlloc(w, h) {
    const cw = cellSize(w) >> AMIPS, ch = cellSize(h) >> AMIPS;
    if (cw > AUNITS || ch > AUNITS) return null;
    for (let page = 0; page < R.atlasPages; page++) {
      const sky = R.shelves[page] || (R.shelves[page] = new Uint16Array(AUNITS));
      let bx = -1, by = 0, bscore = Infinity;
      for (let x = 0; x + cw <= AUNITS; x++) {
        let y = 0, waste = 0;
        for (let i = x; i < x + cw; i++) if (sky[i] > y) y = sky[i];
        if (y + ch > AUNITS) continue;
        for (let i = x; i < x + cw; i++) waste += y - sky[i];
        const score = (y + ch) * AUNITS * AUNITS + waste;
        if (score < bscore) { bscore = score; bx = x; by = y; }
      }
      if (bx < 0) continue;
      for (let i = bx; i < bx + cw; i++) sky[i] = by + ch;
      return { page, x: bx << AMIPS, y: by << AMIPS, w: cw << AMIPS, h: ch << AMIPS };
    }
    return null;
  }

  function loadSprite(id) {
    const px = texPixels(id);
    if (!px) { setTexInfo(id, 0, 0, 0, 0, 0, 0, 1, 1); return; }
    let at = atlasAlloc(px.w, px.h);
    if (!at && cellSize(px.w) <= ATLAS && cellSize(px.h) <= ATLAS && R.atlasPages < ATLAS_MAX_PAGES) {
      growAtlas();
      at = atlasAlloc(px.w, px.h);
    }
    if (!at) { console.warn(`pvdraw: no room in the sprite atlas for ${px.w}x${px.h}`); setTexInfo(id, 0, 0, 0, 0, 0, 0, 1, 1); return; }
    R.atlasUsed += at.w * at.h;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, R.atlas);
    uploadSprite(at, px);
    setTexInfo(id, at.page, at.x / ATLAS, at.y / ATLAS, 1, px.w / ATLAS, px.h / ATLAS, px.w, px.h);
    R.spriteIds.push(id);
  }

  // A bigger atlas. The pages so far are copied over on the GPU, every mip
  // level, so the sprites keep their places (decoding them all again would
  // stall the frame).
  function growAtlas(pages = R.atlasPages + 2) {
    pages = Math.min(pages, ATLAS_MAX_PAGES);
    if (pages <= R.atlasPages) return;
    const old = R.atlas, oldPages = R.atlasPages, shelves = R.shelves, used = R.atlasUsed;
    R.atlas = null;
    makeAtlas(pages);
    R.shelves = shelves; R.atlasUsed = used;
    const fb = gl.createFramebuffer(), read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, R.atlas);
    for (let page = 0; page < oldPages; page++) {
      for (let m = 0; m <= AMIPS; m++) {
        gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, old, m, page);
        gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, m, 0, 0, page, 0, 0, ATLAS >> m, ATLAS >> m);
      }
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
    gl.deleteFramebuffer(fb);
    gl.deleteTexture(old);
    console.log(`pvdraw: sprite atlas grown to ${R.atlasPages} pages`);
  }

  // A sprite and its mip levels, written over its whole cell (the margin is
  // cleared, whatever an earlier level left there). GZDoom mipmaps sprites
  // like any texture (glGenerateMipmap: 2x2 averages of the level above).
  function uploadSprite(at, px) {
    let w = at.w, h = at.h;
    let cell = new Uint8Array(w * h * 4);
    for (let y = 0; y < px.h; y++) cell.set(px.data.subarray(y * px.w * 4, (y + 1) * px.w * 4), y * w * 4);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, at.x, at.y, at.page, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, cell);
    for (let m = 1; m <= AMIPS; m++) {
      const nw = w >> 1, nh = h >> 1, row = w * 4, next = new Uint8Array(nw * nh * 4);
      for (let y = 0; y < nh; y++) {
        let s = y * 2 * row, d = y * nw * 4;
        for (let x = 0; x < nw; x++, s += 8, d += 4) {
          next[d] = (cell[s] + cell[s + 4] + cell[s + row] + cell[s + row + 4] + 2) >> 2;
          next[d + 1] = (cell[s + 1] + cell[s + 5] + cell[s + row + 1] + cell[s + row + 5] + 2) >> 2;
          next[d + 2] = (cell[s + 2] + cell[s + 6] + cell[s + row + 2] + cell[s + row + 6] + 2) >> 2;
          next[d + 3] = (cell[s + 3] + cell[s + 7] + cell[s + row + 3] + cell[s + row + 7] + 2) >> 2;
        }
      }
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, m, at.x >> m, at.y >> m, at.page, nw, nh, 1, gl.RGBA, gl.UNSIGNED_BYTE, next);
      cell = next; w = nw; h = nh;
    }
  }

  // GZDoom's samplers (gles_samplers.cpp web_SetupSamplers): gl_texture_filter
  // and gl_texture_filter_anisotropic, for world textures and sprites alike
  function setFilter(tex) {
    const [min, mag] = filterFor(R.texfilter);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, min);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, mag);
    if (R.anisoExt) gl.texParameterf(gl.TEXTURE_2D_ARRAY, R.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, Math.max(1, Math.min(R.aniso, R.anisoMax)));
  }

  // all textures again: a new level, or a filter that needs (or drops) mip levels
  function restartTextures() {
    for (const b of R.buckets.values()) if (b.tex) gl.deleteTexture(b.tex);
    R.buckets.clear(); R.layer = []; R.texLoaded = 0;
    R.shelves = []; R.spriteIds = []; R.atlasUsed = 0;
    R.tiData = null; R.tiRows = 0;
    setFilter(R.atlas);
    loadTextures();
  }

  // The filter cvars changed in the menu or console. A filter that needs (or
  // drops) mip levels makes each world texture array again, in place: the
  // draw groups keep their bucket objects. The sprite atlas always has its
  // mip levels.
  function changeFilter(tf, an) {
    const remake = filterFor(tf)[2] !== filterFor(R.texfilter)[2];
    R.texfilter = tf; R.aniso = an;
    if (remake) {
      withUnpack(() => {
        for (const b of R.buckets.values()) {
          if (b.tex) gl.deleteTexture(b.tex);
          b.tex = null; b.cap = 0; b.uploaded = 0;
          realizeBucket(b);
        }
      });
    } else {
      for (const b of R.buckets.values()) if (b.tex) setFilter(b.tex);
    }
    setFilter(R.atlas);
  }

  // World textures live in one texture array per exact size ("bucket"), so a
  // whole draw group needs one binding. A bucket gets a few spare layers for
  // textures that only show up later (switches, scripts); when those run out
  // the array is recreated bigger.
  function bucket(w, h) {
    const key = w + 'x' + h;
    let b = R.buckets.get(key);
    if (!b) { b = { key, w, h, ids: [], tex: null, cap: 0, uploaded: 0 }; R.buckets.set(key, b); }
    return b;
  }
  function realizeBucket(b) {
    const mip = filterFor(R.texfilter)[2];
    let from = b.uploaded;
    if (b.ids.length > b.cap) {
      if (b.tex) gl.deleteTexture(b.tex);
      b.cap = b.ids.length + 2 + (b.ids.length >> 3);
      b.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, b.tex);
      const levels = mip ? Math.floor(Math.log2(Math.max(b.w, b.h))) + 1 : 1;
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels, gl.RGBA8, b.w, b.h, b.cap);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
      setFilter(b.tex);
      from = 0;
    }
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, b.tex);
    for (let layer = from; layer < b.ids.length; layer++) {
      const px = texPixels(b.ids[layer]);
      if (!px) continue;
      if (px.w !== b.w || px.h !== b.h) { console.warn(`pvdraw: texture ${b.ids[layer]} is ${px.w}x${px.h}, expected ${b.w}x${b.h}`); continue; }
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, b.w, b.h, 1, gl.RGBA, gl.UNSIGNED_BYTE, px.data);
    }
    b.uploaded = b.ids.length;
    if (mip) gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  }

  // texture ids the C++ side created since the last call: world textures go to
  // their bucket, sprites to the atlas
  function loadTextures() {
    const n = Module._pv_ntex();
    if (n <= R.texLoaded) return;
    const touched = new Set();
    // A level's sprite precache brings many sprites at once: when they won't
    // fit, the atlas grows first, once, rather than every few sprites (each
    // time placing all the sprites so far again).
    let need = 0;
    for (let id = R.texLoaded; id < n; id++) {
      const ti = Module._pv_texinfo(id) >> 2;
      if (I32()[ti + 2]) need += cellSize(I32()[ti]) * cellSize(I32()[ti + 1]);
    }
    const fits = (pages) => R.atlasUsed + need <= 0.8 * pages * ATLAS * ATLAS;
    withUnpack(() => {
      if (need > 0 && !fits(R.atlasPages)) {
        let pages = R.atlasPages;
        while (pages < ATLAS_MAX_PAGES && !fits(pages)) pages += 2;
        if (pages > R.atlasPages) growAtlas(pages);
      }
      for (let id = R.texLoaded; id < n; id++) {
        const ti = Module._pv_texinfo(id) >> 2;
        const w = I32()[ti], h = I32()[ti + 1], sprite = I32()[ti + 2];
        if (!sprite) {
          const b = bucket(w, h);
          R.layer[id] = { b, layer: b.ids.length };
          b.ids.push(id);
          touched.add(b);
          setTexInfo(id, R.layer[id].layer, 0, 0, 0, 1, 1, w, h);
          continue;
        }
        loadSprite(id);
      }
      for (const b of touched) realizeBucket(b);
    });
    R.texLoaded = n;
  }

  // animated textures: point each base texture at its current frame's layer
  function applyAnimations(f) {
    const I = I32();
    const ap = I[f + FR.animMap] >> 2, n = I[f + FR.nAnimMap];
    for (let i = 0; i < n; i++) {
      const base = I[ap + i * 2], cur = I[ap + i * 2 + 1];
      const L = R.layer[cur], B = R.layer[base];
      if (!L || !B || L.b !== B.b) continue;
      setTexInfo(base, L.layer, 0, 0, 0, 1, 1, L.b.w, L.b.h);
    }
  }

  // ------------------------------------------------------------ records
  function ensureRecTex(total) {
    const rows = Math.ceil(total / RPR);
    if (rows <= R.recRows) return;
    const nrows = rows + 8;
    const data = new Float32Array(REC_W * 4 * nrows);
    if (R.recData) data.set(R.recData.subarray(0, Math.min(R.recData.length, data.length)));
    R.recData = data; R.recRows = nrows;
    if (R.recTex) gl.deleteTexture(R.recTex);
    R.recTex = makeFloatTex(REC_W, nrows);
    gl.bindTexture(gl.TEXTURE_2D, R.recTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, REC_W, nrows, gl.RGBA, gl.FLOAT, R.recData);
  }
  // upload records [first, first + count) from recData
  function uploadRecs(first, count) {
    if (count <= 0) return;
    gl.bindTexture(gl.TEXTURE_2D, R.recTex);
    const end = first + count;
    let r = first;
    while (r < end) {
      const row = Math.floor(r / RPR), x = r % RPR;
      const n = Math.min(end - r, RPR - x);
      if (x === 0 && n === RPR) {
        // whole rows at once
        const rows = Math.floor((end - r) / RPR);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, REC_W, rows, gl.RGBA, gl.FLOAT, R.recData.subarray(r * REC, (r + rows * RPR) * REC));
        r += rows * RPR;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x * REC_TEX, row, n * REC_TEX, 1, gl.RGBA, gl.FLOAT, R.recData.subarray(r * REC, (r + n) * REC));
        r += n;
      }
    }
    R.stats.recUploads += count;
  }

  function readGroups(gp, ng) {
    const I = I32(), out = [];
    for (let g = 0; g < ng; g++) {
      const o = gp + g * 5;
      const pass = I[o], w = I[o + 1], h = I[o + 2];
      const base = pass & 7;
      out.push({ pass: base, split: (pass & PASS_SPLIT) !== 0, bucket: base === PASS_SKY ? null : bucket(w, h), first: I[o + 3], count: I[o + 4] });
    }
    return out;
  }

  // ---------------------------------------------------------------- level
  function newLevel(fp) {
    const t0 = performance.now();
    const s = saveState();
    try {
      if (!R) init();
      const f = fp >> 2;
      // static geometry
      const nv = Module._pv_nverts(), ni = Module._pv_nidx(), ng = Module._pv_ngroups();
      const vp = Module._pv_verts() >> 2, ip = Module._pv_idx() >> 2, gp = Module._pv_groups() >> 2;
      gl.bindVertexArray(R.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, R.vbo);
      gl.bufferData(gl.ARRAY_BUFFER, F32().subarray(vp, vp + nv * 6), gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, R.ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, U32().subarray(ip, ip + ni), gl.STATIC_DRAW);
      gl.bindVertexArray(null);

      // textures start over
      R.texfilter = I32()[f + FR.texfilter]; R.aniso = F32()[f + FR.aniso];
      restartTextures();

      R.groups = readGroups(gp, ng);
      R.dgroups = [];
      R.dynSerial = -1; R.animSerial = -1; R.sprOwner = 0;
      for (const v of R.vis) if (v) { v.serial = -1; v.ranges = null; }
      R.curVis = null;
      R.recData = null; R.recRows = 0; if (R.recTex) gl.deleteTexture(R.recTex); R.recTex = null;
      R.recsUploaded = false;
      console.log(`pvdraw: level uploaded in ${(performance.now() - t0).toFixed(0)} ms: ${nv} verts, ${ni / 3} tris, ${ng} groups, ${R.buckets.size} texture arrays`);
    } catch (e) {
      console.error(e);
      Module.pvReady = false;
    } finally {
      restoreState(s);
    }
  }

  // changes since the last frame: moved or relit surfaces, the dynamic set, animations
  function update(f) {
    const F = F32(), I = I32();
    const nRecs = I[f + FR.nRecs], nDyn = I[f + FR.nDynRecs];
    const rp = I[f + FR.recs] >> 2;
    if (I[f + FR.recsDirty] || !R.recsUploaded) {
      R.recData.set(F.subarray(rp, rp + nRecs * REC), 0);
      uploadRecs(0, nRecs);
      R.recsUploaded = true;
    } else {
      const rr = I[f + FR.recRuns] >> 2, nrr = I[f + FR.nRecRuns];
      for (let i = 0; i < nrr; i++) {
        const first = I[rr + i * 2], count = I[rr + i * 2 + 1];
        R.recData.set(F.subarray(rp + first * REC, rp + (first + count) * REC), first * REC);
        uploadRecs(first, count);
      }
    }
    const nvr = I[f + FR.nVertRuns];
    if (nvr > 0) {
      const vr = I[f + FR.vertRuns] >> 2, vp = I[f + FR.verts] >> 2;
      gl.bindBuffer(gl.ARRAY_BUFFER, R.vbo);
      for (let i = 0; i < nvr; i++) {
        const first = I[vr + i * 2], count = I[vr + i * 2 + 1];
        gl.bufferSubData(gl.ARRAY_BUFFER, first * 24, F.subarray(vp + first * 6, vp + (first + count) * 6));
        R.stats.vertUploads += count;
      }
    }
    if (I[f + FR.dynSerial] !== R.dynSerial) {
      R.dynSerial = I[f + FR.dynSerial];
      const nv = I[f + FR.nDynVerts], ni = I[f + FR.nDynIdx];
      const vp = I[f + FR.dynVerts] >> 2, ip = I[f + FR.dynIdx] >> 2;
      gl.bindVertexArray(R.dvao);
      gl.bindBuffer(gl.ARRAY_BUFFER, R.dvbo);
      gl.bufferData(gl.ARRAY_BUFFER, nv ? F.subarray(vp, vp + nv * 6) : new Float32Array(6), gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, R.dibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ni ? U32().subarray(ip, ip + ni) : new Uint32Array(3), gl.DYNAMIC_DRAW);
      gl.bindVertexArray(null);
      R.dgroups = readGroups(I[f + FR.dynGroups] >> 2, I[f + FR.nDynGroups]);
      R.dynUploaded = false;
    }
    if (!R.dynUploaded && nDyn > 0) {
      const dp = I[f + FR.dynRecs] >> 2;
      R.recData.set(F.subarray(dp, dp + nDyn * REC), nRecs * REC);
      uploadRecs(nRecs, nDyn);
    }
    R.dynUploaded = true;
    if (I[f + FR.animSerial] !== R.animSerial) {
      R.animSerial = I[f + FR.animSerial];
      applyAnimations(f);
    }
  }

  // ---------------------------------------------------------------- frame
  function useProgram(P, F, f, sprite) {
    gl.useProgram(P.p);
    const I = I32(), u = P.u;
    gl.uniformMatrix4fv(u.uProj, false, F.subarray(f + FR.proj, f + FR.proj + 16));
    gl.uniformMatrix4fv(u.uView, false, F.subarray(f + FR.view, f + FR.view + 16));
    gl.uniform1i(u.uRecs, 1);
    gl.uniform1i(u.uTexInfo, 2);
    gl.uniform1f(u.uExtraLight, F[f + FR.extralight]);
    gl.uniform4f(u.uClipLine, PVDraw.debug.noClipLine ? -10000000 : F[f + FR.clip], F[f + FR.clip + 1], F[f + FR.clip + 2], F[f + FR.clip + 3]);
    if (u.uTex) {   // not in the depth-only programs
      gl.uniform3f(u.uCam, F[f + FR.cam], F[f + FR.cam + 1], F[f + FR.cam + 2]);
      gl.uniform1f(u.uGlobVis, F[f + FR.globvis]);
      gl.uniform1f(u.uTimer, F[f + FR.timer]);
      gl.uniform1i(u.uFogRadial, I[f + FR.fogradial]);
      gl.uniform1i(u.uBanded, I[f + FR.banded]);
      gl.uniform1i(u.uSprite, sprite ? 1 : 0);
      gl.uniform1i(u.uTex, 0);
    }
  }

  const GLBLEND = () => [gl.ZERO, gl.ONE, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_COLOR, gl.ONE_MINUS_SRC_COLOR, gl.DST_COLOR, gl.ONE_MINUS_DST_COLOR, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA];
  function setBlend(key) {
    const B = GLBLEND();
    const src = key & 15, dst = (key >> 4) & 15, op = (key >> 8) & 15;
    if (op === 1 || op === 2 || op === 3) {
      gl.blendFunc(B[src] ?? gl.SRC_ALPHA, B[dst] ?? gl.ONE_MINUS_SRC_ALPHA);
      gl.blendEquation(op === 1 ? gl.FUNC_ADD : op === 2 ? gl.FUNC_SUBTRACT : gl.FUNC_REVERSE_SUBTRACT);
    } else {   // fuzz styles
      gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA);
      gl.blendEquation(gl.FUNC_ADD);
    }
  }

  // The static triangles a view draws: what GZDoom's walk reached in that view
  // (pv_fast.cpp EndVisible), one index list per portal depth, uploaded when
  // it changed. A portal view drawn between the two passes of an outer view
  // has its own depth, so the outer view's list is still there for pass 1.
  function useVisible(F, I, f, depth) {
    R.curVis = null;
    const n = I[f + FR.nVisIdx];
    if (n < 0) return;
    let v = R.vis[depth];
    if (!v) {
      v = R.vis[depth] = { vao: gl.createVertexArray(), ibo: gl.createBuffer(), size: 0, serial: -1, ranges: null };
      vertexLayout(v.vao, R.vbo);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, v.ibo);
      gl.bindVertexArray(null);
    }
    const serial = I[f + FR.visSerial];
    if (v.serial !== serial) {
      gl.bindVertexArray(v.vao);
      if (n > v.size) {
        v.size = Math.ceil(n * 1.25) + 3072;
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, v.size * 4, gl.DYNAMIC_DRAW);
      }
      const p = I[f + FR.visIdx] >> 2;
      if (n > 0) gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, U32().subarray(p, p + n));
      gl.bindVertexArray(null);
      const gp = I[f + FR.visGroups] >> 2;
      v.ranges = I.slice(gp, gp + R.groups.length * 2);
      v.serial = serial;
      R.stats.visUploads++;
    }
    R.curVis = v;
  }

  // draw the groups of one pass from the static and the dynamic buffers;
  // split: undefined = both, true/false = only pieces with/without light split planes
  function drawGroups(pass, split, depthOnly) {
    let n = 0;
    const vis = R.curVis;
    for (let l = 0; l < 2; l++) {
      const list = l ? R.dgroups : R.groups;
      const ranges = l ? null : vis && vis.ranges;
      let bound = false;
      for (let i = 0; i < list.length; i++) {
        const g = list[i];
        if (g.pass !== pass || (split !== undefined && g.split !== split)) continue;
        if (PVDraw.debug.skipGroup === (l ? -1 - i : i)) continue;
        let first = g.first, count = g.count;
        if (ranges) { first = ranges[i * 2]; count = ranges[i * 2 + 1]; if (count === 0) continue; }
        if (!depthOnly) {
          if (!g.bucket || !g.bucket.tex) continue;
          gl.bindTexture(gl.TEXTURE_2D_ARRAY, g.bucket.tex);
        }
        if (!bound) { gl.bindVertexArray(l ? R.dvao : ranges ? vis.vao : R.vao); bound = true; }
        gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4);
        n++;
      }
    }
    R.stats.draws += n;
  }

  // records: one per quad, then the quads' extension records (sprite light colors)
  function sprRecCount(I, f, nspr) {
    return nspr < I[f + FR.nSprOpaque] + I[f + FR.nSprTrans] ? nspr : Math.max(nspr, I[f + FR.nSprRecs]);
  }

  function uploadSprites(F, I, f, nspr) {
    const sprBase = I[f + FR.sprRecBase];
    if (nspr > 0) {
      const rp = I[f + FR.sprRecs] >> 2, nrec = sprRecCount(I, f, nspr);
      R.recData.set(F.subarray(rp, rp + nrec * REC), sprBase * REC);
      uploadRecs(sprBase, nrec);
      const vp = I[f + FR.sprVerts] >> 2;
      gl.bindBuffer(gl.ARRAY_BUFFER, R.svbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, F.subarray(vp, vp + nspr * 24));
    }
  }

  function frame(fp) {
    if (!R) return;
    const f = fp >> 2;
    const F = F32(), I = I32();
    const pass = I[f + FR.pass], depth = I[f + FR.depth];
    const s = saveState();
    try {
      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.activeTexture(gl.TEXTURE0); gl.bindSampler(0, null);
      gl.activeTexture(gl.TEXTURE1); gl.bindSampler(1, null);
      gl.activeTexture(gl.TEXTURE2); gl.bindSampler(2, null);
      const nOpaque = I[f + FR.nSprOpaque], nTrans = I[f + FR.nSprTrans];
      const nspr = Math.min(nOpaque + nTrans, MAX_SPRITES);
      const sprBase = I[f + FR.sprRecBase];
      if (pass === 0) {
        if (depth === 0) R.stats.draws = 0;
        if (I[f + FR.texfilter] !== R.texfilter || F[f + FR.aniso] !== R.aniso) changeFilter(I[f + FR.texfilter], F[f + FR.aniso]);
        loadTextures();
        ensureRecTex(sprBase + sprRecCount(I, f, nspr));
        if (depth === 0) update(f);
        uploadTexInfo();
      }
      // sprites of this view (a portal view in between may have replaced them)
      if (pass === 0 || R.sprOwner !== fp) {
        ensureRecTex(sprBase + sprRecCount(I, f, nspr));
        uploadSprites(F, I, f, nspr);
        R.sprOwner = fp;
      }
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, R.recTex);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, R.texInfo);
      gl.activeTexture(gl.TEXTURE0);
      if (PVDraw.debug.drawAll) R.curVis = null; else useVisible(F, I, f, depth);

      const clip = F[f + FR.clip] > -1000000;
      const front = I[f + FR.mirror] ? gl.CCW : gl.CW;   // mirrors flip the winding
      gl.enable(gl.CULL_FACE); gl.frontFace(front); gl.cullFace(gl.BACK);
      if (PVDraw.debug.noCull) gl.disable(gl.CULL_FACE);
      if (pass === 0) {
        gl.disable(gl.BLEND);
        gl.depthMask(true); gl.depthFunc(gl.LESS);
        // GZDoom has already drawn its sky dome (pv_fast.cpp DrawSky). Sky walls
        // only write depth, so geometry behind them stays hidden like behind
        // GZDoom's sky portals.
        if (!PVDraw.debug.noSkyWalls) {
          useProgram(clip ? R.depthClip : R.depth, F, f, false);
          gl.colorMask(false, false, false, false);
          drawGroups(PASS_SKY, undefined, true);
          gl.colorMask(true, true, true, true);
        }
        useProgram(clip ? R.worldClip : R.world, F, f, false);
        drawGroups(PASS_OPAQUE, false);
        useProgram(R.worldClip, F, f, false);
        drawGroups(PASS_OPAQUE, true);
        useProgram(R.masked, F, f, false);
        if (!PVDraw.debug.noMasked) drawGroups(PASS_MASKED);
      } else {
        // One run of translucent sprites, in GZDoom's sorted order. Translucent
        // walls and flats are GZDoom's own (pv_fast.cpp draws them between the
        // runs), so the PASS_TRANS and PASS_ADD groups are not drawn here.
        gl.enable(gl.BLEND);
        gl.depthMask(false); gl.depthFunc(gl.LESS);
        const end = Math.min(I[f + FR.sprFirst] + I[f + FR.sprCount], nTrans, MAX_SPRITES - nOpaque);
        let i = I[f + FR.sprFirst];
        if (i < end && !PVDraw.debug.noTransSprites) {
          gl.disable(gl.CULL_FACE);
          useProgram(R.masked, F, f, true);
          gl.bindVertexArray(R.svao);
          gl.bindTexture(gl.TEXTURE_2D_ARRAY, R.atlas);
          const bp = I[f + FR.sprBlend] >> 2;
          while (i < end) {
            const key = I[bp + i];
            let j = i + 1;
            while (j < end && I[bp + j] === key) j++;
            if (((key >> 8) & 15) !== 0) {
              setBlend(key);
              // flat sprites: HWSprite::DrawSprite's polyoffset (SetDepthBias(-1, -128))
              if (key & 4096) { gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-1, -128); }
              else gl.disable(gl.POLYGON_OFFSET_FILL);
              gl.drawElements(gl.TRIANGLES, (j - i) * 6, gl.UNSIGNED_INT, (nOpaque + i) * 6 * 4);
              R.stats.draws++;
            }
            i = j;
          }
        }
      }
    } catch (e) {
      console.error(e);
      Module.pvReady = false;
    } finally {
      restoreState(s);
    }
  }

  // ---------------------------------------------------------------- state cache
  // Chrome answers getParameter() for enable flags and blend settings with a
  // synchronous round trip to the GPU process (~0.1 ms each, far more at the
  // end of a frame), and GZDoom's present step asks for nine of them every
  // frame. isEnabled() and binding queries are answered locally, so enable
  // flags go through isEnabled() and blend settings come from a shadow copy
  // kept by wrapping the setters (GL defaults until the first call).
  function installStateCache(c) {
    const caps = new Set([c.BLEND, c.SCISSOR_TEST, c.DEPTH_TEST, c.CULL_FACE, c.STENCIL_TEST, c.DITHER,
      c.POLYGON_OFFSET_FILL, c.SAMPLE_ALPHA_TO_COVERAGE, c.SAMPLE_COVERAGE, c.RASTERIZER_DISCARD]);
    const SR = c.BLEND_SRC_RGB, SA = c.BLEND_SRC_ALPHA, DR = c.BLEND_DST_RGB, DA = c.BLEND_DST_ALPHA;
    const ER = c.BLEND_EQUATION_RGB, EA = c.BLEND_EQUATION_ALPHA;
    const b = new Map([[SR, c.ONE], [SA, c.ONE], [DR, c.ZERO], [DA, c.ZERO], [ER, c.FUNC_ADD], [EA, c.FUNC_ADD]]);
    const PF = c.POLYGON_OFFSET_FACTOR, PU = c.POLYGON_OFFSET_UNITS;
    b.set(PF, 0); b.set(PU, 0);
    const { getParameter, blendFunc, blendFuncSeparate, blendEquation, blendEquationSeparate, polygonOffset } = c;
    c.getParameter = function (p) {
      if (caps.has(p)) return this.isEnabled(p);
      const v = b.get(p);
      return v !== undefined ? v : getParameter.call(this, p);
    };
    c.blendFunc = function (s, d) { b.set(SR, s); b.set(SA, s); b.set(DR, d); b.set(DA, d); blendFunc.call(this, s, d); };
    c.blendFuncSeparate = function (sr, dr, sa, da) { b.set(SR, sr); b.set(DR, dr); b.set(SA, sa); b.set(DA, da); blendFuncSeparate.call(this, sr, dr, sa, da); };
    c.blendEquation = function (m) { b.set(ER, m); b.set(EA, m); blendEquation.call(this, m); };
    c.blendEquationSeparate = function (mr, ma) { b.set(ER, mr); b.set(EA, ma); blendEquationSeparate.call(this, mr, ma); };
    c.polygonOffset = function (f, u) { b.set(PF, f); b.set(PU, u); polygonOffset.call(this, f, u); };
  }

  // ---------------------------------------------------------------- frame pacing
  // "Uncapped frame rate" runs the engine's main loop back to back (Emscripten's
  // setImmediate timing). Nothing then stops it from queueing frames faster
  // than the GPU draws them: the loop counts 200 frames a second while the
  // browser shows a few and stalls the page for hundreds of milliseconds at a
  // time. Two limits keep it in step:
  // - A fence after each frame tells when the GPU has finished it. While the
  //   oldest unfinished frame is older than pace.ageMs (or pace.max frames are
  //   unfinished) the GPU is behind. (The browser reports finished fences about
  //   once per display refresh, so a GPU that keeps up never makes the loop wait.)
  // - A GPU that keeps up with the frames can still leave the browser no time
  //   to show them: the screen then misses refreshes. So the loop draws at most
  //   pace.perRefresh frames per display refresh. A missed refresh halves that
  //   and remembers where it missed (pace.ceiling); a run of shown ones raises
  //   it again, to just below the ceiling, which itself doubles after ten
  //   seconds or so without a miss (up to pace.maxPerRefresh). At 1 frame
  //   per refresh it draws what the capped loop draws. A refresh missed while
  //   one frame took longer than a refresh (loading, compiling a shader), or
  //   in the few refreshes after it, is the engine's, not the GPU's, and
  //   changes nothing.
  // While either limit holds, the loop only checks again every few milliseconds
  // (setTimeout timing).
  const pace = {
    on: false, hooked: false, q: [], waiting: false, max: 64, ageMs: 25, giveUpMs: 500,
    perRefresh: 4, maxPerRefresh: 64, startPerRefresh: 4, ceiling: 65, since: 0, lastRaf: 0, refreshMs: 1000 / 60, good: 0, raf: 0, t0: 0, longest: 0, grace: 0,
  };
  function paceRefresh(t) {
    if (!pace.on) { pace.raf = 0; return; }
    pace.raf = requestAnimationFrame(paceRefresh);
    if (pace.lastRaf) {
      const gap = t - pace.lastRaf;
      pace.refreshMs = Math.min(gap, pace.refreshMs * 1.01);   // the display's period: the shortest gap lately
      if (pace.longest > pace.refreshMs) { pace.good = 0; pace.grace = 4; }   // a long frame: not the GPU's doing
      else if (pace.grace > 0) pace.grace--;
      else if (gap > 1.5 * pace.refreshMs) {
        pace.ceiling = pace.perRefresh;
        pace.perRefresh = Math.max(1, pace.perRefresh >> 1);
        pace.good = 0;
      } else {
        pace.good++;
        if (pace.good % 20 === 0) pace.perRefresh = Math.max(1, Math.min(pace.ceiling - 1, pace.perRefresh + Math.max(1, pace.perRefresh >> 2)));
        if (pace.good >= 600) { pace.good = 0; pace.ceiling = Math.min(pace.maxPerRefresh + 1, pace.ceiling * 2); }
      }
    }
    pace.lastRaf = t;
    pace.since = 0;
    pace.longest = 0;
  }
  function pacingHooks() {
    if (pace.hooked) return;
    pace.hooked = true;
    const pre = Module.preMainLoop, post = Module.postMainLoop;
    Module.preMainLoop = function () {
      if (pace.on && gl) {
        const q = pace.q, now = performance.now();
        // (a fence that never signals, as on a lost context, is given up on)
        while (q.length && (now - q[0].t > pace.giveUpMs || gl.getSyncParameter(q[0].f, gl.SYNC_STATUS) === gl.SIGNALED)) gl.deleteSync(q.shift().f);
        const behind = q.length >= pace.max || (q.length > 0 && now - q[0].t > pace.ageMs) ||
          (pace.since >= pace.perRefresh && now - pace.lastRaf < 250);   // (no refreshes: a hidden page)
        if (behind !== pace.waiting) {
          pace.waiting = behind;
          window._emscripten_set_main_loop_timing(behind ? 0 : 2, 0);   // EM_TIMING_SETTIMEOUT / EM_TIMING_SETIMMEDIATE
        }
        if (behind) return false;   // skip this turn of the loop
        pace.t0 = now;
      }
      return pre ? pre.apply(this, arguments) : undefined;
    };
    Module.postMainLoop = function () {
      if (post) post.apply(this, arguments);
      if (pace.on && gl) {
        pace.since++;
        pace.longest = Math.max(pace.longest, performance.now() - pace.t0);
        const f = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        if (f) { pace.q.push({ f, t: performance.now() }); gl.flush(); }
      }
    };
  }
  // true: run the main loop back to back, paced by the GPU; false: once per display refresh
  function setUncapped(on) {
    const timing = window._emscripten_set_main_loop_timing;   // gzdoom.js is a classic script: a global
    if (typeof timing !== 'function') return false;
    pacingHooks();
    pace.on = !!on;
    pace.waiting = false;
    if (gl) { for (const o of pace.q) gl.deleteSync(o.f); pace.q.length = 0; }
    pace.perRefresh = pace.startPerRefresh; pace.ceiling = pace.maxPerRefresh + 1; pace.since = 0; pace.good = 0; pace.grace = 0; pace.lastRaf = 0;
    if (pace.on && !pace.raf) pace.raf = requestAnimationFrame(paceRefresh);
    if (!pace.on && pace.raf) { cancelAnimationFrame(pace.raf); pace.raf = 0; }
    timing(pace.on ? 2 : 1, pace.on ? 0 : 1);   // EM_TIMING_SETIMMEDIATE / EM_TIMING_RAF
    return true;
  }

  // ---------------------------------------------------------------- install
  // Capture GZDoom's WebGL2 context when the engine creates it.
  window.PVDraw = {
    setUncapped,
    install(canvas) {
      const orig = canvas.getContext.bind(canvas);
      canvas.getContext = function (type, attrs) {
        const c = orig(type, attrs);
        if (c && type === 'webgl2' && !gl) { gl = c; installStateCache(c); Module.pvReady = !/[?&]pv=0\b/.test(location.search); }
        return c;
      };
      Module.pvNewLevel = newLevel;
      Module.pvDraw = frame;
      Module.pvReady = false;
    },
    pace,   // frame pacing settings (tuning)
    stats: () => (R ? R.stats : null),
    internals: () => R,   // for development checks
    debug: { noClipLine: false, noSkyWalls: false, noCull: false, drawAll: false, noMasked: false, noTransSprites: false, skipGroup: null },
  };
})();
