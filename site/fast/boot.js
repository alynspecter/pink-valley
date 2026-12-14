// Test launcher for the fast renderer (development only).
//
//   fast.html?map=A_NEW_DAY&pos=-5985,6460,0&hold=200&pv=1
//
// pos=x,y,angle[,pitch] keeps the player at that spot for `hold` tics (for
// benchmarks; the console command "netevent pvpos x y angle" moves it later,
// "netevent pvpitch degrees" sets the pitch it holds, positive looks down);
// pv=0 starts with GZDoom's own renderer (same build) for comparison.
// window.pvBench(seconds) measures frame rate and CPU time per frame.
// timer=1 runs frames from a timer instead of requestAnimationFrame, for
// windows that are covered (no animation frames; timing numbers mean little).
'use strict';

(function () {
  const q = new URLSearchParams(location.search);
  if (q.get('timer') === '1') window.requestAnimationFrame = (f) => setTimeout(() => f(performance.now()), 4);
  const $ = (id) => document.getElementById(id);
  const hud = $('hud');
  const DATA = ['data/freedoom2.wad', 'data/pv-core.pk3', 'data/pv-maps.pk3', 'data/pv-music.pk3', 'data/pv-web.pk3'];
  const ENGINE = (q.get('engine') || 'engine').replace(/[^\w-]/g, '') + '/';
  const log = [];
  const say = (t) => { log.push(t); hud.textContent = log.slice(-6).join('\n'); };

  // stored zip (for the small benchmark pk3)
  function zip(files) {
    const enc = new TextEncoder();
    const crcT = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
    const crc = (b) => { let c = -1; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
    const parts = [], central = []; let off = 0;
    for (const [n, s] of Object.entries(files)) {
      const data = enc.encode(s), nb = enc.encode(n), c = crc(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, c, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, nb.length, true);
      parts.push(new Uint8Array(h.buffer), nb, data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint32(16, c, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, nb.length, true); ch.setUint32(42, off, true);
      central.push(new Uint8Array(ch.buffer), nb); off += 30 + nb.length + data.length;
    }
    const cdLen = central.reduce((a, b) => a + b.length, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, central.length / 2, true); e.setUint16(10, central.length / 2, true); e.setUint32(12, cdLen, true); e.setUint32(16, off, true);
    const all = [...parts, ...central, new Uint8Array(e.buffer)];
    const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0)); let p = 0;
    for (const a of all) { out.set(a, p); p += a.length; }
    return out;
  }

  // console "netevent pvpos x y angle" moves the held spot (and holds from then on,
  // until "netevent pvfree")
  function benchPk3(x, y, ang, pitch, hold) {
    const zs = `version "4.0"
class PVBench : EventHandler {
  int hx, hy, ha, hp; bool moved;
  override void OnRegister() { hp = ${pitch}; }
  override void NetworkProcess(ConsoleEvent e) {
    if (e.Name == "pvpos") { hx = e.Args[0]; hy = e.Args[1]; ha = e.Args[2]; moved = true; }
    if (e.Name == "pvpitch") hp = e.Args[0];
    if (e.Name == "pvfree") moved = false;   // stop holding the player there (walk, use)
    // "netevent pvspecial:special:arg1:...:arg5" runs a line special (doors, lifts, lights...)
    if (e.Name.Left(10) == "pvspecial:") {
      Array<String> f; e.Name.Split(f, ":");
      int a[6]; for (int i = 0; i < 6; i++) a[i] = i + 1 < f.Size() ? f[i + 1].ToInt() : 0;
      Console.Printf("pvspecial %d -> %d", a[0], level.ExecuteSpecial(a[0], players[0].mo, null, false, a[1], a[2], a[3], a[4], a[5]));
    }
    // "netevent pvactors radius": prints the actors near the player (debugging)
    if (e.Name == "pvactors") {
      let p = players[0].mo; if (!p) return;
      let it = ThinkerIterator.Create("Actor");
      Actor a;
      while (a = Actor(it.Next())) {
        if (a == p) continue;
        double d = p.Distance3D(a);
        if (d > e.Args[0]) continue;
        Console.Printf("pvactor %s d=%.0f pos=%.0f,%.0f,%.0f style=%d alpha=%.2f invisible=%d nosector=%d scale=%.2f,%.2f master=%s target=%s",
          a.GetClassName(), d, a.pos.x, a.pos.y, a.pos.z, a.GetRenderStyle(), a.alpha, a.bInvisible, a.bNoSector, a.scale.x, a.scale.y,
          a.master ? a.master.GetClassName() : 'none', a.target ? a.target.GetClassName() : 'none');
      }
    }
  }
  override void WorldTick() {
    let p = players[0].mo; if (!p) return;
    if (moved || (level.maptime >= 2 && level.maptime <= ${hold})) {
      p.SetOrigin(moved ? (hx, hy, 0) : (${x}, ${y}, 0), false);
      p.SetZ(p.floorz);
      p.Vel = (0, 0, 0);
      p.A_SetAngle(moved ? ha : ${ang}, SPF_INTERPOLATE);
      p.A_SetPitch(hp, SPF_INTERPOLATE);
    }
  }
}
`;
    return zip({ 'zscript.txt': zs, 'mapinfo.txt': 'gameinfo { AddEventHandlers = "PVBench" }\n' });
  }

  // frame timing: CPU time of each main-loop iteration plus frame count
  const T = { frames: 0, cpu: 0, worst: 0, t0: 0 };
  let iterStart = 0;
  window.pvBench = (seconds = 5) => new Promise((resolve) => {
    T.frames = 0; T.cpu = 0; T.worst = 0; T.t0 = performance.now(); T.list = [];
    setTimeout(() => {
      const el = performance.now() - T.t0;
      const sorted = T.list.slice().sort((a, b) => a - b);
      const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] || 0;
      resolve({ fps: +(T.frames * 1000 / el).toFixed(1), cpuAvgMs: +(T.cpu / Math.max(1, T.frames)).toFixed(2), cpuP50: +pct(0.5).toFixed(2), cpuP95: +pct(0.95).toFixed(2), cpuWorstMs: +T.worst.toFixed(2), frames: T.frames, draws: window.PVDraw && PVDraw.stats() ? PVDraw.stats().draws : null });
    }, seconds * 1000);
  });

  async function fetchBytes(url) {
    const r = await fetch(url, { cache: 'no-cache' });   // development page: never a stale copy
    if (!r.ok) throw new Error(url + ': ' + r.status);
    return new Uint8Array(await r.arrayBuffer());
  }

  async function main() {
    say('downloading…');
    const files = {};
    await Promise.all([ENGINE + 'gzdoom.wasm', ENGINE + 'gzdoom.data', 'engine/gzdoom.ini', ...DATA].map(async (u) => { files[u] = await fetchBytes(u); }));
    say('starting engine…');
    const canvas = $('canvas');
    window.Module = {
      noInitialRun: true,
      canvas,
      print: (t) => { console.log(t); if (/pv_fast|pvdraw/.test(t)) say(t); },
      printErr: (t) => console.warn(t),
      locateFile: (p) => ENGINE + p,
      getPreloadedPackage: () => files[ENGINE + 'gzdoom.data'].buffer,
      instantiateWasm: (imports, receive) => { WebAssembly.instantiate(files[ENGINE + 'gzdoom.wasm'], imports).then((r) => receive(r.instance)); return {}; },
      preMainLoop: () => { iterStart = performance.now(); },
      postMainLoop: () => { const d = performance.now() - iterStart; T.frames++; T.cpu += d; if (d > T.worst) T.worst = d; if (T.list) T.list.push(d); },
    };
    PVDraw.install(canvas);
    await new Promise((resolve, reject) => {
      Module.onRuntimeInitialized = resolve;
      Module.onAbort = (w) => reject(new Error('engine stopped: ' + w));
      const s = document.createElement('script');
      s.src = ENGINE + 'gzdoom.js?v=' + Date.now();
      s.onerror = () => reject(new Error('could not load gzdoom.js'));
      document.body.appendChild(s);
    });
    const args = ['-iwad'];
    for (const u of DATA) {
      const name = '/' + u.split('/').pop();
      FS.writeFile(name, files[u]);
      args.push(name);
      if (u === DATA[0]) args.push('-file');
    }
    // always loaded: "netevent pvpos" and "netevent pvactors" work without pos= too
    const pos = q.get('pos');
    const [x, y, a, pt] = pos ? pos.split(',').map(Number) : [0, 0, 0, 0];
    FS.writeFile('/pvbench.pk3', benchPk3(x, y, a || 0, pt || 0, pos ? +(q.get('hold') || 100000) : -1));
    args.push('/pvbench.pk3');
    const cfgDir = '/home/web_user/.config/gzdoom';
    let cur = ''; for (const part of cfgDir.split('/')) { if (!part) continue; cur += '/' + part; try { FS.mkdir(cur); } catch (e) { /* exists */ } }
    FS.writeFile(cfgDir + '/gzdoom.ini', files['engine/gzdoom.ini']);
    FS.writeFile('/config.txt', '0\r\n');
    args.push('+vid_fullscreen', '0', '+queryiwad', '0', '-skill', '3', '+map', q.get('map') || 'A_NEW_DAY', '+vid_fps', '1');
    // r_ticstability busy-waits on frames without a game tic for as long as the
    // last tic took (smoother pacing on desktop, wasted CPU in a browser tab)
    args.push('+r_ticstability', '0');
    if (q.get('mute') !== '0') args.push('+snd_mastervolume', '0', '+snd_musicvolume', '0');
    if (q.get('pv') === '0') args.push('+pv_fast', '0');
    if (q.get('args')) args.push(...q.get('args').trim().split(/\s+/));
    console.log('GZDoom args:', args.join(' '));
    for (const k in files) files[k] = null;
    Module.callMain(args);
    canvas.focus();
    const nudge = () => window.dispatchEvent(new Event('resize'));
    requestAnimationFrame(nudge); setTimeout(nudge, 100); setTimeout(nudge, 1000);
    say('running');
    setTimeout(() => { hud.style.display = 'none'; }, 3000);   // keep the game's HUD corner clear
  }
  main().catch((e) => { console.error(e); hud.style.display = ''; say('ERROR: ' + (e.message || e)); });
})();
