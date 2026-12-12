import { loadMap } from './mapdata.js';
import { Textures } from './textures.js';
import { Level } from './level.js';
import { Renderer, compile } from './renderer.js';
import { ClassDB } from './classes.js';
import { World } from './world.js';
import { Sprites } from './sprites.js';
import { Physics } from './physics.js';
import { Player } from './player.js';
import './worldapi.js';
import { Specials } from './specials.js';
import { ACSVM } from './acs.js';
import { Hud } from './hud.js';
import { Actions } from './actions.js';
import { WeaponRenderer } from './weapon.js';
import { Audio } from './audio.js';
import { Events } from './events.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DATA = 'data/';

async function boot() {
  const canvas = $('c');
  const r = new Renderer(canvas);
  const gl = r.gl;
  const maps = await fetch(DATA + 'maps.json').then((x) => x.json());
  const mapName = (params.get('map') || 'A_NEW_DAY').toUpperCase();
  const info = maps.find((m) => m.lump.toUpperCase() === mapName) || {};
  const tx = new Textures(gl);
  const t0 = performance.now();
  const sprites = new Sprites(gl, compile);
  const [map, actorsJson] = await Promise.all([loadMap(`${DATA}maps/${mapName}.pvm`), fetch(DATA + 'actors.json').then((x) => x.json()), tx.load(DATA), sprites.loadIndex(DATA)]);
  const db = new ClassDB(actorsJson);
  const t1 = performance.now();
  const level = new Level(map, tx);
  await tx.build();
  const t2 = performance.now();
  level.buildMesh();
  const t3 = performance.now();
  r.setLevel(level, tx);
  const world = new World(db, level, sprites);
  const phys = new Physics(level, world); world.physics = phys;
  new Actions(world);
  world.textures = tx; world.renderer = r; world.mapName = mapName;
  world.specials = new Specials(world);
  const spawnInfo = world.spawnMapThings(map);
  await sprites.load(world.spritePrefixes());
  r.world = world; r.sprites = sprites;
  const t4 = performance.now();
  console.log('things', JSON.stringify(spawnInfo), `sprites ${(t4 - t3) | 0}ms, ${sprites.pages.length} atlas pages`);
  const skyName = String(params.get('sky') || (info.sky1 || 'SKY1').split(/\s+/)[0]).toUpperCase();
  const sky = await tx.bitmapFor(skyName) || await tx.bitmapFor('SKY1');
  if (sky) r.setSky(sky);
  // temporary until the ACS VM lands: ?fog=100&fade=47:646464
  if (params.get('fog')) level.levelFogDensity = +params.get('fog');
  for (const f of params.getAll('fade')) { const [tag, col] = f.split(':'); for (const s of level.sectorsByTag.get(+tag) || []) level.fade[s] = parseInt(col, 16); level.sectorsDirty = true; }
  $('msg').textContent = '';
  console.log(`map ${mapName}: load ${(t1 - t0) | 0}ms, textures ${(t2 - t1) | 0}ms, mesh ${(t3 - t2) | 0}ms; ${level.nverts} verts, ${level.drawLists.length} draw lists, ${tx.buckets.length} buckets`);

  // player at player 1 start
  let px = 0, py = 0, pang = 0;
  for (let i = 0; i < map.things; i++) if (map.thI[i * 9] === 1) { px = map.thF[i * 9]; py = map.thF[i * 9 + 1]; pang = map.thF[i * 9 + 3]; break; }
  let fly = params.has('fly'), pz = null;
  if (params.get('pos')) { const p = params.get('pos').split(',').map(Number); px = p[0]; py = p[1]; if (p.length > 2) pang = p[2]; if (p.length > 3) { pz = p[3]; fly = true; } }
  const pcls = (info.playerclass || 'tilin').toLowerCase();
  const s0 = level.sectorAt(px, py);
  const pmo = world.spawn(db.get(pcls) ? pcls : 'doomplayer', px, py, pz ?? (s0 >= 0 ? level.floorZ(s0, px, py) : 0), pang * Math.PI / 180);
  const player = new Player(world, phys, pmo); world.player = player;
  world.textures = tx; world.renderer = r; world.levelNum = maps.indexOf(info) + 1;
  world.hud = new Hud($('overlay'));
  world.acs = new ACSVM(world, map.acs);
  world.onExit = (secret) => { const next = secret && info.secretnext ? info.secretnext : info.next; if (next) location.search = '?map=' + String(next).replace(/"/g, ''); };
  world.audio = new Audio(DATA, world);
  [world.language] = await Promise.all([fetch(DATA + 'language.json').then((x) => x.json()), world.audio.load()]);
  // silence when the tab is hidden; resume when visible again
  document.addEventListener('visibilitychange', () => { const a = world.audio; if (document.hidden) { a.ctx?.suspend(); a.music.pause(); } else { a.ctx?.resume(); if (a.musicName) a.music.play().catch(() => {}); } });
  world.loadClassSprites = (info) => { const set = new Set(); for (let c = info; c; c = c.parent) for (const f of db.raw[c.name].frames) if (f.sprite && f.sprite.length === 4) set.add(f.sprite); const need = [...set].filter((p) => !sprites.frames.has(p)); if (need.length) world.spriteLoad = (world.spriteLoad || Promise.resolve()).then(() => sprites.load(need)); };
  world.events = new Events(world);
  // preload sprites for everything the gore handlers (and what they spawn) can create
  const closure = (roots) => {
    const seen = new Set(), out = [];
    const visit = (n, depth) => {
      const i = db.get(n); if (!i || seen.has(i.name) || depth > 4) return; seen.add(i.name); out.push(i);
      for (const d of i.props['dropitem#all'] || []) visit(d[0], depth + 1);
      for (let c = i; c && c.name !== 'actor'; c = c.parent) for (const f of db.raw[c.name].frames) {
        if (!f.action) continue;
        const text = f.action.code || f.action.args.join(',');
        for (const m of text.matchAll(/"([A-Za-z0-9_]+)"/g)) if (db.raw[m[1].toLowerCase()]) visit(m[1], depth + 1);
      }
    };
    roots.forEach((r) => visit(r, 0)); return out;
  };
  {
    const set = new Set();
    for (const i of closure(Events.spawnClasses())) for (let c = i; c; c = c.parent) for (const f of db.raw[c.name].frames) if (f.sprite && f.sprite.length === 4 && f.sprite !== 'TNT1') set.add(f.sprite);
    const need = [...set].filter((p) => !sprites.frames.has(p));
    if (need.length) world.spriteLoad = sprites.load(need);
  }
  const wr = new WeaponRenderer(gl, compile, sprites); r.weaponRenderer = wr;
  player.giveStartItems();
  world.acs.startOpen(); world.acs.startEnter(pmo);
  phys.checkPosition(pmo, px, py); pmo.floorz = phys.tmfloorz; pmo.ceilingz = phys.tmceilingz;
  if (pz === null) pmo.z = pmo.floorz;
  player.noclip = fly; player.calcHeight(true); player.prev.z = player.viewz;
  const cam = { x: px, y: py, z: player.viewz, yaw: pmo.angle, pitch: 0 };

  // input
  const keys = new Set();
  addEventListener('keydown', (e) => { keys.add(e.code); if (e.code === 'KeyF') { player.noclip = !player.noclip; pmo.vz = 0; } });
  addEventListener('keyup', (e) => keys.delete(e.code));
  // Mouse look. Pointer lock with raw input avoids Chrome's movement spikes on
  // Windows; where pointer lock is refused (embedded views), drag to look.
  let dragging = false;
  const lockMouse = async () => {
    if (document.pointerLockElement === canvas || !canvas.requestPointerLock) return;
    try { await canvas.requestPointerLock({ unadjustedMovement: true }); }
    catch { try { await canvas.requestPointerLock(); } catch { /* not allowed here: drag-to-look */ } }
  };
  const buttons = new Set();
  canvas.addEventListener('mousedown', (e) => { if (document.pointerLockElement === canvas) buttons.add(e.button); else { dragging = true; lockMouse(); } e.preventDefault(); });
  addEventListener('mouseup', (e) => { dragging = false; buttons.delete(e.button); });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('wheel', (e) => { player.weapons.cycle(e.deltaY > 0 ? 1 : -1); e.preventDefault(); }, { passive: false });
  addEventListener('keydown', (e) => { const n = /^Digit(\d)$/.exec(e.code); if (n) player.slotKey(+n[1]); if (e.code === 'KeyQ') player.weapons.cycle(1); });
  addEventListener('blur', () => { dragging = false; keys.clear(); });
  const SENS = 0.0022;
  addEventListener('mousemove', (e) => {
    if (document.pointerLockElement !== canvas && !dragging) return;
    let dx = e.movementX, dy = e.movementY;
    if (Math.abs(dx) > 300 || Math.abs(dy) > 300) return; // drop bogus spikes
    pmo.angle -= dx * SENS;
    player.pitch = Math.max(-1.2, Math.min(1.2, (player.pitch || 0) - dy * SENS));
  });
  const cmd = () => ({
    forward: (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0),
    side: (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0),
    run: keys.has('ShiftLeft') || keys.has('ShiftRight'), jump: keys.has('Space'), use: keys.has('KeyE'),
    fire: buttons.has(0) || keys.has('ControlLeft') || keys.has('ControlRight'), alt: buttons.has(2),
    up: keys.has('Space'), down: keys.has('KeyC'),
  });

  window.pv = { level, r, tx, cam, map, world, db, sprites, phys, player };
  let last = performance.now(), acc = 0, frames = 0, fpsT = last, fps = 0, cpu = 0, tic = 0;
  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    if (keys.has('ArrowLeft')) pmo.angle += 2 * dt;
    if (keys.has('ArrowRight')) pmo.angle -= 2 * dt;
    acc += dt; while (acc >= 1 / 35) { acc -= 1 / 35; tic++; player.tick(cmd()); tx.tick(); world.tickAll(); world.specials.tick(); world.acs.tick(); }
    world.hud.update(dt);
    player.camera(cam, acc * 35); r.frac = acc * 35;
    world.audio.update(cam);
    const c0 = performance.now();
    r.render(cam, now / 1000);
    cpu = cpu * 0.95 + (performance.now() - c0) * 0.05;
    frames++;
    if (now - fpsT > 500) { fps = (frames * 1000) / (now - fpsT); frames = 0; fpsT = now; }
    $('hud').textContent = `${fps.toFixed(0)} fps  cpu ${cpu.toFixed(2)} ms  draws ${r.stats.draws} sprites ${r.stats.sprites || 0}  ${canvas.width}x${canvas.height}\n${cam.x.toFixed(0)},${cam.y.toFixed(0)},${cam.z.toFixed(0)} sec ${level.sectorAt(cam.x, cam.y)}${player.noclip ? ' fly' : ''}`;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ?bench: time N back-to-back frames (GPU-synchronised) to get uncapped FPS
  window.pvBench = (n = 200) => {
    const px = new Uint8Array(4); const t = performance.now();
    for (let i = 0; i < n; i++) { cam.yaw += 0.01; r.render(cam, i / 60); }
    cam.yaw -= 0.01 * n;
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const ms = (performance.now() - t) / n; return { msPerFrame: +ms.toFixed(3), fps: Math.round(1000 / ms) };
  };
}

boot().catch((e) => { console.error(e); $('msg').textContent = 'Error: ' + e.message; });
