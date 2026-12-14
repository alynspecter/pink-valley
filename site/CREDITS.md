# Credits & licenses

## The Pink Valley
The Pink Valley (English version) is a GZDoom mod. All maps, art, sounds and music belong to its author(s) and the original rights holders. This page only repackages the mod for the browser: music is re-encoded to Ogg Vorbis and model textures are resized. Gameplay is unchanged.

## Engine: GZDoom (WebAssembly build)
- GZDoom 4.14.2, by Christoph Oelckers (Graf Zahl) and contributors, based on ZDoom by Marisa Heit and on id Software's Doom source code. Licensed under the **GNU GPL v3** (see `licenses/gpl.txt`).
- WebAssembly port: **ZDoomWeb** by Neil Barkhina, also GPL v3. The engine files in `engine/` are built from https://github.com/nbarkhina/ZDoomWeb at commit `243edf64d81a149e4cc9662054ab4ee59df7aafd`, with this port's changes: speed patches, and a faster renderer for the 3D view (`fast/pvdraw.js` plus C++ code compiled into the engine). Those changes are GPL v3 as well. Their source is in this port's repository, https://github.com/alynspecter/pink-valley (`tools/engine/`), and the upstream source is at the ZDoomWeb link above.
- Bundled third-party code and its licenses: see the `licenses/` folder (BSD, LGPL, bzip2, DUMB, FXAA, gdtoa).

## Base game data: Freedoom: Phase 2
Freedoom, © the Freedoom contributors, under the modified BSD license (`licenses/bsd.txt`). https://freedoom.github.io/
The unused Freedoom levels (MAP02–MAP32) are removed to cut download size.
