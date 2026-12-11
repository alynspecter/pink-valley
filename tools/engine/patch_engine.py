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
