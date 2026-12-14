// The Pink Valley web launcher.
//
// Downloads the GZDoom WebAssembly engine and the game data (once: everything is
// kept in Cache Storage, so later launches run with no download), writes the
// data into the engine's in-memory filesystem and boots it with the chosen
// quality preset. Saves and the engine config persist in IndexedDB.
//
// The engine is GZDoom with the fast renderer (engine/, built by tools/engine/build.mjs):
// GZDoom runs the game and builds the level geometry once with its own code;
// fast/pvdraw.js draws the 3D view in a few batched WebGL calls per frame.
// ?pv=0 starts with GZDoom's own renderer instead (console: pv_fast 0/1).
'use strict';

(function () {
  const CACHE = 'pinkvalley-files';
  const CONFIG_PATH = '/home/web_user/.config/gzdoom/gzdoom.ini';
  const SAVE_ARCHIVE = '/savestate.gz';
  const $ = (id) => document.getElementById(id);

  // Files to fetch. Sizes and hashes come from manifest.json (made by tools/make_manifest.py).
  const ENGINE_DIR = 'engine/';
  const ENGINE = [ENGINE_DIR + 'gzdoom.wasm', ENGINE_DIR + 'gzdoom.data'];
  const DATA = ['data/freedoom2.wad', 'data/pv-core.pk3', 'data/pv-maps.pk3', 'data/pv-music.pk3', 'data/pv-web.pk3'];

  // Quality presets: GZDoom cvars passed on the command line. `lowmem` shrinks
  // the renderer's vertex buffers (web build only); `gore` is the default for the
  // mod's own "explodey" gibs option.
  const PRESETS = {
    potato: {
      hint: 'Renders the 3D view at half resolution, with no dynamic lights or texture filtering and few decals. Best for school Chromebooks.',
      lowmem: true, gore: false,
      cvars: { vid_scalefactor: 0.5, gl_lights: 0, gl_texture_filter: 0, gl_texture_filter_anisotropic: 1,
        cl_maxdecals: 16, r_maxparticles: 200, snd_channels: 16, r_actorspriteshadow: 0, gl_plane_reflection: 0 },
    },
    low: {
      hint: 'Renders the 3D view at 75% resolution, with no dynamic lights.',
      lowmem: true, gore: true,
      cvars: { vid_scalefactor: 0.75, gl_lights: 0, gl_texture_filter: 0, gl_texture_filter_anisotropic: 1,
        cl_maxdecals: 64, r_maxparticles: 500, snd_channels: 24, r_actorspriteshadow: 0, gl_plane_reflection: 0 },
    },
    medium: {
      hint: 'Full resolution with dynamic lights.',
      lowmem: false, gore: true,
      cvars: { vid_scalefactor: 1, gl_lights: 1, gl_texture_filter: 4, gl_texture_filter_anisotropic: 2,
        cl_maxdecals: 256, r_maxparticles: 2000, snd_channels: 32, r_actorspriteshadow: 1, gl_plane_reflection: 1 },
    },
    high: {
      hint: 'Every effect on. Only for fast computers.',
      lowmem: false, gore: true,
      cvars: { vid_scalefactor: 1, gl_lights: 1, gl_texture_filter: 4, gl_texture_filter_anisotropic: 8,
        cl_maxdecals: 1024, r_maxparticles: 4000, snd_channels: 64, r_actorspriteshadow: 1, gl_plane_reflection: 1 },
    },
    custom: { hint: 'Uses whatever you last set in the in-game Options menu.', lowmem: false, gore: null, cvars: {} },
  };

  let manifest = null;
  let started = false;
  const files = {};           // url -> Uint8Array
  let wasmResponse = null;    // cached Response for streaming compile
  let gameReady = false;
  let uncapped = false;       // "Uncapped frame rate", fixed when PLAY is pressed

  // ------------------------------------------------------------ UI helpers
  function status(text, err) { const s = $('status'); s.textContent = text; s.className = err ? 'err' : ''; }
  function mb(n) { return (n / 1048576).toFixed(n > 10485760 ? 0 : 1) + ' MB'; }
  let toastTimer = 0;
  function toast(text) {
    const t = $('toast'); t.textContent = text; t.style.display = 'block';
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.style.display = 'none'; }, 2500);
  }
  const store = {
    get(k, d) { try { const v = localStorage.getItem('pv-' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('pv-' + k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
  };

  // ------------------------------------------------------------ IndexedDB (saves + config)
  function idb(mode, fn) {
    return new Promise((resolve) => {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open('pinkvalley', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        try {
          const tx = req.result.transaction('kv', mode);
          const r = fn(tx.objectStore('kv'));
          tx.oncomplete = () => resolve(r && 'result' in r ? r.result : true);
          tx.onerror = () => resolve(null);
        } catch (e) { resolve(null); }
      };
    });
  }
  const idbGet = (key) => idb('readonly', (s) => s.get(key));
  const idbPut = (key, val) => idb('readwrite', (s) => s.put(val, key));

  // ------------------------------------------------------------ downloads + cache
  async function openCache() {
    try { return window.caches ? await caches.open(CACHE) : null; } catch (e) { return null; }
  }
  const keyFor = (url) => url + '?v=' + (manifest.files[url] ? manifest.files[url].hash : '0');

  // Drop cached files from older versions so the cache never grows without bound.
  async function pruneCache(cache, keep) {
    if (!cache) return;
    const want = new Set(keep.map((u) => new URL(keyFor(u), location.href).href));
    for (const req of await cache.keys()) if (!want.has(req.url)) await cache.delete(req);
  }

  async function isCached(cache, url) {
    return !!(cache && await cache.match(keyFor(url)));
  }

  // Fetch one file: from Cache Storage if present, else from the network
  // (streamed into one preallocated buffer so peak memory stays ~1x), then cache.
  async function getFile(cache, url, onBytes) {
    const key = keyFor(url);
    const expected = manifest.files[url] ? manifest.files[url].size : 0;
    let res = cache ? await cache.match(key) : null;
    const fromCache = !!res;
    if (!res) {
      res = await fetch(key, { cache: 'no-cache' });
      if (!res.ok) throw new Error('Could not download ' + url + ' (HTTP ' + res.status + ')');
    }
    if (url.endsWith('.wasm') && fromCache && WebAssembly.instantiateStreaming) {
      // Keep the cached Response so the browser can reuse its compiled-code cache.
      wasmResponse = res;
      onBytes(expected);
      return null;
    }
    let buf = new Uint8Array(expected || 1 << 20);
    let n = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > buf.length) {   // size unknown or changed: grow
        const bigger = new Uint8Array(Math.max(buf.length * 2, n + value.length));
        bigger.set(buf.subarray(0, n)); buf = bigger;
      }
      buf.set(value, n); n += value.length;
      onBytes(value.length);
    }
    if (n !== buf.length) buf = buf.slice(0, n);
    if (cache && !fromCache) {
      const type = url.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
      try { await cache.put(key, new Response(buf, { headers: { 'Content-Type': type } })); }
      catch (e) { console.warn('cache put failed (storage full?)', e); }
    }
    return buf;
  }

  async function downloadAll() {
    const cache = await openCache();
    const all = ENGINE.concat(DATA);
    const total = all.reduce((s, u) => s + (manifest.files[u] ? manifest.files[u].size : 0), 0);
    let done = 0;
    const cachedAll = (await Promise.all(all.map((u) => isCached(cache, u)))).every(Boolean);
    $('bar').style.display = 'block';
    const tick = (n) => {
      done += n;
      $('barfill').style.width = Math.min(100, done / total * 100).toFixed(1) + '%';
      status((cachedAll ? 'Loading saved game data… ' : 'Downloading… ') + mb(done) + ' / ' + mb(total));
    };
    // Two at a time: quicker than one-by-one, gentle on weak Wi-Fi and memory.
    const queue = all.slice().sort((a, b) => manifest.files[b].size - manifest.files[a].size);
    async function worker() {
      while (queue.length) { const u = queue.shift(); files[u] = await getFile(cache, u, tick); }
    }
    await Promise.all([worker(), worker()]);
    pruneCache(cache, all);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  // ------------------------------------------------------------ engine boot
  // Engine output: keep the first lines (boot log, handy for bug reports via
  // window.pvLog) and skip repeats so a per-frame warning can't flood DevTools.
  const bootLog = window.pvLog = [];
  let lastLine = '';
  function log(t) {
    t = String(t).replace(/\x1b\[[0-9;]*[A-Za-z]|\x1b[78]/g, '');
    if (t === lastLine) return;
    lastLine = t;
    if (bootLog.length < 3000) bootLog.push(t);
    console.log(t);
  }

  function presetArgs() {
    const q = $('quality').value;
    const p = PRESETS[q];
    const args = [];
    for (const [k, v] of Object.entries(p.cvars)) args.push('+' + k, String(v));
    // r_ticstability busy-waits on frames without a game tic for as long as the
    // last tic took ("smoothing" meant for multi-threaded desktop builds). In the
    // single-threaded browser build that is pure wasted frame time, so always off.
    args.push('+r_ticstability', '0');
    // GZDoom's seamless walls: a vertex wherever another wall's edge meets a
    // wall's edge, so no hairline cracks there (GZDoom's default leaves them;
    // through them the culled renderer would show what lies behind instead of
    // hidden walls). Built once with the level; costs nothing per frame.
    args.push('+gl_seamless', '1');
    const gore = $('gore').checked;
    args.push('+set', 'explodey', gore ? '1' : '0');
    args.push('+vid_fps', $('fps').checked ? '1' : '0');
    if (/[?&]pv=0\b/.test(location.search)) args.push('+pv_fast', '0');
    return { args, lowmem: p.lowmem };
  }

  // ?prof: count JS<->wasm import calls per frame (debugging aid).
  function instrument(imports) {
    const counts = {};
    const env = imports.env;
    for (const k of Object.keys(env)) {
      const f = env[k];
      if (typeof f !== 'function') continue;
      counts[k] = 0;
      env[k] = function () { counts[k]++; return f.apply(this, arguments); };
    }
    // Time every animation-frame callback (the engine's main loop runs in one).
    let frames = 0, busy = 0, worst = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => raf((t) => {
      const s = performance.now();
      try { cb(t); } finally {
        const d = performance.now() - s;
        busy += d; if (d > worst) worst = d; frames++;
      }
    });
    window.pvProf = () => {
      const n = Math.max(1, frames);
      const top = Object.entries(counts).filter((e) => e[1]).sort((a, b) => b[1] - a[1]).slice(0, 12)
        .map(([k, v]) => k + ': ' + Math.round(v / n) + '/frame');
      const out = { cpuMsPerFrame: +(busy / n).toFixed(2), worstMs: +worst.toFixed(1), frames, calls: top };
      for (const k in counts) counts[k] = 0;
      frames = 0; busy = 0; worst = 0;
      return out;
    };
  }

  // ---- GL state shadow ---------------------------------------------------
  // GZDoom reads GL state back (glGetIntegerv / glGetBooleanv) once per frame
  // when it presents the image. In a browser every such read is a synchronous
  // round trip to the GPU process that waits for all queued GPU work, so the CPU
  // and GPU can never overlap. We record the state as it is set and answer those
  // queries from the record instead. Anything not tracked here goes to WebGL.
  function shadowGl(gl) {
    const G = WebGL2RenderingContext;
    const caps = new Map([[G.BLEND, false], [G.SCISSOR_TEST, false], [G.DEPTH_TEST, false],
      [G.CULL_FACE, false], [G.STENCIL_TEST, false], [G.POLYGON_OFFSET_FILL, false], [G.DITHER, true]]);
    const st = {
      unit: 0, tex2d: [], samplers: [], program: null, drawFb: null, readFb: null,
      eqRgb: G.FUNC_ADD, eqA: G.FUNC_ADD, srcRgb: G.ONE, srcA: G.ONE, dstRgb: G.ZERO, dstA: G.ZERO,
      clearStencil: 0, clearDepth: 1,
    };
    const wrap = (name, after) => {
      const f = gl[name].bind(gl);
      gl[name] = function () { const r = f.apply(null, arguments); after.apply(null, arguments); return r; };
    };
    wrap('enable', (c) => { if (caps.has(c)) caps.set(c, true); });
    wrap('disable', (c) => { if (caps.has(c)) caps.set(c, false); });
    wrap('activeTexture', (u) => { st.unit = u - G.TEXTURE0; });
    wrap('bindTexture', (t, tex) => { if (t === G.TEXTURE_2D) st.tex2d[st.unit] = tex; });
    wrap('deleteTexture', (tex) => { if (tex) st.tex2d.forEach((x, i) => { if (x === tex) st.tex2d[i] = null; }); });
    wrap('bindSampler', (u, s) => { st.samplers[u] = s; });
    wrap('deleteSampler', (s) => { if (s) st.samplers.forEach((x, i) => { if (x === s) st.samplers[i] = null; }); });
    wrap('useProgram', (p) => { st.program = p; });
    wrap('bindFramebuffer', (t, fb) => {
      if (t === G.FRAMEBUFFER || t === G.DRAW_FRAMEBUFFER) st.drawFb = fb;
      if (t === G.FRAMEBUFFER || t === G.READ_FRAMEBUFFER) st.readFb = fb;
    });
    wrap('deleteFramebuffer', (fb) => { if (fb) { if (st.drawFb === fb) st.drawFb = null; if (st.readFb === fb) st.readFb = null; } });
    wrap('blendEquation', (m) => { st.eqRgb = st.eqA = m; });
    wrap('blendEquationSeparate', (a, b) => { st.eqRgb = a; st.eqA = b; });
    wrap('blendFunc', (s, d) => { st.srcRgb = st.srcA = s; st.dstRgb = st.dstA = d; });
    wrap('blendFuncSeparate', (sr, dr, sa, da) => { st.srcRgb = sr; st.dstRgb = dr; st.srcA = sa; st.dstA = da; });
    wrap('clearStencil', (v) => { st.clearStencil = v; });
    wrap('clearDepth', (v) => { st.clearDepth = v; });
    const nul = (x) => (x === undefined ? null : x);
    const answers = {
      [G.ACTIVE_TEXTURE]: () => G.TEXTURE0 + st.unit,
      [G.TEXTURE_BINDING_2D]: () => nul(st.tex2d[st.unit]),
      [G.SAMPLER_BINDING]: () => nul(st.samplers[st.unit]),
      [G.CURRENT_PROGRAM]: () => st.program,
      [G.FRAMEBUFFER_BINDING]: () => st.drawFb, // == DRAW_FRAMEBUFFER_BINDING
      [G.READ_FRAMEBUFFER_BINDING]: () => st.readFb,
      [G.BLEND_EQUATION_RGB]: () => st.eqRgb,
      [G.BLEND_EQUATION_ALPHA]: () => st.eqA,
      [G.BLEND_SRC_RGB]: () => st.srcRgb,
      [G.BLEND_SRC_ALPHA]: () => st.srcA,
      [G.BLEND_DST_RGB]: () => st.dstRgb,
      [G.BLEND_DST_ALPHA]: () => st.dstA,
      [G.STENCIL_CLEAR_VALUE]: () => st.clearStencil,
      [G.DEPTH_CLEAR_VALUE]: () => st.clearDepth,
    };
    const realGet = gl.getParameter.bind(gl);
    gl.getParameter = (p) => {
      const a = answers[p];
      if (a) return a();
      if (caps.has(p)) return caps.get(p);
      return realGet(p);
    };
    const realIs = gl.isEnabled.bind(gl);
    gl.isEnabled = (c) => (caps.has(c) ? caps.get(c) : realIs(c));
    if (/[?&]glcheck/.test(location.search)) { // debug: compare the shadow with real GL
      window.pvGlCheck = () => {
        const bad = [];
        for (const k in answers) { const v = answers[k](), r = realGet(+k); if (v !== r) bad.push([+k, v, r]); }
        caps.forEach((v, k) => { const r = realIs(k); if (v !== r) bad.push([k, v, r]); });
        return bad;
      };
    }
    return gl;
  }

  function installGlShadow(canvas) {
    if (/[?&]glshadow=0/.test(location.search)) return;
    const orig = HTMLCanvasElement.prototype.getContext;
    canvas.getContext = function (type, attrs) {
      const gl = orig.call(this, type, attrs);
      if (gl && type === 'webgl2' && !gl.__pvShadow) { gl.__pvShadow = true; shadowGl(gl); }
      return gl;
    };
  }

  function bootEngine() {
    // the fast renderer keeps its own copy of the GL state GZDoom reads back
    if (!window.PVDraw) installGlShadow($('canvas'));
    return new Promise((resolve, reject) => {
      window.Module = {
        noInitialRun: true,
        canvas: $('canvas'),
        print: log,
        printErr: log,
        locateFile: (p) => ENGINE_DIR + p,
        setStatus: (t) => { if (t) console.log('[engine]', t); },
        getPreloadedPackage: (name, size) => {
          const b = files[ENGINE_DIR + 'gzdoom.data'];
          return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.slice().buffer;
        },
        instantiateWasm: (imports, receive) => {
          if (/[?&]prof\b/.test(location.search)) instrument(imports);
          const viaBytes = (bytes) => WebAssembly.instantiate(bytes, imports).then((r) => receive(r.instance));
          const p = wasmResponse
            ? WebAssembly.instantiateStreaming(wasmResponse, imports).then((r) => receive(r.instance))
              .catch(async (e) => {
                console.warn('streaming compile failed, retrying', e);
                const c = await openCache();
                const r = await c.match(keyFor(ENGINE_DIR + 'gzdoom.wasm'));
                return viaBytes(await r.arrayBuffer());
              })
            : viaBytes(files[ENGINE_DIR + 'gzdoom.wasm']);
          p.catch(reject);
          return {};
        },
        onRuntimeInitialized: resolve,
        onAbort: (what) => reject(new Error('Engine stopped: ' + what)),
      };
      if (window.PVDraw) PVDraw.install($('canvas'));
      const s = document.createElement('script');
      const js = ENGINE_DIR + 'gzdoom.js';
      s.src = js + '?v=' + (manifest.files[js] ? manifest.files[js].hash : '0');
      s.onerror = () => reject(new Error('Could not load ' + js));
      document.body.appendChild(s);
    });
  }

  function mkdirs(dir) {
    let cur = '';
    for (const part of dir.split('/')) {
      if (!part) continue;
      cur += '/' + part;
      try { FS.mkdir(cur); } catch (e) { /* exists */ }
    }
  }

  function writeOwned(path, bytes) {
    // canOwn=true: MEMFS keeps this exact buffer instead of copying it.
    const st = FS.open(path, 'w');
    FS.write(st, bytes, 0, bytes.length, 0, true);
    FS.close(st);
  }

  // The mod's HUD is its SBARINFO "fullscreen" bar, which GZDoom draws at
  // screen size 11. A stray "}" in that SBARINFO stops GZDoom from reading the
  // rest, so the status-bar sizes (3-10, GZDoom's default is 10) draw no HUD at
  // all, on desktop too. Saved configs at those sizes start at 11 instead;
  // 12 (HUD turned off) is kept.
  function fullscreenHud(ini) {
    let s = '';
    for (let i = 0; i < ini.length; i += 8192) s += String.fromCharCode.apply(null, ini.subarray(i, i + 8192));
    const t = s.replace(/^screenblocks=(\d+)/gm, (all, v) => (+v < 11 ? 'screenblocks=11' : all));
    return t === s ? ini : Uint8Array.from(t, (c) => c.charCodeAt(0));
  }

  async function seedConfig() {
    let ini = await idbGet('config');
    if (!ini || !ini.length) {
      const ini0 = ENGINE_DIR + 'gzdoom.ini';
      const r = await fetch(ini0 + '?v=' + (manifest.files[ini0] || {}).hash);
      ini = new Uint8Array(await r.arrayBuffer());
    }
    mkdirs(CONFIG_PATH.slice(0, CONFIG_PATH.lastIndexOf('/')));
    FS.writeFile(CONFIG_PATH, fullscreenHud(ini));
  }

  async function play() {
    if (started) return;
    started = true;
    store.set('quality', $('quality').value);
    store.set('gore-' + $('quality').value, $('gore').checked);
    store.set('fps', $('fps').checked);
    store.set('uncap', uncapped = $('uncap').checked);
    $('play').disabled = true;
    $('play').textContent = 'Starting…';
    try {
      await downloadAll();
      status('Starting the engine…');
      await bootEngine();

      const memfsArgs = ['-iwad'];
      for (const u of DATA) {
        const name = '/' + u.split('/').pop();
        writeOwned(name, files[u]);
        files[u] = null;
        memfsArgs.push(name);
        if (u === DATA[0]) memfsArgs.push('-file');
      }
      files[ENGINE_DIR + 'gzdoom.data'] = null;
      files[ENGINE_DIR + 'gzdoom.wasm'] = null;
      await seedConfig();

      const { args, lowmem } = presetArgs();
      FS.writeFile('/config.txt', (lowmem ? '1' : '0') + '\r\n');
      let all = memfsArgs.concat(['+vid_fullscreen', '0', '+queryiwad', '0'], args);
      const extra = new URLSearchParams(location.search).get('args');   // e.g. ?args=+map SHOW
      if (extra) all = all.concat(extra.trim().split(/\s+/));
      console.log('GZDoom args:', all.join(' '));

      document.body.classList.add('playing');
      window.dispatchEvent(new Event('resize'));
      Module.callMain(all);
      $('canvas').focus();
      // SDL reads the canvas CSS size on resize; nudge it once the window exists.
      const nudge = () => window.dispatchEvent(new Event('resize'));
      requestAnimationFrame(nudge); setTimeout(nudge, 100); setTimeout(nudge, 1000);
    } catch (e) {
      console.error(e);
      document.body.classList.remove('playing');
      status(e.message || String(e), true);
      $('play').textContent = 'Try again';
      $('play').disabled = false;
      started = false;
      if (window.Module && Module.calledRun === undefined && document.querySelector(`script[src^="${ENGINE_DIR}gzdoom.js"]`)) {
        // A half-booted engine cannot be restarted in place.
        $('play').onclick = () => location.reload();
      }
    }
  }

  // ------------------------------------------------------------ frame pacing
  // The engine's main loop runs once per display refresh (requestAnimationFrame).
  // "Uncapped frame rate" switches it to Emscripten's setImmediate timing, which
  // starts the next frame as soon as one is done, like desktop GZDoom with vsync
  // off (the web build has no vid_maxfps limiter), paced so it never queues more
  // frames than the GPU can draw (PVDraw.setUncapped). While the tab is hidden
  // the loop goes back to requestAnimationFrame, which the browser stops, so a
  // background tab doesn't keep playing and using power.
  function applyFrameTiming() {
    if (!uncapped || !gameReady) return;
    if (!window.PVDraw || !PVDraw.setUncapped(!document.hidden))
      console.warn('Uncapped frame rate: the engine has no _emscripten_set_main_loop_timing');
  }

  // ------------------------------------------------------------ callbacks from the engine (EM_ASM)
  window.myApp = {
    loggedIn: false,
    onGameReady() {
      // The engine calls this right before it starts its main loop (which sets
      // requestAnimationFrame timing), so switch the timing once that has run.
      setTimeout(applyFrameTiming);
      if (gameReady) return;
      gameReady = true;
      idbGet('saves').then((bytes) => {
        if (!bytes || !bytes.length || typeof Module._neil_unserialize !== 'function') return;
        try { FS.writeFile(SAVE_ARCHIVE, bytes); Module._neil_unserialize(); } catch (e) { console.warn(e); }
      });
    },
    LoadStateEvent(ok) { if (ok) toast('Saved games restored'); },
    onGameSaved() {
      if (!gameReady || typeof Module._neil_serialize !== 'function') return;
      Module._neil_serialize();   // -> SaveStateEvent
    },
    SaveStateEvent(ok) {
      if (!ok) return;
      try {
        const bytes = FS.readFile(SAVE_ARCHIVE);
        idbPut('saves', bytes).then((r) => toast(r ? 'Game saved in this browser' : 'Could not store the save'));
      } catch (e) { console.warn(e); }
    },
    onConfigWritten() {
      try { idbPut('config', FS.readFile(CONFIG_PATH)); } catch (e) { /* ignore */ }
    },
    toggleFullscreen() { toggleFs(); },
  };

  function toggleFs() {
    const el = $('game');
    if (document.fullscreenElement) document.exitFullscreen();
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
    $('canvas').focus();
  }
  document.addEventListener('fullscreenchange', () => {
    $('game').classList.toggle('fs', !!document.fullscreenElement);
    window.dispatchEvent(new Event('resize'));
  });

  // ------------------------------------------------------------ startup
  function applyPresetUi() {
    const q = $('quality').value;
    $('qhint').textContent = PRESETS[q].hint;
    const def = PRESETS[q].gore;
    $('gore').checked = store.get('gore-' + q, def === null ? true : def);
  }

  // Software WebGL (SwiftShader, llvmpipe, Microsoft Basic Render) is many times
  // slower than a real GPU; that is usually hardware acceleration being off.
  let swGpu;
  function softwareGpu() {
    if (swGpu !== undefined) return swGpu;
    swGpu = false;
    try {
      const gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: false });
      if (!gl) return false;
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const r = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      swGpu = /swiftshader|llvmpipe|softpipe|basic render|software/i.test(r);
    } catch (e) { /* keep false */ }
    return swGpu;
  }

  function guessQuality() {
    if (softwareGpu()) return 'potato';
    const mem = navigator.deviceMemory || 8;
    const cores = navigator.hardwareConcurrency || 4;
    const cros = /CrOS/.test(navigator.userAgent);
    if (cros || mem <= 4 || cores <= 4) return 'potato';
    return mem >= 8 && cores >= 8 ? 'medium' : 'low';
  }

  async function init() {
    $('quality').value = store.get('quality', guessQuality());
    if (softwareGpu() && $('gpuwarn')) $('gpuwarn').hidden = false;
    $('fps').checked = store.get('fps', false);
    $('uncap').checked = store.get('uncap', false);
    document.addEventListener('visibilitychange', applyFrameTiming);
    applyPresetUi();
    $('quality').addEventListener('change', applyPresetUi);
    $('play').addEventListener('click', play);
    $('btnFs').addEventListener('click', toggleFs);
    $('btnQuit').addEventListener('click', () => location.reload());
    // The buttons sit over the HUD's key icons (top right): hide them while
    // the mouse is captured for play; Esc releases it and shows them again.
    document.addEventListener('pointerlockchange', () => {
      $('hud').style.visibility = document.pointerLockElement ? 'hidden' : '';
    });
    $('clear').addEventListener('click', async () => {
      if (!confirm('Delete the downloaded game files? Your saves are kept. The game will download again next time.')) return;
      try { await caches.delete(CACHE); } catch (e) { /* ignore */ }
      status('Downloaded game data deleted.');
      refreshCachedLabel();
    });

    const warn = [];
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) warn.push('This browser has WebGL 2 turned off or unsupported, so the game cannot run. Try an up-to-date Chrome, Edge or Firefox.');
    if (!window.WebAssembly) warn.push('This browser does not support WebAssembly.');
    if (warn.length) { $('warn').style.display = 'block'; $('warn').textContent = warn.join(' '); }

    try {
      const r = await fetch('manifest.json', { cache: 'no-cache' });
      manifest = await r.json();
    } catch (e) {
      status('Could not load manifest.json: ' + e.message, true);
      return;
    }
    refreshCachedLabel();
    $('play').disabled = warn.length > 0;
    $('play').textContent = 'PLAY';
  }

  async function refreshCachedLabel() {
    const all = ENGINE.concat(DATA);
    const total = all.reduce((s, u) => s + (manifest.files[u] ? manifest.files[u].size : 0), 0);
    $('size').textContent = mb(total);
    const cache = await openCache();
    const have = (await Promise.all(all.map((u) => isCached(cache, u)))).every(Boolean);
    if (have) status('Game data is saved on this device, so it will start without downloading.');
  }

  init();
})();
