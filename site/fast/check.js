// Image checks for the fast renderer (development only).
//
//   await pvGrab()             the next frame's pixels {w, h, px}
//   pvDiff(a, b)               how many pixels differ (the FPS counter is ignored)
//   pvShowDiff(a, b)           differing pixels in red over a grey copy of a
//   await pvCompare(a, b)      grabs with two settings, e.g.
//                              pvCompare(() => PVDraw.debug.drawAll = false, () => PVDraw.debug.drawAll = true)
//   await pvSweep(spots, a, b) pvCompare at each [x, y, angle, pitch] (uses boot.js's "pvpos" event)
//   await pvSpot(map, x, y, a) loads the map (map null: stays), stands there paused, compares
//                              the fast renderer with GZDoom's (pv_fast 1 / 0) with the render
//                              clock held (pv_freezetime). opts.gles: portals unclipped as in
//                              GZDoom's WebGL backend, which has no clip planes (desktop GZDoom
//                              clips them like the fast renderer)
//   pvShowPair(x, y, w, h)     that region of the last comparison side by side
//   await pvCapture(cmds)      console output of commands
//   await pvSetPaused(on)      pauses or unpauses the game
//   pvx(cmd)                   runs a console command
//   await pvHitch(seconds)     frame pacing: main-loop frames a second, the longest frame,
//                              and how regularly the page gets display refreshes (gaps
//                              over 30 ms are stalls the player sees)
//   pvGpuLoad(n)               adds a heavy shader pass of n steps after every frame (the
//                              image is unchanged): a stand-in for a slow GPU; 0 removes it
'use strict';

(function () {
  window.pvx = (c) => Module.ccall('pv_exec', null, ['string'], [c]);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // pixels of the frame after `frames` more frames, read right after it was drawn
  window.pvGrab = (frames = 3) => new Promise((resolve) => {
    const gl = Module.canvas.getContext('webgl2');
    const orig = window.requestAnimationFrame;
    let n = 0;
    window.requestAnimationFrame = (cb) => orig((t) => {
      cb(t);
      if (++n !== frames) return;
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const px = new Uint8Array(w * h * 4);
      const fb = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      window.requestAnimationFrame = orig;
      Module.pauseMainLoop(); Module.resumeMainLoop();
      resolve({ w, h, px });
    });
    Module.pauseMainLoop(); Module.resumeMainLoop();
  });

  const differs = (a, b, i, thr) =>
    Math.abs(a.px[i] - b.px[i]) + Math.abs(a.px[i + 1] - b.px[i + 1]) + Math.abs(a.px[i + 2] - b.px[i + 2]) > thr;
  const fpsCounter = (a, x, y) => y < 16 && x > a.w - 200;

  window.pvDiff = (a, b, thr = 24) => {
    let n = 0, minx = 1e9, miny = 1e9, maxx = -1, maxy = -1;
    for (let i = 0; i < a.px.length; i += 4) {
      const p = i >> 2, x = p % a.w, y = a.h - 1 - Math.floor(p / a.w);
      if (fpsCounter(a, x, y) || !differs(a, b, i, thr)) continue;
      n++;
      if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
    return n ? `${n} px differ in (${minx},${miny})-(${maxx},${maxy})` : 'identical';
  };

  window.pvShowDiff = (a, b, thr = 24) => {
    let c = document.getElementById('pvdiff');
    if (!c) {
      c = document.createElement('canvas'); c.id = 'pvdiff';
      c.style.cssText = 'position:fixed;left:0;top:0;width:50%;z-index:99;border:2px solid red';
      c.onclick = () => c.remove();
      document.body.appendChild(c);
    }
    c.width = a.w; c.height = a.h;
    const ctx = c.getContext('2d'), img = ctx.createImageData(a.w, a.h);
    for (let y = 0; y < a.h; y++) for (let x = 0; x < a.w; x++) {
      const i = ((a.h - 1 - y) * a.w + x) * 4, o = (y * a.w + x) * 4;
      const d = !fpsCounter(a, x, y) && differs(a, b, i, thr), g = (a.px[i] + a.px[i + 1] + a.px[i + 2]) / 6;
      img.data[o] = d ? 255 : g; img.data[o + 1] = d ? 0 : g; img.data[o + 2] = d ? 0 : g; img.data[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  };

  // with the game paused: grab with setting a, with b, with a again (the last pair shows the noise)
  window.pvCompare = async (setA, setB) => {
    setA(); const a = await pvGrab();
    setB(); const b = await pvGrab();
    setA(); const c = await pvGrab();
    window.pvLast = { a, b, c };
    return { ab: pvDiff(a, b), noise: pvDiff(a, c) };
  };

  window.pvSweep = async (spots, setA, setB) => {
    const out = [];
    for (const [x, y, ang, pitch = 0] of spots) {
      pvx(`netevent pvpitch ${pitch}`);
      pvx(`netevent pvpos ${x} ${y} ${ang}`);
      await wait(400);
      pvx('pause'); await wait(100);
      const r = await pvCompare(setA, setB);
      pvx('pause'); await wait(50);
      out.push(`${x},${y},${ang},${pitch}: ${r.ab}${r.noise === 'identical' ? '' : ` (noise: ${r.noise})`}`);
      if (r.ab !== 'identical') window.pvLastDiff = window.pvLast;
    }
    return out;
  };

  // console output of some commands (ANSI codes stripped; the pause notice is dropped)
  const strip = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]|\x1b[78]/g, '');
  window.pvCapture = async (cmds, ms = 500) => {
    const lines = [], orig = console.log;
    console.log = (...a) => { const s = a.join(' '); if (!/M_PAUSE/.test(s)) lines.push(strip(s)); orig.apply(console, a); };
    try { for (const c of cmds) pvx(c); await wait(ms); } finally { console.log = orig; }
    return lines;
  };
  // paused: the menu prints a missing-texture notice for M_PAUSE every frame
  window.pvIsPaused = async () => {
    let n = 0; const orig = console.log;
    console.log = (...a) => { if (/M_PAUSE/.test(a.join(' '))) n++; orig.apply(console, a); };
    try { await wait(250); } finally { console.log = orig; }
    return n > 0;
  };
  window.pvSetPaused = async (want) => {
    if ((await pvIsPaused()) !== want) { pvx('pause'); await wait(150); }
    return pvIsPaused();
  };
  // fast renderer vs GZDoom's at a spot (needs the PVBench handler: netevent pvpos)
  window.pvSpot = async (map, x, y, ang, opts = {}) => {
    if (map) { pvx('map ' + map); await wait(opts.load || 9000); }
    await pvSetPaused(false);
    pvx(`netevent pvpos ${x} ${y} ${ang}`); await wait(opts.settle || 450);
    pvx('pause'); await wait(100);
    pvx('pv_freezetime 1');
    PVDraw.debug.noClipLine = !!opts.gles;
    try {
      return await pvCompare(() => pvx('pv_fast 1'), () => pvx('pv_fast 0'));
    } finally {
      pvx('pv_freezetime 0');
      PVDraw.debug.noClipLine = false;
    }
  };
  // the last comparison side by side, a region scaled up (click to close)
  // main-loop hooks for pvHitch, installed once (other code may wrap them later)
  let hitch = null;
  window.pvHitch = async (seconds = 10) => {
    if (!hitch) {
      hitch = { rec: null, at: null, s0: -1 };
      const pre = Module.preMainLoop, post = Module.postMainLoop;
      Module.preMainLoop = function () {
        hitch.s0 = performance.now();
        const r = pre ? pre.apply(this, arguments) : undefined;
        if (r === false) hitch.s0 = -1;   // a skipped turn of the loop
        return r;
      };
      Module.postMainLoop = function () {
        if (hitch.rec && hitch.s0 >= 0) { hitch.rec.push(performance.now() - hitch.s0); hitch.at.push(hitch.s0); }
        if (post) post.apply(this, arguments);
      };
    }
    const rec = hitch.rec = [], at = hitch.at = [];
    const t0 = performance.now();
    const rafs = [];
    let on = true;
    const tick = (t) => { rafs.push(t); if (on) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    await wait(seconds * 1000);
    on = false;
    hitch.rec = null;
    let gap = 0, gaps = 0;
    for (let i = 1; i < rafs.length; i++) { const g = rafs[i] - rafs[i - 1]; gap = Math.max(gap, g); if (g > 30) gaps++; }
    const sorted = [...rec].sort((a, b) => a - b), q = (f) => +(sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))] || 0).toFixed(2);
    const median = q(0.5);
    return {
      loopFps: +(rec.length / seconds).toFixed(0), medianFrameMs: median, p95FrameMs: q(0.95), p99FrameMs: q(0.99),
      worstFrameMs: +Math.max(0, ...rec).toFixed(1), framesOver25ms: rec.filter((d) => d > 25).length,
      refreshesPerSec: +(rafs.length / seconds).toFixed(0), worstRefreshGapMs: +gap.toFixed(1), refreshGapsOver30ms: gaps,
      // frames over twice the median: [ms since the start, ms]
      spikes: rec.map((d, i) => [Math.round(at[i] - t0), +d.toFixed(1)]).filter(([, d]) => d > 2 * median).slice(0, 40),
    };
  };

  let gpuLoad = null;
  window.pvGpuLoad = (n) => {
    const gl = Module.canvas.getContext('webgl2');
    if (!gpuLoad) {
      const sh = (t, src) => { const o = gl.createShader(t); gl.shaderSource(o, src); gl.compileShader(o); return o; };
      const prog = gl.createProgram();
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, '#version 300 es\nvoid main(){ gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0); }'));
      gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float; uniform int n; out vec4 o;\n' +
        'void main(){ float a = 0.0; for (int i = 0; i < n; i++) a = fract(sin(dot(gl_FragCoord.xy + a, vec2(12.9898, 78.233))) * 43758.5453); o = vec4(a); }'));
      gl.linkProgram(prog);
      gpuLoad = { n: 0, prog, un: gl.getUniformLocation(prog, 'n'), vao: gl.createVertexArray() };
      const post = Module.postMainLoop;
      Module.postMainLoop = function () {
        if (post) post.apply(this, arguments);
        if (!gpuLoad.n) return;
        // blend (ZERO, ONE): the shader runs, the image stays; only local GL queries
        const caps = [gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE, gl.SCISSOR_TEST, gl.STENCIL_TEST].map((c) => [c, gl.isEnabled(c)]);
        const p = gl.getParameter(gl.CURRENT_PROGRAM), va = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
        const bf = [gl.BLEND_SRC_RGB, gl.BLEND_DST_RGB, gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA].map((q) => gl.getParameter(q));
        gl.useProgram(gpuLoad.prog); gl.uniform1i(gpuLoad.un, gpuLoad.n); gl.bindVertexArray(gpuLoad.vao);
        for (const [c] of caps) gl.disable(c);
        gl.enable(gl.BLEND); gl.blendFunc(gl.ZERO, gl.ONE);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.useProgram(p); gl.bindVertexArray(va); gl.blendFuncSeparate(bf[0], bf[1], bf[2], bf[3]);
        for (const [c, on] of caps) if (on) gl.enable(c); else gl.disable(c);
      };
    }
    gpuLoad.n = n | 0;
  };

  window.pvShowPair = (x0, y0, wd, ht, s = 2) => {
    const { a, b } = window.pvLast;
    const crop = (img) => {
      const c = document.createElement('canvas'); c.width = wd * s; c.height = ht * s;
      c.style.cssText = `width:${wd * s / devicePixelRatio}px;height:${ht * s / devicePixelRatio}px`;
      const ctx = c.getContext('2d'), id = ctx.createImageData(wd * s, ht * s);
      for (let yy = 0; yy < ht * s; yy++) for (let xx = 0; xx < wd * s; xx++) {
        const sx = x0 + Math.floor(xx / s), sy = y0 + Math.floor(yy / s), o = (yy * wd * s + xx) * 4;
        if (sx < 0 || sy < 0 || sx >= img.w || sy >= img.h) continue;
        const i = ((img.h - 1 - sy) * img.w + sx) * 4;
        id.data[o] = img.px[i]; id.data[o + 1] = img.px[i + 1]; id.data[o + 2] = img.px[i + 2]; id.data[o + 3] = 255;
      }
      ctx.putImageData(id, 0, 0); return c;
    };
    document.getElementById('pvcrop')?.remove();
    const host = document.createElement('div'); host.id = 'pvcrop';
    host.style.cssText = 'position:fixed;left:0;top:0;z-index:100;background:#400;padding:4px;display:flex;gap:4px';
    host.onclick = () => host.remove();
    host.append(crop(a), crop(b)); document.body.append(host);
  };
})();
