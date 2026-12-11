"""Patch a ZDoomWeb checkout for a faster WebAssembly build.

Usage: python tools/engine/patch_engine.py <path-to-ZDoomWeb>

Changes (all in the build, gameplay code is untouched):
  * Native WebAssembly exceptions (-fwasm-exceptions) instead of Emscripten's
    JavaScript-emulated ones. The old mode routes every call that might throw
    through a JS "invoke_*" trampoline (thousands per frame).
  * -O3 + -msimd128 for the compiled code.
  * NO_CLOCK_GETTIME: turns GZDoom's profiling cycle counters (Clock/Unclock
    around every wall, flat and sprite) into no-ops; on the web each was a
    wasm -> JS performance.now() call. Only the `stat` debug readouts and the
    sight-check statistic use them.
  * LINK_OPT becomes overridable from the make command line.
"""
import difflib
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
mk = root / 'Makefile'
s = mk.read_text()
orig = s

s = s.replace('OPT := -O2', 'OPT := -O3 -msimd128')
s = s.replace('LINK_OPT := -O1', 'LINK_OPT ?= -O1')
s = re.sub(r'(?<![\w-])-fexceptions\b', '-fwasm-exceptions', s)
s = re.sub(r'^\s*-sNO_DISABLE_EXCEPTION_CATCHING \\\n', '', s, flags=re.M)
s = s.replace('COMMON := $(OPT) -g0 -w', 'COMMON := $(OPT) -g0 -w -DNO_CLOCK_GETTIME')

for must in ('-O3 -msimd128', 'LINK_OPT ?=', '-fwasm-exceptions', '-DNO_CLOCK_GETTIME'):
    if must not in s:
        sys.exit(f'patch failed: {must!r} not applied (Makefile layout changed?)')
if 'NO_DISABLE_EXCEPTION_CATCHING' in s or re.search(r'(?<![\w-])-fexceptions\b', s):
    sys.exit('patch failed: JS exception flags still present')

mk.write_text(s)
print('Makefile patched:')
for line in difflib.unified_diff(orig.splitlines(), s.splitlines(), lineterm='', n=0):
    if not line.startswith(('---', '+++', '@@')):
        print('  ' + line)


def patch(rel, old, new, count=1):
    p = root / rel
    t = p.read_text(encoding='utf-8', errors='surrogateescape')
    if t.count(old) != count:
        sys.exit(f'patch failed: {rel}: expected {count} match(es) of {old[:60]!r}, found {t.count(old)}')
    p.write_text(t.replace(old, new), encoding='utf-8', errors='surrogateescape')
    print(f'patched {rel}')


# GLES renderer: cache sampler state per texture. The GLES backend has no sampler
# objects, so it re-sets wrap/filter/anisotropy texture parameters (2-5 WebGL
# calls, each a JS round trip) on every material bind. Texture parameters live on
# the texture object, so skip the calls when this texture already has the same
# clamp mode + filter settings.
GLES = 'src/common/rendering/gles/'
patch(GLES + 'gles_hwtexture.h', '\tbool mipmapped = false;\n',
      '\tbool mipmapped = false;\n\tint samplerKey = -1;\t// [web] last sampler state applied to this texture\n')
patch(GLES + 'gles_hwtexture.cpp', '\t\tglGenTextures(1, &glTexID);\n',
      '\t\tglGenTextures(1, &glTexID);\n\t\tsamplerKey = -1;\n')
patch(GLES + 'gles_hwtexture.cpp',
      '\tGLRenderer->mSamplerManager->Bind(texunit, clampmode, 255);\n\treturn true;\n',
      '\t{\n'
      '\t\textern int gles_SamplerStateKey();\n'
      '\t\tint key = clampmode | (gles_SamplerStateKey() << 8);\n'
      '\t\tif (key != samplerKey)\n'
      '\t\t{\n'
      '\t\t\tsamplerKey = key;\n'
      '\t\t\tGLRenderer->mSamplerManager->Bind(texunit, clampmode, 255);\n'
      '\t\t}\n'
      '\t}\n'
      '\treturn true;\n')
patch(GLES + 'gles_samplers.cpp', 'uint8_t FSamplerManager::Bind(int texunit, int num, int lastval)\n',
      '// [web] everything FSamplerManager::Bind reads, packed so callers can skip\n'
      '// redundant re-binds (see FHardwareTexture::BindOrCreate).\n'
      'int gles_SamplerStateKey()\n'
      '{\n'
      '\tbool disable = sysCallbacks.DisableTextureFilter && sysCallbacks.DisableTextureFilter();\n'
      '\tint filter = disable ? 0 : (int)gl_texture_filter;\n'
      '\tint aniso = (int)(float(gl_texture_filter_anisotropic) * 4.f);\n'
      '\treturn (filter & 15) | (disable ? 16 : 0) | ((aniso & 0x3ff) << 5);\n'
      '}\n\n'
      'uint8_t FSamplerManager::Bind(int texunit, int num, int lastval)\n')
