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
import { Gfx, StatusBar } from './statusbar.js';
import { Menu, settings } from './menu.js';
import { Models } from './models.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DATA = 'data/';
// data files are revalidated (cheap 304s) so a new deploy never mixes with stale cached copies
// and retried on network errors (flaky Wi-Fi, servers that drop parallel connections)
{
  const f0 = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (u, o) => {
    if (typeof u !== 'string' || !u.startsWith(DATA)) return f0(u, o);
    for (let i = 0; ; i++) {
      try { return await f0(u, { cache: 'no-cache', ...o }); }
      catch (e) { if (i >= 4) throw e; await new Promise((r) => setTimeout(r, 200 * (i + 1))); }
    }
  };
}

async function boot() {
  const canvas = $('c');
  const r = new Renderer(canvas);
  const gl = r.gl;
  const maps = await fetch(DATA + 'maps.json').then((x) => x.json());
  const title = !params.get('map');
  const mapName = (params.get('map') || 'TITLEMAP').toUpperCase();
  const skills = await fetch(DATA + 'skills.json').then((x) => x.json());
  const skillIndex = Math.max(0, Math.min(skills.length - 1, +(params.get('skill') ?? sessionStorage.getItem('pv.skill') ?? 2)));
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
  const sk = skills[skillIndex] || {}; world.skillIndex = skillIndex; world.skill = sk.spawnfilter || 3; world.skillInfo = sk;
  const phys = new Physics(level, world); world.physics = phys;
  new Actions(world);
  world.textures = tx; world.renderer = r; world.mapName = mapName;
  world.specials = new Specials(world);
  const spawnInfo = world.spawnMapThings(map);
  const models = new Models(gl, compile, DATA); await models.load(); r.models = models;
  for (const c of new Set(world.actors.map((a) => a.cls))) models.loadClass(c);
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
  const gfx = new Gfx(DATA); await gfx.load();
  const sbar = new StatusBar($('sbar'), world, gfx); world.sbar = sbar;
  world.acs = new ACSVM(world, map.acs);
  // G_PlayerFinishLevel (no hub): powerups end, items with InterHubAmount 0 (keys) are stripped
  const carry = () => {
    const inv = [...pmo.inv].filter(([k]) => { const i = db.get(k); return !(i && (i.isA('powerup') || i.isA('key') || (i.props['inventory.interhubamount'] && +i.props['inventory.interhubamount'][0] < 1))); });
    return { health: pmo.health, armor: pmo.armor | 0, armorSave: pmo.armorSave || 0, armorIcon: pmo.armorIcon || '', armorClass: pmo.armorClass || '', inv, weapon: player.weapons.weapon?.name || '', ammoMax: pmo.ammoMax ? [...pmo.ammoMax] : null, pieces: pmo.pieces ? [...pmo.pieces] : null };
  };
  const goMap = (m, keep) => {
    if (keep) sessionStorage.setItem('pv.carry', JSON.stringify(carry())); else sessionStorage.removeItem('pv.carry');
    sessionStorage.setItem('pv.skill', skillIndex); location.search = '?map=' + encodeURIComponent(String(m).replace(/"/g, '')) + '&skill=' + skillIndex;
  };
  world.onExit = (secret) => { const next = secret && info.secretnext ? info.secretnext : info.next; if (next) goMap(next, true); else location.search = ''; };
  world.audio = new Audio(DATA, world);
  [world.language] = await Promise.all([fetch(DATA + 'language.json').then((x) => x.json()), world.audio.load()]);
  // silence when the tab is hidden; resume when visible again
  document.addEventListener('visibilitychange', () => { const a = world.audio; if (document.hidden) { a.ctx?.suspend(); a.music.pause(); } else { a.ctx?.resume(); if (a.musicName) a.music.play().catch(() => {}); } });
  world.loadClassSprites = (info) => { models.loadClass(info.name); const set = new Set(); for (let c = info; c; c = c.parent) for (const f of db.raw[c.name].frames) if (f.sprite && f.sprite.length === 4) set.add(f.sprite); const need = [...set].filter((p) => !sprites.frames.has(p)); if (need.length) world.spriteLoad = (world.spriteLoad || Promise.resolve()).then(() => sprites.load(need)); };
  world.events = new Events(world);
  // TRNSLATE tables: translated copies of a sprite set are built on first use
  world.translations = sprites.trans?.tables || {};
  const trWant = new Set();
  world.requestTranslated = (key) => { if (trWant.has(key)) return; trWant.add(key); world.spriteLoad = (world.spriteLoad || Promise.resolve()).then(() => sprites.load([key])); };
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
  // inventory carried over from the previous map (hub-less Doom rules: keep everything)
  const carried = !title && JSON.parse(sessionStorage.getItem('pv.carry') || 'null');
  const levelStart = carried || null;
  if (carried) {
    pmo.health = carried.health; pmo.armor = carried.armor; pmo.armorSave = carried.armorSave; pmo.armorIcon = carried.armorIcon; pmo.armorClass = carried.armorClass;
    for (const [k, v] of carried.inv) { pmo.inv.set(k, v); if (world.invLife(k) !== null) (pmo.invTick || (pmo.invTick = new Map())).set(k, 0); }
    if (carried.ammoMax) pmo.ammoMax = new Map(carried.ammoMax);
    if (carried.pieces) pmo.pieces = new Map(carried.pieces);
    for (const w of player.weapons.owned()) player.onGive?.(w, 0);
    if (carried.weapon) player.setWeapon(carried.weapon);
  } else if (!title) player.giveStartItems();
  sessionStorage.setItem('pv.carry', JSON.stringify(levelStart)); // dying restarts the map with what you entered it with
  world.acs.startOpen(); world.acs.startEnter(pmo);
  phys.checkPosition(pmo, px, py); pmo.floorz = phys.tmfloorz; pmo.ceilingz = phys.tmceilingz;
  if (pz === null) pmo.z = pmo.floorz;
  player.noclip = fly; player.calcHeight(true); player.prev.z = player.viewz;
  const cam = { x: px, y: py, z: player.viewz, yaw: pmo.angle, pitch: 0 };

  // input
  const keys = new Set();
  const applySettings = () => {
    world.audio.sfxVolume = settings.sfx; if (world.audio.master) world.audio.master.gain.value = settings.sfx;
    world.audio.musicVolume = settings.music; world.audio.setMusicVolume(world.audio.musicScale);
    world.events.explodey = settings.explodey; sbar.hudScale = settings.hudScale; sbar.dirty = true; r.scale = settings.resScale; $('hud').style.display = settings.showFps ? '' : 'none';
  };
  const menu = new Menu($('menu'), gfx, {
    skills, audio: world.audio, language: world.language, title,
    blocks: () => sbar.blocks, setBlocks: (n) => sbar.setBlocks(n),
    onNewGame: (i) => { sessionStorage.removeItem('pv.carry'); sessionStorage.setItem('pv.skill', i); location.search = '?map=A_NEW_DAY&skill=' + i; },
    onQuit: () => { sessionStorage.removeItem('pv.carry'); location.search = ''; },
    onChange: applySettings,
    onOpen: () => { keys.clear(); buttons.clear(); if (document.pointerLockElement) document.exitPointerLock(); },
  });
  applySettings();
  if (title) menu.open();
  addEventListener('keydown', (e) => {
    keys.add(e.code);
    if (e.code === 'KeyF' && params.has('debug')) { player.noclip = !player.noclip; pmo.vz = 0; }
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') sbar.setBlocks(sbar.blocks - 1);
    if (e.code === 'Equal' || e.code === 'NumpadAdd') sbar.setBlocks(sbar.blocks + 1);
  });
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
  canvas.addEventListener('mousedown', (e) => { if (title) return; if (document.pointerLockElement === canvas) buttons.add(e.button); else { dragging = true; lockMouse(); } e.preventDefault(); });
  addEventListener('mouseup', (e) => { dragging = false; buttons.delete(e.button); });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('wheel', (e) => { player.weapons.cycle(e.deltaY > 0 ? 1 : -1); e.preventDefault(); }, { passive: false });
  addEventListener('keydown', (e) => { const n = /^Digit(\d)$/.exec(e.code); if (n) player.slotKey(+n[1]); if (e.code === 'KeyQ') player.weapons.cycle(1); });
  addEventListener('blur', () => { dragging = false; keys.clear(); });
  addEventListener('mousemove', (e) => {
    if ((document.pointerLockElement !== canvas && !dragging) || menu.active || title) return;
    const SENS = 0.0022 * settings.sens;
    let dx = e.movementX, dy = e.movementY;
    if (Math.abs(dx) > 300 || Math.abs(dy) > 300) return; // drop bogus spikes
    pmo.angle -= dx * SENS;
    player.pitch = Math.max(-1.2, Math.min(1.2, (player.pitch || 0) - dy * SENS * (settings.invert ? -1 : 1)));
  });
  const cmd = () => ({
    forward: (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0),
    side: (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0),
    run: (keys.has('ShiftLeft') || keys.has('ShiftRight')) !== settings.alwaysRun, jump: keys.has('Space'), use: keys.has('KeyE'),
    fire: buttons.has(0) || keys.has('ControlLeft') || keys.has('ControlRight'), alt: buttons.has(2),
    up: keys.has('Space'), down: keys.has('KeyC'),
  });

  window.pv = { menu, sbar, gfx, level, r, tx, cam, map, world, db, sprites, phys, player };
  let useWasDown = false;
  let last = performance.now(), acc = 0, frames = 0, fpsT = last, fps = 0, cpu = 0, tic = 0;
  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    if (keys.has('ArrowLeft')) pmo.angle += 2 * dt;
    if (keys.has('ArrowRight')) pmo.angle -= 2 * dt;
    const paused = menu.active && !title;
    if (!paused) {
      acc += dt;
      while (acc >= 1 / 35) {
        acc -= 1 / 35; tic++;
        const c = title ? {} : cmd();
        if (pmo.health <= 0 && c.use && !useWasDown) { location.reload(); return; } // Doom: use to restart after death
        useWasDown = !!c.use;
        player.tick(c); tx.tick(); world.tickAll(); world.specials.tick(); world.acs.tick(); sbar.tick(c.fire);
      }
      world.hud.update(dt);
      if (!title) world.hud.blendFrame(player, world, dt);
    }
    player.camera(cam, acc * 35); r.frac = acc * 35;
    r.colormap = pmo.powers ? world.viewColormap(pmo) : null; r.extralight = player.extralight || 0;
    world.audio.update(cam);
    const c0 = performance.now();
    r.resize(); r.barH = title ? 0 : sbar.barHeight(canvas.height);
    r.render(cam, now / 1000);
    const W2 = innerWidth, H2 = innerHeight;
    if (!title) sbar.draw(W2, H2);
    menu.draw(W2, H2);
    cpu = cpu * 0.95 + (performance.now() - c0) * 0.05;
    frames++;
    if (now - fpsT > 500) { fps = (frames * 1000) / (now - fpsT); frames = 0; fpsT = now; }
    if (settings.showFps && now - (frame.hudT || 0) > 250) frame.hudT = now, $('hud').textContent = `${fps.toFixed(0)} fps  cpu ${cpu.toFixed(2)} ms  draws ${r.stats.draws} sprites ${r.stats.sprites || 0}  ${canvas.width}x${canvas.height}\n${cam.x.toFixed(0)},${cam.y.toFixed(0)},${cam.z.toFixed(0)} sec ${level.sectorAt(cam.x, cam.y)}${player.noclip ? ' fly' : ''}`;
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
