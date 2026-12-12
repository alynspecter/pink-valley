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

# --- 3. Skip redundant per-draw uniform / state uploads ----------------------
# The GLES renderer re-uploaded the projection, view and normal matrices plus
# several vec4s on every draw. The buffered matrix uniform had its cache
# disabled ("breaks 2D menu"): its cache was seeded with VSMatrix(0), which is
# the *identity*, while a freshly linked program holds all zeros, so the first
# identity upload got skipped. Seed it with bytes no real matrix has instead.
patch(GLES + 'gles_shader.h',
      '\t\tmIndex = glGetUniformLocation(hShader, name);\n\t\tmBuffer = 0;\n\t}\n\n\tvoid Set(const VSMatrix* newvalue)\n\t{\n'
      '\t\t//if (memcmp(newvalue, &mBuffer, sizeof(mBuffer))) // Breaks 2D menu for some reason..\n',
      '\t\tmIndex = glGetUniformLocation(hShader, name);\n\t\tmemset((void*)&mBuffer, 0xff, sizeof(mBuffer));\t// [web] never equals a real matrix\n\t}\n\n\tvoid Set(const VSMatrix* newvalue)\n\t{\n'
      '\t\tif (memcmp(newvalue, &mBuffer, sizeof(mBuffer)))\n')
# Unbuffered vec4 uniforms (camera position, clip line, detail, glow, split...)
# become buffered. A new program's uniforms are zero, which matches the zeroed cache.
patch(GLES + 'gles_shader.h',
      'class FUniform4f\n{\n\tint mIndex;\n\npublic:\n\tvoid Init(GLuint hShader, const GLchar *name)\n\t{\n'
      '\t\tmIndex = glGetUniformLocation(hShader, name);\n\t}\n\n\tvoid Set(const float *newvalue)\n\t{\n'
      '\t\tglUniform4fv(mIndex, 1, newvalue);\n\t}\n\n\tvoid Set(float a, float b, float c, float d)\n\t{\n'
      '\t\tglUniform4f(mIndex, a, b, c, d);\n\t}\n\n\tvoid Set(PalEntry newvalue)\n\t{\n'
      '\t\tglUniform4f(mIndex, newvalue.r / 255.f, newvalue.g / 255.f, newvalue.b / 255.f, newvalue.a / 255.f);\n\t}\n',
      'class FUniform4f\t// [web] buffered: skips uploads of an unchanged value\n{\n\tint mIndex;\n\tfloat mBuffer[4];\n\npublic:\n'
      '\tvoid Init(GLuint hShader, const GLchar *name)\n\t{\n'
      '\t\tmIndex = glGetUniformLocation(hShader, name);\n\t\tmemset(mBuffer, 0, sizeof(mBuffer));\n\t}\n\n'
      '\tvoid Set(const float *newvalue)\n\t{\n'
      '\t\tif (memcmp(newvalue, mBuffer, sizeof(mBuffer)))\n\t\t{\n'
      '\t\t\tmemcpy(mBuffer, newvalue, sizeof(mBuffer));\n\t\t\tglUniform4fv(mIndex, 1, newvalue);\n\t\t}\n\t}\n\n'
      '\tvoid Set(float a, float b, float c, float d)\n\t{\n'
      '\t\tconst float v[4] = { a, b, c, d };\n\t\tSet(v);\n\t}\n\n'
      '\tvoid Set(PalEntry newvalue)\n\t{\n'
      '\t\tSet(newvalue.r / 255.f, newvalue.g / 255.f, newvalue.b / 255.f, newvalue.a / 255.f);\n\t}\n')
# Constant vertex attributes (colour, normal) are context state in WebGL2 and
# persist across draws, so only re-send them when they change.
patch(GLES + 'gles_renderstate.cpp',
      '\tglVertexAttrib4fv(VATTR_COLOR, &mStreamData.uVertexColor.X);\n\tglVertexAttrib4fv(VATTR_NORMAL, &mStreamData.uVertexNormal.X);\n',
      '\t// [web] skip unchanged constant attributes\n'
      '\tif (!mAttribValid || memcmp(mLastVertexColor, &mStreamData.uVertexColor.X, sizeof(mLastVertexColor)))\n\t{\n'
      '\t\tmemcpy(mLastVertexColor, &mStreamData.uVertexColor.X, sizeof(mLastVertexColor));\n'
      '\t\tglVertexAttrib4fv(VATTR_COLOR, &mStreamData.uVertexColor.X);\n\t}\n'
      '\tif (!mAttribValid || memcmp(mLastVertexNormal, &mStreamData.uVertexNormal.X, sizeof(mLastVertexNormal)))\n\t{\n'
      '\t\tmemcpy(mLastVertexNormal, &mStreamData.uVertexNormal.X, sizeof(mLastVertexNormal));\n'
      '\t\tglVertexAttrib4fv(VATTR_NORMAL, &mStreamData.uVertexNormal.X);\n\t}\n'
      '\tmAttribValid = true;\n')
# Polygon offset was disabled/enabled and set on every draw.
patch(GLES + 'gles_renderstate.cpp',
      '\tif (mBias.mFactor == 0 && mBias.mUnits == 0)\n\t{\n\t\tglDisable(GL_POLYGON_OFFSET_FILL);\n\t}\n\telse\n\t{\n'
      '\t\tglEnable(GL_POLYGON_OFFSET_FILL);\n\t}\n\tglPolygonOffset(mBias.mFactor, mBias.mUnits);\n',
      '\t// [web] only touch polygon offset state when it changes\n'
      '\tif (!mBiasValid || mBias.mFactor != mLastBiasFactor || mBias.mUnits != mLastBiasUnits)\n\t{\n'
      '\t\tif (mBias.mFactor == 0 && mBias.mUnits == 0)\n\t\t{\n\t\t\tglDisable(GL_POLYGON_OFFSET_FILL);\n\t\t}\n\t\telse\n\t\t{\n'
      '\t\t\tglEnable(GL_POLYGON_OFFSET_FILL);\n\t\t}\n\t\tglPolygonOffset(mBias.mFactor, mBias.mUnits);\n'
      '\t\tmLastBiasFactor = mBias.mFactor;\n\t\tmLastBiasUnits = mBias.mUnits;\n\t\tmBiasValid = true;\n\t}\n')
patch(GLES + 'gles_renderstate.cpp',
      '\tmCurrentVertexBuffer = nullptr;\n\tmCurrentVertexOffsets[0] = mVertexOffsets[0] = 0;\n',
      '\tmCurrentVertexBuffer = nullptr;\n\tmCurrentVertexOffsets[0] = mVertexOffsets[0] = 0;\n'
      '\tmAttribValid = false;\t// [web] state caches\n\tmBiasValid = false;\n')
patch(GLES + 'gles_renderstate.h',
      '\tuint8_t mLastDepthClamp : 1;\n',
      '\tuint8_t mLastDepthClamp : 1;\n\n'
      '\t// [web] caches of GL state last sent (see ApplyShader / ApplyState)\n'
      '\tbool mAttribValid = false, mBiasValid = false;\n'
      '\tfloat mLastVertexColor[4] = {}, mLastVertexNormal[4] = {};\n'
      '\tfloat mLastBiasFactor = 0, mLastBiasUnits = 0;\n')
