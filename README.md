# The Pink Valley — web port

The Pink Valley (a GZDoom mod) running entirely in the browser through a WebAssembly build of GZDoom 4.14.2. It is a static site, so any static host works (GitHub Pages, Netlify, itch.io…) and no special server headers are needed.

```
site/                  <- this folder is the website
  index.html, app.js   launcher: quality presets, download + cache, saves
  engine/              GZDoom wasm build (from ZDoomWeb, GPL v3) + default gzdoom.ini
  data/                game data, built by tools/build_assets.py
  manifest.json        file sizes + hashes (cache keys), built by tools/make_manifest.py
tools/                 asset pipeline
.github/workflows/     GitHub Pages deploy
```

## How it is optimized for low-end Chromebooks
- **Smaller download:** 149 MB in total, against about 240 MB for the desktop files. Music is re-encoded from MP3 to Ogg Vorbis (109 → 43 MB). The 31 unused Freedoom maps are stripped (21.7 → 8.8 MB). 99 unreferenced duplicate model files are dropped. Model textures are capped at 512 px, which also saves GPU memory, and all PNGs are recompressed losslessly.
- **Downloads once:** every file is kept in the browser's Cache Storage, keyed by content hash. Later launches start in a couple of seconds, even offline. After an update, only the files that changed download again.
- **Graphics presets:** Potato renders the 3D view at 50% resolution, with no dynamic lights, no texture filtering, few decals, 16 sound channels, no sprite shadows and no reflections. It also turns on the engine's low-memory vertex buffers and turns off the mod's gibs by default. Chromebooks and machines with ≤4 GB RAM get Potato automatically. Low, Medium, High and "Custom" (keep in-game settings) are also offered.
- **Lean page:** no frameworks, a single-threaded engine (no SharedArrayBuffer or COOP/COEP headers, so it works on GitHub Pages), and files are streamed into one preallocated buffer each, so the browser never holds two copies.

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
Then open http://localhost:8765. Opening `index.html` straight from disk won't work, because the page has to be served over HTTP. For testing, `?args=...` appends GZDoom command-line arguments.

## Licenses
See `site/CREDITS.md`. The engine is GPL v3, and its source is at https://github.com/nbarkhina/ZDoomWeb. Freedoom is BSD. The Pink Valley's content belongs to its author.
