import { loadMap } from './mapdata.js';
import { Textures } from './textures.js';
import { Level } from './level.js';
import { Renderer, compile } from './renderer.js';
import { ClassDB } from './classes.js';
import { World } from './world.js';
import { Sprites } from './sprites.js';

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

  // camera at player 1 start
  const cam = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, fly: params.has('fly') };
  for (let i = 0; i < map.things; i++) if (map.thI[i * 9] === 1) { cam.x = map.thF[i * 9]; cam.y = map.thF[i * 9 + 1]; cam.yaw = (map.thF[i * 9 + 3] * Math.PI) / 180; break; }
  if (params.get('pos')) { const p = params.get('pos').split(',').map(Number); cam.x = p[0]; cam.y = p[1]; if (p.length > 2) cam.yaw = (p[2] * Math.PI) / 180; if (p.length > 3) { cam.z = p[3]; cam.fly = true; } }
  const s0 = level.sectorAt(cam.x, cam.y);
  if (!cam.fly || !cam.z) cam.z = (s0 >= 0 ? level.floorZ(s0, cam.x, cam.y) : 0) + 41;

  // input
  const keys = new Set();
  addEventListener('keydown', (e) => { keys.add(e.code); if (e.code === 'KeyF') cam.fly = !cam.fly; });
  addEventListener('keyup', (e) => keys.delete(e.code));
  canvas.addEventListener('click', () => canvas.requestPointerLock?.());
  addEventListener('mousemove', (e) => {
    if (document.pointerLockElement !== canvas) return;
    cam.yaw -= e.movementX * 0.0025; cam.pitch = Math.max(-1.5, Math.min(1.5, cam.pitch - e.movementY * 0.0025));
  });

  window.pv = { level, r, tx, cam, map, world, db, sprites };
  let last = performance.now(), acc = 0, frames = 0, fpsT = last, fps = 0, cpu = 0, tic = 0;
  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    const sp = (keys.has('ShiftLeft') ? 600 : 250) * dt;
    const fx = Math.cos(cam.yaw), fy = Math.sin(cam.yaw);
    if (keys.has('KeyW')) { cam.x += fx * sp; cam.y += fy * sp; }
    if (keys.has('KeyS')) { cam.x -= fx * sp; cam.y -= fy * sp; }
    if (keys.has('KeyA')) { cam.x -= fy * sp; cam.y += fx * sp; }
    if (keys.has('KeyD')) { cam.x += fy * sp; cam.y -= fx * sp; }
    if (keys.has('ArrowLeft')) cam.yaw += 2 * dt;
    if (keys.has('ArrowRight')) cam.yaw -= 2 * dt;
    if (cam.fly) { if (keys.has('Space')) cam.z += sp; if (keys.has('KeyC')) cam.z -= sp; }
    else { const s = level.sectorAt(cam.x, cam.y); if (s >= 0) cam.z = level.floorZ(s, cam.x, cam.y) + 41; }
    acc += dt; while (acc >= 1 / 35) { acc -= 1 / 35; tic++; tx.tick(); world.tickAll(); }
    const c0 = performance.now();
    r.render(cam, now / 1000);
    cpu = cpu * 0.95 + (performance.now() - c0) * 0.05;
    frames++;
    if (now - fpsT > 500) { fps = (frames * 1000) / (now - fpsT); frames = 0; fpsT = now; }
    $('hud').textContent = `${fps.toFixed(0)} fps  cpu ${cpu.toFixed(2)} ms  draws ${r.stats.draws} sprites ${r.stats.sprites || 0}  ${canvas.width}x${canvas.height}\n${cam.x.toFixed(0)},${cam.y.toFixed(0)},${cam.z.toFixed(0)} sec ${level.sectorAt(cam.x, cam.y)}${cam.fly ? ' fly' : ''}`;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ?bench: time N back-to-back frames (GPU-synchronised) to get uncapped FPS
  window.pvBench = (n = 200) => {
    const px = new Uint8Array(4); const t = performance.now();
    for (let i = 0; i < n; i++) { cam.yaw += 0.01; r.render(cam, i / 60); }
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const ms = (performance.now() - t) / n; return { msPerFrame: +ms.toFixed(3), fps: Math.round(1000 / ms) };
  };
}

boot().catch((e) => { console.error(e); $('msg').textContent = 'Error: ' + e.message; });
