# The Pink Valley — web port

The Pink Valley (a GZDoom mod) running entirely in the browser through a WebAssembly build of GZDoom 4.14.2. GZDoom runs the whole game from the real game files; only the drawing of the 3D view is replaced by a much faster WebGL renderer. It is a static site, so any static host works (GitHub Pages, Netlify, itch.io…) and no special server headers are needed.

```
site/                  <- this folder is the website
  index.html, app.js   launcher: quality presets, download + cache, saves
  engine/              GZDoom wasm build (from ZDoomWeb, GPL v3) with the fast renderer + default gzdoom.ini
  fast/pvdraw.js       the fast renderer: draws GZDoom's 3D view in a few batched WebGL calls
  fast.html, fast/*.js developer test page (compares the fast renderer with GZDoom's own)
  data/                game data, built by tools/build_assets.py
  manifest.json        file sizes + hashes (cache keys), built by tools/make_manifest.py
tools/                 asset pipeline; tools/engine/ = engine patches, fast renderer (pv/) and local build
.github/workflows/     GitHub Pages deploy
```

## How it is optimized for low-end Chromebooks
- **Fast renderer:** GZDoom's own renderer rebuilds and draws the whole visible scene every frame, issuing thousands of WebGL calls, which is slow in a browser. Here GZDoom still runs everything (game logic, scripts, AI, sound, menus, HUD), but its per-frame 3D scene work is replaced. When a map loads, its walls and floors are built once with GZDoom's own code (`tools/engine/pv/pv_fast.cpp`). After that, only the sectors and walls that change are rebuilt: doors, lifts, light changes, scrolling textures and polyobjects. `fast/pvdraw.js` then draws the view in a few dozen batched WebGL calls. Sprites, their sorting, dynamic lights and brightmaps come from GZDoom's own code. GZDoom still draws 3D models, decals, the sky and what is seen through portals and mirrors. On a Ryzen 5 4500U laptop, a busy town street ran at 169 fps, against 42 fps with GZDoom's own renderer. Frames were checked pixel by pixel against GZDoom's own renderer across the maps: walls, lights, brightmaps, mirrors, portals, models, decals, doors, lifts and polyobjects. They match, except in two places where GZDoom's WebGL build differs from desktop GZDoom (it has no clip planes for portals, and it draws sprites cut by translucent planes 2–3 times over). There the fast renderer looks like desktop GZDoom.
- **Smaller download:** 149 MB in total, against about 240 MB for the desktop files. Music is re-encoded from MP3 to Ogg Vorbis (109 → 43 MB). The 31 unused Freedoom maps are stripped (21.7 → 8.8 MB). 99 unreferenced duplicate model files are dropped. Model textures are capped at 512 px, which also saves GPU memory, and all PNGs are recompressed losslessly.
- **Downloads once:** every file is kept in the browser's Cache Storage, keyed by content hash. Later launches start in a couple of seconds, even offline. After an update, only the files that changed download again.
- **Graphics presets:** Potato renders the 3D view at 50% resolution, with no dynamic lights, no texture filtering, few decals, 16 sound channels, no sprite shadows and no reflections. It also turns on the engine's low-memory vertex buffers and turns off the mod's gibs by default. Chromebooks and machines with ≤4 GB RAM get Potato automatically. Low, Medium, High and "Custom" (keep in-game settings) are also offered.
- **Uncapped frame rate (launcher option, off by default):** the engine normally draws one frame per display refresh (`requestAnimationFrame`). With this option it starts the next frame as soon as one is done, like desktop GZDoom with vsync off (the web build has no `vid_maxfps` limiter). The browser still shows at most one new picture per refresh, so the extra frames raise the frame rate but are not seen. It does not help slow computers either: with every frame slowed to 20 ms in testing, the screen showed 41 new pictures a second with it, against 45 without. While the tab is hidden the game goes back to the display's pace, which the browser pauses.
- **Faster engine build** (`tools/engine/patch_engine.py`, compiled by `tools/engine/build.mjs`). It is compiled with `-O3` and WASM SIMD. Exceptions are native WebAssembly exceptions instead of emulated ones, which removes about 2,000 JS round trips per frame. Unused profiling clocks are compiled out. The renderer skips redundant per-draw texture-sampler, uniform, matrix, vertex-attribute and polygon-offset calls. This includes the model matrix that GZDoom 4.14 re-sent with every 2D image and text character, which cut the HUD's WebGL calls from about 136 to 86 a frame.
- **No GPU stalls:** GZDoom reads GL state back once per frame when presenting. In a browser each read is a synchronous wait on the GPU. The fast renderer records that state as it is set and answers those reads itself (`installStateCache` in `fast/pvdraw.js`; `shadowGl` in `app.js` does the same when it is not loaded), so the CPU and GPU work in parallel. This cut the engine's CPU time per frame from about 8 ms to about 2.5 ms in testing. `r_ticstability` (a busy-wait meant for desktop builds) is also turned off.
- **Software-rendering warning:** if the browser has hardware acceleration off and is drawing WebGL on the CPU, the launcher says so and explains how to turn it back on.
- **Lean page:** no frameworks, a single-threaded engine (no SharedArrayBuffer or COOP/COEP headers, so it works on GitHub Pages), and files are streamed into one preallocated buffer each, so the browser never holds two copies.

## The HUD
The mod's HUD is the "fullscreen" bar in its `SBARINFO`, which GZDoom draws at screen size 11. A stray `}` in that file stops GZDoom from reading the rest, so at the status-bar sizes (3–10; GZDoom's default is 10) no HUD appears at all, on desktop too. The launcher therefore starts at size 11 (saved settings at 3–10 are moved to 11; 12, HUD off, is kept). While the mouse is captured, the Fullscreen and Quit buttons are hidden so they don't cover the HUD's key icons.

## Message text
In the browser, text printed by map scripts (ACS `Print` and `HudMessage`, such as "AUTORITY IS DEAD…") was drawn as a faint, see-through smear. GZDoom hands the text's render style to its 2D drawer through a C variable-argument list. On a PC a 4-byte value like that travels as a plain number, but WebAssembly passes it as a pointer, so the drawer read a memory address as the style. `tools/engine/patch_engine.py` passes the 32-bit value instead, as GZDoom's automap already does. The text now shows in the font's own solid colors (white for the mod's small font), as on desktop.

## Hosting on GitHub Pages
1. Create a GitHub repository and push this folder to its `main` branch. Every file is under GitHub's 100 MB limit, so Git LFS is not needed.
2. In the repo, open **Settings → Pages** and set **Source** to **GitHub Actions**.
3. The workflow in `.github/workflows/pages.yml` publishes `site/`. The game will be at `https://<user>.github.io/<repo>/`.

GitHub Pages has a soft bandwidth limit of 100 GB/month, which is roughly 650 first-time downloads. Repeat visits come from the cache and cost almost nothing. Some school networks block `github.io`. If yours does, the same `site/` folder works on Netlify (drag and drop the folder) or itch.io (zip `site/` as an HTML game).

## Rebuilding the game data
Needs Python 3 plus `pip install pillow imageio-ffmpeg pyoxipng`.

```powershell
python tools/build_assets.py "C:\Users\Azure\Documents\Pink Valley"
python tools/make_manifest.py
```

Options: `--music-q 0` gives smaller music (about 64 kbps), `--max-skin 256` gives smaller model textures, and `--skip-music` reuses the existing music pack.

## Running locally
```powershell
python -m http.server 8765 --directory site
```
Then open http://localhost:8765. Opening `index.html` straight from disk won't work, because the page has to be served over HTTP. For testing, `?args=...` appends GZDoom command-line arguments, and `?pv=0` starts with GZDoom's own renderer instead of the fast one (the console command `pv_fast 0` / `pv_fast 1` switches at any time; `pv_stats` prints per-frame costs). `?prof` exposes `pvProf()` in the console, which reports engine CPU ms per frame and the hottest calls.

`fast.html?map=SUPER` is a developer page that starts a map directly (also `&pos=x,y,angle&hold=1` to hold the player at a spot). Its console helpers in `fast/check.js` compare the two renderers: `pvSpot(map, x, y, angle)` pauses the game, freezes the render clock (`pv_freezetime 1`) and reports how many pixels differ.

## Rebuilding the engine
The engine in `site/engine/` is built locally on Windows with Node (no make or Docker):

1. Get the engine source into `build/zdw`: https://github.com/nbarkhina/ZDoomWeb at commit `243edf64d81a149e4cc9662054ab4ee59df7aafd`, then run `python tools/engine/patch_engine.py build/zdw`.
2. Get Emscripten 3.1.49 into `build/emsdk`: `git clone https://github.com/emscripten-core/emsdk build/emsdk`, then `emsdk install 3.1.49` and `emsdk activate 3.1.49` in that folder.
3. Run `node tools/engine/build.mjs`. It copies the fast renderer (`tools/engine/pv/`) into the source, applies its small GZDoom hooks (listed in `build.mjs`), compiles only what changed and writes `site/engine/`. The first build compiles all of GZDoom and takes a while; after a change to `pv_fast.cpp` it takes about a minute.
4. Run `python tools/make_manifest.py`.

`build/` is not committed.

## Licenses
See `site/CREDITS.md`. The engine is GPL v3. Its upstream source is https://github.com/nbarkhina/ZDoomWeb, and this repository's changes to it are in `tools/engine/` (patches, build hooks and the fast renderer's C++ side) and `site/fast/pvdraw.js`. Freedoom is BSD. The Pink Valley's content belongs to its author.
