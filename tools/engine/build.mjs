// Local Windows build of the GZDoom WebAssembly engine (ZDoomWeb, GZDoom 4.14.2)
// without make or Docker. It reads the same source lists and flags as
// build/zdw/Makefile (after tools/engine/patch_engine.py), compiles in parallel
// and only rebuilds what changed (clang -MMD dependency files).
//
//   node tools/engine/build.mjs [--jobs=6] [--link-opt=-O2] [--out=site/engine] [--no-link] [--extra-link=--profiling-funcs]
//
// Needs build/zdw (ZDoomWeb checkout, patched) and build/emsdk (emsdk with 3.1.49 active).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../..');
const ROOT = path.join(REPO, 'build', 'zdw');
const EMSDK = path.join(REPO, 'build', 'emsdk');
const arg = (name, def) => { const a = process.argv.find((s) => s.startsWith(`--${name}=`)); return a ? a.split('=').slice(1).join('=') : def; };
const JOBS = +arg('jobs', os.cpus().length);
const LINK_OPT = arg('link-opt', '-O2');
const OUT = path.resolve(REPO, arg('out', 'site/engine'));
const NO_LINK = process.argv.includes('--no-link');
const EXTRA_LINK = arg('extra-link', '').split(/\s+/).filter(Boolean); // e.g. --extra-link=--profiling-funcs

const PY = path.join(EMSDK, 'python', '3.13.3_64bit', 'python.exe');
const EMSCRIPTEN = path.join(EMSDK, 'upstream', 'emscripten');
const NODE_DIR = path.join(EMSDK, 'node', '24.19.0_64bit', 'bin');
const env = {
  ...process.env,
  EMSDK, EM_CONFIG: path.join(EMSDK, '.emscripten'),
  EMSDK_NODE: path.join(NODE_DIR, 'node.exe'), EMSDK_PYTHON: PY,
  PATH: [EMSDK, EMSCRIPTEN, NODE_DIR, process.env.PATH].join(path.delimiter),
};

// ---- make variable parsing (only the simple NAME := value form is used) ----
function parseMk(file, vars) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\\\r?\n/g, ' ');
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(:=|\?=|=)\s*(.*)$/.exec(line);
    if (m && !(m[2] === '?=' && m[1] in vars)) vars[m[1]] = m[3].trim();
  }
  return vars;
}
// ---- Pink Valley additions: bridge sources and small hooks in GZDoom -------
// tools/engine/pv/*.cpp is copied to build/zdw/src/pv/ (only when changed, so
// mtimes stay valid) and each hook below is applied once (idempotent).
const PV_SRC = path.join(REPO, 'tools', 'engine', 'pv');
const PV_DST = path.join(ROOT, 'src', 'pv');
fs.mkdirSync(PV_DST, { recursive: true });
for (const f of fs.readdirSync(PV_SRC)) {
  const src = fs.readFileSync(path.join(PV_SRC, f)), dst = path.join(PV_DST, f);
  if (!fs.existsSync(dst) || !fs.readFileSync(dst).equals(src)) fs.writeFileSync(dst, src);
}
const HOOKS = [
  // the batched renderer takes over the main 3D view (pv_fast.cpp)
  ['src/rendering/hwrenderer/scene/hw_drawinfo.cpp', 'void HWDrawInfo::DrawScene(int drawmode)\n{\n',
    'bool PV_DrawScene(HWDrawInfo* di, int drawmode);\nvoid HWDrawInfo::DrawScene(int drawmode)\n{\n\tif (PV_DrawScene(this, drawmode)) return;\n'],
  // every new level (or loaded save) bumps a counter so the static geometry is rebuilt
  ['src/rendering/hwrenderer/hw_vertexbuilder.cpp', 'void CreateVBO(FFlatVertexBuffer* fvb, TArray<sector_t>& sectors)\n{\n',
    'extern int pv_level_serial;\nvoid CreateVBO(FFlatVertexBuffer* fvb, TArray<sector_t>& sectors)\n{\n\tpv_level_serial++;\n'],
  // lets pv_fast.cpp make GZDoom re-send its blend mode after pvdraw.js used blending
  ['src/common/rendering/gles/gles_renderstate.h', '\tvoid ClearLastMaterial()\n\t{\n\t\tlastMaterial = nullptr;\n\t}\n',
    '\tvoid ClearLastMaterial()\n\t{\n\t\tlastMaterial = nullptr;\n\t}\n\n\tvoid PVForgetBlend() { stSrcBlend = stDstBlend = stBlendEquation = -1; stRenderStyle.AsDWORD = 0xffffffff; }\n'],
  // pv_fast.cpp runs GZDoom's BSP walk for visibility only: walls and flats are
  // not built again (they are in its vertex buffers), except walls PV_BspLine
  // asks for (portals, mirrors, walls with decals)
  ['src/rendering/hwrenderer/scene/hw_bsp.cpp', 'CVAR(Bool, gl_render_flats, true, 0)\n',
    'CVAR(Bool, gl_render_flats, true, 0)\nbool pv_bsp_skip = false;\nbool PV_BspLine(HWDrawInfo* di, seg_t* seg);\n'],
  ['src/rendering/hwrenderer/scene/hw_bsp.cpp', '\t\tif (gl_render_walls)\n\t\t{\n\t\t\tif (multithread)',
    '\t\tif (pv_bsp_skip ? PV_BspLine(this, seg) : (bool)gl_render_walls)\n\t\t{\n\t\t\tif (multithread)'],
  ['src/rendering/hwrenderer/scene/hw_bsp.cpp', '\t\t\t\t\t\tflat.ProcessSector(this, fakesector);\n',
    '\t\t\t\t\t\tif (!pv_bsp_skip) flat.ProcessSector(this, fakesector);\n'],
  // ... and skips things whose sprites cannot reach into the view (PV_BspThing)
  ['src/rendering/hwrenderer/scene/hw_bsp.cpp', 'bool PV_BspLine(HWDrawInfo* di, seg_t* seg);\n',
    'bool PV_BspLine(HWDrawInfo* di, seg_t* seg);\nbool PV_BspThing(HWDrawInfo* di, AActor* thing);\n'],
  ['src/rendering/hwrenderer/scene/hw_bsp.cpp', '\t\tthing->validcount = validcount;\n',
    '\t\tthing->validcount = validcount;\n\t\tif (pv_bsp_skip && !PV_BspThing(this, thing)) continue;\n'],
  // ... and tells which sectors' flats it reached (PV_BspFlat; walls: PV_BspLine)
  ['src/rendering/hwrenderer/scene/hw_bsp.cpp', 'bool PV_BspLine(HWDrawInfo* di, seg_t* seg);\nbool PV_BspThing(HWDrawInfo* di, AActor* thing);\n',
    'bool PV_BspLine(HWDrawInfo* di, seg_t* seg);\nbool PV_BspThing(HWDrawInfo* di, AActor* thing);\nvoid PV_BspFlat(HWDrawInfo* di, subsector_t* sub);\n'],
  ['src/rendering/hwrenderer/scene/hw_bsp.cpp', '\t\t\t\t\t\tif (!pv_bsp_skip) flat.ProcessSector(this, fakesector);\n',
    '\t\t\t\t\t\tif (!pv_bsp_skip) flat.ProcessSector(this, fakesector);\n\t\t\t\t\t\telse PV_BspFlat(this, sub);\n'],
  // a side got its first decal: pv_fast.cpp's walk must process that wall with the camera
  ['src/playsim/a_decals.cpp', 'EXTERN_CVAR (Bool, cl_spreaddecals)\n',
    'EXTERN_CVAR (Bool, cl_spreaddecals)\nvoid PV_DecalAttached(side_t* side);\n'],
  ['src/playsim/a_decals.cpp', '\telse wall->AttachedDecals = this;\n',
    '\telse { wall->AttachedDecals = this; PV_DecalAttached(wall); }\n'],
  // the planes GZDoom's render hacks add for missing textures: one draw per run of
  // subsectors instead of one per subsector (PV_MergeOtherPlanes)
  ['src/rendering/hwrenderer/scene/hw_drawinfo.h', '\tint\t\t\t\t\t\t\tvertexindex;\n};\n',
    '\tint\t\t\t\t\t\t\tvertexindex;\n\tint\t\t\t\t\t\t\tvertexcount;\t// > 0: triangles (merged), else a fan of sub->numlines\n};\n'],
  ['src/rendering/hwrenderer/scene/hw_renderhacks.cpp', '\tnode->vertexindex = CreateOtherPlaneVertices(node->sub, &Level->sectors[sector].floorplane);\n',
    '\tnode->vertexindex = CreateOtherPlaneVertices(node->sub, &Level->sectors[sector].floorplane);\n\tnode->vertexcount = 0;\n'],
  ['src/rendering/hwrenderer/scene/hw_renderhacks.cpp', '\tnode->vertexindex = CreateOtherPlaneVertices(node->sub, &Level->sectors[sector].ceilingplane);\n',
    '\tnode->vertexindex = CreateOtherPlaneVertices(node->sub, &Level->sectors[sector].ceilingplane);\n\tnode->vertexcount = 0;\n'],
  ['src/rendering/hwrenderer/scene/hw_renderhacks.cpp', 'void HWDrawInfo::DispatchRenderHacks()\n{\n',
    'void PV_MergeOtherPlanes(HWDrawInfo* di);\nvoid HWDrawInfo::DispatchRenderHacks()\n{\n\tPV_MergeOtherPlanes(this);\n'],
  ['src/rendering/hwrenderer/scene/hw_flats.cpp', '        state.Draw(DT_TriangleFan,node->vertexindex, num);\n',
    '        if (node->vertexcount > 0) state.Draw(DT_Triangles, node->vertexindex, node->vertexcount);\n        else state.Draw(DT_TriangleFan,node->vertexindex, num);\n'],
  // tests can hold the render clock (pv_freezetime: animated textures, warping, sky scrolling)
  ['src/d_main.cpp', 'void D_Display ()\n', 'uint64_t PV_FrameTime(uint64_t now);\nvoid D_Display ()\n'],
  ['src/d_main.cpp', '\tscreen->FrameTime = I_msTimeFS();\n\tTexAnim.UpdateAnimations(screen->FrameTime);\n',
    '\tscreen->FrameTime = PV_FrameTime(I_msTimeFS());\n\tTexAnim.UpdateAnimations(screen->FrameTime);\n'],
];
for (const [file, find, repl] of HOOKS) {
  const p = path.join(ROOT, file);
  const text = fs.readFileSync(p, 'utf8');
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const f = find.replace(/\n/g, nl), r = repl.replace(/\n/g, nl);
  if (text.includes(r)) continue;
  if (!text.includes(f)) throw new Error(`hook target not found in ${file}`);
  fs.writeFileSync(p, text.replace(f, r));
  console.log(`hooked ${file}`);
}

const vars = { ROOT: '.' };
parseMk('sources.mk', vars); parseMk('zmusic.mk', vars); parseMk('Makefile', vars);
vars.ROOT = '.'; vars.LINK_OPT = LINK_OPT;
const expand = (s, depth = 0) => depth > 8 ? s : s.replace(/\$\(([A-Za-z0-9_]+)\)/g, (_, n) => expand(vars[n] ?? '', depth + 1));
const words = (name) => expand(vars[name] || '').split(/\s+/).filter(Boolean).map((w) => w.replace(/\\"/g, '"'));

const COMMON = words('COMMON');
for (const must of ['-fwasm-exceptions', '-DNO_CLOCK_GETTIME']) if (!COMMON.includes(must)) throw new Error(`Makefile not patched (${must} missing): run tools/engine/patch_engine.py build/zdw`);
const ENGINE_FLAGS = [...words('ENGINE_INC'), ...words('ENGINE_DEF')];
const SDL = ['-sUSE_SDL=2'];

// ---- source groups, in Makefile order (later assignments win) --------------
const units = new Map(); // src -> { flags, lang, std }
const add = (list, flags, std) => { for (const src of list) units.set(src, { src, flags, cxx: !src.endsWith('.c'), std: std || '-std=c++17' }); };
add(words('ENGINE_CPP_PCH'), [...ENGINE_FLAGS, '-include', './src/g_pch.h']);
add(words('ENGINE_CPP_OTHER'), ENGINE_FLAGS);
add(words('ENGINE_C'), ENGINE_FLAGS);
add(['stubs.cpp'], []);
add(words('LIB_BZIP2'), ['-DBZ_NO_STDIO']);
add(words('LIB_LZMA'), ['-DZ7_PPMD_SUPPORT', '-I./libraries/lzma/C']);
add(words('LIB_MINIZ'), ['-DMINIZ_NO_STDIO', '-I./libraries/ZMusic/thirdparty/miniz']);
add(words('LIB_WEBP'), ['-I./libraries/webp', '-I./libraries/webp/src']);
add(words('LIB_OGG'), ['-I./libraries/ogg-main/include']);
add(words('LIB_VORBIS'), ['-I./libraries/vorbis-main/include', '-I./libraries/vorbis-main/lib', '-I./libraries/ogg-main/include']);
add(words('LIB_FLAC'), ['-DHAVE_CONFIG_H', '-DFLAC__NO_DLL', '-I./libraries/flac-master', '-I./libraries/flac-master/include', '-I./libraries/flac-master/src/libFLAC/include', '-I./libraries/ogg-main/include']);
add(words('LIB_SNDFILE'), ['-DHAVE_CONFIG_H', '-I./libraries/libsnd/src', '-I./libraries/libsnd/include', '-I./libraries/ogg-main/include', '-I./libraries/vorbis-main/include', '-I./libraries/flac-master/include']);
add(words('LIB_MPG123'), ['-I./libraries/mpg123/generated', '-I./libraries/mpg123/src', '-I./libraries/mpg123/src/include', '-I./libraries/mpg123/src/libmpg123']);
add(words('LIB_ZWIDGET'), ['-I./libraries/ZWidget/include', '-I./libraries/ZWidget/include/zwidget', '-I./libraries/ZWidget/src', ...SDL], '-std=c++20');
add(words('SDL_PLATFORM_SRCS'), [...ENGINE_FLAGS, ...SDL]);
for (const g of words('ZM_GROUPS')) add(words(`ZM_${g}_SRCS`), [...words(`ZM_${g}_INC`), ...words('ZM_GLOBAL_INC'), ...words('ZM_DEFS')]);
// Pink Valley bridge files (tools/engine/pv -> build/zdw/src/pv) go with the engine.
for (const f of fs.existsSync(path.join(ROOT, 'src', 'pv')) ? fs.readdirSync(path.join(ROOT, 'src', 'pv')) : [])
  if (f.endsWith('.cpp')) add([`src/pv/${f}`], [...ENGINE_FLAGS, '-include', './src/g_pch.h']);

const objOf = (src) => path.join('obj', src + '.o');

// ---- incremental check ------------------------------------------------------
const mtimes = new Map();
const mtime = (p) => { if (!mtimes.has(p)) { let t = -1; try { t = fs.statSync(path.join(ROOT, p)).mtimeMs; } catch {} mtimes.set(p, t); } return mtimes.get(p); };
function stale(u) {
  const o = mtime(objOf(u.src)); if (o < 0) return true;
  if (mtime(u.src) > o) return true;
  let d; try { d = fs.readFileSync(path.join(ROOT, objOf(u.src).replace(/\.o$/, '.d')), 'utf8'); } catch { return true; }
  const first = d.split(/\r?\n\r?\n|\n(?=\S)/)[0];
  const deps = first.replace(/\\\r?\n/g, ' ').split(/:\s/).slice(1).join(' ').split(/\s+/).filter(Boolean).map((s) => s.replace(/\\ /g, ' '));
  for (const dep of deps) { const t = mtime(dep); if (t < 0 || t > o) return true; }
  return false;
}

function run(args, label) {
  return new Promise((resolve) => {
    const p = spawn(PY, args, { cwd: ROOT, env, windowsHide: true });
    let out = '';
    p.stdout.on('data', (b) => { out += b; }); p.stderr.on('data', (b) => { out += b; });
    p.on('close', (code) => resolve({ code, out, label }));
  });
}

async function main() {
  const t0 = Date.now();
  // SDL2 port (cached in emsdk once)
  const stamp = path.join(ROOT, 'obj', '.sdl2_port.stamp');
  if (!fs.existsSync(stamp)) {
    console.log('building the SDL2 port (once)...');
    const r = await run([path.join(EMSCRIPTEN, 'embuilder.py'), 'build', 'sdl2'], 'sdl2');
    if (r.code) { console.error(r.out); process.exit(1); }
    fs.mkdirSync(path.dirname(stamp), { recursive: true }); fs.writeFileSync(stamp, '');
  }
  const all = [...units.values()];
  const todo = all.filter(stale);
  console.log(`${all.length} units, ${todo.length} to compile with ${JOBS} jobs`);
  let done = 0, failed = 0, next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const u = todo[next++];
      const o = objOf(u.src);
      fs.mkdirSync(path.join(ROOT, path.dirname(o)), { recursive: true });
      const tool = path.join(EMSCRIPTEN, u.cxx ? 'em++.py' : 'emcc.py');
      const args = [tool, ...COMMON, ...(u.cxx ? [u.std] : []), ...u.flags, '-MMD', '-MP', '-MF', o.replace(/\.o$/, '.d'), '-c', u.src, '-o', o];
      const r = await run(args, u.src);
      done++;
      if (r.code) { failed++; console.error(`\nFAILED ${u.src}\n${r.out.slice(0, 4000)}`); try { fs.unlinkSync(path.join(ROOT, o)); } catch {} }
      if (done % 25 === 0 || done === todo.length) {
        const el = (Date.now() - t0) / 1000, eta = el / done * (todo.length - done);
        console.log(`[${done}/${todo.length}] ${el.toFixed(0)}s elapsed, ~${(eta / 60).toFixed(1)} min left`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(JOBS, todo.length || 1) }, worker));
  if (failed) { console.error(`${failed} unit(s) failed`); process.exit(1); }
  if (NO_LINK) return;

  // ---- link ----
  const rsp = path.join(ROOT, 'obj', 'objs.rsp');
  fs.writeFileSync(rsp, all.map((u) => objOf(u.src).replace(/\\/g, '/')).join('\n'));
  const link = (opt) => run([path.join(EMSCRIPTEN, 'em++.py'), '-o', 'gzdoom.js', `@${rsp.replace(/\\/g, '/')}`, ...COMMON,
    ...words('LINKFLAGS').map((w) => (w === LINK_OPT ? opt : w)), ...words('PRELOAD'), ...EXTRA_LINK,
    '-sEXPORTED_RUNTIME_METHODS=callMain,FS,ccall,cwrap,UTF8ToString,HEAPU8,HEAP32,HEAPU32,HEAPF32'], 'link');
  console.log(`linking (${LINK_OPT})...`);
  let r = await link(LINK_OPT);
  if (r.code && LINK_OPT !== '-O1') { console.error(r.out.slice(-3000)); console.log('link failed; retrying with -O1'); r = await link('-O1'); }
  if (r.code) { console.error(r.out.slice(-6000)); process.exit(1); }
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of ['gzdoom.js', 'gzdoom.wasm', 'gzdoom.data']) fs.copyFileSync(path.join(ROOT, f), path.join(OUT, f));
  console.log(`done in ${((Date.now() - t0) / 60000).toFixed(1)} min -> ${path.relative(REPO, OUT)}`);
}
main();
