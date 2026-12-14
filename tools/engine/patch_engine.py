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
  * Renderer: redundant per-draw GL state and uniform uploads are skipped.
  * Fix: script message text (ACS Print, HudMessage) passes its render style
    as a 32-bit value; WebAssembly passed the union by reference through
    "...", so the text was drawn with a garbage blend mode.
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


# --- 2. WebGL2 sampler objects ------------------------------------------------
# The GLES backend has no sampler objects: every material bind re-set wrap,
# filter and anisotropy as texture parameters (glActiveTexture x2 + 3-5
# glTexParameter, each a JS round trip). In a big outdoor view that was ~6000
# calls per frame. WebGL2 has sampler objects, so build one per clamp mode
# (with exactly the parameters the old code set) and bind it to the texture
# unit; re-binding the same sampler to a unit is skipped.
GLES = 'src/common/rendering/gles/'
samp = root / (GLES + 'gles_samplers.cpp')
t = samp.read_text(encoding='utf-8', errors='surrogateescape')
a = t.index('uint8_t FSamplerManager::Bind(int texunit, int num, int lastval)\n{')
b = t.index('void FSamplerManager::SetTextureFilterMode()')
t = t[:a] + r"""// [web] everything the sampler parameters depend on, packed into one int.
static int gles_SamplerStateKey()
{
	bool disable = sysCallbacks.DisableTextureFilter && sysCallbacks.DisableTextureFilter();
	int filter = disable ? 0 : (int)gl_texture_filter;
	int aniso = (int)(float(gl_texture_filter_anisotropic) * 4.f);
	return (filter & 15) | (disable ? 16 : 0) | ((aniso & 0x3ff) << 5);
}

static GLuint web_samplers[CLAMP_CAMTEX + 1];
static GLuint web_bound[IHardwareTexture::MAX_TEXTURES];
static int web_samplerKey = -1;

static void web_SetupSamplers()
{
	int key = gles_SamplerStateKey();
	if (key == web_samplerKey) return;
	web_samplerKey = key;
	if (web_samplers[0] == 0) glGenSamplers(CLAMP_CAMTEX + 1, web_samplers);

	int filter = sysCallbacks.DisableTextureFilter && sysCallbacks.DisableTextureFilter() ? 0 : gl_texture_filter;
	bool anisoAvailable = gles.anistropicFilterAvailable && (!sysCallbacks.DisableTextureFilter || !sysCallbacks.DisableTextureFilter());

	for (int num = 0; num <= CLAMP_CAMTEX; num++)
	{
		GLuint s = web_samplers[num];
		GLint wrapS = GL_REPEAT, wrapT = GL_REPEAT, minf, magf;
		float aniso = 1.0f;
		switch (num)
		{
		case CLAMP_X: case CLAMP_NOFILTER_X: wrapS = GL_CLAMP_TO_EDGE; break;
		case CLAMP_Y: case CLAMP_NOFILTER_Y: wrapT = GL_CLAMP_TO_EDGE; break;
		case CLAMP_XY: case CLAMP_XY_NOMIP: case CLAMP_NOFILTER_XY: wrapS = wrapT = GL_CLAMP_TO_EDGE; break;
		default: break;
		}
		switch (num)
		{
		case CLAMP_NONE: case CLAMP_X: case CLAMP_Y: case CLAMP_XY:
			minf = TexFilter[filter].minfilter; magf = TexFilter[filter].magfilter; aniso = gl_texture_filter_anisotropic; break;
		case CLAMP_XY_NOMIP: case CLAMP_CAMTEX:
			minf = TexFilter[filter].magfilter; magf = TexFilter[filter].magfilter; break;
		default: // CLAMP_NOFILTER*
			minf = GL_NEAREST; magf = GL_NEAREST; break;
		}
		glSamplerParameteri(s, GL_TEXTURE_WRAP_S, wrapS);
		glSamplerParameteri(s, GL_TEXTURE_WRAP_T, wrapT);
		glSamplerParameteri(s, GL_TEXTURE_MIN_FILTER, minf);
		glSamplerParameteri(s, GL_TEXTURE_MAG_FILTER, magf);
		if (anisoAvailable) glSamplerParameterf(s, GL_TEXTURE_MAX_ANISOTROPY_EXT, aniso);
	}
}

uint8_t FSamplerManager::Bind(int texunit, int num, int lastval)
{
	web_SetupSamplers();
	if (num < 0 || num > CLAMP_CAMTEX) num = CLAMP_NONE;
	GLuint s = web_samplers[num];
	if (web_bound[texunit] != s)
	{
		web_bound[texunit] = s;
		glBindSampler(texunit, s);
	}
	return 255;
}

// [web] Post-processing samples its own textures with their texture
// parameters, so take the samplers off every unit first.
void FSamplerManager::UnbindAll()
{
	for (int i = 0; i < IHardwareTexture::MAX_TEXTURES; i++)
	{
		if (web_bound[i] != 0)
		{
			glBindSampler(i, 0);
			web_bound[i] = 0;
		}
	}
}


""" + t[b:]
# the old UnbindAll stub must go (it is now defined above)
old_stub = 'void FSamplerManager::UnbindAll()\n{\n\n}\n\n'
if t.count(old_stub) != 1: sys.exit('patch failed: UnbindAll stub not found')
t = t.replace(old_stub, '', 1)
samp.write_text(t, encoding='utf-8', errors='surrogateescape')
print(f'patched {GLES}gles_samplers.cpp (sampler objects)')
patch(GLES + 'gles_samplers.h', 'class FSamplerManager\n{\n\tvoid UnbindAll();\n\npublic:\n',
      'class FSamplerManager\n{\npublic:\n\tvoid UnbindAll();\n')
patch(GLES + 'gles_postprocessstate.cpp', '#include "gles_postprocessstate.h"\n',
      '#include "gles_postprocessstate.h"\n#include "gles_renderer.h"\n#include "gles_samplers.h"\n')
patch(GLES + 'gles_postprocessstate.cpp',
      'FGLPostProcessState::FGLPostProcessState()\n{\n',
      'FGLPostProcessState::FGLPostProcessState()\n{\n\tGLRenderer->mSamplerManager->UnbindAll();\t// [web] sampler objects off\n')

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


# --- 3b. Buffer the model, normal and texture matrices --------------------------
# In GZDoom 4.14 every 2D image and text character (HUD, console, messages,
# menus) carries a model matrix: the 2D drawer's transform, normally the
# identity. The GLES renderer re-sent it, plus a freshly computed normal matrix,
# on every draw. Buffer them per program like the view matrices above; the
# mod's HUD went from about 136 to 86 WebGL calls a frame.
patch(GLES + 'gles_shader.h',
      '\tvoid Set(const VSMatrix* newvalue)\n\t{\n\t\tif (memcmp(newvalue, &mBuffer, sizeof(mBuffer)))\n\t\t{\n'
      '\t\t\tmBuffer = *newvalue;\n\t\t\tglUniformMatrix4fv(mIndex, 1, false, (float*)newvalue);\n\t\t}\n\t}\n',
      '\tbool Set(const VSMatrix* newvalue)\t// [web] true if it was uploaded\n\t{\n'
      '\t\tif (memcmp(newvalue, &mBuffer, sizeof(mBuffer)))\n\t\t{\n'
      '\t\t\tmBuffer = *newvalue;\n\t\t\tglUniformMatrix4fv(mIndex, 1, false, (float*)newvalue);\n'
      '\t\t\treturn true;\n\t\t}\n\t\treturn false;\n\t}\n')
patch(GLES + 'gles_shader.h',
      '\t\tFBufferedUniformMat4fv muNormalViewMatrix;\n',
      '\t\tFBufferedUniformMat4fv muNormalViewMatrix;\n'
      '\t\tFBufferedUniformMat4fv muModelMatrix;\t// [web] buffered, see ApplyShader\n'
      '\t\tFBufferedUniformMat4fv muNormalModelMatrix;\n'
      '\t\tFBufferedUniformMat4fv muTextureMatrix;\n')
patch(GLES + 'gles_shader.cpp',
      '\tshaderData->modelmatrix_index = glGetUniformLocation(shaderData->hShader, "ModelMatrix");\n',
      '\tshaderData->modelmatrix_index = glGetUniformLocation(shaderData->hShader, "ModelMatrix");\n'
      '\tshaderData->muModelMatrix.Init(shaderData->hShader, "ModelMatrix");\t// [web]\n'
      '\tshaderData->muNormalModelMatrix.Init(shaderData->hShader, "NormalModelMatrix");\n'
      '\tshaderData->muTextureMatrix.Init(shaderData->hShader, "TextureMatrix");\n')
patch(GLES + 'gles_renderstate.cpp',
      '\tif (mTextureMatrixEnabled)\n\t{\n\t\tmatrixToGL(mTextureMatrix, activeShader->cur->texturematrix_index);\n'
      '\t\tactiveShader->cur->currentTextureMatrixState = true;\n\t}\n'
      '\telse if (activeShader->cur->currentTextureMatrixState)\n\t{\n\t\tactiveShader->cur->currentTextureMatrixState = false;\n'
      '\t\tmatrixToGL(identityMatrix, activeShader->cur->texturematrix_index);\n\t}\n\n'
      '\tif (mModelMatrixEnabled)\n\t{\n\t\tmatrixToGL(mModelMatrix, activeShader->cur->modelmatrix_index);\n'
      '\t\tVSMatrix norm;\n\t\tnorm.computeNormalMatrix(mModelMatrix);\n'
      '\t\tmatrixToGL(norm, activeShader->cur->normalmodelmatrix_index);\n'
      '\t\tactiveShader->cur->currentModelMatrixState = true;\n\t}\n'
      '\telse if (activeShader->cur->currentModelMatrixState)\n\t{\n\t\tactiveShader->cur->currentModelMatrixState = false;\n'
      '\t\tmatrixToGL(identityMatrix, activeShader->cur->modelmatrix_index);\n'
      '\t\tmatrixToGL(identityMatrix, activeShader->cur->normalmodelmatrix_index);\n\t}\n',
      '\t// [web] buffered per program: unchanged matrices are not re-sent, and the\n'
      '\t// normal matrix is only recomputed when the model matrix changes.\n'
      '\tif (mTextureMatrixEnabled)\n\t{\n\t\tactiveShader->cur->muTextureMatrix.Set(&mTextureMatrix);\n'
      '\t\tactiveShader->cur->currentTextureMatrixState = true;\n\t}\n'
      '\telse if (activeShader->cur->currentTextureMatrixState)\n\t{\n\t\tactiveShader->cur->currentTextureMatrixState = false;\n'
      '\t\tactiveShader->cur->muTextureMatrix.Set(&identityMatrix);\n\t}\n\n'
      '\tif (mModelMatrixEnabled)\n\t{\n'
      '\t\tif (activeShader->cur->muModelMatrix.Set(&mModelMatrix))\n\t\t{\n'
      '\t\t\tVSMatrix norm;\n\t\t\tnorm.computeNormalMatrix(mModelMatrix);\n'
      '\t\t\tactiveShader->cur->muNormalModelMatrix.Set(&norm);\n\t\t}\n'
      '\t\tactiveShader->cur->currentModelMatrixState = true;\n\t}\n'
      '\telse if (activeShader->cur->currentModelMatrixState)\n\t{\n\t\tactiveShader->cur->currentModelMatrixState = false;\n'
      '\t\tactiveShader->cur->muModelMatrix.Set(&identityMatrix);\n'
      '\t\tactiveShader->cur->muNormalModelMatrix.Set(&identityMatrix);\n\t}\n')


# --- 3c. Render styles passed through "..." -------------------------------------
# DTA_RenderStyle reads a style's 32-bit value from the C varargs tag list.
# The HUD message code (ACS Print, HudMessage) and the cast call passed the
# FRenderStyle union itself. On x86 a 4-byte union travels like an int, but the
# WebAssembly C ABI passes a union *by reference*, so the drawer took a memory
# address for the style. Print text came out as a dim see-through smear (the
# fuzz blend) instead of the font's own colours. Pass the 32-bit value, as
# am_map.cpp already does.
patch('src/g_statusbar/hudmessages.cpp', 'DTA_RenderStyle, Style,', 'DTA_RenderStyle, Style.AsDWORD,', count=8)
patch('src/intermission/intermission.cpp', 'DTA_RenderStyle, mDefaults->RenderStyle,',
      'DTA_RenderStyle, mDefaults->RenderStyle.AsDWORD,')
patch('src/rendering/swrenderer/things/r_playersprite.cpp', 'DTA_RenderStyle, sprite.RenderStyle,',
      'DTA_RenderStyle, sprite.RenderStyle.AsDWORD,')


# --- 4. Optional: multithreaded build (--threads) ------------------------------
# Desktop GZDoom processes walls, flats and sprites on a worker thread while the
# main thread walks the BSP (gl_multithread). The web build had that switched
# off because it had no threads. With WebAssembly threads (needs a cross-origin
# isolated page, see site/coi-sw.js) we turn it back on.
# The heap is fixed-size: growable shared memory would make every JS access to
# the heap (all the WebGL calls) go through slow bounds-refresh wrappers.
if '--threads' in sys.argv:
    mb = 768
    for a in sys.argv:
        if a.startswith('--memory-mb='):
            mb = int(a.split('=', 1)[1])
    s = mk.read_text()
    s = s.replace('COMMON := $(OPT) -g0 -w', 'COMMON := $(OPT) -g0 -w -pthread', 1)
    s = s.replace('\t-sALLOW_MEMORY_GROWTH=1 \\\n',
                  '\t-sALLOW_MEMORY_GROWTH=0 \\\n\t-pthread \\\n\t-sPTHREAD_POOL_SIZE=2 \\\n'
                  '\t-sDEFAULT_PTHREAD_STACK_SIZE=4194304 \\\n', 1)
    s = re.sub(r'-sINITIAL_MEMORY=\d+', f'-sINITIAL_MEMORY={mb * 1024 * 1024}', s, count=1)
    s = s.replace('cp $(OUT) gzdoom.wasm gzdoom.data $(DISTDIR)/', 'cp $(OUT) gzdoom.wasm gzdoom.data gzdoom.worker.js $(DISTDIR)/', 1)
    for must in ('-g0 -w -pthread', '-sPTHREAD_POOL_SIZE=2', '-sALLOW_MEMORY_GROWTH=0', f'-sINITIAL_MEMORY={mb * 1024 * 1024}'):
        if must not in s:
            sys.exit(f'threads patch failed: {must!r}')
    mk.write_text(s)
    print(f'Makefile: threads on, fixed heap {mb} MB')
    patch('src/rendering/hwrenderer/scene/hw_bsp.cpp',
          '#ifdef __EMSCRIPTEN__\n// The single-threaded web build has no pthreads',
          '#if defined(__EMSCRIPTEN__) && !defined(__EMSCRIPTEN_PTHREADS__)\n// The single-threaded web build has no pthreads')
    patch('src/rendering/hwrenderer/scene/hw_bsp.cpp',
          '#ifdef __EMSCRIPTEN__\nctpl::thread_pool renderPool(0);',
          '#if defined(__EMSCRIPTEN__) && !defined(__EMSCRIPTEN_PTHREADS__)\nctpl::thread_pool renderPool(0);')
