// Pink Valley web renderer bridge: "GZDoom computes, JavaScript draws".
//
// GZDoom's own code still decides what every wall, floor and sprite looks like:
// HWWall::Process (in its camera-free mesh mode), the flat vertex builder,
// HWSprite::Process and SetColor/SetFog all run unchanged. What is replaced is
// the per-frame part that is too slow in a browser: walking the BSP, rebuilding
// every visible wall each frame and issuing one draw call per surface.
// Instead the level is turned into one vertex buffer once, and site/fast/pvdraw.js
// draws it in a few large batches.
//
// When the level changes (moving floors and doors, light and colour changes,
// texture swaps, scrolling, polyobjects) only the affected sides and sectors go
// through GZDoom's code again. A surface that keeps its shape is updated in
// place; one whose shape changed is hidden in the static buffer and drawn from a
// small dynamic buffer instead. Animated textures are mapped to their current
// frame per frame, without touching geometry.
//
// Portals and mirrors use GZDoom's own portal manager (stencil, view transform,
// recursion limits); their contents come back here as DM_PORTAL scenes. Models
// and decals are drawn by GZDoom itself.
//
// Data shared with JavaScript lives in wasm memory (PVFrame and the vectors it
// points to); JS reads it through Module.HEAP* views.

#include <emscripten.h>
#include <vector>
#include <unordered_map>
#include <algorithm>
#include <iterator>
#include <cmath>
#include <cfloat>
#include <climits>
#include <cstring>
#include <cstddef>

#include "c_cvars.h"
#include "c_dispatch.h"
#include "r_utility.h"
#include "r_sky.h"
#include "d_player.h"
#include "doomstat.h"
#include "r_state.h"
#include "r_data/sprites.h"
#include "r_data/models.h"
#include "g_levellocals.h"
#include "actorinlines.h"
#include "texturemanager.h"
#include "animations.h"
#include "p_effect.h"
#include "p_visualthinker.h"
#include "p_maputl.h"
#include "p_lnspec.h"
#include "po_man.h"
#include "a_dynlight.h"
#include "a_sharedglobal.h"
#include "hw_material.h"
#include "hw_cvars.h"
#include "flatvertices.h"
#include "hw_vertexbuilder.h"
#include "hw_renderstate.h"
#include "hw_lightbuffer.h"
#include "hw_bonebuffer.h"
#include "gles_renderstate.h"
#include "hwrenderer/scene/hw_fakeflat.h"
#include "hwrenderer/scene/hw_drawstructs.h"
#include "m_random.h"
#include "hwrenderer/scene/hw_drawinfo.h"
#include "hwrenderer/scene/hw_walldispatcher.h"
#include "hwrenderer/scene/hw_lighting.h"
#include "hwrenderer/scene/hw_portal.h"
#include "hwrenderer/scene/hw_clipper.h"
#include "hw_skydome.h"
#include "v_video.h"

CVAR(Bool, pv_fast, true, 0)
EXTERN_CVAR(Float, gl_mask_threshold)
EXTERN_CVAR(Float, gl_mask_sprite_threshold)
EXTERN_CVAR(Bool, gl_usecolorblending)
EXTERN_CVAR(Float, r_actorspriteshadowdist)
EXTERN_CVAR(Bool, gl_texture)
EXTERN_CVAR(Int, gl_fogmode)
EXTERN_CVAR(Bool, r_particles)
EXTERN_CVAR(Bool, gl_portals)
EXTERN_CVAR(Bool, gl_render_things)
EXTERN_CVAR(Bool, gl_render_flats)
EXTERN_CVAR(Bool, gl_seamless)
EXTERN_CVAR(Bool, gl_light_sprites)
EXTERN_CVAR(Bool, gl_light_particles)

void SetGlowPlanes(FRenderState& state, const secplane_t& top, const secplane_t& bottom);	// hw_walls.cpp
extern bool pv_bsp_skip;		// hw_bsp.cpp (hooked): BSP walk for visibility only

int pv_level_serial = 0;	// bumped by CreateVBO (hw_vertexbuilder.cpp) for every new level

static constexpr int REC = 32;		// floats per surface record (8 RGBA32F texels in pvdraw.js)
static constexpr int MAXDEPTH = 8;	// main view + nested portal views

// draw passes (group key); PASS_SPLIT marks pieces clipped to 3D-floor light planes
enum { PASS_OPAQUE, PASS_MASKED, PASS_SKY, PASS_TRANS, PASS_ADD, PASS_SPLIT = 8 };

// record flags (record float 23)
enum
{
	RF_CLAMPX = 1, RF_CLAMPY = 2,	// HWWall::HWF_CLAMPX/Y
	RF_ADDITIVE = 4,				// translucent surface drawn with additive blending
	RF_HIDDEN = 8,					// static surface replaced by a dynamic one
	RF_WARP1 = 16, RF_WARP2 = 32,	// ANIMDEFS warp / warp2 texture
	RF_NOEXTRA = 128,				// light level already includes the extralight (sprites)
};

//==========================================================================
//
// A render state that only records what GZDoom's light code sets, so every
// surface gets exactly the color/fog/light values GZDoom would use.
//
//==========================================================================

class PVCapture : public FRenderState
{
public:
	PVCapture() { Reset(); }
	void ClearScreen() override {}
	void Draw(int, int, int, bool) override {}
	void DrawIndexed(int, int, int, bool) override {}
	bool SetDepthClamp(bool) override { return false; }
	void SetDepthMask(bool) override {}
	void SetDepthFunc(int) override {}
	void SetDepthRange(float, float) override {}
	void SetColorMask(bool, bool, bool, bool) override {}
	void SetStencil(int, int, int) override {}
	void SetCulling(int) override {}
	void EnableClipDistance(int, bool) override {}
	void Clear(int) override {}
	void EnableStencil(bool) override {}
	void SetScissor(int, int, int, int) override {}
	void SetViewport(int, int, int, int) override {}
	void EnableDepthTest(bool) override {}
	void EnableMultisampling(bool) override {}
	void EnableLineSmooth(bool) override {}
	void EnableDrawBuffers(int, bool) override {}

	// Record layout (REC floats):
	//  0 vColor rgba
	//  4 light parms: dist, factor, fog density, software light level
	//    (1024 + level, unclamped and without extralight, which the shader adds; -1 = not software lighting)
	//  8 fog rgb, fog flags
	// 12 object color rgba
	// 16 add color rgb, desaturation
	// 20 texture id, texture mode, alpha threshold, RF_* flags
	// 24 texture matrix row 0 (m0 m4 m12), extension record index (-1 = none)
	// 28 texture matrix row 1 (m1 m5 m13), shader timer scale (warp speed)
	void Write(float* r, int texid, float alphathreshold, int flags, int softlight = INT_MIN)
	{
		auto& sd = mStreamData;
		r[0] = sd.uVertexColor.X; r[1] = sd.uVertexColor.Y; r[2] = sd.uVertexColor.Z; r[3] = sd.uVertexColor.W;
		r[4] = mLightParms[0]; r[5] = mLightParms[1]; r[6] = mLightParms[2];
		if (mLightParms[3] < 0) r[7] = -1.f;
		else
		{
			int cur = (int)roundf(mLightParms[3] * 255.f);
			if (softlight == INT_MIN || cur != clamp(softlight, 0, 255)) { r[7] = 1024.f + cur; flags |= RF_NOEXTRA; }	// final value (sprites, bright fog)
			else r[7] = 1024.f + (float)softlight;	// the shader adds the extralight
		}
		int fog = 0;
		if (mFogEnabled == 1 && gl_fogmode != 0) fog = 1 | ((mFogColor.d & 0xffffff) ? 2 : 0);
		r[8] = sd.uFogColor.r; r[9] = sd.uFogColor.g; r[10] = sd.uFogColor.b; r[11] = (float)fog;
		r[12] = sd.uObjectColor.r; r[13] = sd.uObjectColor.g; r[14] = sd.uObjectColor.b; r[15] = sd.uObjectColor.a;
		r[16] = sd.uAddColor.r; r[17] = sd.uAddColor.g; r[18] = sd.uAddColor.b; r[19] = sd.uDesaturationFactor;
		int tm = mTextureMode < 0 ? 0 : mTextureMode;
		if (mTextureClamp && tm == TM_NORMAL) tm = TM_CLAMPY;
		r[20] = (float)texid; r[21] = (float)tm; r[22] = alphathreshold; r[23] = (float)flags;
		r[24] = 1.f; r[25] = 0.f; r[26] = 0.f; r[27] = -1.f;
		r[28] = 0.f; r[29] = 1.f; r[30] = 0.f; r[31] = 0.f;
	}

	// Extension record: GZDoom's glow (uGlow*) and 3D-floor light split (uSplit*) uniforms.
	//  0 glow top color (a = height) | 4 glow bottom color | 8 glow top plane | 12 glow bottom plane
	// 16 split top plane | 20 split bottom plane (all zero = no split)
	// 24 sprite light color rgb (uDynLightColor; EmitSprites)
	bool WriteExt(float* x)
	{
		auto& sd = mStreamData;
		bool glow = mGlowEnabled && (sd.uGlowTopColor.W > 0 || sd.uGlowBottomColor.W > 0);
		bool split = mSplitEnabled;
		if (!glow && !split) return false;
		const FVector4 zero = { 0.f, 0.f, 0.f, 0.f };
		auto put = [&](int o, const FVector4& v) { x[o] = v.X; x[o + 1] = v.Y; x[o + 2] = v.Z; x[o + 3] = v.W; };
		put(0, glow ? sd.uGlowTopColor : zero);
		put(4, glow ? sd.uGlowBottomColor : zero);
		put(8, glow ? sd.uGlowTopPlane : zero);
		put(12, glow ? sd.uGlowBottomPlane : zero);
		put(16, split ? sd.uSplitTopPlane : zero);
		put(20, split ? sd.uSplitBottomPlane : zero);
		for (int i = 24; i < REC; i++) x[i] = 0.f;
		return true;
	}
	void SetClampY(bool on) { mTextureClamp = on; }
};

//==========================================================================
//
// Textures
//
//==========================================================================

struct PVTex
{
	FGameTexture* tex;
	int translation;
	int flags;		// CTF_* used to create the pixels
	int w, h;		// pixel size
	int sprite;		// 1 = goes to the sprite atlas (clamped), 0 = repeating world texture
	FTexture* layer = nullptr;	// a material layer of tex (its brightmap) in place of tex itself
};

static std::vector<PVTex> texs;
static std::unordered_map<uint64_t, int> texIndex;

static uint64_t TexKey(FGameTexture* tex, int translation, bool sprite, int flags)
{
	return (uint64_t)(uintptr_t)tex | ((uint64_t)(uint32_t)(translation & 0x3fffffff) << 32) | (sprite ? (1ull << 62) : 0) | ((flags & CTF_Expand) ? (1ull << 63) : 0);
}

static int TexId(FGameTexture* tex, int translation, bool sprite, int flags)
{
	uint64_t key = TexKey(tex, translation, sprite, flags);
	auto it = texIndex.find(key);
	if (it != texIndex.end()) return it->second;
	PVTex t;
	t.tex = tex; t.translation = translation; t.flags = flags; t.sprite = sprite;
	int exx = (flags & CTF_Expand) ? 1 : 0;
	t.w = tex->GetTexture()->GetWidth() + 2 * exx;
	t.h = tex->GetTexture()->GetHeight() + 2 * exx;
	int id = (int)texs.size();
	texs.push_back(t);
	texIndex[key] = id;
	return id;
}

// The brightmap layer FMaterial gives a sprite texture (GLDEFS brightmaps,
// or the palette's global brightmap): the same scale flags, no translation.
static int BrightmapId(FGameTexture* tex, int flags)
{
	if (tex->isHardwareCanvas()) return -1;
	FTexture* bm = tex->GetBrightmap();
	if (bm == nullptr) return -1;
	uint64_t key = (uint64_t)(uintptr_t)bm | (1ull << 62) | ((flags & CTF_Expand) ? (1ull << 63) : 0);
	auto it = texIndex.find(key);
	if (it != texIndex.end()) return it->second;
	PVTex t;
	t.tex = tex; t.translation = 0; t.flags = flags; t.sprite = 1; t.layer = bm;
	int exx = (flags & CTF_Expand) ? 1 : 0;
	t.w = bm->GetWidth() + 2 * exx;
	t.h = bm->GetHeight() + 2 * exx;
	int id = (int)texs.size();
	texs.push_back(t);
	texIndex[key] = id;
	return id;
}

static int WarpFlags(FGameTexture* tex)
{
	int w = tex->isWarped();
	return w == 1 ? RF_WARP1 : w == 2 ? RF_WARP2 : 0;
}

// Animated textures. GZDoom resolves them when a wall or flat is processed;
// the bridge processes with animation switched off, so records keep the base
// texture, and maps each base texture to its current frame every frame.
struct AnimEntry { int base; FTextureID baseid; int cur; };
static std::vector<AnimEntry> anims;
static std::vector<int32_t> animMap;	// (base, current frame) texture id pairs for pvdraw.js
static int animSerial = 0;

static void AnimOff()
{
	for (auto& a : TexAnim.GetAnimations())
	{
		if (a.bDiscrete) TexMan.SetTranslation(a.BasePic, a.BasePic);
		else for (unsigned i = 0; i < a.NumFrames; i++) TexMan.SetTranslation(a.BasePic + i, a.BasePic + i);
	}
}

static void AnimOn()	// the translation step of FTextureAnimator::UpdateAnimations
{
	for (auto& a : TexAnim.GetAnimations())
	{
		if (a.bDiscrete) TexMan.SetTranslation(a.BasePic, a.Frames[a.CurFrame].FramePic);
		else for (unsigned i = 0; i < a.NumFrames; i++) TexMan.SetTranslation(a.BasePic + i, a.BasePic + (i + a.CurFrame) % a.NumFrames);
	}
}

// Everything that runs HWWall::Process for the static/dynamic geometry does so in
// this scope: base textures (see above), and 3D-floor light splits done with clip
// planes the way desktop GZDoom does them (the GLES backend reports no clip
// planes and would cut walls up approximately instead; pvdraw.js clips).
struct ProcessScope
{
	int caps;
	ProcessScope() { AnimOff(); caps = screen->hwcaps; screen->hwcaps &= ~RFL_NO_CLIP_PLANES; }
	~ProcessScope() { screen->hwcaps = caps; AnimOn(); }
};

//==========================================================================
//
// Surface pieces: one draw call's worth of GZDoom state plus its vertices
//
//==========================================================================

struct PVVert { float x, z, y, u, v, surf; };

struct NewPiece
{
	int pass, gw, gh;		// draw group: pass and texture size (0x0 for sky)
	bool ext;				// has an extension record
	uint32_t v0, nv, i0, ni;
	float rec[REC];
	float xrec[REC];
};

struct PieceSet
{
	std::vector<NewPiece> p;
	std::vector<PVVert> v;
	std::vector<uint32_t> i;	// relative to the piece's v0
	bool fog = false;			// fog boundaries (translucent, untextured): GZDoom's own, like translucent walls
	void clear() { p.clear(); v.clear(); i.clear(); fog = false; }
	NewPiece& add(int pass, FGameTexture* tex)
	{
		p.emplace_back();
		auto& n = p.back();
		n.pass = pass; n.gw = n.gh = 0;
		if (pass != PASS_SKY && tex) { n.gw = tex->GetTexture()->GetWidth(); n.gh = tex->GetTexture()->GetHeight(); }
		n.ext = false;
		n.v0 = (uint32_t)v.size(); n.nv = 0;
		n.i0 = (uint32_t)i.size(); n.ni = 0;
		return n;
	}
};

static const uint8_t renderwalltotier[] = { side_t::none, side_t::top, side_t::mid, side_t::mid, side_t::bottom, side_t::none, side_t::none, side_t::mid, side_t::none, side_t::mid };

struct WallLight { int lightlevel; FColormap cm; const secplane_t* top; const secplane_t* bottom; };

// HWWall::RenderTexturedWall / RenderTranslucentWall, for one draw call
static void WallRecord(NewPiece& np, HWWall& w, int pass, const WallLight& L, FLevelLocals* Level, ELightMode lm)
{
	PVCapture st;
	int rel = w.rellight;	// + extralight, which the shader adds
	// HWWall::PutWall drops the glow at full white light
	if ((w.flags & HWWall::HWF_GLOW) && !(w.Colormap.LightColor.isWhite() && w.lightlevel == 255))
	{
		st.EnableGlow(true);
		st.SetGlowParams(w.topglowcolor, w.bottomglowcolor);
		SetGlowPlanes(st, w.frontsector->ceilingplane, w.frontsector->floorplane);
	}
	if (w.flags & HWWall::HWF_CLAMPY && (w.type == RENDERWALL_M2S || w.type == RENDERWALL_M2SNF) && !w.texture->isWarped()) st.SetClampY(true);
	if (w.type == RENDERWALL_M2SNF) SetFog(st, Level, lm, 255, 0, false, nullptr, false);
	if (w.type != RENDERWALL_COLOR && w.seg->sidedef != nullptr && (w.seg->sidedef->Flags & WALLF_EXTCOLOR))
	{
		auto side = w.seg->sidedef;
		auto tierndx = renderwalltotier[w.type];
		st.SetObjectColor(side->GetSpecialColor(tierndx, side_t::walltop, w.frontsector));
		st.SetAddColor(side->GetAdditiveColor(tierndx, w.frontsector));
	}
	float absalpha = fabsf(w.alpha);
	if (L.top)
	{
		st.EnableSplit(true);
		SetSplitPlanes(st, *L.top, *L.bottom);
	}
	if (w.type != RENDERWALL_M2SNF) SetFog(st, Level, lm, L.lightlevel, rel, false, &L.cm, w.RenderStyle == STYLE_Add);
	SetColor(st, Level, lm, L.lightlevel, rel, false, L.cm, absalpha);

	float thr = -1.f;
	int bp = pass & 7;
	if (bp == PASS_MASKED) thr = gl_mask_threshold - 0.001f;
	else if (bp == PASS_TRANS || bp == PASS_ADD) thr = w.texture->GetTranslucency() ? -0.001f : gl_mask_threshold - 0.001f;
	int flags = w.texture->isWarped() ? 0 : (w.flags & 3);
	if (bp == PASS_ADD) flags |= RF_ADDITIVE;
	flags |= WarpFlags(w.texture);
	st.Write(np.rec, TexId(w.texture, 0, false, 0), thr, flags, L.lightlevel + rel);
	np.rec[31] = w.texture->GetShaderSpeed();
	np.ext = st.WriteExt(np.xrec);
}

static void WallToPieces(HWWall& w, int pass, PieceSet& out, FLevelLocals* Level, ELightMode lm)
{
	if (pass != PASS_SKY && (!w.texture || !w.texture->isValid() || w.texture->isHardwareCanvas())) return;
	if (pass == PASS_TRANS && w.RenderStyle == STYLE_Add) pass = PASS_ADD;
	// HWWall::MakeVertices: with gl_seamless, a vertex wherever another wall's edge meets
	// this one's (no cracks there); drawn as a triangle fan
	const bool split = gl_seamless && w.seg != nullptr && w.seg->sidedef != nullptr &&
		!(w.seg->sidedef->Flags & WALLF_POLYOBJ) && !(w.flags & HWWall::HWF_NOSPLIT);
	static TArray<FFlatVertex> fvs;
	fvs.Resize(split ? std::max(4, w.CountVertices()) : 4);
	FFlatVertex* p = fvs.Data();
	const int nv = w.CreateVertices(p, split);
	const FFlatVertex* fv = fvs.Data();
	auto geom = [&](NewPiece& np)
	{
		for (int k = 0; k < nv; k++) out.v.push_back({ fv[k].x, fv[k].z, fv[k].y, fv[k].u, fv[k].v, 0.f });
		np.nv = nv;
		for (int k = 1; k + 1 < nv; k++) { out.i.push_back(0); out.i.push_back(k); out.i.push_back(k + 1); }
		np.ni = 3 * (nv - 2);
	};
	if (pass == PASS_SKY)
	{
		// depth only; the record is there so the surface can be hidden
		auto& np = out.add(PASS_SKY, nullptr);
		memset(np.rec, 0, sizeof(np.rec));
		np.rec[7] = -1.f; np.rec[20] = 0.f; np.rec[24] = 1.f; np.rec[27] = -1.f; np.rec[29] = 1.f;
		geom(np);
		return;
	}
	if (w.lightlist == nullptr)
	{
		WallLight L{ w.lightlevel, w.Colormap, nullptr, nullptr };
		auto& np = out.add(pass, w.texture);
		WallRecord(np, w, pass, L, Level, lm);
		geom(np);
		return;
	}
	// one draw per 3D-floor light, clipped to that light's planes (HWWall::RenderTexturedWall)
	auto& ll = *w.lightlist;
	for (unsigned i = 0; i < ll.Size(); i++)
	{
		secplane_t& lowplane = i == ll.Size() - 1 ? w.frontsector->floorplane : ll[i + 1].plane;
		float low1 = lowplane.ZatPoint(w.vertexes[0]);
		float low2 = lowplane.ZatPoint(w.vertexes[1]);
		if (low1 < w.ztop[0] || low2 < w.ztop[1])
		{
			WallLight L;
			L.lightlevel = ll[i].caster != nullptr ? hw_ClampLight(*ll[i].p_lightlevel) : w.lightlevel;
			L.cm = w.Colormap;
			L.cm.FadeColor = w.Colormap.FadeColor;
			L.cm.FogDensity = w.Colormap.FogDensity;
			CopyFrom3DLight(L.cm, &ll[i]);
			L.top = &ll[i].plane;
			L.bottom = &lowplane;
			auto& np = out.add(pass | PASS_SPLIT, w.texture);
			WallRecord(np, w, pass, L, Level, lm);
			geom(np);
		}
		if (low1 <= w.zbottom[0] && low2 <= w.zbottom[1]) break;
	}
}

static bool IsSkyPortal(const HWWall& w)
{
	// HWWall::SkyPlane leaves the type at -1 for a regular sky when there is no camera (mesh mode)
	return w.portaltype == -1 || w.portaltype == PORTALTYPE_SKY || w.portaltype == PORTALTYPE_SKYBOX || w.portaltype == PORTALTYPE_HORIZON;
}

static void WallPieces(HWMeshHelper& mh, PieceSet& out, FLevelLocals* Level, ELightMode lm, bool* hasPortal = nullptr)
{
	for (auto& w : mh.list)
	{
		bool masked = HWWall::passflag[w.type] == 1 ? false : (w.texture && w.texture->isMasked());
		WallToPieces(w, masked ? PASS_MASKED : PASS_OPAQUE, out, Level, lm);
	}
	for (auto& w : mh.translucent)
	{
		if (w.type == RENDERWALL_FOGBOUNDARY) out.fog = true;	// HWWall::DrawWall's fog boundary pass
		else WallToPieces(w, PASS_TRANS, out, Level, lm);
	}
	for (auto& w : mh.portals)
	{
		if (IsSkyPortal(w)) WallToPieces(w, PASS_SKY, out, Level, lm);
		else if (hasPortal) *hasPortal = true;	// line portals and mirrors: drawn by GZDoom's portal code
	}
}

static void ClearMesh(HWMeshHelper& mh)
{
	mh.list.Clear(); mh.translucent.Clear(); mh.portals.Clear(); mh.lower.Clear(); mh.upper.Clear();
}

// the per-line part of HWDrawInfo::AddLine
static void ProcessSide(HWWallDispatcher& disp, side_t& side)
{
	if (side.segs == nullptr || side.numsegs <= 0) return;
	if (side.Flags & WALLF_POLYOBJ) return;
	seg_t* seg = side.segs[0];
	if (seg->linedef == nullptr || seg->frontsector == nullptr) return;
	sector_t* front = seg->frontsector;
	sector_t* back = nullptr;
	if (seg->backsector)
	{
		if (front->sectornum == seg->backsector->sectornum)
		{
			if (!seg->linedef->isVisualPortal())
			{
				auto tex = TexMan.GetGameTexture(side.GetTexture(side_t::mid), true);
				if (!tex || !tex->isValid()) return;
			}
			back = front;
		}
		else back = seg->backsector;
	}
	HWWall wall;
	wall.sub = seg->Subsector;
	wall.Process(&disp, seg, front, back);
}

// HWFlat::DrawFlat for one sector plane: record + the plane's triangles from the flat vertex builder
static void FlatToPiece(PieceSet& out, sector_t* model, int whichplane, int lightlevel, const FColormap& cm,
	PalEntry flatcolor, PalEntry addcolor, float alpha, bool additive, bool is3d, FGameTexture* tex,
	int iboindex, int count, bool up, FLevelLocals* Level, ELightMode lm)
{
	if (count <= 0 || iboindex < 0) return;
	// HWDrawInfo::AddFlat
	int pass;
	if (additive) pass = PASS_ADD;
	else if (alpha < 1.f - FLT_EPSILON) pass = PASS_TRANS;
	else if (tex->GetTranslucency()) pass = (is3d && !model->GetSecPlane(whichplane).isSlope()) ? PASS_TRANS : PASS_OPAQUE;
	else pass = (tex->isMasked() && is3d) ? PASS_MASKED : PASS_OPAQUE;

	auto& np = out.add(pass, tex);
	PVCapture st;
	SetColor(st, Level, lm, lightlevel, 0, false, cm, alpha);
	SetFog(st, Level, lm, lightlevel, 0, false, &cm, false);
	st.SetObjectColor(flatcolor | 0xff000000);
	st.SetAddColor(addcolor | 0xff000000);
	float thr = -1.f;
	if (pass == PASS_MASKED) thr = gl_mask_threshold - 0.001f;
	else if (pass == PASS_TRANS || pass == PASS_ADD) thr = tex->GetTranslucency() ? -0.001f : gl_mask_threshold - 0.001f;
	st.Write(np.rec, TexId(tex, 0, false, 0), thr, (additive ? RF_ADDITIVE : 0) | WarpFlags(tex), lightlevel);
	np.rec[31] = tex->GetShaderSpeed();
	HWSectorPlane plane;
	plane.GetFromSector(model, whichplane);
	VSMatrix m;
	if (hw_SetPlaneTextureRotation(&plane, tex, m))
	{
		const float* mm = m.get();
		np.rec[24] = mm[0]; np.rec[25] = mm[4]; np.rec[26] = mm[12];
		np.rec[28] = mm[1]; np.rec[29] = mm[5]; np.rec[30] = mm[13];
	}

	auto fvb = screen->mVertexData;
	for (int i = 0; i + 2 < count; i += 3)
	{
		uint32_t base = np.nv;
		for (int k = 0; k < 3; k++)
		{
			auto& v = fvb->vbo_shadowdata[fvb->ibo_data[iboindex + i + k]];
			out.v.push_back({ v.x, v.z, v.y, v.u, v.v, 0.f });
		}
		np.nv += 3;
		const PVVert* a = &out.v[np.v0 + base];
		float cross = (a[1].x - a[0].x) * (a[2].y - a[0].y) - (a[1].y - a[0].y) * (a[2].x - a[0].x);
		// front faces are clockwise on screen (see pvdraw.js); floors must be CW in map space seen from above
		bool flip = up ? (cross > 0) : (cross < 0);
		out.i.push_back(base);
		out.i.push_back(flip ? base + 2 : base + 1);
		out.i.push_back(flip ? base + 1 : base + 2);
		np.ni += 3;
	}
	if (np.nv == 0) out.p.pop_back();
}

// all planes drawn in one sector: its floor and ceiling and the 3D floors inside it
// (view independent version of HWFlat::ProcessSector)
static void FlatPieces(sector_t& sec, PieceSet& out, FLevelLocals* Level, ELightMode lm)
{
	sector_t* frontsector = &sec;
	auto& x = sec.e->XFloor;
	for (int h = sector_t::floor; h <= sector_t::ceiling; h++)
	{
		if (sec.GetTexture(h) == skyflatnum) continue;
		int lightlevel = hw_ClampLight(h == sector_t::floor ? sec.GetFloorLight() : sec.GetCeilingLight());
		FColormap cm = sec.Colormap;
		float alpha = 1.0f - (float)sec.GetReflect(h);
		if (alpha == 0.f) continue;
		auto tex = TexMan.GetGameTexture(sec.GetTexture(h), true);
		if (!tex || !tex->isValid()) continue;
		if (x.ffloors.Size())
		{
			auto light = P_GetPlaneLight(&sec, h == sector_t::floor ? &sec.floorplane : &sec.ceilingplane, h == sector_t::ceiling);
			if ((!(sec.GetFlags(h) & PLANEF_ABSLIGHTING) || (h == sector_t::floor && light->lightsource == nullptr)) && light->p_lightlevel != &frontsector->lightlevel)
				lightlevel = hw_ClampLight(*light->p_lightlevel);
			CopyFrom3DLight(cm, light);
		}
		if (tex->isFullbright()) { cm.MakeWhite(); lightlevel = 255; }
		bool additive = alpha < 1.f && (sec.GetFlags(h) & PLANEF_ADDITIVE);
		FlatToPiece(out, &sec, h, lightlevel, cm, sec.SpecialColors[h], sec.AdditiveColors[h], alpha, additive, false, tex,
			sec.iboindex[h], sec.ibocount, h == sector_t::floor, Level, lm);
	}

	for (unsigned k = 0; k < x.ffloors.Size(); k++)
	{
		F3DFloor* rover = x.ffloors[k];
		if ((rover->flags & (FF_EXISTS | FF_RENDERPLANES | FF_THISINSIDE)) != (FF_EXISTS | FF_RENDERPLANES)) continue;
		if (rover->flags & FF_FOG) continue;
		for (int top = 0; top < 2; top++)
		{
			F3DFloor::planeref& pr = top ? rover->top : rover->bottom;
			if (pr.copied) continue;
			// which sides is this plane seen from
			bool fromBelow = top ? !!(rover->flags & (FF_INVERTPLANES | FF_BOTHPLANES)) : !(rover->flags & FF_INVERTPLANES);
			bool fromAbove = top ? !(rover->flags & FF_INVERTPLANES) : !!(rover->flags & (FF_INVERTPLANES | FF_BOTHPLANES));
			for (int pass = 0; pass < 2; pass++)
			{
				bool up = pass == 1;
				if (up ? !fromAbove : !fromBelow) continue;
				bool underside = top ? !!(rover->flags & FF_FOG) : !(rover->flags & FF_FOG);
				lightlist_t* light = P_GetPlaneLight(&sec, pr.plane, underside);
				int lightlevel = hw_ClampLight(*light->p_lightlevel);
				FColormap cm = sec.Colormap;
				CopyFrom3DLight(cm, light);
				cm.FadeColor = frontsector->Colormap.FadeColor;
				auto tex = TexMan.GetGameTexture(pr.model->GetTexture(pr.isceiling), true);
				if (!tex || !tex->isValid()) continue;
				if (tex->isFullbright()) { cm.MakeWhite(); lightlevel = 255; }
				FlatToPiece(out, pr.model, pr.isceiling, lightlevel, cm, pr.model->SpecialColors[pr.isceiling], pr.model->AdditiveColors[pr.isceiling],
					rover->alpha / 255.0f, !!(rover->flags & FF_ADDITIVETRANS), true, tex, pr.vindex, sec.ibocount, up, Level, lm);
			}
		}
	}
}

// Polyobjects: rendered per seg of the subsectors' mini BSPs (HWDrawInfo::AddPolyobjs)
static void PolyPieces(PieceSet& out, FLevelLocals* Level, ELightMode lm)
{
	if (Level->Polyobjects.Size() == 0) return;
	HWMeshHelper mh;
	HWWallDispatcher disp(Level, &mh, lm);
	for (auto& sub : Level->subsectors)
	{
		if (sub.polys == nullptr) continue;
		if (sub.BSP == nullptr || sub.BSP->bDirty) sub.BuildPolyBSP();
		sector_t* sec = sub.render_sector;
		for (auto& ss : sub.BSP->Subsectors)
		{
			for (uint32_t k = 0; k < ss.numlines; k++)
			{
				seg_t* seg = ss.firstline + k;
				if (!seg->linedef || !seg->sidedef || !(seg->sidedef->Flags & WALLF_POLYOBJ)) continue;
				HWWall wall;
				wall.sub = seg->Subsector;
				wall.Process(&disp, seg, sec, sec);	// backsector for polyobj segs is the containing sector itself
			}
		}
	}
	WallPieces(mh, out, Level, lm);
}

//==========================================================================
//
// Static geometry and owners
//
// Every piece belongs to an owner: a side (its walls), a sector (the planes
// drawn in it) or the polyobjects. Owners are what gets re-run when the level
// changes.
//
//==========================================================================

struct SPiece { int owner; int rec; int ext; uint32_t v0; uint32_t nv; int16_t gw, gh; uint8_t pass; };

struct Tri { uint32_t a, b, c; int owner; };
struct GroupKey { int pass, w, h; bool operator<(const GroupKey& o) const { return pass != o.pass ? pass < o.pass : w != o.w ? w < o.w : h < o.h; } };
static std::vector<std::pair<GroupKey, Tri>> tris;

struct Build
{
	FLevelLocals* level = nullptr;
	int serial = -1;
	ELightMode lm = ELightMode::NotSet;
	int built = 0;
	int nsides = 0, nsectors = 0, nowners = 0, polyOwner = 0;
	std::vector<PVVert> verts;
	std::vector<uint32_t> idx;
	std::vector<int32_t> groups;	// pass, texture w, texture h, first index, index count (5 ints per group)
	struct Run { int owner, group; uint32_t first, count; };
	std::vector<Run> runs;			// index ranges of one owner in one group, in index order
	std::vector<float> recs;
	std::vector<SPiece> pieces;
	std::vector<uint32_t> ownerFirst;	// pieces of owner o: pieces[ownerFirst[o] .. ownerFirst[o + 1])
	std::vector<uint8_t> ownerDyn;		// 1 = drawn from the dynamic set
	std::vector<uint8_t> transOwner;	// 1 = has translucent pieces: GZDoom builds, sorts and draws those every frame
	std::vector<uint8_t> skyOwner;		// 1 = has sky walls: GZDoom draws the sky when one of them is in view
	std::vector<int> portalSides;		// sides with line portals or mirrors
	std::vector<int> masterSector;		// per line: control sector of the 3D floor it defines, or -1
	// changes since the last frame, for pvdraw.js
	std::vector<int> recDirty;
	std::vector<std::pair<uint32_t, uint32_t>> vertDirty;
	std::vector<int32_t> recRuns, vertRuns;
};
static Build B;

static int SectorOwner(int sec) { return B.nsides + sec; }

// Dynamic lights. GZDoom gives every wall and flat a light touches a list of
// those lights (HWWall/HWFlat::SetupLights, when it processes them) and its
// shader adds them up per pixel. Those few surfaces are GZDoom's own here: it
// processes them in the walk (PV_BspLine, MarkSubsector) and draws them right
// after the level geometry (DrawLit), and the level geometry leaves them out
// (EndVisible, AssembleDynamic). Sprites get GZDoom's sprite light color
// (EmitSprites). The set is what the lights' touching lists hold: exactly
// the surfaces whose light lists GZDoom fills.
struct LitSet
{
	std::vector<uint8_t> mark;		// per owner: touched by an active light
	std::vector<uint16_t> count;	// per side and sector owner: lights touching it
	int nlit = 0;					// owners marked
	int serial = 0;					// changes with the set
};
static LitSet LS;
static inline bool IsLit(int owner) { return owner >= 0 && (size_t)owner < LS.mark.size() && LS.mark[owner]; }

// A two-sided side with an upper or lower gap and no texture for it.
// HWWall::Process records those (AddUpper/LowerMissingTexture) and
// HWDrawInfo's render hacks fill the gap with a plane every frame, so GZDoom
// has to process the side itself. Heights are the real planes at the seg's
// ends, a superset of what HWWall::Process tests (moving sectors refresh
// their sides, which classifies them again).
static bool MissingTexture(seg_t* seg)
{
	side_t* side = seg->sidedef;
	sector_t* front = seg->frontsector;
	sector_t* back = seg->backsector;
	if (side == nullptr || front == nullptr || back == nullptr || front == back || (side->Flags & WALLF_POLYOBJ)) return false;
	auto missing = [side](int part) { auto tex = TexMan.GetGameTexture(side->GetTexture(part), true); return !tex || !tex->isValid(); };
	const DVector2& a = seg->v1->fPos();
	const DVector2& b = seg->v2->fPos();
	if ((front->GetTexture(sector_t::ceiling) != skyflatnum || back->GetTexture(sector_t::ceiling) != skyflatnum) && missing(side_t::top) &&
		(back->ceilingplane.ZatPoint(a) < front->ceilingplane.ZatPoint(a) || back->ceilingplane.ZatPoint(b) < front->ceilingplane.ZatPoint(b)))
		return true;
	if (missing(side_t::bottom) &&
		(back->floorplane.ZatPoint(a) > front->floorplane.ZatPoint(a) || back->floorplane.ZatPoint(b) > front->floorplane.ZatPoint(b)))
		return true;
	return false;
}

static bool HasTranslucent(const PieceSet& ps)
{
	if (ps.fog) return true;
	for (auto& np : ps.p)
		if ((np.pass & 7) == PASS_TRANS || (np.pass & 7) == PASS_ADD) return true;
	return false;
}

static bool HasSky(const PieceSet& ps)
{
	for (auto& np : ps.p)
		if ((np.pass & 7) == PASS_SKY) return true;
	return false;
}

static void PlaceStatic(int owner, PieceSet& ps)
{
	if (HasTranslucent(ps)) B.transOwner[owner] = 1;
	if (HasSky(ps)) B.skyOwner[owner] = 1;
	for (auto& np : ps.p)
	{
		SPiece sp;
		sp.owner = owner; sp.pass = (uint8_t)np.pass; sp.gw = (int16_t)np.gw; sp.gh = (int16_t)np.gh;
		sp.v0 = (uint32_t)B.verts.size(); sp.nv = np.nv;
		sp.rec = (int)(B.recs.size() / REC);
		B.recs.insert(B.recs.end(), np.rec, np.rec + REC);
		sp.ext = -1;
		if (np.ext)
		{
			sp.ext = (int)(B.recs.size() / REC);
			B.recs.insert(B.recs.end(), np.xrec, np.xrec + REC);
			B.recs[sp.rec * REC + 27] = (float)sp.ext;
		}
		for (uint32_t k = 0; k < np.nv; k++)
		{
			PVVert v = ps.v[np.v0 + k];
			v.surf = (float)sp.rec;
			B.verts.push_back(v);
		}
		GroupKey key{ np.pass, np.gw, np.gh };
		for (uint32_t k = 0; k + 2 < np.ni; k += 3)
		{
			tris.push_back({ key, { sp.v0 + ps.i[np.i0 + k], sp.v0 + ps.i[np.i0 + k + 1], sp.v0 + ps.i[np.i0 + k + 2], owner } });
		}
		B.pieces.push_back(sp);
	}
}

static void BuildOwner(int owner, PieceSet& ps, HWMeshHelper& mh, HWWallDispatcher& disp, bool* hasPortal = nullptr)
{
	auto Level = B.level;
	ps.clear();
	if (owner < B.nsides)
	{
		ClearMesh(mh);
		ProcessSide(disp, Level->sides[owner]);
		WallPieces(mh, ps, Level, B.lm, hasPortal);
	}
	else if (owner < B.nsides + B.nsectors)
	{
		FlatPieces(Level->sectors[owner - B.nsides], ps, Level, B.lm);
	}
	else PolyPieces(ps, Level, B.lm);
}

//==========================================================================
//
// Dynamic set: owners whose geometry no longer fits their static slots
//
//==========================================================================

struct DynBuild
{
	std::unordered_map<int, PieceSet> owners;
	bool changed = false;
	int serial = 0;
	std::vector<PVVert> verts;
	std::vector<uint32_t> idx;
	std::vector<int32_t> groups;
	std::vector<float> recs;
};
static DynBuild D;

static void AssembleDynamic()
{
	D.verts.clear(); D.idx.clear(); D.groups.clear(); D.recs.clear();
	const int recBase = (int)(B.recs.size() / REC);
	std::vector<std::pair<GroupKey, Tri>> dt;
	for (auto& o : D.owners)
	{
		if (IsLit(o.first)) continue;	// GZDoom draws it (DrawLit)
		auto& ps = o.second;
		for (auto& np : ps.p)
		{
			int rec = recBase + (int)(D.recs.size() / REC);
			D.recs.insert(D.recs.end(), np.rec, np.rec + REC);
			if (np.ext)
			{
				int ext = recBase + (int)(D.recs.size() / REC);
				D.recs.insert(D.recs.end(), np.xrec, np.xrec + REC);
				D.recs[(rec - recBase) * REC + 27] = (float)ext;
			}
			uint32_t v0 = (uint32_t)D.verts.size();
			for (uint32_t k = 0; k < np.nv; k++)
			{
				PVVert v = ps.v[np.v0 + k];
				v.surf = (float)rec;
				D.verts.push_back(v);
			}
			GroupKey key{ np.pass, np.gw, np.gh };
			for (uint32_t k = 0; k + 2 < np.ni; k += 3)
				dt.push_back({ key, { v0 + ps.i[np.i0 + k], v0 + ps.i[np.i0 + k + 1], v0 + ps.i[np.i0 + k + 2], o.first } });
		}
	}
	std::stable_sort(dt.begin(), dt.end(), [](const std::pair<GroupKey, Tri>& a, const std::pair<GroupKey, Tri>& b) { return a.first < b.first; });
	for (size_t i = 0; i < dt.size();)
	{
		size_t j = i;
		GroupKey k = dt[i].first;
		int first = (int)D.idx.size();
		while (j < dt.size() && !(k < dt[j].first) && !(dt[j].first < k))
		{
			D.idx.push_back(dt[j].second.a); D.idx.push_back(dt[j].second.b); D.idx.push_back(dt[j].second.c);
			j++;
		}
		D.groups.push_back(k.pass); D.groups.push_back(k.w); D.groups.push_back(k.h); D.groups.push_back(first); D.groups.push_back((int)D.idx.size() - first);
		i = j;
	}
	D.serial++;
	D.changed = false;
}

//==========================================================================
//
// Owner refresh: run the owner through GZDoom's code again and put the result
// in place (same shape) or into the dynamic set (shape changed)
//
//==========================================================================

static bool SameShape(int owner, const PieceSet& ps)
{
	uint32_t a = B.ownerFirst[owner], b = B.ownerFirst[owner + 1];
	if (b - a != ps.p.size()) return false;
	for (uint32_t k = 0; k < b - a; k++)
	{
		auto& sp = B.pieces[a + k];
		auto& np = ps.p[k];
		if (sp.pass != np.pass || sp.gw != np.gw || sp.gh != np.gh || sp.nv != np.nv || (sp.ext >= 0) != np.ext) return false;
	}
	return true;
}

static void MarkRec(int rec) { B.recDirty.push_back(rec); }

static void UpdateInPlace(int owner, const PieceSet& ps)
{
	uint32_t a = B.ownerFirst[owner], b = B.ownerFirst[owner + 1];
	for (uint32_t k = 0; k < b - a; k++)
	{
		auto& sp = B.pieces[a + k];
		auto& np = ps.p[k];
		float* r = &B.recs[sp.rec * REC];
		float rec[REC];
		memcpy(rec, np.rec, sizeof(rec));
		rec[27] = (float)sp.ext;
		if (memcmp(r, rec, sizeof(rec)))
		{
			memcpy(r, rec, sizeof(rec));
			MarkRec(sp.rec);
		}
		if (sp.ext >= 0)
		{
			float* x = &B.recs[sp.ext * REC];
			if (memcmp(x, np.xrec, sizeof(np.xrec)))
			{
				memcpy(x, np.xrec, sizeof(np.xrec));
				MarkRec(sp.ext);
			}
		}
		bool vchanged = false;
		for (uint32_t i = 0; i < sp.nv; i++)
		{
			PVVert v = ps.v[np.v0 + i];
			v.surf = (float)sp.rec;
			PVVert& o = B.verts[sp.v0 + i];
			if (memcmp(&o, &v, sizeof(v))) { o = v; vchanged = true; }
		}
		if (vchanged) B.vertDirty.push_back({ sp.v0, sp.nv });
	}
}

static void HideStatic(int owner)
{
	for (uint32_t k = B.ownerFirst[owner]; k < B.ownerFirst[owner + 1]; k++)
	{
		auto& sp = B.pieces[k];
		float& f = B.recs[sp.rec * REC + 23];
		f = (float)((int)f | RF_HIDDEN);
		MarkRec(sp.rec);
	}
}

//==========================================================================
//
// Occlusion culling: what the main view's walk needs to know about the level
//
// GZDoom's walk reaches every subsector its angular clipper does not block,
// and only one-sided and closed walls block it. In a town of raised-floor
// houses it reaches nearly the whole map and processes every sprite there,
// though the houses hide most of it. The walk below leaves out the parts of
// the BSP tree whose geometry is hidden behind walls already drawn in this
// frame, and the sprites hidden the same way (see "Occlusion culling" in the
// walk section). Needed per side: the walls it draws opaque (GZDoom's upper,
// lower and one-sided walls, which never let anything through whatever their
// texture) and the height range of all it draws; per subsector and per node:
// a box with the height ranges of the walls, floors and ceilings drawn in it.
//
//==========================================================================

CVAR(Bool, pv_cull, true, 0)

struct OccQuad { float x1, y1, x2, y2, zt1, zt2, zb1, zb2; uint8_t grounded; };	// grounded: its bottom is the front floor
static constexpr int OCCQ = 3;
struct SideOcc
{
	float zlo = 1.f, zhi = -1.f;	// heights of everything it draws (empty when zlo > zhi)
	uint8_t nq = 0;
	uint8_t fog = 0;			// fog boundary (GZDoom's own, between the planes)
	uint8_t lower = 0;			// has a lower or one-sided wall
	OccQuad q[OCCQ];
};
struct CullBox
{
	float x1, y1, x2, y2;
	float wlo, whi, flo, fhi, clo, chi;	// heights of its walls, floors and ceilings (empty when lo > hi)
	uint8_t inf;		// never hidden: polyobjects, 3D floors, fog boundaries, hacked areas
	uint8_t hole;		// a floor not drawn opaque: the view can go below the floors there
};

struct CullData
{
	FLevelLocals* level = nullptr;
	bool enabled = false;				// nothing in the level the culled walk does not model
	std::vector<SideOcc> side;
	std::vector<CullBox> leaf, node;	// per subsector, per node
	CullBox empty;
	std::vector<uint8_t> segHole;		// per seg: a step up without a lower wall, a one-sided seg without its wall
	std::vector<uint8_t> leafInf;		// per subsector: in an area HWDrawInfo::HandleHackedSubsectors walks through
	std::vector<uint8_t> leafDirty;
	std::vector<int> dirtyLeaves;
	// per seg: the parts of its side's occluding quads along it (lowest top, highest
	// bottom), computed when the side's occluders were last collected (sideVer)
	std::vector<uint32_t> sideVer;		// per side, bumped by CollectSideOcc
	std::vector<uint32_t> segOccVer;	// per seg: the sideVer its entries are for
	std::vector<uint8_t> segOccN;
	struct SegOcc { float zt, zb; uint8_t grounded; };
	std::vector<SegOcc> segOcc;			// OCCQ per seg
	int infLeaves = 0, holeLeaves = 0, hackLeaves = 0, occSides = 0;
	bool sectorsChanged = false;
};
static CullData C;
static constexpr float CULL_BIG = 1e7f;

static inline void CullGrow(float& lo, float& hi, float z) { if (z < lo) lo = z; if (z > hi) hi = z; }

// the walls of one side (after BuildOwner)
static void CollectSideOcc(int s, HWMeshHelper& mh, const PieceSet& ps)
{
	if (s < 0 || (size_t)s >= C.side.size()) return;
	SideOcc& o = C.side[s];
	if (C.sideVer.size() != C.side.size()) C.sideVer.assign(C.side.size(), 1);
	C.sideVer[s]++;
	o.nq = 0; o.fog = ps.fog; o.lower = 0;
	o.zlo = CULL_BIG; o.zhi = -CULL_BIG;
	for (auto& v : ps.v) CullGrow(o.zlo, o.zhi, v.z);
	// mirrors and line portals (GZDoom's portal code) and fog boundaries (GZDoom's
	// translucent pass): not pieces
	for (auto& w : mh.portals)
		for (int k = 0; k < 2; k++) { CullGrow(o.zlo, o.zhi, w.ztop[k]); CullGrow(o.zlo, o.zhi, w.zbottom[k]); }
	for (auto& w : mh.translucent)
		for (int k = 0; k < 2; k++) { CullGrow(o.zlo, o.zhi, w.ztop[k]); CullGrow(o.zlo, o.zhi, w.zbottom[k]); }
	OccQuad top[OCCQ];
	int ntop = 0;
	for (auto& w : mh.list)
	{
		// HWWall::PutWall: upper, lower and one-sided walls go to the solid list (no alpha test)
		if (HWWall::passflag[w.type] != 1) continue;
		if (!w.texture || !w.texture->isValid() || w.texture->isHardwareCanvas()) continue;	// WallToPieces makes nothing
		OccQuad q{ w.glseg.x1, w.glseg.y1, w.glseg.x2, w.glseg.y2, w.ztop[0], w.ztop[1], w.zbottom[0], w.zbottom[1], uint8_t(w.type != RENDERWALL_TOP) };
		if (q.grounded)
		{
			o.lower = 1;
			if (o.nq < OCCQ) o.q[o.nq++] = q;
		}
		else if (ntop < OCCQ) top[ntop++] = q;
	}
	// an upper wall that continues a lower one (a closed door) makes one wall with it
	for (int t = 0; t < ntop; t++)
	{
		bool merged = false;
		for (int g = 0; g < o.nq && !merged; g++)
		{
			OccQuad& q = o.q[g];
			if (q.x1 == top[t].x1 && q.y1 == top[t].y1 && q.x2 == top[t].x2 && q.y2 == top[t].y2 &&
				top[t].zb1 <= q.zt1 && top[t].zb2 <= q.zt2)
			{
				q.zt1 = std::max(q.zt1, top[t].zt1);
				q.zt2 = std::max(q.zt2, top[t].zt2);
				merged = true;
			}
		}
		if (!merged && o.nq < OCCQ) o.q[o.nq++] = top[t];
	}
}

// does FlatPieces make an opaque piece for this plane
static bool CullPlane(sector_t* sec, int h, bool& opaque)
{
	opaque = false;
	if (sec->GetTexture(h) == skyflatnum) return false;
	float alpha = 1.0f - (float)sec->GetReflect(h);
	if (alpha == 0.f) return false;
	auto tex = TexMan.GetGameTexture(sec->GetTexture(h), true);
	if (!tex || !tex->isValid()) return false;
	opaque = !(alpha < 1.f - FLT_EPSILON);	// FlatToPiece: PASS_OPAQUE (additive needs alpha < 1)
	return true;
}

static void SkipLeafUpdate(int subi);
static void SkipRecountAll();

static void ComputeLeaf(int i)
{
	auto Level = C.level;
	subsector_t& sub = Level->subsectors[i];
	CullBox& b = C.leaf[i];
	b.x1 = b.y1 = b.wlo = b.flo = b.clo = CULL_BIG;
	b.x2 = b.y2 = b.whi = b.fhi = b.chi = -CULL_BIG;
	b.inf = C.leafInf[i];
	b.hole = 0;
	sector_t* sec = sub.render_sector;
	if (sec == nullptr || sub.sector == nullptr || sub.numlines == 0) { b.inf = 1; b.hole = 1; return; }
	if (sub.polys != nullptr) b.inf = b.hole = 1;
	const bool xfloors = sec->e->XFloor.ffloors.Size() > 0 || sub.sector->e->XFloor.ffloors.Size() > 0;
	if (xfloors) b.hole = 1;
	bool fop, cop;
	const bool fd = CullPlane(sec, sector_t::floor, fop), cd = CullPlane(sec, sector_t::ceiling, cop);
	if (!fop) b.hole = 1;
	seg_t* seg = sub.firstline;
	for (uint32_t n = 0; n < sub.numlines; n++, seg++)
	{
		const DVector2 p = seg->v1->fPos();
		CullGrow(b.x1, b.x2, (float)p.X);
		CullGrow(b.y1, b.y2, (float)p.Y);
		if (fd) { float z = (float)sec->floorplane.ZatPoint(p); CullGrow(b.flo, b.fhi, z); }
		if (cd) { float z = (float)sec->ceilingplane.ZatPoint(p); CullGrow(b.clo, b.chi, z); }
		// 3D floor planes, as walls (seen from either side)
		if (xfloors)
			for (sector_t* xs : { sec, sub.sector })
				for (auto ff : xs->e->XFloor.ffloors)
				{
					if (!(ff->flags & FF_EXISTS)) continue;
					if (ff->top.plane) CullGrow(b.wlo, b.whi, (float)ff->top.plane->ZatPoint(p));
					if (ff->bottom.plane) CullGrow(b.wlo, b.whi, (float)ff->bottom.plane->ZatPoint(p));
				}
		const int si = int(seg - &Level->segs[0]);
		C.segHole[si] = 0;
		side_t* side = seg->sidedef;
		if (side == nullptr || (side->Flags & WALLF_POLYOBJ)) continue;
		const SideOcc& o = C.side[side->Index()];
		if (o.zlo <= o.zhi) { CullGrow(b.wlo, b.whi, o.zlo); CullGrow(b.wlo, b.whi, o.zhi); }
		sector_t* front = seg->frontsector;
		sector_t* back = seg->backsector;
		if (front == nullptr) continue;
		if (back == nullptr) { if (!o.lower) C.segHole[si] = 1; continue; }
		if (back->sectornum == front->sectornum) continue;
		const DVector2 a = seg->v1->fPos(), c = seg->v2->fPos();
		// a missing texture: GZDoom's render hacks fill the gap with a plane of either sector
		if (MissingTexture(seg))
			for (sector_t* s : { front, back })
				for (const DVector2* v : { &a, &c })
				{
					CullGrow(b.wlo, b.whi, (float)s->floorplane.ZatPoint(*v));
					CullGrow(b.wlo, b.whi, (float)s->ceilingplane.ZatPoint(*v));
				}
		if (!o.lower && (back->floorplane.ZatPoint(a) > front->floorplane.ZatPoint(a) || back->floorplane.ZatPoint(c) > front->floorplane.ZatPoint(c)))
			C.segHole[si] = 1;
	}
}

static void CullDirtyLeaf(int i)
{
	if (i < 0 || (size_t)i >= C.leafDirty.size() || C.leafDirty[i]) return;
	C.leafDirty[i] = 1;
	C.dirtyLeaves.push_back(i);
}

// HWDrawInfo::CheckAnchorFloor / CheckAnchorCeiling
static bool CullAnchor(subsector_t* sub, int h)
{
	if (sub->hacked == 3) return true;
	if (sub->flags & SSECF_DEGENERATE) return false;
	for (uint32_t j = 0; j < sub->numlines; j++)
	{
		seg_t* seg = sub->firstline + j;
		if (!seg->PartnerSeg) return true;
		subsector_t* backsub = seg->PartnerSeg->Subsector;
		if (!(backsub->flags & SSECF_DEGENERATE) && seg->linedef && sub->render_sector != backsub->render_sector && sub->sector != backsub->sector)
		{
			sector_t* x = sub->render_sector;
			sector_t* y = backsub->render_sector;
			if (x->GetTexture(h) == y->GetTexture(h) && x->GetPlaneTexZ(h) == y->GetPlaneTexZ(h) &&
				(h == sector_t::floor ? x->GetFloorLight() == y->GetFloorLight() : x->GetCeilingLight() == y->GetCeilingLight()))
				continue;
			return true;
		}
	}
	return false;
}

// a node's box covers its subsectors that can be hidden (the others are
// tested on their own: never hidden)
static const CullBox& CullAggregate(void* node)
{
	if ((size_t)node & 1)
	{
		const CullBox& l = C.leaf[((subsector_t*)((uint8_t*)node - 1))->Index()];
		return l.inf ? C.empty : l;
	}
	node_t* bsp = (node_t*)node;
	CullBox& b = C.node[bsp->Index()];
	const CullBox& l = CullAggregate(bsp->children[0]);
	const CullBox& r = CullAggregate(bsp->children[1]);
	b.x1 = std::min(l.x1, r.x1); b.y1 = std::min(l.y1, r.y1); b.x2 = std::max(l.x2, r.x2); b.y2 = std::max(l.y2, r.y2);
	b.wlo = std::min(l.wlo, r.wlo); b.whi = std::max(l.whi, r.whi);
	b.flo = std::min(l.flo, r.flo); b.fhi = std::max(l.fhi, r.fhi);
	b.clo = std::min(l.clo, r.clo); b.chi = std::max(l.chi, r.chi);
	b.inf = 0;
	b.hole = l.hole | r.hole;
	return b;
}

// HWDrawInfo::HandleHackedSubsectors walks from a hacked subsector to its
// neighbors as long as they are not anchors, and what it draws depends on
// which of them the walk processed: those areas are never hidden. Anchors
// depend on the sectors' planes, so this is redone when they change.
static bool CullFlood()
{
	auto Level = C.level;
	const unsigned nsub = Level->subsectors.Size();
	std::vector<uint8_t> inf(nsub, 0);
	std::vector<int> queue;
	int hacked = 0;
	for (unsigned i = 0; i < nsub; i++)
	{
		subsector_t& sub = Level->subsectors[i];
		if (!(sub.hacked & 1)) continue;
		hacked++;
		if (inf[i]) continue;
		inf[i] = 1;
		queue.assign(1, (int)i);
		while (!queue.empty())
		{
			subsector_t* s = &Level->subsectors[queue.back()];
			queue.pop_back();
			for (uint32_t j = 0; j < s->numlines; j++)
			{
				seg_t* seg = s->firstline + j;
				if (!seg->PartnerSeg || !seg->PartnerSeg->Subsector) continue;
				subsector_t* n = seg->PartnerSeg->Subsector;
				const int ni = n->Index();
				if (inf[ni]) continue;
				inf[ni] = 1;
				if (!CullAnchor(n, sector_t::floor) || !CullAnchor(n, sector_t::ceiling)) queue.push_back(ni);
			}
		}
	}
	C.hackLeaves = hacked;
	if (inf == C.leafInf) return false;
	for (unsigned i = 0; i < nsub; i++) if (inf[i] != C.leafInf[i]) CullDirtyLeaf(i);
	C.leafInf.swap(inf);
	return true;
}

static void BuildCull(FLevelLocals* Level)
{
	// (C.side was filled while the sides were built)
	C.level = Level;
	C.empty.x1 = C.empty.y1 = C.empty.wlo = C.empty.flo = C.empty.clo = CULL_BIG;
	C.empty.x2 = C.empty.y2 = C.empty.whi = C.empty.fhi = C.empty.chi = -CULL_BIG;
	C.empty.inf = C.empty.hole = 0;
	const unsigned nsub = Level->subsectors.Size(), nn = Level->nodes.Size();
	C.leaf.assign(nsub, CullBox{});
	C.node.assign(nn, CullBox{});
	C.segHole.assign(Level->segs.Size(), 0);
	C.segOccVer.assign(Level->segs.Size(), 0);
	C.segOccN.assign(Level->segs.Size(), 0);
	C.segOcc.resize((size_t)Level->segs.Size() * OCCQ);
	if (C.sideVer.size() != C.side.size()) C.sideVer.assign(C.side.size(), 1);
	C.leafInf.assign(nsub, 0);
	C.leafDirty.assign(nsub, 0);
	C.dirtyLeaves.clear();

	// what the culled walk does not model: Transfer_Heights (the view area changes
	// what is drawn), sector portals and skyboxes (floors, ceilings and skies that
	// show another view). Line portals and mirrors are fine: GZDoom draws a portal
	// after the opaque walls, through the pixels where it is in front of them, so
	// a portal hidden behind them shows nothing, and the walk leaves it out.
	bool ok = nn > 0 && Level->sectorPortals.Size() <= 2;
	for (auto& sp : Level->sectorPortals) if (sp.mSkybox != nullptr) ok = false;
	for (auto& sec : Level->sectors)
		if (sec.GetHeightSec() != nullptr || sec.portals[0] != nullptr || sec.portals[1] != nullptr) ok = false;

	CullFlood();
	for (int i : C.dirtyLeaves) C.leafDirty[i] = 0;
	C.dirtyLeaves.clear();
	for (unsigned i = 0; i < nsub; i++) ComputeLeaf(i);
	if (nn > 0) CullAggregate(Level->HeadNode());
	C.enabled = ok;
	C.infLeaves = C.holeLeaves = C.occSides = 0;
	for (auto& b : C.leaf) { C.infLeaves += b.inf; C.holeLeaves += b.hole; }
	for (auto& o : C.side) C.occSides += o.nq > 0;
	Printf("pv_fast: occlusion culling %s: %d of %d sides block the view; %d subsectors never hidden (%d hacked), %d with floors that do not hide what is below\n",
		ok ? "on" : "off (sector portals, skyboxes or Transfer_Heights)", C.occSides, (int)C.side.size(), C.infLeaves, C.hackLeaves, C.holeLeaves);
}

// RefreshOwner: a side's walls or a sector's planes changed
static void CullOwnerChanged(int owner, HWMeshHelper& mh, const PieceSet& ps)
{
	if (C.level == nullptr || C.leaf.empty()) return;
	auto Level = C.level;
	if (owner < B.nsides)
	{
		CollectSideOcc(owner, mh, ps);
		side_t& side = Level->sides[owner];
		for (int k = 0; k < side.numsegs; k++)
			if (side.segs[k]->Subsector) CullDirtyLeaf(side.segs[k]->Subsector->Index());
	}
	else if (owner < B.nsides + B.nsectors)
	{
		sector_t& sec = Level->sectors[owner - B.nsides];
		for (int k = 0; k < sec.subsectorcount; k++) CullDirtyLeaf(sec.subsectors[k]->Index());
		C.sectorsChanged = true;
	}
}

static void CullRefresh()
{
	if (C.sectorsChanged && C.hackLeaves > 0) CullFlood();
	C.sectorsChanged = false;
	bool changed = false;
	for (int i : C.dirtyLeaves)
	{
		CullBox before = C.leaf[i];
		ComputeLeaf(i);
		C.leafDirty[i] = 0;
		if (memcmp(&before, &C.leaf[i], sizeof(CullBox))) changed = true;
		if (before.inf != C.leaf[i].inf) SkipLeafUpdate(i);
	}
	C.dirtyLeaves.clear();
	if (changed && !C.node.empty()) CullAggregate(C.level->HeadNode());
}

static PieceSet scratch;
static HWMeshHelper scratchMesh;

static void RefreshOwner(int owner, HWWallDispatcher& disp)
{
	BuildOwner(owner, scratch, scratchMesh, disp);
	CullOwnerChanged(owner, scratchMesh, scratch);
	const uint8_t wasTrans = B.transOwner[owner];
	B.transOwner[owner] = HasTranslucent(scratch);	// sides: the walk's lists are rebuilt after this
	if (owner >= B.nsides && B.transOwner[owner] != wasTrans) SkipRecountAll();	// translucent flats: walked in full when hidden
	B.skyOwner[owner] = HasSky(scratch);
	if (owner != B.polyOwner && SameShape(owner, scratch))
	{
		if (B.ownerDyn[owner])
		{
			D.owners.erase(owner);
			B.ownerDyn[owner] = 0;
			D.changed = true;
		}
		UpdateInPlace(owner, scratch);
	}
	else
	{
		if (!B.ownerDyn[owner])
		{
			HideStatic(owner);
			B.ownerDyn[owner] = 1;
		}
		if (scratch.p.empty()) D.owners.erase(owner);
		else D.owners[owner] = scratch;
		D.changed = true;
	}
}

//==========================================================================
//
// Change detection
//
// Sectors and sides are compared against snapshots of everything GZDoom's
// wall/flat code reads. Likely targets (tagged, special or switch lines, 3D
// floor control sectors...) are checked every game tic, the rest a slice per
// tic, and anything that changed recently every frame (interpolated movement
// and scrolling change between tics).
//
//==========================================================================

struct SecSnap
{
	// what the walls around the sector depend on (and its planes too)
	double fD, cD, fn[3], cn[3], texz[2];
	int tex[2];
	uint32_t glowc[2];
	float glowh[2];
	uint32_t lightc, fadec, special[5], additive[5];
	int lightlevel, cmmisc, transdoor;
	uint32_t flags, moreflags;
	// what only its planes depend on (scrolling and rotating flats change this every frame)
	double xo[2], yo[2], byo[2], ang[2], bang[2], xs[2], ys[2], alpha[2];
	int light[2], pflags[2];
	float reflect[2];
};
static constexpr size_t SECSNAP_FLATS = offsetof(SecSnap, xo);

struct SideSnap
{
	double xo[3], yo[3], xs[3], ys[3];
	int tex[3], light, pflags[3], tierlight[3], skew[3];
	uint32_t special[3][2], additive[3];
	uint32_t flags, lflags;
	double lalpha;
};

static void MakeSnap(const sector_t& s, SecSnap& o)
{
	memset(&o, 0, sizeof(o));
	o.fD = s.floorplane.fD(); o.cD = s.ceilingplane.fD();
	auto& fn = s.floorplane.Normal(); auto& cn = s.ceilingplane.Normal();
	o.fn[0] = fn.X; o.fn[1] = fn.Y; o.fn[2] = fn.Z;
	o.cn[0] = cn.X; o.cn[1] = cn.Y; o.cn[2] = cn.Z;
	for (int i = 0; i < 2; i++)
	{
		auto& p = s.planes[i];
		o.xo[i] = p.xform.xOffs; o.yo[i] = p.xform.yOffs; o.byo[i] = p.xform.baseyOffs;
		o.ang[i] = p.xform.Angle.Degrees(); o.bang[i] = p.xform.baseAngle.Degrees();
		o.xs[i] = p.xform.xScale; o.ys[i] = p.xform.yScale; o.alpha[i] = p.alpha; o.texz[i] = p.TexZ;
		o.tex[i] = p.Texture.GetIndex(); o.light[i] = p.Light; o.pflags[i] = p.Flags;
		o.glowc[i] = p.GlowColor.d; o.glowh[i] = p.GlowHeight;
		o.reflect[i] = s.reflect[i];
	}
	o.lightc = s.Colormap.LightColor.d; o.fadec = s.Colormap.FadeColor.d;
	o.cmmisc = s.Colormap.Desaturation | (s.Colormap.BlendFactor << 8) | (s.Colormap.FogDensity << 16);
	for (int i = 0; i < 5; i++) { o.special[i] = s.SpecialColors[i].d; o.additive[i] = s.AdditiveColors[i].d; }
	o.lightlevel = s.lightlevel; o.transdoor = s.transdoor;
	o.flags = s.Flags; o.moreflags = s.MoreFlags & ~SECMF_DRAWN;	// (drawn: automap only, set by the walk)
}

static void MakeSnap(const side_t& s, SideSnap& o)
{
	memset(&o, 0, sizeof(o));
	for (int i = 0; i < 3; i++)
	{
		auto& t = s.textures[i];
		o.xo[i] = t.xOffset; o.yo[i] = t.yOffset; o.xs[i] = t.xScale; o.ys[i] = t.yScale;
		o.tex[i] = t.texture.GetIndex(); o.pflags[i] = t.flags; o.skew[i] = t.skew;
		o.special[i][0] = t.SpecialColors[0].d; o.special[i][1] = t.SpecialColors[1].d; o.additive[i] = t.AdditiveColor.d;
		o.tierlight[i] = s.TierLights[i];
	}
	o.light = s.Light; o.flags = s.Flags;
	if (s.linedef) { o.lflags = s.linedef->flags & ~ML_MAPPED; o.lalpha = s.linedef->alpha; }	// (mapped: automap only)
}

struct GlobalSnap
{
	int lm, fogmode, fogdensity, outsidefogdensity, skyfog, noLightFade, extralight;
	float maskthr;
};

static void MakeSnap(FLevelLocals* Level, ELightMode lm, GlobalSnap& o)
{
	memset(&o, 0, sizeof(o));
	o.lm = (int)lm; o.fogmode = gl_fogmode; o.fogdensity = Level->fogdensity; o.outsidefogdensity = Level->outsidefogdensity;
	o.skyfog = Level->skyfog; o.noLightFade = !!(Level->flags3 & LEVEL3_NOLIGHTFADE); o.maskthr = gl_mask_threshold;
	// with software lighting the shader adds the extralight; otherwise it changes the records
	o.extralight = isSoftwareLighting(lm) ? 0 : getExtraLight();
}

struct PolySnap { double x, y, a; };

struct Track
{
	std::vector<SecSnap> sec;
	std::vector<SideSnap> side;
	std::vector<int> candSec, candSide;
	std::vector<int> secHot, sideHot;			// tic of the last change, or INT_MIN
	std::vector<int> hotSec, hotSide;			// indices currently hot
	std::vector<PolySnap> poly;
	GlobalSnap global;
	int rrSec = 0, rrSide = 0, lastTic = INT_MIN;
	std::vector<uint8_t> dirty;
	std::vector<int> dirtyList;
};
static Track T;

static constexpr int HOT_TICS = 35;		// keep checking a changed item every frame for this long
static constexpr int RR_SECTORS = 256;	// background sectors checked per tic
static constexpr int RR_SIDES = 1024;	// background sides checked per tic

static void MarkOwner(int owner)
{
	if (owner < 0 || owner >= B.nowners || T.dirty[owner]) return;
	T.dirty[owner] = 1;
	T.dirtyList.push_back(owner);
}

static void MarkLineSides(line_t* line)
{
	for (int s = 0; s < 2; s++) if (line->sidedef[s]) MarkOwner(line->sidedef[s]->Index());
}

static void SectorChanged(sector_t* sec)
{
	MarkOwner(SectorOwner(sec->Index()));
	for (auto line : sec->Lines) MarkLineSides(line);
	// 3D floors controlled by this sector: their planes, walls and lights live in the target sectors
	for (auto t : sec->e->XFloor.attached)
	{
		MarkOwner(SectorOwner(t->Index()));
		for (auto line : t->Lines) MarkLineSides(line);
	}
	for (auto t : sec->e->FakeFloor.Sectors)
	{
		MarkOwner(SectorOwner(t->Index()));
		for (auto line : t->Lines) MarkLineSides(line);
	}
}

// only the planes changed: the sector's flats and the 3D floor planes it provides
static void SectorFlatsChanged(sector_t* sec)
{
	MarkOwner(SectorOwner(sec->Index()));
	for (auto t : sec->e->XFloor.attached) MarkOwner(SectorOwner(t->Index()));
	for (auto t : sec->e->FakeFloor.Sectors) MarkOwner(SectorOwner(t->Index()));
}

static void SideChanged(side_t* side)
{
	MarkOwner(side->Index());
	// the master line of a 3D floor provides the textures of its side walls
	if (side->linedef)
	{
		int ms = B.masterSector[side->linedef->Index()];
		if (ms >= 0) SectorChanged(&B.level->sectors[ms]);
	}
}

static void BuildTracking(FLevelLocals* Level)
{
	T = Track();
	T.sec.resize(Level->sectors.Size());
	T.side.resize(Level->sides.Size());
	T.secHot.assign(Level->sectors.Size(), INT_MIN);
	T.sideHot.assign(Level->sides.Size(), INT_MIN);
	T.dirty.assign(B.nowners, 0);
	for (unsigned i = 0; i < Level->sectors.Size(); i++) MakeSnap(Level->sectors[i], T.sec[i]);
	for (unsigned i = 0; i < Level->sides.Size(); i++) MakeSnap(Level->sides[i], T.side[i]);

	std::vector<uint8_t> cs(Level->sectors.Size(), 0), cd(Level->sides.Size(), 0);
	for (auto& sec : Level->sectors)
	{
		if (Level->SectorHasTags(&sec) || sec.special != 0 || sec.e->XFloor.attached.Size() > 0 ||
			sec.floordata != nullptr || sec.ceilingdata != nullptr || sec.lightingdata != nullptr)
			cs[sec.Index()] = 1;
	}
	for (auto& line : Level->lines)
	{
		bool active = line.special != 0 || Level->GetFirstLineId(&line) != 0;
		for (int s = 0; s < 2; s++)
		{
			side_t* side = line.sidedef[s];
			if (!side) continue;
			bool cand = active;
			for (int t = 0; t < 3 && !cand; t++) if (TexAnim.FindSwitch(side->GetTexture(t)) != nullptr) cand = true;
			if (cand) cd[side->Index()] = 1;
			// manual door/lift specials (tag 0) move the sector behind the line
			if (line.special != 0 && side->sector) cs[side->sector->Index()] = 1;
		}
	}
	for (unsigned i = 0; i < cs.size(); i++) if (cs[i]) T.candSec.push_back(i);
	for (unsigned i = 0; i < cd.size(); i++) if (cd[i]) T.candSide.push_back(i);
	for (auto& po : Level->Polyobjects) T.poly.push_back({ po.CenterSpot.pos.X, po.CenterSpot.pos.Y, po.Angle.Degrees() });
	MakeSnap(Level, B.lm, T.global);
}

static bool CheckSector(int i, int tic)
{
	SecSnap s;
	MakeSnap(B.level->sectors[i], s);
	SecSnap& o = T.sec[i];
	bool walls = memcmp(&s, &o, SECSNAP_FLATS) != 0;
	if (!walls && !memcmp((char*)&s + SECSNAP_FLATS, (char*)&o + SECSNAP_FLATS, sizeof(s) - SECSNAP_FLATS)) return false;
	o = s;
	if (walls) SectorChanged(&B.level->sectors[i]);
	else SectorFlatsChanged(&B.level->sectors[i]);
	if (T.secHot[i] == INT_MIN) T.hotSec.push_back(i);
	T.secHot[i] = tic;
	return true;
}

static bool CheckSide(int i, int tic)
{
	SideSnap s;
	MakeSnap(B.level->sides[i], s);
	if (!memcmp(&s, &T.side[i], sizeof(s))) return false;
	T.side[i] = s;
	SideChanged(&B.level->sides[i]);
	if (T.sideHot[i] == INT_MIN) T.hotSide.push_back(i);
	T.sideHot[i] = tic;
	return true;
}

//==========================================================================
//
// Shared per-frame data
//
//==========================================================================

struct PVFrame
{
	float proj[16];		// 0
	float view[16];		// 16
	float cam[4];		// 32
	float globvis;		// 36
	int fogradial;		// 37
	int banded;			// 38
	int sprVerts;		// 39 PVVert*, 4 per quad
	int nSprOpaque;		// 40
	int nSprTrans;		// 41
	int sprRecs;		// 42 float*, REC per quad
	int sprRecBase;		// 43 record index of the first sprite record
	int sprBlend;		// 44 int32 blend key per translucent quad (src | dst << 4 | op << 8, 4096 = polygon offset)
	int recs;			// 45 static records (float*)
	int nRecs;			// 46 static record count
	int recsDirty;		// 47 1 = upload all static records
	int texfilter;		// 48
	float timer;		// 49 shader timer, seconds
	float extralight;	// 50
	float clip[4];		// 51 portal clip line x, y, dx, dy (x < -1000000 = none)
	int mirror;			// 55 1 = mirrored view (winding flipped)
	int pass;			// 56 0 = opaque, 1 = translucent
	int depth;			// 57 0 = main view, >0 = inside a portal
	int dynVerts;		// 58 PVVert*
	int nDynVerts;		// 59
	int dynIdx;			// 60 uint32*
	int nDynIdx;		// 61
	int dynGroups;		// 62 int32*, 5 per group (pass, w, h, first, count)
	int nDynGroups;		// 63
	int dynRecs;		// 64 float*
	int nDynRecs;		// 65
	int dynSerial;		// 66 changes when the dynamic set changed
	int recRuns;		// 67 int32* (first, count) static record ranges changed this frame
	int nRecRuns;		// 68
	int vertRuns;		// 69 int32* (first, count) static vertex ranges changed this frame
	int nVertRuns;		// 70
	int verts;			// 71 static vertices (PVVert*)
	int animMap;		// 72 int32* (texture id, current frame texture id) pairs
	int nAnimMap;		// 73
	int animSerial;		// 74
	int visIdx;			// 75 uint32* this view's static triangles, grouped like the static groups
	int nVisIdx;		// 76 index count (-1 = draw the static groups whole)
	int visGroups;		// 77 int32* (first, count) per static group, into visIdx
	int visSerial;		// 78 changes when visIdx changed
	int sprFirst;		// 79 pass 1: first translucent sprite quad of this run
	int sprCount;		// 80 pass 1: quads in this run
	float aniso;		// 81 gl_texture_filter_anisotropic
	int nSprRecs;		// 82 sprite records to upload: one per quad, then the quads' extension records
};
static PVFrame Fs[MAXDEPTH];
static int pvDepth = 0;

// translucent pass, in GZDoom's sorted order: runs of our sprite quads
// (kind 0: quads a .. a + n - 1) and items GZDoom draws itself (kind 1:
// drawitem a of GLDL_TRANSLUCENT, with its clip split). GLES has no clip
// planes (RFL_NO_CLIP_PLANES: the sort cuts sprites at planes on the CPU,
// and its shaders ignore the clip split), so a run needs no split of its own.
struct TSeg { int kind, a, n; float lo, hi; };

struct SpriteBuf
{
	std::vector<PVVert> verts;
	std::vector<float> recs;
	std::vector<int32_t> blend;
	std::vector<TSeg> segs;
};
static SpriteBuf sbuf[MAXDEPTH];

// per-frame costs, printed by the pv_stats console command
static struct PVStats
{
	double frames, bsp, emit, sort, update, tic, refresh, owners, dyn, portals;
	double sprites, checked, walkok, walkchecks, gzwalk, visTris, visOwners, transItems, hackFlats, skyViews, litOwners, litDraws, litSprites, lit, brightSprites;
	double walk, nodes, subs, secs;
	double culledTrees, culledSubs, culledThings, occWalls, cullFrames, mergedPlanes;
	double skipNodes, lightSubs, skipThings;
	double thingsSeen, cellSkipped, backSkipped, backWrong, hfDirty, hfTrans, hfOther, hfThings, sfSpecial, sfThings, tickAll, tickInterp, tickThink, ticks;
} pvs;

//==========================================================================
//
// Level build
//
//==========================================================================

static void CollectAnims()
{
	anims.clear();
	animMap.clear();
	std::unordered_map<int, int> world;	// texture index -> PVTex id of world textures in use
	size_t n = texs.size();
	for (size_t i = 0; i < n; i++) if (!texs[i].sprite) world[texs[i].tex->GetID().GetIndex()] = (int)i;
	auto addFrame = [&](int base, FTextureID id)
	{
		auto t = TexMan.GetGameTexture(id, false);
		if (!t || !t->isValid()) return;
		if (t->GetTexture()->GetWidth() != texs[base].w || t->GetTexture()->GetHeight() != texs[base].h)
		{
			Printf("pv_fast: animation frame %s has a different size than %s\n", t->GetName().GetChars(), texs[base].tex->GetName().GetChars());
			return;
		}
		TexId(t, 0, false, 0);
	};
	for (auto& a : TexAnim.GetAnimations())
	{
		if (a.bDiscrete)
		{
			auto it = world.find(a.BasePic.GetIndex());
			if (it == world.end()) continue;
			for (unsigned k = 0; k < a.NumFrames; k++) addFrame(it->second, a.Frames[k].FramePic);
			anims.push_back({ it->second, a.BasePic, it->second });
		}
		else
		{
			for (unsigned i = 0; i < a.NumFrames; i++)
			{
				auto it = world.find((a.BasePic + i).GetIndex());
				if (it == world.end()) continue;
				for (unsigned k = 0; k < a.NumFrames; k++) addFrame(it->second, a.BasePic + k);
				anims.push_back({ it->second, a.BasePic + i, it->second });
			}
		}
	}
	// switch textures: load their other states up front
	for (size_t i = 0; i < n; i++)
	{
		if (texs[i].sprite) continue;
		auto sw = TexAnim.FindSwitch(texs[i].tex->GetID());
		if (!sw) continue;
		for (auto def : { sw, sw->PairDef })
		{
			if (!def) continue;
			for (unsigned k = 0; k < def->NumFrames; k++)
			{
				auto t = TexMan.GetGameTexture(def->frames[k].Texture, false);
				if (t && t->isValid()) TexId(t, 0, false, 0);
			}
		}
	}
}

//==========================================================================
//
// Sprite precache. A sprite is decoded the first time it is drawn, and a big
// one takes a while: walking into view of many at once stalls that frame
// (on a slow machine for a large part of a second). When a level is built,
// the sprites its actors show now get texture ids, so pvdraw.js loads them
// with the level: every rotation of the current frame and of the frames the
// current state goes on to (an idle loop), picked as HWSprite::Process picks
// them. Nearest to the player first, up to pv_precache million texels.
//
//==========================================================================

CVAR(Float, pv_precache, 4.f, 0)

static void PrecacheSprites(FLevelLocals* Level)
{
	if (pv_precache <= 0) return;
	double t0 = emscripten_get_now();
	AActor* pmo = players[consoleplayer].mo;
	DVector2 eye = pmo ? pmo->Pos().XY() : DVector2(0, 0);
	struct Cand { double d; AActor* a; };
	std::vector<Cand> cands;
	auto it = Level->GetThinkerIterator<AActor>();
	AActor* a;
	while ((a = it.Next()) != nullptr)
	{
		if (a->player != nullptr) continue;
		if ((a->sprite == SPR_TNT1 && !a->picnum.isValid()) || (a->renderflags & RF_INVISIBLE) || !a->RenderStyle.IsVisible(a->Alpha)) continue;
		cands.push_back({ (a->Pos().XY() - eye).LengthSquared(), a });
	}
	std::sort(cands.begin(), cands.end(), [](const Cand& x, const Cand& y) { return x.d < y.d; });
	const double budget = double(pv_precache) * 1e6;
	double used = 0;
	size_t n0 = texs.size();
	int actors = 0;
	for (auto& c : cands)
	{
		if (used >= budget) break;
		a = c.a;
		actors++;
		auto add = [&](FGameTexture* tex)
		{
			if (!tex || !tex->isValid()) return;
			uint32_t type = a->renderflags & RF_SPRITETYPEMASK;
			int flags = (type == RF_FACESPRITE && tex->expandSprites()) ? CTF_Expand : 0;
			size_t before = texs.size();
			int id = TexId(tex, a->Translation.index(), true, flags);
			if (texs.size() > before) used += double(texs[id].w) * texs[id].h;
		};
		if (a->picnum.isValid()) { add(TexMan.GetGameTexture(a->picnum, true)); continue; }
		bool allRot = !(a->renderflags & RF_FLATSPRITE) || (a->flags7 & MF7_SPRITEANGLE);
		int spr = a->sprite, frame = a->frame;
		FState* st = a->state;
		for (int k = 0; k < 16; k++)
		{
			if (spr != SPR_TNT1 && (unsigned)spr < sprites.Size() && (unsigned)frame < sprites[spr].numframes &&
				FindModelFrame(a, spr, frame, !!(a->flags & MF_DROPPED)) == nullptr)
			{
				const spriteframe_t* f = &SpriteFrames[sprites[spr].spriteframes + frame];
				for (int r = 0; r < (allRot ? 16 : 1); r++) if (f->Texture[r].isValid()) add(TexMan.GetGameTexture(f->Texture[r], false));
			}
			// the next state, with AActor::SetState's sprite and frame rules
			if (st == nullptr || st->GetTics() < 0) break;
			st = st->GetNextState();
			if (st == nullptr || st == a->state) break;
			if (st->sprite != SPR_FIXED)
			{
				if (!st->GetSameFrame()) frame = st->GetFrame();
				if (st->sprite != SPR_NOCHANGE) spr = st->sprite;
			}
		}
	}
	Printf("pv_fast: precaching %d sprites (%.1f million texels) of the %d nearest of %d actors, %.1f ms\n",
		int(texs.size() - n0), used / 1e6, actors, (int)cands.size(), emscripten_get_now() - t0);
}

static void UpdateAnims()
{
	bool changed = false;
	animMap.clear();
	for (auto& a : anims)
	{
		int cur = a.base;
		auto t = TexMan.GetGameTexture(a.baseid, true);
		if (t && t->isValid())
		{
			auto it = texIndex.find(TexKey(t, 0, false, 0));
			if (it != texIndex.end() && texs[it->second].w == texs[a.base].w && texs[it->second].h == texs[a.base].h) cur = it->second;
		}
		if (cur != a.cur) { a.cur = cur; changed = true; }
		animMap.push_back(a.base);
		animMap.push_back(a.cur);
	}
	if (changed) animSerial++;
}

static void WalkSideChanged(side_t* side);
static void BuildWalk(FLevelLocals* Level);
static const int* SegSides(const subsector_t* sub);	// per seg of the subsector: its side, -1 for none

//==========================================================================
//
// Visible set of a view: the walls and flats of the subsectors GZDoom's walk
// reaches. Only these are drawn, as in GZDoom, which only draws what its walk
// found. Drawing the whole level in every view made the GPU shade everything
// behind the nearest walls too: on a weak GPU that costs far more than the
// scene itself.
//
// The view's triangles are copied out of the static index list in its own
// order, into one list per portal depth that pvdraw.js uploads when it
// changed. Keeping the static order (not the walk's) keeps the result of
// coplanar surfaces the same from frame to frame: the walk's order changes as
// the camera moves, which would make such surfaces flicker.
//
//==========================================================================

static bool pvBenchQuiet = false;		// pv_walkcheck's rerun of GZDoom's walk: change nothing
// A side with sky walls passed the walk's checks (GZDoom processed it: its
// HWWall::SkyPlane put a sky portal in the frame). quietSky: the same for
// pv_walkcheck's rerun of GZDoom's walk.
static bool frameSky = false, quietSky = false;
static std::vector<uint32_t> visStamp;	// per owner: visCur when listed in this view
static uint32_t visCur = 0;
static std::vector<int> visList;		// owners of this view, in walk order
static bool visCollect = false;
struct VisOut
{
	std::vector<int> owners;			// visList the lists were built from
	std::vector<uint32_t> idx;			// triangles, grouped like the static groups
	std::vector<int32_t> groups;		// first, count per static group (into idx)
	int serial = -1;
	int litSerial = -1;					// LS.serial the lists were built with
};
static VisOut visOut[MAXDEPTH];
static int visSerials = 0;

static inline void MarkVisible(int owner)
{
	if (visStamp[owner] != visCur) { visStamp[owner] = visCur; visList.push_back(owner); }
}

static void BeginVisible()
{
	if ((int)visStamp.size() != B.nowners) { visStamp.assign(B.nowners, 0); visCur = 0; }
	if (++visCur == 0) { std::fill(visStamp.begin(), visStamp.end(), 0); visCur = 1; }
	visList.clear();
	visCollect = true;
}

// GZDoom's flat processing for a section (HWDrawInfo::DoSubsector), for
// sectors with translucent planes: those are GZDoom's own, sorted with the
// translucent sprites (its opaque planes are built too but drawn only when
// lit), and for lit sectors (DrawLit)
static void ProcessFlats(HWDrawInfo* di, subsector_t* sub, sector_t* fakesector)
{
	HWFlat flat;
	flat.section = sub->section;
	flat.ProcessSector(di, fakesector);
}

// Walls and flats of a subsector the walk reached: all its sides, a little
// more than GZDoom draws (it also drops walls hidden behind nearer ones, one
// seg at a time); hidden ones fail the depth test. Flats as in DoSubsector.
static void MarkSubsector(HWDrawInfo* di, subsector_t* sub, sector_t* sector, sector_t* fakesector)
{
	const int* ss = SegSides(sub);
	for (int n = sub->numlines; n--; ss++)
		if (*ss >= 0) MarkVisible(*ss);
	// HWDrawInfo::DoSubsector's flats block. Static planes are drawn from the
	// level geometry; GZDoom still gets everything else it does here: the
	// section and subsector flags, translucent planes, open sector hacks and
	// sector portal coverage.
	if (gl_render_flats && (sub->numlines > 2 || (sub->hacked & 1)) && (!sector->GetHeightSec() || di->in_area != area_default))
	{
		if (sector != sub->render_sector)
		{
			sector = sub->render_sector;
			fakesector = hw_FakeFlat(sector, di->in_area, false);
		}
		int owner = SectorOwner(sector->Index());
		MarkVisible(owner);
		uint8_t& srf = di->section_renderflags[di->Level->sections.SectionIndex(sub->section)];
		if (!(srf & SSRF_PROCESSED))
		{
			srf |= SSRF_PROCESSED;
			if (B.transOwner[owner] || IsLit(owner)) ProcessFlats(di, sub, fakesector);
		}
		di->ss_renderflags[sub->Index()] = (sub->numlines > 2) ? SSRF_PROCESSED | SSRF_RENDERALL : SSRF_PROCESSED;
		if (sub->hacked & 1) di->AddHackedSubsector(sub);
		FSectorPortalGroup* portal = fakesector->GetPortalGroup(sector_t::ceiling);
		if (portal != nullptr) di->AddSubsectorToPortal(portal, sub);
		portal = fakesector->GetPortalGroup(sector_t::floor);
		if (portal != nullptr) di->AddSubsectorToPortal(portal, sub);
	}
}

// A subsector the culling hid: GZDoom still gets the translucent planes of its
// section (they take part in sorting the translucent sprites, see
// PV_BspLineHidden), processed where the walk first reaches the section, as
// GZDoom does. Nothing of it is drawn.
static void HiddenSubsector(HWDrawInfo* di, subsector_t* sub, sector_t* sector, sector_t* fakesector)
{
	if (!gl_render_flats || !(sub->numlines > 2 || (sub->hacked & 1)) || (sector->GetHeightSec() && di->in_area == area_default)) return;
	if (sector != sub->render_sector)
	{
		sector = sub->render_sector;
		fakesector = nullptr;
	}
	if (!B.transOwner[SectorOwner(sector->Index())]) return;
	uint8_t& srf = di->section_renderflags[di->Level->sections.SectionIndex(sub->section)];
	if (srf & SSRF_PROCESSED) return;
	srf |= SSRF_PROCESSED;
	ProcessFlats(di, sub, fakesector ? fakesector : hw_FakeFlat(sector, di->in_area, false));
}

// GZDoom's own walk (portal views): its flat processing for a section (hw_bsp.cpp hook)
void PV_BspFlat(HWDrawInfo* di, subsector_t* sub)
{
	if (!visCollect || pvBenchQuiet) return;
	int owner = SectorOwner(sub->render_sector->Index());
	MarkVisible(owner);
	if (B.transOwner[owner] || IsLit(owner)) ProcessFlats(di, sub, hw_FakeFlat(sub->render_sector, di->in_area, false));	// once per section: GZDoom checked SSRF_PROCESSED
}

static VisOut& EndVisible(int depth)
{
	visCollect = false;
	VisOut& V = visOut[depth];
	if (V.serial >= 0 && V.litSerial == LS.serial && V.owners == visList) return V;
	V.owners = visList;
	V.litSerial = LS.serial;
	const int ng = (int)B.groups.size() / 5, nr = (int)B.runs.size();
	V.groups.resize(ng * 2);
	V.idx.resize(B.idx.size());
	uint32_t n = 0;
	for (int g = 0, r = 0; g < ng; g++)
	{
		V.groups[g * 2] = (int32_t)n;
		for (; r < nr && B.runs[r].group == g; r++)
		{
			const auto& run = B.runs[r];
			if (visStamp[run.owner] != visCur || IsLit(run.owner)) continue;	// lit: GZDoom draws it (DrawLit)
			memcpy(&V.idx[n], &B.idx[run.first], run.count * sizeof(uint32_t));
			n += run.count;
		}
		V.groups[g * 2 + 1] = (int32_t)(n - V.groups[g * 2]);
	}
	V.idx.resize(n);
	V.serial = ++visSerials;
	return V;
}

static void BuildLevel(HWDrawInfo* di)
{
	auto Level = di->Level;
	double t0 = emscripten_get_now();
	B = Build();
	D = DynBuild();
	LS = LitSet();
	texs.clear(); texIndex.clear();
	tris.clear();
	B.level = Level;
	B.serial = pv_level_serial;
	B.lm = di->lightmode;
	B.nsides = (int)Level->sides.Size();
	B.nsectors = (int)Level->sectors.Size();
	B.polyOwner = B.nsides + B.nsectors;
	B.nowners = B.polyOwner + 1;
	B.ownerFirst.assign(B.nowners + 1, 0);
	B.ownerDyn.assign(B.nowners, 0);
	B.transOwner.assign(B.nowners, 0);
	B.skyOwner.assign(B.nowners, 0);
	B.masterSector.assign(Level->lines.Size(), -1);
	for (auto& sec : Level->sectors)
		for (auto rover : sec.e->XFloor.ffloors)
			if (rover->master && rover->model) B.masterSector[rover->master->Index()] = rover->model->Index();

	{
		ProcessScope scope;
		HWMeshHelper mh;
		HWWallDispatcher disp(Level, &mh, B.lm);
		PieceSet ps;
		C = CullData();
		C.side.assign(B.nsides, SideOcc());
		for (int o = 0; o < B.polyOwner; o++)
		{
			B.ownerFirst[o] = (uint32_t)B.pieces.size();
			bool portal = false;
			BuildOwner(o, ps, mh, disp, &portal);
			if (o < B.nsides) CollectSideOcc(o, mh, ps);
			if (portal) B.portalSides.push_back(o);
			PlaceStatic(o, ps);
		}
		B.ownerFirst[B.polyOwner] = B.ownerFirst[B.nowners] = (uint32_t)B.pieces.size();
		// polyobjects move: always drawn from the dynamic set
		BuildOwner(B.polyOwner, ps, mh, disp);
		if (!ps.p.empty()) { D.owners[B.polyOwner] = ps; B.ownerDyn[B.polyOwner] = 1; }
		B.transOwner[B.polyOwner] = HasTranslucent(ps);
		B.skyOwner[B.polyOwner] = HasSky(ps);	// all polyobjects together
	}

	std::stable_sort(tris.begin(), tris.end(), [](const std::pair<GroupKey, Tri>& a, const std::pair<GroupKey, Tri>& b) { return a.first < b.first; });
	B.idx.reserve(tris.size() * 3);
	for (size_t i = 0; i < tris.size();)
	{
		size_t j = i;
		GroupKey k = tris[i].first;
		int first = (int)B.idx.size();
		int g = (int)B.groups.size() / 5;
		while (j < tris.size() && !(k < tris[j].first) && !(tris[j].first < k))
		{
			const Tri& t = tris[j].second;
			if (B.runs.empty() || B.runs.back().owner != t.owner || B.runs.back().group != g)
				B.runs.push_back({ t.owner, g, (uint32_t)B.idx.size(), 0 });
			B.runs.back().count += 3;
			B.idx.push_back(t.a); B.idx.push_back(t.b); B.idx.push_back(t.c);
			j++;
		}
		B.groups.push_back(k.pass); B.groups.push_back(k.w); B.groups.push_back(k.h); B.groups.push_back(first); B.groups.push_back((int)B.idx.size() - first);
		i = j;
	}
	tris.clear(); tris.shrink_to_fit();
	for (auto& v : visOut) v = VisOut();

	CollectAnims();
	UpdateAnims();
	PrecacheSprites(Level);
	BuildTracking(Level);
	BuildWalk(Level);
	BuildCull(Level);
	AssembleDynamic();
	B.built = 1;
	Printf("pv_fast: level built in %.1f ms (light mode %d): %d pieces, %d verts, %d tris, %d groups, %d textures, %d animated, %d portal sides, %d dynamic\n",
		emscripten_get_now() - t0, (int)B.lm, (int)B.pieces.size(), (int)B.verts.size(), (int)B.idx.size() / 3, (int)B.groups.size() / 5,
		(int)texs.size(), (int)anims.size(), (int)B.portalSides.size(), (int)D.owners.size());
}

// Runs every main-view frame before drawing: finds what changed and updates it.
// What each light touches, kept until the light moves, changes its radius,
// turns on or off or is relinked (FDynamicLight::UpdateLocation relinks on
// a new position or maximum radius, so flickering and pulsing lights keep
// their lists): most frames only compare a few values per light.
struct LitLight
{
	FDynamicLight* light = nullptr;
	double x = 0, y = 0;
	float radius = 0;
	int flags = 0;					// 1 = active, 2 = does not light the map
	FLightNode* sides = nullptr;	// list heads when the owners were collected
	FLightNode* secs = nullptr;
	std::vector<int> owners;		// side and sector owners it lights (sorted, once each)
};
static std::vector<LitLight> litLights;
static std::vector<int> litChanged;

static void LitRef(int owner, int d)
{
	uint16_t& c = LS.count[owner];
	const bool was = c > 0;
	c = uint16_t(c + d);
	if (was != (c > 0)) litChanged.push_back(owner);
}

static void UpdateLit(HWDrawInfo* di)
{
	auto Level = di->Level;
	if ((int)LS.mark.size() != B.nowners)
	{
		LS = LitSet();
		LS.mark.assign(B.nowners, 0);
		LS.count.assign(B.nowners, 0);
		litLights.clear();
	}
	litChanged.clear();
	// HWWall::SetupLights / HWFlat::SetupLights / HWFlat::PutFlat conditions
	const bool on = Level->HasDynamicLights && !di->isFullbrightScene();
	size_t k = 0;
	if (on)
	{
		for (auto light = Level->lights; light; light = light->next, k++)
		{
			const int flags = (light->IsActive() ? 1 : 0) | (light->DontLightMap() ? 2 : 0);
			if (k < litLights.size())
			{
				const auto& L = litLights[k];
				if (L.light == light && L.x == light->X() && L.y == light->Y() && L.radius == light->radius && L.flags == flags &&
					L.sides == light->touching_sides && L.secs == light->touching_sector) continue;
			}
			else litLights.emplace_back();
			auto& L = litLights[k];
			for (int o : L.owners) LitRef(o, -1);
			L.light = light; L.x = light->X(); L.y = light->Y(); L.radius = light->radius; L.flags = flags;
			L.sides = light->touching_sides; L.secs = light->touching_sector;
			L.owners.clear();
			if (flags == 1)
			{
				for (FLightNode* n = light->touching_sides; n; n = n->nextTarget)
				{
					side_t* side = n->targLine;
					if (side != nullptr && !(side->Flags & WALLF_POLYOBJ)) L.owners.push_back(side->Index());
				}
				for (FLightNode* n = light->touching_sector; n; n = n->nextTarget)
				{
					auto section = (FSection*)n->targ;
					if (section != nullptr && section->sector != nullptr) L.owners.push_back(SectorOwner(section->sector->Index()));
				}
				std::sort(L.owners.begin(), L.owners.end());
				L.owners.erase(std::unique(L.owners.begin(), L.owners.end()), L.owners.end());
			}
			for (int o : L.owners) LitRef(o, 1);
		}
	}
	while (litLights.size() > k)	// lights gone (all of them when lights are off)
	{
		for (int o : litLights.back().owners) LitRef(o, -1);
		litLights.pop_back();
	}
	// polyobject walls take their lights from the section they are in
	bool poly = false;
	if (on)
	{
		for (auto& po : Level->Polyobjects)
		{
			for (FPolyNode* pn = po.subsectorlinks; pn != nullptr && !poly; pn = pn->snext)
			{
				if (pn->subsector == nullptr || pn->subsector->section == nullptr) continue;
				for (FLightNode* n = pn->subsector->section->lighthead; n; n = n->nextLight)
					if (n->lightsource != nullptr && n->lightsource->IsActive() && !n->lightsource->DontLightMap()) { poly = true; break; }
			}
			if (poly) break;
		}
	}
	if (poly != (LS.mark[B.polyOwner] != 0)) litChanged.push_back(B.polyOwner);
	if (litChanged.empty()) return;
	// owners that changed: the walk processes lit sides in full, the dynamic set leaves lit owners out
	bool any = false;
	for (int o : litChanged)
	{
		const bool lit = o == B.polyOwner ? poly : LS.count[o] > 0;
		if (lit == (LS.mark[o] != 0)) continue;	// changed back
		LS.mark[o] = lit;
		LS.nlit += lit ? 1 : -1;
		if (o < B.nsides) WalkSideChanged(&Level->sides[o]);
		if (B.ownerDyn[o]) D.changed = true;
		any = true;
	}
	if (any) LS.serial++;
}

static void UpdateLevel(HWDrawInfo* di)
{
	auto Level = di->Level;
	double t0 = emscripten_get_now();
	int tic = Level->maptime;
	bool newTic = tic != T.lastTic;
	T.lastTic = tic;

	// level-wide settings change every record
	GlobalSnap g;
	MakeSnap(Level, B.lm, g);
	if (memcmp(&g, &T.global, sizeof(g)))
	{
		T.global = g;
		for (int o = 0; o < B.nowners; o++) MarkOwner(o);
	}

	// recently changed: every frame
	for (size_t k = 0; k < T.hotSec.size();)
	{
		int i = T.hotSec[k];
		CheckSector(i, tic);
		if (tic - T.secHot[i] > HOT_TICS) { T.secHot[i] = INT_MIN; T.hotSec[k] = T.hotSec.back(); T.hotSec.pop_back(); }
		else k++;
	}
	for (size_t k = 0; k < T.hotSide.size();)
	{
		int i = T.hotSide[k];
		CheckSide(i, tic);
		if (tic - T.sideHot[i] > HOT_TICS) { T.sideHot[i] = INT_MIN; T.hotSide[k] = T.hotSide.back(); T.hotSide.pop_back(); }
		else k++;
	}
	if (newTic)
	{
		double tt = emscripten_get_now();
		for (int i : T.candSec) CheckSector(i, tic);
		for (int i : T.candSide) CheckSide(i, tic);
		int ns = (int)T.sec.size(), nd = (int)T.side.size();
		for (int k = 0; k < RR_SECTORS && ns > 0; k++) { CheckSector(T.rrSec, tic); T.rrSec = (T.rrSec + 1) % ns; }
		for (int k = 0; k < RR_SIDES && nd > 0; k++) { CheckSide(T.rrSide, tic); T.rrSide = (T.rrSide + 1) % nd; }
		pvs.tic += emscripten_get_now() - tt;
		pvs.checked += T.candSec.size() + T.candSide.size() + std::min(RR_SECTORS, ns) + std::min(RR_SIDES, nd);
	}
	for (unsigned i = 0; i < Level->Polyobjects.Size() && i < T.poly.size(); i++)
	{
		auto& po = Level->Polyobjects[i];
		PolySnap s{ po.CenterSpot.pos.X, po.CenterSpot.pos.Y, po.Angle.Degrees() };
		if (memcmp(&s, &T.poly[i], sizeof(s))) { T.poly[i] = s; MarkOwner(B.polyOwner); }
	}
	double t1 = emscripten_get_now();
	pvs.update += t1 - t0;

	if (!T.dirtyList.empty())
	{
		ProcessScope scope;
		screen->mVertexData->Map();
		HWWallDispatcher disp(Level, &scratchMesh, B.lm);
		// flat vertex heights first (GZDoom's own update of the flat vertex buffer)
		for (int o : T.dirtyList)
			if (o >= B.nsides && o < B.nsides + B.nsectors) CheckUpdate(screen->mVertexData, &Level->sectors[o - B.nsides]);
		for (int o : T.dirtyList)
		{
			RefreshOwner(o, disp);
			T.dirty[o] = 0;
			if (o < B.nsides) WalkSideChanged(&Level->sides[o]);	// closes the view or not, decals, textures
		}
		screen->mVertexData->Unmap();
		pvs.owners += T.dirtyList.size();
		T.dirtyList.clear();
	}
	if (!C.dirtyLeaves.empty() || C.sectorsChanged) CullRefresh();
	double t2 = emscripten_get_now();
	pvs.refresh += t2 - t1;
	UpdateLit(di);
	double t3 = emscripten_get_now();
	pvs.lit += t3 - t2;
	pvs.litOwners += LS.nlit;
	if (D.changed) AssembleDynamic();
	pvs.dyn += emscripten_get_now() - t3;
	UpdateAnims();

	// changed static ranges for pvdraw.js
	B.recRuns.clear(); B.vertRuns.clear();
	if (!B.recDirty.empty())
	{
		std::sort(B.recDirty.begin(), B.recDirty.end());
		for (size_t i = 0; i < B.recDirty.size();)
		{
			int first = B.recDirty[i], last = first;
			size_t j = i + 1;
			while (j < B.recDirty.size() && B.recDirty[j] <= last + 1) { last = std::max(last, B.recDirty[j]); j++; }
			B.recRuns.push_back(first); B.recRuns.push_back(last - first + 1);
			i = j;
		}
		B.recDirty.clear();
	}
	if (!B.vertDirty.empty())
	{
		std::sort(B.vertDirty.begin(), B.vertDirty.end());
		for (size_t i = 0; i < B.vertDirty.size();)
		{
			uint32_t first = B.vertDirty[i].first, end = first + B.vertDirty[i].second;
			size_t j = i + 1;
			while (j < B.vertDirty.size() && B.vertDirty[j].first <= end + 64) { end = std::max(end, B.vertDirty[j].first + B.vertDirty[j].second); j++; }
			B.vertRuns.push_back((int32_t)first); B.vertRuns.push_back((int32_t)(end - first));
			i = j;
		}
		B.vertDirty.clear();
	}
}

//==========================================================================
//
// Sprites (per frame, GZDoom's HWSprite::Process does all the work)
//
//==========================================================================

// HWSprite::DrawSprite, translucent pass
static void SpriteRecord(float* r, HWSprite& s, HWDrawInfo* di, int extralight, int32_t& blend, int texid, bool& translucent, float* dyn)
{
	PVCapture st;
	bool additivefog = false;
	int rel = s.fullbright ? 0 : extralight;
	FRenderStyle RenderStyle = s.RenderStyle;
	if (RenderStyle == LegacyRenderStyles[STYLE_Add] && s.trans > 1.f - FLT_EPSILON && gl_usecolorblending && !di->isFullbrightScene() && s.actor &&
		s.fullbright && s.texture && !s.texture->GetTranslucency())
	{
		RenderStyle = LegacyRenderStyles[STYLE_ColorAdd];
	}
	st.SetRenderStyle(RenderStyle);
	st.SetTextureMode(RenderStyle);

	float thr;
	if (s.hw_styleflags == STYLEHW_NoAlphaTest) thr = -0.001f;
	else if (!s.texture || !s.texture->GetTranslucency()) thr = gl_mask_sprite_threshold - 0.001f;
	else thr = 0.f;

	FColormap cm = s.Colormap;
	if (RenderStyle.BlendOp == STYLEOP_Shadow)
	{
		float fuzzalpha = 0.44f;
		thr = gl_mask_sprite_threshold - 0.001f;
		st.SetColor(0.2f, 0.2f, 0.2f, fuzzalpha, cm.Desaturation);
		additivefog = true;
	}
	else if (RenderStyle.BlendOp == STYLEOP_Add && RenderStyle.DestAlpha == STYLEALPHA_One)
	{
		additivefog = true;
	}
	dyn[0] = dyn[1] = dyn[2] = 0.f;
	if (RenderStyle.BlendOp != STYLEOP_Shadow)
	{
		// HWSprite::DrawSprite: the sprite light (uDynLightColor, reset after every sprite)
		if (di->Level->HasDynamicLights && !di->isFullbrightScene() && !s.fullbright && s.dynlightindex == -1)
			di->GetDynSpriteLight(gl_light_sprites ? s.actor : nullptr, gl_light_particles ? s.particle : nullptr, dyn);
		sector_t* cursec = s.actor ? s.actor->Sector : s.particle ? s.particle->subsector->sector : nullptr;
		if (cursec != nullptr)
		{
			const PalEntry finalcol = s.fullbright ? s.ThingColor : s.ThingColor.Modulate(cursec->SpecialColors[sector_t::sprites]);
			st.SetObjectColor(finalcol);
			st.SetAddColor(cursec->AdditiveColors[sector_t::sprites] | 0xff000000);
		}
		SetColor(st, di->Level, di->lightmode, s.lightlevel, rel, di->isFullbrightScene(), cm, s.trans);
	}
	int foglevel = s.foglevel;
	if (cm.FadeColor.isBlack()) foglevel = s.lightlevel;
	if (RenderStyle.Flags & STYLEF_FadeToBlack)
	{
		cm.FadeColor = 0;
		additivefog = true;
	}
	SetFog(st, di->Level, di->lightmode, foglevel, rel, di->isFullbrightScene(), &cm, additivefog);
	st.Write(r, texid, thr, 3);	// light level is final (RF_NOEXTRA)

	int src = RenderStyle.SrcAlpha % STYLEALPHA_MAX, dst = RenderStyle.DestAlpha % STYLEALPHA_MAX, op = RenderStyle.BlendOp & 15;
	blend = src | (dst << 4) | (op << 8);
	// plain alpha-tested sprites (normal style, opaque) can use the depth buffer
	translucent = !(op == STYLEOP_Add && src == STYLEALPHA_Src && dst == STYLEALPHA_InvSrc && s.trans >= 1.f - FLT_EPSILON && thr > 0.f) || RenderStyle.BlendOp == STYLEOP_Shadow;
}

struct TEntry { int item; float lo, hi; };

// HWDrawList::DrawSorted, as a list: the order and the clip split of each item
static void SortTraverse(HWDrawList& L, SortNode* head, float lo, float hi, float viewz, std::vector<TEntry>& out)
{
	float z = 0.f;
	int relation = 0;
	if (L.drawitems[head->itemindex].rendertype == DrawType_FLAT)
	{
		z = L.flats[L.drawitems[head->itemindex].index]->z;
		relation = z > viewz ? 1 : -1;
	}
	// left is further away
	if (head->left)
	{
		if (relation == -1) SortTraverse(L, head->left, lo, z, viewz, out);
		else if (relation == 1) SortTraverse(L, head->left, z, hi, viewz, out);
		else SortTraverse(L, head->left, lo, hi, viewz, out);
	}
	out.push_back({ head->itemindex, lo, hi });
	for (SortNode* e = head->equal; e; e = e->equal) out.push_back({ e->itemindex, lo, hi });
	// right is closer
	if (head->right)
	{
		if (relation == 1) SortTraverse(L, head->right, lo, z, viewz, out);
		else if (relation == -1) SortTraverse(L, head->right, z, hi, viewz, out);
		else SortTraverse(L, head->right, lo, hi, viewz, out);
	}
}

// GZDoom's translucent list holds every sprite of the view plus the
// translucent walls and flats GZDoom built during the walk. All of it is
// sorted by GZDoom's own code (splitting sprites and walls where it does) and
// drawn in that order without depth writes, as HWDrawInfo::RenderTranslucent
// does; sprites without a usable texture leave the list.
static void SortTranslucent(HWDrawInfo* di, std::vector<TEntry>& seq)
{
	auto& L = di->drawlists[GLDL_TRANSLUCENT];
	seq.clear();
	unsigned k = 0;
	for (unsigned i = 0; i < L.drawitems.Size(); i++)
	{
		HWDrawItem it = L.drawitems[i];
		if (it.rendertype == DrawType_SPRITE)
		{
			HWSprite* sp = L.sprites[it.index];
			if (!sp->modelframe && !(sp->texture && sp->texture->isValid())) continue;
		}
		L.drawitems[k++] = it;
	}
	L.drawitems.Clamp(k);
	if (k == 0) return;
	screen->mVertexData->Map();
	L.Sort(di);
	screen->mVertexData->Unmap();
	SortTraverse(L, L.sorted, -1000000.f, 1000000.f, (float)di->Viewpoint.Pos.Z, seq);
}

static void EmitSprites(HWDrawInfo* di, PVFrame& F, SpriteBuf& S, int recBase, const std::vector<TEntry>& seq)
{
	double t0 = emscripten_get_now();
	auto& vp = di->Viewpoint;
	auto& list = di->drawlists[GLDL_TRANSLUCENT];
	int extralight = getExtraLight();
	S.verts.clear(); S.recs.clear(); S.blend.clear(); S.segs.clear();

	// Sprite quads in GZDoom's sorted order (SortTranslucent), as runs between
	// the items GZDoom draws itself.
	struct Item { HWSprite* s; int32_t blend; float dyn[3]; int bright; };
	static std::vector<Item> items;
	static std::vector<float> recTmp;
	items.clear();
	recTmp.resize(size_t(list.sprites.Size()) * REC);
	for (auto& e : seq)
	{
		const HWDrawItem& it = list.drawitems[e.item];
		HWSprite* s = it.rendertype == DrawType_SPRITE ? list.sprites[it.index] : nullptr;
		if (s == nullptr || s->modelframe)
		{
			S.segs.push_back({ 1, e.item, 0, e.lo, e.hi });	// walls, flats, models: GZDoom draws them
			continue;
		}
		uint32_t spritetype = s->actor ? uint32_t(s->actor->renderflags & RF_SPRITETYPEMASK) : 0;
		int flags = (spritetype == RF_FACESPRITE && s->texture->expandSprites()) ? CTF_Expand : 0;
		int texid = TexId(s->texture, s->translation.index(), true, flags);
		uint32_t n = (uint32_t)items.size();
		if (recTmp.size() < size_t(n + 1) * REC) recTmp.resize(size_t(n + 1) * REC);	// split sprites
		int32_t blend = 0; bool trans = false;
		Item item{ s, 0, {}, -1 };
		// HWSprite::DrawSprite: in the translucent pass (where all of these are drawn)
		// brightmaps are off for every blend but Add
		if (s->RenderStyle.BlendOp == STYLEOP_Add) item.bright = BrightmapId(s->texture, flags);
		SpriteRecord(&recTmp[size_t(n) * REC], *s, di, extralight, blend, texid, trans, item.dyn);
		item.blend = blend;
		items.push_back(item);
		if (!S.segs.empty() && S.segs.back().kind == 0) S.segs.back().n++;
		else S.segs.push_back({ 0, (int)n, 1, e.lo, e.hi });
	}

	int nTrans = 0;
	S.verts.reserve(items.size() * 4);
	S.recs.reserve(items.size() * REC);
	for (size_t k = 0; k < items.size(); k++)
	{
		HWSprite& s = *items[k].s;
		FVector3 v[4];
		DVector3 vpos = vp.Pos;
		const bool polyoffset = s.CalculateVertices(di, v, &vpos);	// flat sprites: drawn with SetDepthBias(-1, -128)
		float rec = (float)(recBase + (int)k);
		S.verts.push_back({ v[0][0], v[0][1], v[0][2], s.ul, s.vt, rec });
		S.verts.push_back({ v[1][0], v[1][1], v[1][2], s.ur, s.vt, rec });
		S.verts.push_back({ v[2][0], v[2][1], v[2][2], s.ul, s.vb, rec });
		S.verts.push_back({ v[3][0], v[3][1], v[3][2], s.ur, s.vb, rec });
		const float* r = &recTmp[k * REC];
		S.recs.insert(S.recs.end(), r, r + REC);
		S.blend.push_back(items[k].blend | (polyoffset ? 4096 : 0));
		nTrans++;
	}
	// sprite light colors (floats 24..26) and brightmaps (float 27: texture id + 1):
	// an extension record each, after the sprite records
	int nExt = 0;
	for (size_t k = 0; k < items.size(); k++)
	{
		const float* d = items[k].dyn;
		const bool lit = d[0] != 0.f || d[1] != 0.f || d[2] != 0.f;
		if (!lit && items[k].bright < 0) continue;
		S.recs[k * REC + 27] = (float)(recBase + (int)items.size() + nExt);
		size_t at = S.recs.size();
		S.recs.resize(at + REC, 0.f);
		S.recs[at + 24] = d[0]; S.recs[at + 25] = d[1]; S.recs[at + 26] = d[2];
		S.recs[at + 27] = (float)(items[k].bright + 1);
		nExt++;
		if (lit) pvs.litSprites++;
		if (items[k].bright >= 0) pvs.brightSprites++;
	}
	pvs.sprites += (double)items.size();
	pvs.emit += emscripten_get_now() - t0;
	F.sprVerts = (int)(uintptr_t)S.verts.data();
	F.nSprOpaque = 0;
	F.nSprTrans = nTrans;
	F.sprRecs = (int)(uintptr_t)S.recs.data();
	F.sprRecBase = recBase;
	F.nSprRecs = (int)(S.recs.size() / REC);
	F.sprBlend = (int)(uintptr_t)S.blend.data();
}

//==========================================================================
//
// Things GZDoom draws itself: sky dome, models, decals, portals
//
//==========================================================================

// The planes GZDoom's render hacks made (HWDrawInfo::DispatchRenderHacks)
// sit in its flat lists with the sector planes it processed; only they are
// drawn here, right after the level geometry, as RenderScene draws its flats.
static void DrawRenderHacks(HWDrawInfo* di, FRenderState& state)
{
	for (int l : { GLDL_PLAINFLATS, GLDL_MASKEDFLATS })
	{
		auto& L = di->drawlists[l];
		for (unsigned i = 0; i < L.flats.Size(); i++)
		{
			HWFlat* f = L.flats[i];
			if (!f->hacktype) continue;
			state.SetRenderStyle(STYLE_Source);
			state.AlphaFunc(Alpha_GEqual, l == GLDL_MASKEDFLATS ? (float)gl_mask_threshold : 0.f);
			f->DrawFlat(di, state, false);
			pvs.hackFlats++;
		}
	}
}

// Lit walls and flats (see LitSet), as HWDrawInfo::RenderScene draws its
// opaque lists: solid, then masked, then masked with polygon offset.
static void DrawLit(HWDrawInfo* di, FRenderState& state)
{
	if (LS.nlit == 0) return;
	HWWallDispatcher dis(di);
	state.SetRenderStyle(STYLE_Source);
	state.SetDepthFunc(DF_Less);
	state.ClearDepthBias();
	for (int l : { GLDL_PLAINWALLS, GLDL_PLAINFLATS, GLDL_MASKEDWALLS, GLDL_MASKEDFLATS, GLDL_MASKEDWALLSOFS })
	{
		auto& L = di->drawlists[l];
		if (L.drawitems.Size() == 0) continue;
		state.AlphaFunc(Alpha_GEqual, (l == GLDL_PLAINWALLS || l == GLDL_PLAINFLATS) ? 0.f : (float)gl_mask_threshold);
		if (l == GLDL_MASKEDWALLSOFS) state.SetDepthBias(-1, -128);
		for (auto& item : L.drawitems)
		{
			if (item.rendertype == DrawType_WALL)
			{
				HWWall* w = L.walls[item.index];
				side_t* side = w->seg ? w->seg->sidedef : nullptr;
				if (side == nullptr || !IsLit((side->Flags & WALLF_POLYOBJ) ? B.polyOwner : side->Index())) continue;
				w->DrawWall(&dis, state, false);
				pvs.litDraws++;
			}
			else if (item.rendertype == DrawType_FLAT)
			{
				HWFlat* f = L.flats[item.index];
				if (f->hacktype || f->sector == nullptr || !IsLit(SectorOwner(f->sector->Index()))) continue;	// hacks: DrawRenderHacks
				f->DrawFlat(di, state, false);
				pvs.litDraws++;
			}
		}
		if (l == GLDL_MASKEDWALLSOFS) state.ClearDepthBias();
	}
}

// The sky dome is GZDoom's own (HWSkyPortal::DrawContents: dome mapping, caps,
// double skies, skyboxes, sky fog), drawn behind everything without depth.
// pvdraw.js then draws the sky walls depth-only, so whatever is behind them
// stays hidden the way GZDoom's sky portals hide it.
struct PVSkyPortal : public HWSkyPortal
{
	using HWSkyPortal::HWSkyPortal;
	void DrawNow(HWDrawInfo* di, FRenderState& state) { DrawContents(di, state); }
};

static void DrawSky(HWDrawInfo* di, FRenderState& state)
{
	auto& vp = di->Viewpoint;
	sector_t* sec = vp.sector;
	if (sec == nullptr) return;
	HWSkyInfo skyinfo;
	skyinfo.init(di, sec, sector_t::ceiling, sec->skytransfer, sec->Colormap.FadeColor);
	if (skyinfo.texture[0] == nullptr && skyinfo.texture[1] == nullptr) return;
	PVSkyPortal portal(screen->mSkyData, &portalState, &skyinfo);
	state.SetDepthMask(false);
	state.EnableDepthTest(false);
	portal.DrawNow(di, state);
	state.EnableDepthTest(true);
	state.SetDepthMask(true);
	state.SetVertexBuffer(screen->mVertexData);
	di->SetupView(state, vp.Pos.X, vp.Pos.Y, vp.Pos.Z, !!(portalState.MirrorFlag & 1), !!(portalState.PlaneMirrorFlag & 1));	// back to the scene view
}

// pvdraw.js restored GL bindings and enables; GZDoom's render state must send its own again
static void GZDoomState(FRenderState& state)
{
	static_cast<OpenGLESRenderer::FGLRenderState*>(&state)->PVForgetBlend();
	state.SetDepthMask(true);
	state.SetDepthFunc(DF_Less);
	state.EnableFog(true);
	state.ClearDepthBias();
	state.EnableTexture(gl_texture);
	state.EnableBrightmap(true);
}

// Largest distance from an actor's origin a frame of this sprite can reach
// (any frame, rotation or roll), in texture units; voxels: unknown (-1).
static std::vector<float> spriteReach;

static float TextureReach(FTextureID id)
{
	auto tex = TexMan.GetGameTexture(id);
	if (!tex || !tex->isValid()) return 0.f;
	float w = tex->GetDisplayWidth(), h = tex->GetDisplayHeight();
	float lo = tex->GetDisplayLeftOffset(), to = tex->GetDisplayTopOffset();
	float x = std::max(fabsf(lo), fabsf(w - lo)), y = std::max(fabsf(to), fabsf(h - to));
	return sqrtf(x * x + y * y);
}

static float SpriteReach(int spritenum)
{
	if (spritenum < 0 || spritenum >= (int)sprites.Size()) return 0.f;
	if (spriteReach.size() != sprites.Size()) spriteReach.assign(sprites.Size(), -2.f);
	float& r = spriteReach[spritenum];
	if (r > -2.f) return r;
	r = 0.f;
	auto& sd = sprites[spritenum];
	for (int f = 0; f < sd.numframes && r >= 0.f; f++)
	{
		auto& fr = SpriteFrames[sd.spriteframes + f];
		if (fr.Voxel != nullptr) { r = -1.f; break; }
		for (int k = 0; k < 16; k++) r = std::max(r, TextureReach(fr.Texture[k]));
	}
	return r;
}

// GZDoom's walk processes every thing touching a reached sector, also those
// behind the camera. A thing no part of whose sprite can be inside the view's
// horizontal range (FrustumAngle either side of the yaw) would only give a
// sprite the GPU clips away, so it is skipped (PV_BspThing, called by
// HWDrawInfo::RenderThings, patched). The test: the thing's position, widened
// by everything that can move its sprite away from it, against the two edges
// of the view range.
struct ThingCone
{
	bool all = true, wide = false;
	double px = 0, py = 0, tf = 0, e1x = 0, e1y = 0, e2x = 0, e2y = 0;
};
static ThingCone TC;

static void SetupThingCone(HWDrawInfo* di)
{
	auto& vp = di->Viewpoint;
	angle_t a1 = vp.FrustAngle;
	TC.all = a1 >= ANGLE_180;
	TC.px = vp.Pos.X; TC.py = vp.Pos.Y; TC.tf = vp.TicFrac;
	if (TC.all) return;
	double yaw = vp.Angles.Yaw.Radians(), a = DAngle::fromBam(a1).Radians();
	TC.e1x = cos(yaw + a); TC.e1y = sin(yaw + a);	// left edge
	TC.e2x = cos(yaw - a); TC.e2y = sin(yaw - a);	// right edge
	TC.wide = a1 >= ANGLE_90;
}

// walk section
static bool CullingFrame();
static bool CullThing(AActor* thing, const DVector3& pos, double r, float reach);

bool PV_BspThing(HWDrawInfo* di, AActor* thing)
{
	if (thing->hasmodel) return true;
	if (TC.all && !CullingFrame()) return true;
	float reach = thing->picnum.isValid() ? TextureReach(thing->picnum) : SpriteReach(thing->sprite);
	if (reach < 0.f) return true;
	double r = std::max(thing->radius, thing->renderradius) + reach * std::max(fabs(thing->Scale.X), fabs(thing->Scale.Y))
		+ fabs(thing->SpriteOffset.X) + fabs(thing->SpriteOffset.Y)
		+ fabs(thing->WorldOffset.X) + fabs(thing->WorldOffset.Y) + fabs(thing->WorldOffset.Z) + 32.0;
	DVector3 pos = thing->InterpolatedPosition(TC.tf);
	if (!TC.all)
	{
		double dx = pos.X - TC.px, dy = pos.Y - TC.py;
		double d1 = TC.e2x * dy - TC.e2y * dx;	// >= 0: counterclockwise from the right edge
		double d2 = dx * TC.e1y - dy * TC.e1x;	// >= 0: clockwise from the left edge
		// range of 180 degrees or more: union of the half planes
		if (TC.wide ? !(d1 >= -r || d2 >= -r) : !(d1 >= -r && d2 >= -r)) return false;
	}
	return !CullThing(thing, pos, r, reach);
}

// Called by HWDrawInfo::AddLine (patched) and WalkLine for each line that
// passed the clipper: true = process this wall with the camera, as GZDoom
// would. Needed for portals and mirrors (they open the portal views) and for
// walls with decals (GZDoom makes its decal draws from them).
bool PV_BspLine(HWDrawInfo* di, seg_t* seg)
{
	side_t* side = seg->sidedef;
	const int owner = side == nullptr ? -1 : (side->Flags & WALLF_POLYOBJ) ? B.polyOwner : side->Index();
	if (pvBenchQuiet)
	{
		if (owner >= 0 && B.skyOwner[owner]) quietSky = true;
		return false;
	}
	if (owner >= 0 && B.skyOwner[owner]) frameSky = true;
	if (visCollect && side && !(side->Flags & WALLF_POLYOBJ)) MarkVisible(owner);
	line_t* line = seg->linedef;
	if (line->special == Line_Mirror || line->isVisualPortal()) return true;
	if (side == nullptr) return false;
	// translucent walls: GZDoom's own, sorted with the translucent sprites;
	// missing textures: GZDoom's render hacks; lit walls: GZDoom's (DrawLit)
	return side->AttachedDecals != nullptr || B.transOwner[owner] || IsLit(owner) || MissingTexture(seg);
}

// The same for a side in a part of the main view that is hidden (occlusion
// culling): nothing of it is drawn. GZDoom still processes a missing texture
// (the render hacks may fill the gap with planes over visible subsectors) and
// translucent walls and fog boundaries: it sorts the translucent sprites
// against them, splitting sprites they cross, so they change the order the
// visible sprites are drawn in. Hidden, they draw nothing.
static bool PV_BspLineHidden(seg_t* seg)
{
	side_t* side = seg->sidedef;
	if (side == nullptr) return false;
	const int owner = (side->Flags & WALLF_POLYOBJ) ? B.polyOwner : side->Index();
	if (B.skyOwner[owner]) frameSky = true;
	return MissingTexture(seg) || B.transOwner[owner];
}

// ---------------------------------------------------------------------------
// Visibility walk
//
// GZDoom's BSP walk (HWDrawInfo::RenderBSP) is still needed every frame, for
// what it decides besides building walls and flats: which sectors are reached
// (their things and particles become sprites), which lines and subsectors are
// marked for the automap (ML_MAPPED, SSECMF_DRAWN, SECMF_DRAWN), the view area
// for Transfer_Heights sectors, and which portal, mirror and decal walls are
// processed with the camera.
//
// For the main view the walk below is an exact replica of RenderBSP,
// RenderBSPNode, DoSubsector, AddLines, AddPolyobjs and AddLine for a camera
// that is not out of bounds or orthographic (other views use GZDoom's walk with
// the hw_bsp.cpp hooks, see pv_bsp_skip). Same traversal, same clipper calls in
// the same order, same outputs; minus the work that only fed wall and flat
// building. What makes it cheaper: a seg that cannot change any of the outputs
// is not looked at. An open two-sided seg never adds to the clipper, so once its
// line is on the automap it has nothing left to do. Per subsector, the segs that
// still matter are kept in a list, rebuilt when something they depend on changed
// (line mapped, subsector drawn, sector heights or side textures changed,
// decals attached). Whether a two-sided seg closes the view (hw_CheckClip) is
// cached per seg and recomputed when its sectors or side change.
// pv_walkcheck 1 runs GZDoom's own walk after this one every frame and reports
// any difference.
// ---------------------------------------------------------------------------

void ClearDitherTargets();	// hw_bsp.cpp
EXTERN_CVAR(Bool, r_radarclipper)
CVAR(Bool, pv_walkcheck, false, 0)
CVAR(Bool, pv_gzwalk, false, 0)		// 1 = always use GZDoom's own walk (comparison)

enum : uint8_t { WK_MINI, WK_POLYSIDE, WK_ONE, WK_DIFF, WK_SAME };
// WA_NONE: kept only for WA_SKY, a side with sky walls: the walk checks it
// the way HWDrawInfo::AddLine does before processing it (frameSky)
enum : uint32_t { WA_MINI = 0u << 28, WA_ADD = 1u << 28, WA_ADDMARK = 2u << 28, WA_MARK = 3u << 28, WA_FULL = 4u << 28, WA_NONE = 5u << 28, WA_SKY = 8u << 28 };
static constexpr uint32_t WA_MASK = 0x70000000u, WS_MASK = 0x0fffffffu;

struct WalkData
{
	FLevelLocals* level = nullptr;
	std::vector<uint8_t> kind;		// per seg: WK_*
	std::vector<uint8_t> closed;	// per seg (WK_DIFF): hw_CheckClip result
	std::vector<uint8_t> full;		// per seg: replicate AddLine in full (portals, mirrors, decals, Transfer_Heights)
	std::vector<uint8_t> nomark;	// per seg (WK_SAME): never mapped (no mid texture)
	std::vector<uint32_t> list;		// per subsector, from its first seg: segs that still matter (index | action)
	std::vector<uint16_t> count;	// per subsector: list length
	std::vector<uint8_t> dirty;		// per subsector: rebuild the list before use
	std::vector<double> segXY;		// per seg: v1 and v2 (x, y, x, y), for tests that need no seg_t
	std::vector<int> segSide;		// per seg: its side's index, -1 for none or a polyobject's
};
static WalkData W;

static inline int SegIndex(const seg_t* seg) { return int(seg - &W.level->segs[0]); }
static const int* SegSides(const subsector_t* sub) { return &W.segSide[SegIndex(sub->firstline)]; }

// ---------------------------------------------------------------------------
// Walking hidden parts lightly
//
// A node the culling hides is still walked by GZDoom's rules, for what the
// walk decides besides drawing. Once its lines and sectors are on the automap,
// little of that is left: the clipper ranges of its closed walls, the automap
// marks still to make, the sky check, particles, the sides processed even when
// hidden (missing textures, translucent walls), and the things of the sectors
// it reaches. SkipHidden walks such a node lightly: the same traversal (same
// order, same clipper calls), but only into the subsectors that still have one
// of those (counted per node), and without reaching their sectors. That is
// allowed when every thing touching a sector of the node that the walk has not
// reached yet is hidden (ThingsHidden: one box per sector around its things,
// over their positions between two tics): GZDoom would only make sprites of
// them that cannot be seen. Where the walk reaches those sectors later, their
// things are processed there, as before.
// Walked in full instead: subsectors that are never hidden (C.leaf inf), with
// polyobjects or translucent flats (HiddenSubsector), or whose list of segs is
// out of date.
// ---------------------------------------------------------------------------

CVAR(Bool, pv_cullskip, true, 0)
CVAR(Bool, pv_backcheck, false, 0)	// WalkList: check each seg found seen from behind against its clip angles

struct ThingCell
{
	float x1, y1, x2, y2, zbot, ztop;
	int first, count;
	int frame, ver;
	uint8_t hidden;
};

struct SecThings
{
	int stamp = INT_MIN, frame = -1, ver = -1;	// box: gametic; result: walk and horizon
	uint8_t never = 0, empty = 1, hidden = 0;
	float x1 = 0, y1 = 0, x2 = 0, y2 = 0, zbot = 0, ztop = 0;
	// a sector with many things: by position, in cells with their own boxes
	std::vector<ThingCell> cells;
	std::vector<std::pair<int, AActor*>> ents;	// (place in the sector's list, thing): never culled ones first, then by cell
	int nalways = 0;
};

struct SkipData
{
	FLevelLocals* level = nullptr;
	std::vector<int> nodeParent, leafParent;		// parent node (-1: none)
	std::vector<int> lo, hi;						// per node: its subsectors' positions in a depth first order
	std::vector<int> dfs;							// per subsector: that position
	std::vector<int> secFirst, secCount, secList;	// per node: the sectors of its subsectors
	std::vector<int> special, interest, sky;		// per node: subsectors walked in full / with something to do / with sky sides
	std::vector<uint8_t> leafBits;				// per subsector: 1 special, 2 something to do, 4 sky sides
	std::vector<SecThings> things;				// per sector
	std::vector<int> skipStamp;					// per sector: validcount of the walk that did not reach it (pv_walkcheck)
	std::vector<int> part;						// this frame: positions of subsectors with particles, sorted
	int npos = 0, frame = 0, horizon = 0;		// horizon: bumped when the culling heights went up
	bool on = false;
};
static SkipData SK;

static uint8_t SkipLeafBits(int subi)
{
	if (W.dirty[subi]) return 1 | 2 | 4;
	subsector_t* sub = &W.level->subsectors[subi];
	uint8_t bits = 0;
	if (sub->polys != nullptr || C.level != W.level || C.leaf.size() != W.count.size() || C.leaf[subi].inf) bits |= 1;
	else if (sub->render_sector != nullptr && B.transOwner[SectorOwner(sub->render_sector->Index())]) bits |= 1;
	if (sub->sector != nullptr && !(sub->sector->MoreFlags & SECMF_DRAWN)) bits |= 2;
	const uint32_t* e = &W.list[SegIndex(sub->firstline)];
	for (int n = W.count[subi]; n--; e++)
	{
		if ((*e & WA_MASK) != WA_NONE) bits |= 2;	// clipper ranges, automap marks, sides processed in full
		if (*e & WA_SKY) bits |= 4;
	}
	return bits;
}

static void SkipLeafUpdate(int subi)
{
	if (SK.level != W.level || SK.leafBits.empty()) return;
	const uint8_t nb = SkipLeafBits(subi), ob = SK.leafBits[subi];
	if (nb == ob) return;
	SK.leafBits[subi] = nb;
	const int ds = (nb & 1) - (ob & 1), di = ((nb >> 1) & 1) - ((ob >> 1) & 1), dk = ((nb >> 2) & 1) - ((ob >> 2) & 1);
	for (int n = SK.leafParent[subi]; n >= 0; n = SK.nodeParent[n]) { SK.special[n] += ds; SK.interest[n] += di; SK.sky[n] += dk; }
}

static void SkipRecountAll()
{
	if (SK.level != W.level || SK.leafBits.empty()) return;
	std::fill(SK.special.begin(), SK.special.end(), 0);
	std::fill(SK.interest.begin(), SK.interest.end(), 0);
	std::fill(SK.sky.begin(), SK.sky.end(), 0);
	for (int i = 0; i < (int)SK.leafBits.size(); i++)
	{
		const uint8_t b = SK.leafBits[i] = SkipLeafBits(i);
		for (int n = SK.leafParent[i]; n >= 0; n = SK.nodeParent[n]) { SK.special[n] += b & 1; SK.interest[n] += (b >> 1) & 1; SK.sky[n] += (b >> 2) & 1; }
	}
}

// a sector the walk put on the automap: its subsectors may have nothing left to do
static void SkipSectorDrawn(sector_t* sec)
{
	for (int k = 0; k < sec->subsectorcount; k++) SkipLeafUpdate(sec->subsectors[k]->Index());
}

static std::vector<int> SkipBuildNode(void* node, int parent)
{
	if ((size_t)node & 1)
	{
		subsector_t* sub = (subsector_t*)((uint8_t*)node - 1);
		SK.leafParent[sub->Index()] = parent;
		SK.dfs[sub->Index()] = SK.npos++;
		std::vector<int> v;
		if (sub->sector) v.push_back(sub->sector->Index());
		return v;
	}
	node_t* bsp = (node_t*)node;
	const int ni = bsp->Index();
	SK.nodeParent[ni] = parent;
	SK.lo[ni] = SK.npos;
	std::vector<int> a = SkipBuildNode(bsp->children[0], ni), b = SkipBuildNode(bsp->children[1], ni);
	SK.hi[ni] = SK.npos;
	std::vector<int> m;
	m.reserve(a.size() + b.size());
	std::set_union(a.begin(), a.end(), b.begin(), b.end(), std::back_inserter(m));
	SK.secFirst[ni] = (int)SK.secList.size();
	SK.secCount[ni] = (int)m.size();
	SK.secList.insert(SK.secList.end(), m.begin(), m.end());
	return m;
}

static void BuildSkip(FLevelLocals* Level)
{
	SK = SkipData();
	const unsigned nn = Level->nodes.Size(), ns = Level->subsectors.Size();
	if (nn == 0) return;
	SK.level = Level;
	SK.nodeParent.assign(nn, -1); SK.leafParent.assign(ns, -1);
	SK.lo.assign(nn, 0); SK.hi.assign(nn, 0); SK.dfs.assign(ns, 0);
	SK.secFirst.assign(nn, 0); SK.secCount.assign(nn, 0);
	SK.special.assign(nn, 0); SK.interest.assign(nn, 0); SK.sky.assign(nn, 0);
	SK.leafBits.assign(ns, 0);
	SK.things.assign(Level->sectors.Size(), SecThings());
	SK.skipStamp.assign(Level->sectors.Size(), INT_MIN);
	SkipBuildNode(Level->HeadNode(), -1);
	SkipRecountAll();
}

static void ClassifySeg(int si)
{
	seg_t* seg = &W.level->segs[si];
	sector_t* sector = seg->Subsector ? seg->Subsector->sector : nullptr;
	uint8_t k, full = 0, closed = 0, nomark = 0;
	if (seg->linedef == nullptr || seg->sidedef == nullptr) k = WK_MINI;
	else if (seg->sidedef->Flags & WALLF_POLYOBJ) k = WK_POLYSIDE;
	else
	{
		line_t* line = seg->linedef;
		if (line->special == Line_Mirror || line->isVisualPortal() || seg->sidedef->AttachedDecals != nullptr || B.transOwner[seg->sidedef->Index()] || IsLit(seg->sidedef->Index())) full = 1;
		if (seg->backsector == nullptr) k = WK_ONE;
		else if (sector != nullptr && sector->sectornum == seg->backsector->sectornum)
		{
			k = WK_SAME;
			if (!line->isVisualPortal())
			{
				auto tex = TexMan.GetGameTexture(seg->sidedef->GetTexture(side_t::mid), true);
				if (!tex || !tex->isValid()) nomark = 1;
			}
		}
		else
		{
			k = WK_DIFF;
			// Transfer_Heights: the walk's view area and fake planes decide, every frame
			if (sector == nullptr || sector->GetHeightSec() || seg->backsector->GetHeightSec() || MissingTexture(seg)) full = 1;
			else
			{
				static sector_t tmp;
				closed = hw_CheckClip(seg->sidedef, sector, hw_FakeFlat(seg->backsector, area_default, true, &tmp));
			}
		}
	}
	W.kind[si] = k; W.full[si] = full; W.closed[si] = closed; W.nomark[si] = nomark;
}

static void BuildWalk(FLevelLocals* Level)
{
	W = WalkData();
	W.level = Level;
	unsigned ns = Level->segs.Size(), nsub = Level->subsectors.Size();
	W.kind.resize(ns); W.closed.resize(ns); W.full.resize(ns); W.nomark.resize(ns);
	W.list.resize(ns);
	W.count.assign(nsub, 0);
	W.dirty.assign(nsub, 1);
	W.segXY.resize(4 * (size_t)ns);
	W.segSide.resize(ns);
	for (unsigned i = 0; i < ns; i++)
	{
		const seg_t& sg = Level->segs[i];
		W.segXY[4 * i] = sg.v1->fX(); W.segXY[4 * i + 1] = sg.v1->fY();
		W.segXY[4 * i + 2] = sg.v2->fX(); W.segXY[4 * i + 3] = sg.v2->fY();
		W.segSide[i] = (sg.sidedef == nullptr || (sg.sidedef->Flags & WALLF_POLYOBJ)) ? -1 : sg.sidedef->Index();
	}
	for (unsigned i = 0; i < ns; i++) ClassifySeg(i);
	BuildSkip(Level);
}

// a side's textures, its sectors' planes or its decals changed
static void WalkSideChanged(side_t* side)
{
	if (W.level == nullptr) return;
	for (int k = 0; k < side->numsegs; k++)
	{
		seg_t* seg = side->segs[k];
		int si = SegIndex(seg);
		if (si < 0 || si >= (int)W.kind.size()) continue;
		ClassifySeg(si);
		if (seg->Subsector)
		{
			W.dirty[seg->Subsector->Index()] = 1;
			SkipLeafUpdate(seg->Subsector->Index());
		}
	}
}

// DBaseDecal::StickToWall (hooked): the side's first decal
void PV_DecalAttached(side_t* side)
{
	if (W.level == nullptr || side == nullptr || W.level->sides.Size() == 0) return;
	if (side < &W.level->sides[0] || side >= &W.level->sides[0] + W.level->sides.Size()) return;
	WalkSideChanged(side);
}

static void RebuildList(subsector_t* sub, int subi)
{
	int first = SegIndex(sub->firstline), n = 0;
	uint32_t* out = &W.list[first];
	bool drawn = (sub->flags & SSECMF_DRAWN) != 0;
	for (int i = 0; i < (int)sub->numlines; i++)
	{
		int si = first + i;
		seg_t* seg = &W.level->segs[si];
		const uint32_t sky = (W.kind[si] >= WK_ONE && B.skyOwner[seg->sidedef->Index()]) ? WA_SKY : 0;
		switch (W.kind[si])
		{
		case WK_MINI:
			if (!drawn) out[n++] = si | WA_MINI;
			break;
		case WK_POLYSIDE:
			break;
		case WK_ONE:
			if (W.full[si] || (seg->sidedef->Flags & WALLF_DITHERTRANS_MID)) out[n++] = si | WA_FULL;
			else out[n++] = si | ((seg->linedef->flags & ML_MAPPED) ? WA_ADD : WA_ADDMARK) | sky;
			break;
		case WK_DIFF:
			if (W.full[si] || (seg->sidedef->Flags & WALLF_DITHERTRANS_MID)) out[n++] = si | WA_FULL;
			else if (W.closed[si]) out[n++] = si | ((seg->linedef->flags & ML_MAPPED) ? WA_ADD : WA_ADDMARK) | sky;
			else if (!(seg->linedef->flags & ML_MAPPED)) out[n++] = si | WA_MARK | sky;
			else if (sky) out[n++] = si | WA_NONE | sky;
			break;
		case WK_SAME:
			if (W.full[si]) out[n++] = si | WA_FULL;
			else if (W.nomark[si]) break;	// AddLine stops before processing it
			else if (!(seg->linedef->flags & ML_MAPPED)) out[n++] = si | WA_MARK | sky;
			else if (sky) out[n++] = si | WA_NONE | sky;
			break;
		}
	}
	W.count[subi] = (uint16_t)n;
	W.dirty[subi] = 0;
	SkipLeafUpdate(subi);
}

// ---------------------------------------------------------------------------
// Occlusion culling (main view)
//
// The view directions around the camera are cut into columns (by GZDoom's
// pseudo angle, like its clipper). For each column the walk keeps a height,
// as the tangent of the angle above the horizontal: every ray of the column
// below it is already stopped by something this frame draws opaque, nearer
// than whatever the walk reaches later. It goes up when the walk has finished
// a subsector, by that subsector's opaque walls (front to back: BSP order
// puts a subsector's walls in front of everything in later subsectors).
//
// A wall stops the rays that hit it; rays below its bottom edge are stopped
// too when that edge is the floor in front of it: such a ray is below a floor
// there, so it went through a floor or a lower wall on its way, which the
// frame draws opaque... unless there is a hole: a floor not drawn opaque (sky,
// translucent, missing), a step up with no lower texture, a one-sided wall
// with no texture. Once the walk passed a hole, the columns it covers only
// grow by walls that continue what is already covered.
//
// A subsector whose walls, visible floors and ceilings are all below the
// height of every column they cover is hidden, and so is one outside the view
// frustum (pitch included: looking down leaves out nearly everything): the
// walk still goes through it exactly as GZDoom's does (clipper, automap,
// sectors reached, things, particles, missing textures, sky), but draws
// nothing of it. A node is tested as a whole first. A sprite is not processed
// when it is outside the frustum or below the columns it covers and behind
// the walls that raised them (CullThing).
//
// Never hidden: subsectors with polyobjects, and the areas of GZDoom's render
// hacks for open sectors (what they draw depends on which subsectors were
// processed). The planes of 3D floors count among a subsector's heights, and
// make it a hole (they need not be opaque); fog boundaries count with the full
// height of their walls. Sky walls reach the sky, so they are only hidden
// behind something as high. Missiles and models are never culled.
// Not used with portals, skyboxes or Transfer_Heights in the level.
// ---------------------------------------------------------------------------

static constexpr int CSHIFT = 21, NCOL = 1 << (32 - CSHIFT), CMASK = NCOL - 1;
static constexpr int BSH = 5, BLK = 1 << BSH, NBLK = NCOL >> BSH;

struct CullFrame
{
	bool on = false;
	double ex = 0, ey = 0;
	float ez = 0;
	float pl[4][4];						// view frustum sides: a x + b y + c z + d >= 0 inside (unit normals)
	float hi[NCOL], far[NCOL];			// per column: height, farthest wall that raised it
	uint8_t hole[NCOL];
	// a column partly covered from either edge: [start, loX] and [upX, end]
	uint32_t loX[NCOL], upX[NCOL];
	float loHi[NCOL], loFar[NCOL], upHi[NCOL], upFar[NCOL];
	uint8_t part[NCOL];					// 1: lower part, 2: upper part
	float bHi[NBLK], bFar[NBLK];		// per block of columns: lowest height, farthest wall
	float dirX[NCOL], dirY[NCOL];		// direction of each column's first edge
	int who[NCOL];						// side that last raised it (pv_thingdebug)
	bool dirs = false;
};
static CullFrame CF;
static int cullWho = -1;
static bool cullLastOn = false;		// the last walk culled (pv_raytrace)

// pv_thingdebug x y [radius]: in the next frame, what CullThing decides for the things there
static struct { bool pending = false, active = false; double x = 0, y = 0, r = 64; } TD;
// pv_cullmax n: hide at most n nodes, subsectors and sprites a frame and report the next one (debugging)
CVAR(Int, pv_cullmax, -1, 0)
static int cullCount = 0;

static bool CullingFrame() { return CF.on; }

static inline angle_t CullAngle(double x, double y)
{
	// Clipper::PointToPseudoAngle
	double vx = x - CF.ex, vy = y - CF.ey;
	if (vx == 0 && vy == 0) return 0;
	double r = vy / (fabs(vx) + fabs(vy));
	if (vx < 0) r = 2. - r;
	return xs_Fix<30>::ToFix(r);
}

static void CullBegin(HWDrawInfo* di)
{
	CF.on = false;
	TD.active = TD.pending; TD.pending = false;
	cullCount = 0;
	if (!C.enabled || !pv_cull || r_radarclipper || C.level != di->Level || C.leaf.empty()) return;
	auto& vp = di->Viewpoint;
	CF.ex = vp.Pos.X; CF.ey = vp.Pos.Y; CF.ez = (float)vp.Pos.Z;	// (pv_raytrace uses it also when there is no culling)
	// The model needs the eye in the open space of a sector: from below a floor,
	// above a ceiling or in the void outside the map (noclip, a camera in a
	// wall), the view reaches into the level from below its floors and through
	// the backs of one-sided walls. GZDoom draws all that, so no culling then.
	if (vp.sector == nullptr || vp.Pos.Z <= vp.sector->floorplane.ZatPoint(vp.Pos.XY()) || vp.Pos.Z >= vp.sector->ceilingplane.ZatPoint(vp.Pos.XY())) return;
	{
		// inside its subsector (a convex polygon: GZDoom's GL nodes close it with minisegs)
		subsector_t* sub = di->Level->PointInRenderSubsector(vp.Pos.XY());
		if (sub == nullptr || sub->numlines < 3) return;
		for (uint32_t i = 0; i < sub->numlines; i++)
		{
			const seg_t& sg = sub->firstline[i];
			const double dx = sg.v2->fX() - sg.v1->fX(), dy = sg.v2->fY() - sg.v1->fY();
			const double cross = dx * (vp.Pos.Y - sg.v1->fY()) - dy * (vp.Pos.X - sg.v1->fX());
			if (cross > 0.01 * sqrt(dx * dx + dy * dy)) return;	// more than 0.01 behind a seg: outside
		}
	}
	if (!CF.dirs)
	{
		for (int k = 0; k < NCOL; k++)
		{
			double r = (double)((uint32_t)k << CSHIFT) / 1073741824.0;	// 0..4
			if (r >= 3) r -= 4;
			double x, y;
			if (r <= 1) { y = r; x = 1 - fabs(r); }
			else { y = 2 - r; x = -(1 - fabs(y)); }
			double l = sqrt(x * x + y * y);
			CF.dirX[k] = float(x / l); CF.dirY[k] = float(y / l);
		}
		CF.dirs = true;
	}
	// frustum sides from the view and projection matrices (GL space is x, height, y)
	const float* P = di->VPUniforms.mProjectionMatrix.get();
	const float* V = di->VPUniforms.mViewMatrix.get();
	float M[16];
	for (int c = 0; c < 4; c++)
		for (int r = 0; r < 4; r++)
		{
			float s = 0;
			for (int k = 0; k < 4; k++) s += P[k * 4 + r] * V[c * 4 + k];
			M[c * 4 + r] = s;
		}
	for (int p = 0; p < 4; p++)
	{
		const int row = p < 2 ? 0 : 1;
		const float sgn = (p & 1) ? -1.f : 1.f;
		float g[4];
		for (int c = 0; c < 4; c++) g[c] = M[c * 4 + 3] + sgn * M[c * 4 + row];
		float a = g[0], b = g[2], cz = g[1], d = g[3];
		float l = sqrtf(a * a + b * b + cz * cz);
		if (!(l > 0)) return;
		CF.pl[p][0] = a / l; CF.pl[p][1] = b / l; CF.pl[p][2] = cz / l; CF.pl[p][3] = d / l;
	}
	for (int k = 0; k < NCOL; k++) CF.hi[k] = -1e30f;
	memset(CF.far, 0, sizeof(CF.far));
	memset(CF.hole, 0, sizeof(CF.hole));
	memset(CF.part, 0, sizeof(CF.part));
	for (int b = 0; b < NBLK; b++) { CF.bHi[b] = -1e30f; CF.bFar[b] = 0; }
	CF.on = true;
	pvs.cullFrames++;
}

static inline bool CullOutside(float x1, float y1, float x2, float y2, float z1, float z2)
{
	for (int p = 0; p < 4; p++)
	{
		const float* P = CF.pl[p];
		const float x = P[0] >= 0 ? x2 : x1, y = P[1] >= 0 ? y2 : y1, z = P[2] >= 0 ? z2 : z1;
		if (P[0] * x + P[1] * y + P[2] * z + P[3] < -4.f) return true;
	}
	return false;
}

// a block's lowest height and farthest wall, after its columns changed
static void CullBlock(int bb)
{
	float h = 1e30f, f = 0;
	for (int k = bb << BSH, ke = k + BLK; k < ke; k++) { h = std::min(h, CF.hi[k]); f = std::max(f, CF.far[k]); }
	CF.bHi[bb] = h; CF.bFar[bb] = f;
}

static inline void CullRaise(int k, float h, float f, uint64_t& dirty)
{
	if (h > CF.hi[k])
	{
		CF.hi[k] = h;
		CF.who[k] = cullWho;
		if (f > CF.far[k]) CF.far[k] = f;
		dirty |= 1ull << (k >> BSH);
	}
}

static inline void CullJoin(int k, uint64_t& dirty)
{
	if (CF.part[k] == 3 && CF.loX[k] >= CF.upX[k]) CullRaise(k, std::min(CF.loHi[k], CF.upHi[k]), std::max(CF.loFar[k], CF.upFar[k]), dirty);
}

// lowest tangent of a level edge dz above the eye, seen at distances dmin..dmax; highest
static inline float TanLow(float dz, float dmin, float dmax) { return dz >= 0 ? dz / dmax : dz / dmin; }
static inline float TanHigh(float dz, float dmin, float dmax) { return dz <= 0 ? dz / dmax : dz / dmin; }

// An opaque wall from v1 to v2 (as the seg runs), between heights zb and zt.
// Per column it covers: the lowest tangent of its top, the highest of its
// bottom and its farthest distance there. Along a unit direction u the
// distance to the wall's line is q / cross(u, D), so its inverse is linear in
// u: no division per column. Over a column the distance is largest at an
// edge and smallest at an edge or at the foot of the perpendicular.
static void CullWall(const DVector2& v1, const DVector2& v2, float zt, float zb, bool grounded)
{
	const angle_t aS = CullAngle(v2.X, v2.Y), aE = CullAngle(v1.X, v1.Y);
	const uint32_t span = aE - aS;
	if (span == 0 || span > ANGLE_180) return;	// seen from behind: not drawn
	const int kS = aS >> CSHIFT, kE = aE >> CSHIFT;
	if (kS == kE) return;
	const double Dx = v2.X - v1.X, Dy = v2.Y - v1.Y;
	const double q = (v1.X - CF.ex) * Dy - (v1.Y - CF.ey) * Dx;
	if (!(fabs(q) > 1e-6)) return;
	const float d1 = (float)(v1 - DVector2(CF.ex, CF.ey)).Length(), d2 = (float)(v2 - DVector2(CF.ex, CF.ey)).Length();
	if (!(d1 > 0.01f) || !(d2 > 0.01f)) return;
	const float dzt = zt - CF.ez, dzb = zb - CF.ez;
	// the nearest point of the wall's line, when it is on the wall
	int kF = -1;
	float idF = 0, dNear = std::min(d1, d2);
	const double DD = Dx * Dx + Dy * Dy;
	{
		const double t = ((CF.ex - v1.X) * Dx + (CF.ey - v1.Y) * Dy) / DD;
		if (t > 0 && t < 1)
		{
			const double fx = v1.X + t * Dx, fy = v1.Y + t * Dy;
			const float pF = (float)sqrt((fx - CF.ex) * (fx - CF.ex) + (fy - CF.ey) * (fy - CF.ey));
			if (pF > 0.01f) { kF = (int)(CullAngle(fx, fy) >> CSHIFT); idF = 1.f / pF; dNear = pF; }
		}
	}
	// nothing to raise: the wall's top is nowhere above the lowest height of the blocks it is in
	const float maxTop = TanHigh(dzt, dNear, std::max(d1, d2));
	{
		bool below = true;
		const int b0 = kS >> BSH, nb = (((kE >> BSH) - b0) & (NBLK - 1)) + 1;
		for (int i = 0; i < nb && below; i++) if (CF.bHi[(b0 + i) & (NBLK - 1)] < maxTop) below = false;
		if (below) return;
	}
	pvs.occWalls++;
	const float fDx = (float)Dx, fDy = (float)Dy, iq = (float)(1.0 / q);
	auto inv = [&](int k) { return (CF.dirX[k] * fDy - CF.dirY[k] * fDx) * iq; };	// 1 / distance along column edge k
	uint64_t dirty = 0;
	// the wall over part of a column, between inverse distances ia and ib
	auto heights = [&](int k, float ia, float ib, float& top, float& bottom, float& dfar) -> bool
	{
		if (!(ia > 0) || !(ib > 0)) return false;
		float imin = std::min(ia, ib), imax = std::max(ia, ib);
		if (k == kF) imax = std::max(imax, idF);
		top = dzt >= 0 ? dzt * imin : dzt * imax;
		top -= 1e-4f + 1e-4f * fabsf(top);
		bottom = dzb <= 0 ? dzb * imin : dzb * imax;
		bottom += 1e-4f + 1e-4f * fabsf(bottom);
		dfar = 1.001f / imin + 0.5f;
		return true;
	};
	float top, bottom, dfar;
	// first column: covered from aS to its end
	float iPrev = inv((kS + 1) & CMASK);
	if (grounded && !CF.hole[kS] && heights(kS, 1.f / d2, iPrev, top, bottom, dfar) && top > CF.hi[kS])
	{
		if (!(CF.part[kS] & 2) || aS < CF.upX[kS] || (aS == CF.upX[kS] && top > CF.upHi[kS]))
		{
			CF.upX[kS] = aS; CF.upHi[kS] = top; CF.upFar[kS] = dfar; CF.part[kS] |= 2;
		}
		CullJoin(kS, dirty);
	}
	// columns covered whole
	for (int k = (kS + 1) & CMASK; k != kE; k = (k + 1) & CMASK)
	{
		const float iNext = inv((k + 1) & CMASK);
		if (heights(k, iPrev, iNext, top, bottom, dfar) && top > CF.hi[k] && ((grounded && !CF.hole[k]) || bottom <= CF.hi[k]))
			CullRaise(k, top, dfar, dirty);
		iPrev = iNext;
	}
	// last column: covered from its start to aE
	if (grounded && !CF.hole[kE] && heights(kE, iPrev, 1.f / d1, top, bottom, dfar) && top > CF.hi[kE])
	{
		if (!(CF.part[kE] & 1) || aE > CF.loX[kE] || (aE == CF.loX[kE] && top > CF.loHi[kE]))
		{
			CF.loX[kE] = aE; CF.loHi[kE] = top; CF.loFar[kE] = dfar; CF.part[kE] |= 1;
		}
		CullJoin(kE, dirty);
	}
	if (dirty) SK.horizon++;
	for (int bb = 0; dirty; bb++, dirty >>= 1) if (dirty & 1) CullBlock(bb);
}

// the columns a box covers, as GZDoom's Clipper::CheckBox finds them; false when the eye is inside
static bool CullRange(float x1, float y1, float x2, float y2, int& k0, int& n)
{
	static const uint8_t checkcoord[12][4] = { {3,0,2,1}, {3,0,2,0}, {3,1,2,0}, {0}, {2,0,2,1}, {0,0,0,0}, {3,1,3,0}, {0}, {2,0,3,1}, {2,1,3,1}, {2,1,3,0} };
	const int boxpos = (CF.ex <= x1 ? 0 : CF.ex < x2 ? 1 : 2) + (CF.ey >= y2 ? 0 : CF.ey > y1 ? 4 : 8);
	if (boxpos == 5) return false;
	const float coord[4] = { y2, y1, x1, x2 };	// BOXTOP, BOXBOTTOM, BOXLEFT, BOXRIGHT
	const uint8_t* check = checkcoord[boxpos];
	const angle_t a1 = CullAngle(coord[check[0]], coord[check[1]]);
	const angle_t a2 = CullAngle(coord[check[2]], coord[check[3]]);
	k0 = a2 >> CSHIFT;
	n = (((a1 >> CSHIFT) - k0) & CMASK) + 1;
	return true;
}

static void CullMarkHoles(float x1, float y1, float x2, float y2)
{
	int k0, n;
	if (!CullRange(x1 - 1, y1 - 1, x2 + 1, y2 + 1, k0, n)) { k0 = 0; n = NCOL; }
	for (int i = 0; i < n; i++) CF.hole[(k0 + i) & CMASK] = 1;
}

// is everything in the box up to height ztop below the columns' heights (and, with
// depth, behind the walls that raised them)
static bool CullBelow(float x1, float y1, float x2, float y2, float ztop, bool depth)
{
	if (CF.ex >= x1 - 1 && CF.ex <= x2 + 1 && CF.ey >= y1 - 1 && CF.ey <= y2 + 1) return false;
	int k0, n;
	if (!CullRange(x1, y1, x2, y2, k0, n)) return false;
	const double dx = CF.ex < x1 ? x1 - CF.ex : CF.ex > x2 ? CF.ex - x2 : 0;
	const double dy = CF.ey < y1 ? y1 - CF.ey : CF.ey > y2 ? CF.ey - y2 : 0;
	const float dmin = (float)sqrt(dx * dx + dy * dy);
	const double fx = std::max(fabs(CF.ex - x1), fabs(CF.ex - x2)), fy = std::max(fabs(CF.ey - y1), fabs(CF.ey - y2));
	const float dmax = (float)sqrt(fx * fx + fy * fy);
	if (!(dmin > 0.5f)) return false;
	float tan = TanHigh(ztop - CF.ez, dmin, dmax);
	tan += 1e-4f + 1e-4f * fabsf(tan);
	const float dlim = depth ? dmin : 1e30f;
	int k = k0;
	while (n > 0)
	{
		if ((k & (BLK - 1)) == 0 && n >= BLK)
		{
			const int b = k >> BSH;
			if (CF.bHi[b] < tan || CF.bFar[b] >= dlim) return false;
			k = (k + BLK) & CMASK; n -= BLK;
		}
		else
		{
			if (CF.hi[k] < tan || CF.far[k] >= dlim) return false;
			k = (k + 1) & CMASK; n--;
		}
	}
	return true;
}

// a node or subsector of the walk
static bool CullHiddenTest(void* node, float& zlo, float& zhi, float& ztop);
static void CullColumnsReport(float x1, float y1, float x2, float y2, float zbot, float ztop, bool depth);

static bool CullHidden(void* node)
{
	float zlo, zhi, ztop;
	if (!CullHiddenTest(node, zlo, zhi, ztop)) return false;
	if (pv_cullmax < 0) return true;
	if (cullCount == pv_cullmax)
	{
		const bool leaf = (size_t)node & 1;
		const int index = leaf ? ((subsector_t*)((uint8_t*)node - 1))->Index() : ((node_t*)node)->Index();
		const CullBox& b = leaf ? C.leaf[index] : C.node[index];
		Printf("pv_cullmax: next hidden is %s %d (sector %d): box %.0f..%.0f %.0f..%.0f, walls %.0f..%.0f floors %.0f..%.0f ceilings %.0f..%.0f, top seen %.0f; eye %.0f %.0f %.0f\n",
			leaf ? "subsector" : "node", index, leaf ? C.level->subsectors[index].sector->Index() : -1, b.x1, b.x2, b.y1, b.y2, b.wlo, b.whi, b.flo, b.fhi, b.clo, b.chi, ztop, CF.ex, CF.ey, CF.ez);
		CullColumnsReport(b.x1, b.y1, b.x2, b.y2, zlo, ztop, false);
		// the owners its subsectors mark visible, and the extent of their static geometry
		std::vector<int> owners;
		auto addSub = [&](subsector_t* sub)
		{
			for (uint32_t k = 0; k < sub->numlines; k++)
				if (sub->firstline[k].sidedef) owners.push_back(sub->firstline[k].sidedef->Index());
			owners.push_back(SectorOwner(sub->render_sector->Index()));
		};
		if (leaf) addSub(&C.level->subsectors[index]);
		else
		{
			std::vector<void*> st{ node };
			while (!st.empty())
			{
				void* n = st.back(); st.pop_back();
				if ((size_t)n & 1) addSub((subsector_t*)((uint8_t*)n - 1));
				else { st.push_back(((node_t*)n)->children[0]); st.push_back(((node_t*)n)->children[1]); }
			}
		}
		std::sort(owners.begin(), owners.end());
		owners.erase(std::unique(owners.begin(), owners.end()), owners.end());
		for (int o : owners)
		{
			float bx1 = 1e30f, by1 = 1e30f, bz1 = 1e30f, bx2 = -1e30f, by2 = -1e30f, bz2 = -1e30f;
			int np = 0, nv = 0;
			for (auto& sp : B.pieces)
			{
				if (sp.owner != o) continue;
				np++;
				for (uint32_t k = 0; k < sp.nv; k++)
				{
					const PVVert& v = B.verts[sp.v0 + k];
					bx1 = std::min(bx1, v.x); bx2 = std::max(bx2, v.x); by1 = std::min(by1, v.y); by2 = std::max(by2, v.y); bz1 = std::min(bz1, v.z); bz2 = std::max(bz2, v.z);
					nv++;
				}
			}
			if (o < B.nsides)
			{
				line_t* l = C.level->sides[o].linedef;
				Printf("  side %d (line %d, %.0f %.0f to %.0f %.0f, sector %d): %d pieces, %d vertices, %.0f..%.0f %.0f..%.0f z %.0f..%.0f\n", o, l->Index(), l->v1->fX(), l->v1->fY(), l->v2->fX(), l->v2->fY(),
					C.level->sides[o].sector->Index(), np, nv, bx1, bx2, by1, by2, bz1, bz2);
			}
			else Printf("  sector %d: %d pieces, %d vertices, %.0f..%.0f %.0f..%.0f z %.0f..%.0f\n", o - B.nsides, np, nv, bx1, bx2, by1, by2, bz1, bz2);
		}
	}
	return cullCount++ < pv_cullmax;
}

static bool CullHiddenTest(void* node, float& zlo, float& zhi, float& ztop)
{
	const CullBox& b = ((size_t)node & 1) ? C.leaf[((subsector_t*)((uint8_t*)node - 1))->Index()] : C.node[((node_t*)node)->Index()];
	ztop = 0;
	if (b.x1 > b.x2) return false;
	zlo = std::min(b.wlo, std::min(b.flo, b.clo)); zhi = std::max(b.whi, std::max(b.fhi, b.chi));
	if (b.inf || zlo > zhi) { zlo = -CULL_BIG; zhi = CULL_BIG; }
	if (CullOutside(b.x1, b.y1, b.x2, b.y2, zlo, zhi)) return true;
	if (b.inf) return false;
	// what can be seen of it: walls, floors below the eye, ceilings above it
	ztop = b.whi;
	if (b.flo < CF.ez) ztop = std::max(ztop, std::min(b.fhi, CF.ez));
	if (b.chi > CF.ez) ztop = std::max(ztop, b.chi);
	if (ztop <= -CULL_BIG) return true;	// draws nothing that can be seen from here
	return CullBelow(b.x1, b.y1, b.x2, b.y2, ztop, false);
}

// the part of each occluding quad of side s along seg si (it must cover the seg)
static void ComputeSegOcc(int si, int s)
{
	const SideOcc& o = C.side[s];
	const double* L = &W.segXY[4 * (size_t)si];
	int n = 0;
	for (int i = 0; i < o.nq; i++)
	{
		const OccQuad& q = o.q[i];
		// the part of the wall along this seg, its lowest top and highest bottom
		const double lx = q.x2 - q.x1, ly = q.y2 - q.y1, ll = lx * lx + ly * ly;
		if (!(ll > 0)) continue;
		const double sa = ((L[0] - q.x1) * lx + (L[1] - q.y1) * ly) / ll, sc = ((L[2] - q.x1) * lx + (L[3] - q.y1) * ly) / ll;
		const double tol = 0.01 / sqrt(ll);
		if (sa < -tol || sa > 1 + tol || sc < -tol || sc > 1 + tol) continue;
		const double sa1 = clamp(sa, 0., 1.), sc1 = clamp(sc, 0., 1.);
		const float zt = (float)std::min(q.zt1 + sa1 * (q.zt2 - q.zt1), q.zt1 + sc1 * (q.zt2 - q.zt1));
		const float zb = (float)std::max(q.zb1 + sa1 * (q.zb2 - q.zb1), q.zb1 + sc1 * (q.zb2 - q.zb1));
		if (zt > zb) C.segOcc[(size_t)si * OCCQ + n++] = { zt, zb, q.grounded };
	}
	C.segOccN[si] = (uint8_t)n;
	C.segOccVer[si] = C.sideVer[s];
}

// a subsector the walk finished: its holes, then its walls
static void CullLeafWalls(subsector_t* sub)
{
	const CullBox& b = C.leaf[sub->Index()];
	if (b.hole) CullMarkHoles(b.x1, b.y1, b.x2, b.y2);
	const int first = SegIndex(sub->firstline);
	const double* L = &W.segXY[4 * (size_t)first];
	for (uint32_t n = 0; n < sub->numlines; n++)
	{
		if (!C.segHole[first + n]) continue;
		// a hole at a wall: the columns it covers, seen from in front
		const angle_t aS = CullAngle(L[4 * n + 2], L[4 * n + 3]), aE = CullAngle(L[4 * n], L[4 * n + 1]);
		const uint32_t span = aE - aS;
		if (span == 0 || span > ANGLE_180) continue;
		for (int k = aS >> CSHIFT, e = ((aE >> CSHIFT) + 1) & CMASK; k != e; k = (k + 1) & CMASK) CF.hole[k] = 1;
	}
	if (C.sideVer.size() != C.side.size()) C.sideVer.assign(C.side.size(), 1);
	const int* ss = &W.segSide[first];
	for (uint32_t n = 0; n < sub->numlines; n++)
	{
		const int s = ss[n], si = first + (int)n;
		if (s < 0) continue;
		if (C.segOccVer[si] != C.sideVer[s]) ComputeSegOcc(si, s);
		const int cnt = C.segOccN[si];
		if (cnt == 0 || IsLit(s)) continue;	// lit: GZDoom draws it only when its own checks pass
		const DVector2 a(L[4 * n], L[4 * n + 1]), c(L[4 * n + 2], L[4 * n + 3]);
		cullWho = s;
		for (int i = 0; i < cnt; i++)
		{
			const auto& so = C.segOcc[(size_t)si * OCCQ + i];
			CullWall(a, c, so.zt, so.zb, so.grounded);
		}
	}
}

static void ThingDebug(AActor* thing, const DVector3& pos, float x1, float y1, float x2, float y2, float zbot, float ztop, float reach, bool hidden)
{
	Printf("pv_thingdebug: %s %s frame %d at %.0f %.0f %.0f floorz %.0f scale %.2f %.2f reach %.0f box %.0f..%.0f %.0f..%.0f z %.0f..%.0f eye %.0f %.0f %.0f: %s\n",
		thing->GetClass()->TypeName.GetChars(), thing->sprite >= 0 && thing->sprite < (int)sprites.Size() ? sprites[thing->sprite].name : "?", thing->frame,
		pos.X, pos.Y, pos.Z, thing->floorz, thing->Scale.X, thing->Scale.Y, reach, x1, x2, y1, y2, zbot, ztop, CF.ex, CF.ey, CF.ez, hidden ? "HIDDEN" : "drawn");
	CullColumnsReport(x1, y1, x2, y2, zbot, ztop, true);
}

// why a box is hidden: the frustum, or the columns it covers and the walls that raised them
static void CullColumnsReport(float x1, float y1, float x2, float y2, float zbot, float ztop, bool depth)
{
	auto Level = C.level;
	if (CullOutside(x1, y1, x2, y2, zbot, ztop)) { Printf("  outside the frustum\n"); return; }
	int k0, n;
	if (!CullRange(x1, y1, x2, y2, k0, n)) { Printf("  eye inside\n"); return; }
	const double dx = CF.ex < x1 ? x1 - CF.ex : CF.ex > x2 ? CF.ex - x2 : 0;
	const double dy = CF.ey < y1 ? y1 - CF.ey : CF.ey > y2 ? CF.ey - y2 : 0;
	const float dmin = (float)sqrt(dx * dx + dy * dy);
	const double fx = std::max(fabs(CF.ex - x1), fabs(CF.ex - x2)), fy = std::max(fabs(CF.ey - y1), fabs(CF.ey - y2));
	const float dmax = (float)sqrt(fx * fx + fy * fy);
	const float tan = TanHigh(ztop - CF.ez, dmin, dmax);
	int open = 0, sides[8], ns = 0;
	float hmin = 1e30f, fmax = 0;
	for (int i = 0; i < n; i++)
	{
		const int k = (k0 + i) & CMASK;
		if (CF.hi[k] < tan || (depth && CF.far[k] >= dmin)) { open++; continue; }
		hmin = std::min(hmin, CF.hi[k]); fmax = std::max(fmax, CF.far[k]);
		bool seen = false;
		for (int j = 0; j < ns; j++) seen |= sides[j] == CF.who[k];
		if (!seen && ns < 8) sides[ns++] = CF.who[k];
	}
	Printf("  columns %d..%d: %d open, dmin %.0f tan %.4f; closed ones: lowest %.4f, farthest wall %.0f\n", k0, (k0 + n - 1) & CMASK, open, dmin, tan, hmin, fmax);
	for (int j = 0; j < ns; j++)
	{
		const int s = sides[j];
		if (s < 0 || s >= (int)Level->sides.Size()) { Printf("  raised by %d\n", s); continue; }
		side_t& sd = Level->sides[s];
		line_t* l = sd.linedef;
		sector_t* fs = sd.sector;
		sector_t* bs = l->sidedef[0] == &sd ? l->backsector : l->frontsector;
		Printf("  raised by side %d (line %d, %.0f %.0f to %.0f %.0f), front %d floor %.0f ceil %.0f, back %d floor %.0f ceil %.0f\n", s, l->Index(),
			l->v1->fX(), l->v1->fY(), l->v2->fX(), l->v2->fY(), fs->Index(), fs->floorplane.ZatPoint(l->v1), fs->ceilingplane.ZatPoint(l->v1),
			bs ? bs->Index() : -1, bs ? bs->floorplane.ZatPoint(l->v1) : 0., bs ? bs->ceilingplane.ZatPoint(l->v1) : 0.);
		const SideOcc& o = C.side[s];
		for (int i = 0; i < o.nq; i++)
			Printf("    quad %.0f %.0f to %.0f %.0f, top %.0f %.0f, bottom %.0f %.0f%s\n", o.q[i].x1, o.q[i].y1, o.q[i].x2, o.q[i].y2, o.q[i].zt1, o.q[i].zt2, o.q[i].zb1, o.q[i].zb2, o.q[i].grounded ? ", grounded" : "");
	}
}

// the lines between the last frame's eye and a point, with the sectors and walls there
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Winvalid-offsetof"
CCMD(pv_actorlayout)
{
	Printf("pv_actorlayout: sizeof(AActor) %d\n", (int)sizeof(AActor));
#define F(f) Printf("  %-26s %5d (line %d)\n", #f, (int)offsetof(AActor, f), (int)(offsetof(AActor, f) / 64));
	F(ObjectFlags) F(__Pos) F(Prev) F(Angles) F(PrevAngles) F(Sector) F(PrevPortalGroup) F(player) F(PrevFOV) F(CameraFOV)
	F(flags) F(flags2) F(flags3) F(flags4) F(flags5) F(flags6) F(flags7) F(flags8) F(flags9) F(effects) F(fountaincolor)
	F(alternative) F(freezetics) F(state) F(tics) F(Inventory) F(PoisonDurationReceived) F(Vel) F(floorz) F(floorsector) F(Level) F(MaxSlopeSteepness)
	F(BlockingMobj) F(MovementBlockingLine) F(Blocking3DFloor) F(BlockingFloor) F(BlockingCeiling) F(waterlevel) F(waterdepth) F(boomwaterlevel) F(OldRenderPos)
	F(sprite) F(frame) F(picnum) F(Scale) F(radius) F(renderradius) F(SpriteOffset) F(WorldOffset) F(renderflags) F(hasmodel) F(validcount) F(touching_sectorlist)
#undef F
}
#pragma clang diagnostic pop

CCMD(pv_bigsectors)
{
	auto Level = primaryLevel;
	std::vector<std::pair<int, int>> v;
	for (unsigned i = 0; i < Level->sectors.Size(); i++)
	{
		int n = 0;
		for (auto p = Level->sectors[i].touching_renderthings; p; p = p->m_snext) n++;
		if (n) v.push_back({ n, (int)i });
	}
	std::sort(v.rbegin(), v.rend());
	int total = 0;
	for (auto& e : v) total += e.first;
	Printf("pv_bigsectors: %d sectors have things, %d entries\n", (int)v.size(), total);
	for (int k = 0; k < (int)v.size() && k < 12; k++)
	{
		sector_t& s = Level->sectors[v[k].second];
		double x1 = 1e9, y1 = 1e9, x2 = -1e9, y2 = -1e9;
		for (auto l : s.Lines) { for (auto vx : { l->v1, l->v2 }) { x1 = std::min(x1, vx->fX()); x2 = std::max(x2, vx->fX()); y1 = std::min(y1, vx->fY()); y2 = std::max(y2, vx->fY()); } }
		Printf("  sector %d: %d things, %d subsectors, box %.0f..%.0f x %.0f..%.0f\n", v[k].second, v[k].first, s.subsectorcount, x1, x2, y1, y2);
	}
}

CCMD(pv_raytrace)
{
	if (argv.argc() < 3 || C.level == nullptr) { Printf("pv_raytrace x y [z]: the lines between the eye and a point (z: the ray's height there)\n"); return; }
	auto Level = C.level;
	const DVector2 e(CF.ex, CF.ey), t(atof(argv[1]), atof(argv[2]));
	const double tz = argv.argc() > 3 ? atof(argv[3]) : CF.ez;
	const DVector2 d = t - e;
	std::vector<std::pair<double, int>> hits;
	for (auto& l : Level->lines)
	{
		const DVector2 a = l.v1->fPos(), ld = l.v2->fPos() - a, ea = a - e;
		const double den = d.X * ld.Y - d.Y * ld.X;
		if (fabs(den) < 1e-12) continue;
		const double f = (ea.X * ld.Y - ea.Y * ld.X) / den, g = (ea.X * d.Y - ea.Y * d.X) / den;
		if (f > 0 && f < 1 && g >= 0 && g <= 1) hits.push_back({ f, l.Index() });
	}
	std::sort(hits.begin(), hits.end());
	sector_t* es = Level->PointInRenderSubsector(e)->render_sector;
	Printf("pv_raytrace: eye %.0f %.0f %.1f in sector %d (floor %.0f ceiling %.0f), culling %s, %d lines\n", CF.ex, CF.ey, CF.ez, es->Index(), es->floorplane.ZatPoint(e), es->ceilingplane.ZatPoint(e), cullLastOn ? "on" : "off", (int)hits.size());
	for (auto& h : hits)
	{
		line_t& l = Level->lines[h.second];
		const DVector2 p = e + d * h.first;
		const bool fromFront = (l.v2->fX() - l.v1->fX()) * (e.Y - l.v1->fY()) - (l.v2->fY() - l.v1->fY()) * (e.X - l.v1->fX()) <= 0;
		side_t* near = l.sidedef[fromFront ? 0 : 1];
		sector_t* ns = fromFront ? l.frontsector : l.backsector;
		sector_t* fs = fromFront ? l.backsector : l.frontsector;
		FString segs;
		if (near)
			for (int k = 0; k < near->numsegs; k++)
			{
				seg_t* sg = near->segs[k];
				const int si = int(sg - &Level->segs[0]);
				segs.AppendFormat(" seg %d (sub %d%s)", si, sg->Subsector ? sg->Subsector->Index() : -1, C.segHole[si] ? " HOLE" : "");
			}
		const SideOcc* o = near ? &C.side[near->Index()] : nullptr;
		Printf("  %.0f at %.0f %.0f ray z %.1f: line %d (side %d) sector %d floor %.0f ceil %.0f -> sector %d floor %.0f ceil %.0f; lower tex %s, occluder quads %d lower %d%s\n",
			h.first * d.Length(), p.X, p.Y, CF.ez + h.first * (tz - CF.ez), h.second, near ? near->Index() : -1,
			ns ? ns->Index() : -1, ns ? ns->floorplane.ZatPoint(p) : 0., ns ? ns->ceilingplane.ZatPoint(p) : 0.,
			fs ? fs->Index() : -1, fs ? fs->floorplane.ZatPoint(p) : 0., fs ? fs->ceilingplane.ZatPoint(p) : 0.,
			near && TexMan.GetGameTexture(near->GetTexture(side_t::bottom), true) && TexMan.GetGameTexture(near->GetTexture(side_t::bottom), true)->isValid() ? "yes" : "no",
			o ? o->nq : -1, o ? o->lower : -1, segs.GetChars());
	}
}

CCMD(pv_thingdebug)
{
	if (argv.argc() < 3) { Printf("pv_thingdebug x y [radius]: what culling decides for the things there in the next frame\n"); return; }
	TD.x = atof(argv[1]); TD.y = atof(argv[2]); TD.r = argv.argc() > 3 ? atof(argv[3]) : 64.;
	TD.pending = true;
}

// a sprite: outside the frustum, or below the columns and behind their walls
static bool CullThing(AActor* thing, const DVector3& pos, double r, float reach)
{
	if (!CF.on || (thing->flags & MF_MISSILE)) return false;	// HWSprite::Process marks a player's missile on its first frame
	const double s = std::max(fabs(thing->Scale.X), fabs(thing->Scale.Y));
	const double rz = 2.0 * reach * s + fabs(thing->SpriteOffset.Y) + fabs(thing->WorldOffset.Z) + 32.0;
	const double rh = r + reach * s;	// billboards may lean toward the camera
	// gl_spriteclip can lift a sprite out of the floor
	const double ztop = std::max(pos.Z, thing->floorz) + rz;
	const double zbot = std::min(pos.Z, thing->floorz) - rz;
	const float x1 = float(pos.X - rh), y1 = float(pos.Y - rh), x2 = float(pos.X + rh), y2 = float(pos.Y + rh);
	bool hidden = CullOutside(x1, y1, x2, y2, (float)zbot, (float)ztop) || CullBelow(x1, y1, x2, y2, (float)ztop, true);
	if (TD.active && (pos.XY() - DVector2(TD.x, TD.y)).Length() <= TD.r) ThingDebug(thing, pos, x1, y1, x2, y2, (float)zbot, (float)ztop, reach, hidden);
	if (hidden && pv_cullmax >= 0)
	{
		if (cullCount == pv_cullmax) ThingDebug(thing, pos, x1, y1, x2, y2, (float)zbot, (float)ztop, reach, hidden);
		hidden = cullCount++ < pv_cullmax;
	}
	if (hidden)
	{
		pvs.culledThings++;
		return true;
	}
	return false;
}

// HWDrawInfo::AddLine, portalclip = false, camera not out of bounds
static void WalkLine(HWDrawInfo* di, seg_t* seg, subsector_t* sub, sector_t* currentsector, bool hidden = false)
{
	auto& clipper = *di->mClipper;
	angle_t startAngle = clipper.GetClipAngle(seg->v2);
	angle_t endAngle = clipper.GetClipAngle(seg->v1);
	if (startAngle - endAngle < ANGLE_180) return;

	if (seg->sidedef == nullptr)
	{
		if (!(sub->flags & SSECMF_DRAWN))
		{
			if (clipper.SafeCheckRange(startAngle, endAngle) && (!r_radarclipper || (di->Level->flags3 & LEVEL3_NOFOGOFWAR)))
				sub->flags |= SSECMF_DRAWN;
		}
		return;
	}
	if (!clipper.SafeCheckRange(startAngle, endAngle)) return;

	sector_t* backsector = nullptr;
	uint8_t ispoly = uint8_t(seg->sidedef->Flags & WALLF_POLYOBJ);
	if (!seg->backsector)
	{
		if (!(seg->sidedef->Flags & WALLF_DITHERTRANS_MID)) clipper.SafeAddClipRange(startAngle, endAngle);
	}
	else if (!ispoly)
	{
		if (currentsector->sectornum == seg->backsector->sectornum)
		{
			if (!seg->linedef->isVisualPortal())
			{
				auto tex = TexMan.GetGameTexture(seg->sidedef->GetTexture(side_t::mid), true);
				if (!tex || !tex->isValid())
				{
					seg->linedef->validcount = validcount;
					return;
				}
			}
			backsector = currentsector;
		}
		else
		{
			if (di->in_area == area_default) di->in_area = hw_CheckViewArea(seg->v1, seg->v2, seg->frontsector, seg->backsector);
			backsector = hw_FakeFlat(seg->backsector, di->in_area, true);
			if (hw_CheckClip(seg->sidedef, currentsector, backsector))
			{
				if (!(seg->sidedef->Flags & WALLF_DITHERTRANS_MID)) clipper.SafeAddClipRange(startAngle, endAngle);
			}
		}
	}
	else backsector = currentsector;

	seg->linedef->flags |= ML_MAPPED;

	if (ispoly || seg->linedef->validcount != validcount)
	{
		// GZDoom processes the whole line at its first seg the walk lets through. A
		// hidden seg leaves it to a visible one (it draws the whole line), unless
		// GZDoom must process it there (missing textures: the render hacks).
		bool process;
		if (hidden)
		{
			process = PV_BspLineHidden(seg);
			if (process && !ispoly) seg->linedef->validcount = validcount;
		}
		else
		{
			if (!ispoly) seg->linedef->validcount = validcount;
			process = PV_BspLine(di, seg);
		}
		if (process)
		{
			HWWall wall;
			HWWallDispatcher disp(di);
			wall.sub = seg->Subsector;
			wall.Process(&disp, seg, currentsector, backsector);
		}
	}
}

// HWDrawInfo::RenderPolyBSPNode / PolySubsector
static void WalkPolyNode(HWDrawInfo* di, void* node, subsector_t* parent, sector_t* currentsector)
{
	while (!((size_t)node & 1))
	{
		node_t* bsp = (node_t*)node;
		int side = R_PointOnSide(di->viewx, di->viewy, bsp);
		WalkPolyNode(di, bsp->children[side], parent, currentsector);
		side ^= 1;
		if (!di->mClipper->CheckBox(bsp->bbox[side])) return;
		node = bsp->children[side];
	}
	subsector_t* sub = (subsector_t*)((uint8_t*)node - 1);
	seg_t* line = sub->firstline;
	for (int count = sub->numlines; count--; line++)
		if (line->linedef) WalkLine(di, line, parent, currentsector);
}

// The segs of a subsector that still matter (HWDrawInfo::AddLines): true when
// one of them changed what the list holds (automap marks)
static inline bool WalkList(HWDrawInfo* di, subsector_t* sub, int subi, sector_t* fakesector, bool hidden)
{
	auto Level = di->Level;
	auto& clipper = *di->mClipper;
	const uint32_t* e = &W.list[SegIndex(sub->firstline)];
	bool changed = false;
	// AddLine stops at once for a seg seen from behind (its clip angles span less
	// than half a turn the wrong way): that is found from the seg's line, without
	// its seg_t and vertices. Only where the angle between the two vertices is
	// clearly away from 0 and 180 degrees (sine above 1e-6; the pseudo angles are
	// exact to some 3e-9 radians), so it agrees with the clip angles.
	const bool backTest = !clipper.amRadar && !di->Viewpoint.IsOrtho();
	const double vx = di->Viewpoint.Pos.X, vy = di->Viewpoint.Pos.Y;
	for (int n = W.count[subi]; n--; e++)
	{
		uint32_t a = *e & WA_MASK;
		const int si = *e & WS_MASK;
		if (a == WA_FULL) { WalkLine(di, &Level->segs[si], sub, fakesector, hidden); continue; }
		// a mark another seg of the subsector made already: out of date, the list is
		// rebuilt without it
		if (a == WA_MINI && (sub->flags & SSECMF_DRAWN)) { changed = true; continue; }
		if (backTest)
		{
			const double* L = &W.segXY[4 * si];
			const double ax = L[0] - vx, ay = L[1] - vy, bx = L[2] - vx, by = L[3] - vy;
			const double cr = ax * by - ay * bx;
			if (cr > 0 && cr * cr > 1e-12 * (ax * ax + ay * ay) * (bx * bx + by * by))
			{
				pvs.backSkipped++;
				if (pv_backcheck)
				{
					seg_t* sg = &Level->segs[si];
					if (!(clipper.GetClipAngle(sg->v2) - clipper.GetClipAngle(sg->v1) < ANGLE_180)) pvs.backWrong++;
				}
				continue;
			}
		}
		seg_t* seg = &Level->segs[si];
		// a mark another seg of the line made already: as above
		if ((a == WA_MARK || a == WA_ADDMARK) && (seg->linedef->flags & ML_MAPPED))
		{
			changed = true;
			a = a == WA_MARK ? WA_NONE : WA_ADD;
			if (a == WA_NONE && !(*e & WA_SKY)) continue;
		}
		angle_t startAngle = clipper.GetClipAngle(seg->v2);
		angle_t endAngle = clipper.GetClipAngle(seg->v1);
		if (startAngle - endAngle < ANGLE_180) continue;
		// AddLine processes the side when this passes (before its own clip range goes in)
		if ((*e & WA_SKY) && !frameSky && clipper.SafeCheckRange(startAngle, endAngle)) frameSky = true;
		switch (a)
		{
		case WA_ADD:
			clipper.SafeAddClipRange(startAngle, endAngle);	// a no-op where already covered
			break;
		case WA_ADDMARK:
			if (clipper.SafeCheckRange(startAngle, endAngle))
			{
				clipper.SafeAddClipRange(startAngle, endAngle);
				seg->linedef->flags |= ML_MAPPED;
				changed = true;
			}
			break;
		case WA_MARK:
			if (clipper.SafeCheckRange(startAngle, endAngle))
			{
				seg->linedef->flags |= ML_MAPPED;
				changed = true;
			}
			break;
		case WA_MINI:
			if (clipper.SafeCheckRange(startAngle, endAngle) && (!r_radarclipper || (Level->flags3 & LEVEL3_NOFOGOFWAR)))
			{
				sub->flags |= SSECMF_DRAWN;
				changed = true;
			}
			break;
		}
	}
	return changed;
}

// Things touching a sector, as PV_BspThing and CullThing see them: a box
// around all of them, over their positions from the last tic to this one
// (sprites are drawn in between), up to the highest top any can have. Kept for
// the tic. A sector with many things also gets cells, by position.

struct TBox { double x1, y1, x2, y2, zb, zt; };

// what CullThing can be given for a thing until the next tic; false: never culled
static bool ThingBox(AActor* thing, TBox& b)
{
	if (thing->hasmodel || (thing->flags & MF_MISSILE)) return false;
	const float reach = thing->picnum.isValid() ? TextureReach(thing->picnum) : SpriteReach(thing->sprite);
	if (reach < 0.f) return false;
	const double sc = std::max(fabs(thing->Scale.X), fabs(thing->Scale.Y));
	const double r = std::max(thing->radius, thing->renderradius) + reach * sc
		+ fabs(thing->SpriteOffset.X) + fabs(thing->SpriteOffset.Y)
		+ fabs(thing->WorldOffset.X) + fabs(thing->WorldOffset.Y) + fabs(thing->WorldOffset.Z) + 32.0;
	const double rz = 2.0 * reach * sc + fabs(thing->SpriteOffset.Y) + fabs(thing->WorldOffset.Z) + 32.0;
	const double rh = r + reach * sc;
	const DVector3 q = thing->Pos(), p = (thing->renderflags & RF_DONTINTERPOLATE) ? q : thing->Prev;
	b.x1 = std::min(p.X, q.X) - rh; b.x2 = std::max(p.X, q.X) + rh;
	b.y1 = std::min(p.Y, q.Y) - rh; b.y2 = std::max(p.Y, q.Y) + rh;
	b.zt = std::max(std::max(p.Z, q.Z), thing->floorz) + rz;
	b.zb = std::min(std::min(p.Z, q.Z), thing->floorz) - rz;
	return true;
}

static constexpr int CELL_THINGS = 24;	// sectors with this many things get cells

double PV_Now() { return emscripten_get_now(); }

// pv_tickcheck 1: AActor::Tick runs its full code for the actors PV_AtRest would
// let skip part of it (build.mjs), and what that code leaves must be what
// PV_RestApply gives: the whole actor, byte for byte, and the random number
// generators untouched
int pvTickCheck = 0, pvTickArmed = 0;
static struct { int done, bad, rng, reported; } pvTC;

// FRandom keeps its list of generators private (and sums no seeds in this
// version): an explicit instantiation may name private members
template <typename Tag, typename Tag::type M> struct PVRob { friend typename Tag::type PVGet(Tag) { return M; } };
struct PVRngList { typedef FRandom** type; friend type PVGet(PVRngList); };
struct PVRngCList { typedef FRandom** type; friend type PVGet(PVRngCList); };
struct PVRngNext { typedef FRandom* FRandom::* type; friend type PVGet(PVRngNext); };
template struct PVRob<PVRngList, &FRandom::RNGList>;
template struct PVRob<PVRngCList, &FRandom::CRNGList>;
template struct PVRob<PVRngNext, &FRandom::Next>;

uint32_t PV_SumSeeds()
{
	uint32_t s = 0;
	FRandom* FRandom::* next = PVGet(PVRngNext());
	for (FRandom* r = *PVGet(PVRngList()); r != nullptr; r = r->*next) s = s * 31 + (uint32_t)r->Seed();
	for (FRandom* r = *PVGet(PVRngCList()); r != nullptr; r = r->*next) s = s * 31 + (uint32_t)r->Seed();
	return s;
}

void PV_TickCheckDone(AActor* a, const uint8_t* expect, uint32_t seeds)
{
	pvTC.done++;
	const bool rng = PV_SumSeeds() != seeds;
	const uint8_t* now = (const uint8_t*)a;
	int first = -1, last = -1;
	for (int i = 0; i < (int)sizeof(AActor); i++)
		if (now[i] != expect[i]) { if (first < 0) first = i; last = i; }
	if (rng) pvTC.rng++;
	if (first >= 0) pvTC.bad++;
	if ((rng || first >= 0) && pvTC.reported < 12)
	{
		pvTC.reported++;
		Printf("pv_tickcheck: %s at %.0f %.0f %.0f:%s%s bytes %d..%d differ\n", a->GetClass()->TypeName.GetChars(), a->X(), a->Y(), a->Z(),
			rng ? " random numbers used," : "", first >= 0 ? "" : " no", first, last);
	}
}

CCMD(pv_tickcheck)
{
	if (argv.argc() > 1)
	{
		pvTickCheck = atoi(argv[1]);
		if (pvTickCheck) { pvTC = {}; pvTickArmed = 0; }
	}
	Printf("pv_tickcheck %s: %d actor tics checked (%d did not reach the end of that part), %d differ, %d used random numbers\n",
		pvTickCheck ? "on" : "off", pvTC.done, pvTickArmed - pvTC.done, pvTC.bad, pvTC.rng);
}
void PV_TickPart(int part, double ms)
{
	if (part == 0) { pvs.tickAll += ms; pvs.ticks++; }
	else if (part == 1) pvs.tickInterp += ms;
	else pvs.tickThink += ms;
}

static void SecThingsBound(sector_t* s, SecThings& t)
{
	static std::vector<TBox> boxes;
	static std::vector<std::pair<int, AActor*>> list;
	static std::vector<uint8_t> ok;
	static std::vector<int> cellOf, fill;
	boxes.clear(); list.clear(); ok.clear();
	t.stamp = gametic;
	t.never = 0; t.empty = 1;
	t.cells.clear(); t.ents.clear(); t.nalways = 0;
	TBox all = { DBL_MAX, DBL_MAX, -DBL_MAX, -DBL_MAX, DBL_MAX, -DBL_MAX };
	int i = 0;
	for (auto p = s->touching_renderthings; p != nullptr; p = p->m_snext, i++)
	{
		TBox b;
		const bool c = ThingBox(p->m_thing, b);
		list.push_back({ i, p->m_thing }); boxes.push_back(b); ok.push_back(c);
		if (!c) { t.never = 1; continue; }
		all.x1 = std::min(all.x1, b.x1); all.y1 = std::min(all.y1, b.y1); all.x2 = std::max(all.x2, b.x2); all.y2 = std::max(all.y2, b.y2);
		all.zb = std::min(all.zb, b.zb); all.zt = std::max(all.zt, b.zt);
		t.empty = 0;
	}
	// a unit more than any box CullThing makes of them (float rounding)
	auto store = [](const TBox& b, float& x1, float& y1, float& x2, float& y2, float& zb, float& zt)
	{
		x1 = float(b.x1) - 1.f; y1 = float(b.y1) - 1.f; x2 = float(b.x2) + 1.f; y2 = float(b.y2) + 1.f; zb = float(b.zb) - 1.f; zt = float(b.zt) + 1.f;
	};
	if (!t.empty) store(all, t.x1, t.y1, t.x2, t.y2, t.zbot, t.ztop);
	const int n = (int)list.size();
	if (n < CELL_THINGS || t.empty) return;
	// a grid over the things' centers, about 16 things a cell
	double cx1 = DBL_MAX, cy1 = DBL_MAX, cx2 = -DBL_MAX, cy2 = -DBL_MAX;
	for (int k = 0; k < n; k++)
	{
		if (!ok[k]) continue;
		const double x = 0.5 * (boxes[k].x1 + boxes[k].x2), y = 0.5 * (boxes[k].y1 + boxes[k].y2);
		cx1 = std::min(cx1, x); cx2 = std::max(cx2, x); cy1 = std::min(cy1, y); cy2 = std::max(cy2, y);
	}
	const double w = std::max(cx2 - cx1, 1.0), h = std::max(cy2 - cy1, 1.0);
	const double cell = std::max(256.0, sqrt(w * h / std::max(4.0, n / 16.0)));
	const int gx = std::min(64, int(w / cell) + 1), gy = std::min(64, int(h / cell) + 1);
	cellOf.assign(n, -1);
	fill.assign(gx * gy, 0);
	for (int k = 0; k < n; k++)
	{
		if (!ok[k]) { t.nalways++; continue; }
		const int ix = std::min(gx - 1, int((0.5 * (boxes[k].x1 + boxes[k].x2) - cx1) / cell));
		const int iy = std::min(gy - 1, int((0.5 * (boxes[k].y1 + boxes[k].y2) - cy1) / cell));
		cellOf[k] = iy * gx + ix;
		fill[cellOf[k]]++;
	}
	t.ents.resize(n);
	int a = 0;
	for (int k = 0; k < n; k++) if (!ok[k]) t.ents[a++] = list[k];
	std::vector<int> at(gx * gy);
	for (int c = 0; c < gx * gy; c++)
	{
		at[c] = a;
		if (fill[c] == 0) continue;
		ThingCell tc;
		tc.first = a; tc.count = fill[c]; tc.frame = tc.ver = -1; tc.hidden = 0;
		t.cells.push_back(tc);
		a += fill[c];
	}
	std::vector<TBox> cb(gx * gy, TBox{ DBL_MAX, DBL_MAX, -DBL_MAX, -DBL_MAX, DBL_MAX, -DBL_MAX });
	for (int k = 0; k < n; k++)
	{
		const int c = cellOf[k];
		if (c < 0) continue;
		t.ents[at[c]++] = list[k];
		TBox& b = cb[c];
		b.x1 = std::min(b.x1, boxes[k].x1); b.y1 = std::min(b.y1, boxes[k].y1); b.x2 = std::max(b.x2, boxes[k].x2); b.y2 = std::max(b.y2, boxes[k].y2);
		b.zb = std::min(b.zb, boxes[k].zb); b.zt = std::max(b.zt, boxes[k].zt);
	}
	int ci = 0;
	for (int c = 0; c < gx * gy; c++)
		if (fill[c] > 0) { ThingCell& tc = t.cells[ci++]; store(cb[c], tc.x1, tc.y1, tc.x2, tc.y2, tc.zbot, tc.ztop); }
}

static inline bool BoxHidden(float x1, float y1, float x2, float y2, float zb, float zt)
{
	return CullOutside(x1, y1, x2, y2, zb, zt) || CullBelow(x1, y1, x2, y2, zt, true);
}

static bool CellHidden(ThingCell& c)
{
	if (c.frame == SK.frame && c.ver == SK.horizon) return c.hidden;
	c.frame = SK.frame; c.ver = SK.horizon;
	return c.hidden = BoxHidden(c.x1, c.y1, c.x2, c.y2, c.zbot, c.ztop);
}

// would CullThing hide every thing touching the sector, now
static bool ThingsHidden(sector_t* s)
{
	SecThings& t = SK.things[s->Index()];
	if (t.frame == SK.frame && t.ver == SK.horizon) return t.hidden;
	if (t.stamp != gametic) SecThingsBound(s, t);
	bool hidden;
	if (t.never) hidden = false;
	else if (t.empty || BoxHidden(t.x1, t.y1, t.x2, t.y2, t.zbot, t.ztop)) hidden = true;
	else if (t.cells.empty()) hidden = false;
	else
	{
		hidden = true;
		for (auto& c : t.cells) if (!CellHidden(c)) { hidden = false; break; }
	}
	t.frame = SK.frame; t.ver = SK.horizon; t.hidden = hidden;
	return hidden;
}

// HWDrawInfo::RenderThings for a sector reached by the walk. A sector with
// cells gives GZDoom only the things of cells that are not hidden, in the order
// of its list: the others would only give sprites that cannot be seen.
static void RenderSectorThings(HWDrawInfo* di, subsector_t* sub, sector_t* sector, sector_t* fakesector)
{
	static std::vector<std::pair<int, AActor*>> cand;
	static std::vector<msecnode_t> chain;
	if (!SK.on || sector->sectorportal_thinglist != nullptr) { di->RenderThings(sub, fakesector); return; }
	SecThings& t = SK.things[sector->Index()];
	if (t.stamp != gametic) SecThingsBound(sector, t);
	if (t.cells.empty()) { pvs.thingsSeen += t.ents.empty() ? 0 : 0; di->RenderThings(sub, fakesector); return; }
	cand.clear();
	cand.insert(cand.end(), t.ents.begin(), t.ents.begin() + t.nalways);
	for (auto& c : t.cells)
		if (!CellHidden(c)) cand.insert(cand.end(), t.ents.begin() + c.first, t.ents.begin() + c.first + c.count);
	pvs.thingsSeen += cand.size();
	pvs.cellSkipped += t.ents.size() - cand.size();
	if (cand.empty()) return;
	std::sort(cand.begin(), cand.end(), [](const std::pair<int, AActor*>& x, const std::pair<int, AActor*>& y) { return x.first < y.first; });
	chain.resize(cand.size());
	for (size_t k = 0; k < cand.size(); k++)
	{
		chain[k] = msecnode_t();
		chain[k].m_sector = sector;
		chain[k].m_thing = cand[k].second;
		chain[k].m_snext = k + 1 < cand.size() ? &chain[k + 1] : nullptr;
	}
	msecnode_t* list = sector->touching_renderthings;
	sector->touching_renderthings = &chain[0];
	di->RenderThings(sub, fakesector);
	sector->touching_renderthings = list;
}

static inline bool SkipPartIn(int lo, int hi)
{
	if (SK.part.empty()) return false;
	auto it = std::lower_bound(SK.part.begin(), SK.part.end(), lo);
	return it != SK.part.end() && *it < hi;
}

// a hidden subsector, lightly: what WalkSubsector does for it, except reaching
// its sector (its things are hidden, see SkipHidden)
static void LightLeaf(HWDrawInfo* di, subsector_t* sub)
{
	sector_t* sector = sub->sector;
	if (!sector) return;
	if (!di->CurrentMapSections[sub->mapsection]) return;
	if (sub->flags & SSECF_POLYORG) return;
	if (di->mClipper->IsBlocked()) return;
	auto Level = di->Level;
	const int subi = sub->Index();
	const uint8_t bits = SK.leafBits[subi];
	const bool particles = gl_render_things && (sub->sprites.Size() > 0 || Level->ParticlesInSubsec[subi] != NO_PARTICLE);
	if (!(bits & 2) && !((bits & 4) && !frameSky) && !particles) return;
	pvs.lightSubs++;
	sector_t* fakesector = (!sector->GetHeightSec() || sector->heightsec == sector) ? sector : hw_FakeFlat(sector, di->in_area, false);
	if (particles) di->RenderParticles(sub, fakesector);
	const bool changed = WalkList(di, sub, subi, fakesector, true);
	if (!(sector->MoreFlags & SECMF_DRAWN))
	{
		sector->MoreFlags |= SECMF_DRAWN;
		SkipSectorDrawn(sector);
	}
	if (changed) RebuildList(sub, subi);
}

static void LightWalk(HWDrawInfo* di, void* node)
{
	while (!((size_t)node & 1))
	{
		node_t* bsp = (node_t*)node;
		const int ni = bsp->Index();
		if (SK.interest[ni] == 0 && (frameSky || SK.sky[ni] == 0) && !SkipPartIn(SK.lo[ni], SK.hi[ni])) return;
		int side = R_PointOnSide(di->viewx, di->viewy, bsp);
		LightWalk(di, bsp->children[side]);
		side ^= 1;
		if (!di->mClipper->CheckBox(bsp->bbox[side]))
		{
			if (!(di->no_renderflags[bsp->Index()] & SSRF_SEEN)) return;
		}
		node = bsp->children[side];
	}
	LightLeaf(di, (subsector_t*)((uint8_t*)node - 1));
}

// a hidden node: walk it lightly when that is the same (see above)
static bool SkipHidden(HWDrawInfo* di, node_t* bsp)
{
	if (!SK.on) return false;
	const int ni = bsp->Index();
	if (SK.special[ni] != 0) { pvs.sfSpecial++; return false; }
	auto Level = di->Level;
	const int* sec = &SK.secList[SK.secFirst[ni]];
	const int nsec = SK.secCount[ni];
	if (gl_render_things)
	{
		for (int k = 0; k < nsec; k++)
		{
			sector_t* s = &Level->sectors[sec[k]];
			if (s->validcount == validcount || (s->touching_renderthings == nullptr && s->sectorportal_thinglist == nullptr)) continue;
			if (s->sectorportal_thinglist != nullptr || !ThingsHidden(s)) { pvs.sfThings++; return false; }
		}
	}
	if (pv_walkcheck)
		for (int k = 0; k < nsec; k++) if (Level->sectors[sec[k]].validcount != validcount) SK.skipStamp[sec[k]] = validcount;
	pvs.skipNodes++;
	LightWalk(di, bsp);
	return true;
}

static void SkipBegin(HWDrawInfo* di)
{
	auto Level = di->Level;
	SK.on = CF.on && pv_cullskip && SK.level == Level && W.level == Level && !SK.leafBits.empty() && pv_cullmax < 0 && !TD.active && Level->Polyobjects.Size() == 0;
	if (!SK.on) return;
	SK.frame++;
	// subsectors that may have particles or visual thinkers (P_FindParticleSubsectors gave them theirs)
	SK.part.clear();
	for (uint16_t i = Level->ActiveParticles; i != NO_PARTICLE; i = Level->Particles[i].tnext)
		if (Level->Particles[i].subsector != nullptr) SK.part.push_back(SK.dfs[Level->Particles[i].subsector->Index()]);
	for (auto sp = Level->VisualThinkerHead; sp != nullptr; sp = sp->GetNext())
		if (sp->PT.subsector != nullptr) SK.part.push_back(SK.dfs[sp->PT.subsector->Index()]);
	std::sort(SK.part.begin(), SK.part.end());
}

// HWDrawInfo::DoSubsector + AddLines
static bool cullHidden = false;		// walking a node that is hidden as a whole

static void WalkSubsector(HWDrawInfo* di, subsector_t* sub)
{
	sector_t* sector = sub->sector;
	if (!sector) return;
	if (!di->CurrentMapSections[sub->mapsection]) return;
	if (sub->flags & SSECF_POLYORG) return;
	// (SSRF_SEEN is only set by sector portal coverage, which is not used here)
	if (di->mClipper->IsBlocked()) return;
	bool hidden = false;
	if (CF.on && !C.leaf[sub->Index()].inf)
	{
		hidden = cullHidden || CullHidden((uint8_t*)sub + 1);
		if (hidden) pvs.culledSubs++;
	}
	// hidden, nothing to process in full and no things that could be seen: lightly
	if (hidden && SK.on && !(SK.leafBits[sub->Index()] & 1) && sector->sectorportal_thinglist == nullptr
		&& (sector->validcount == validcount || sector->touching_renderthings == nullptr || !gl_render_things || ThingsHidden(sector)))
	{
		if (pv_walkcheck && sector->validcount != validcount) SK.skipStamp[sector->Index()] = validcount;
		LightLeaf(di, sub);
		return;
	}
	if (hidden && SK.on)
	{
		const int si = sub->Index();
		if (SK.leafBits[si] & 1)
		{
			if (W.dirty[si]) pvs.hfDirty++;
			else if (sub->render_sector != nullptr && B.transOwner[SectorOwner(sub->render_sector->Index())]) pvs.hfTrans++;
			else pvs.hfOther++;
		}
		else pvs.hfThings++;
	}

	auto Level = di->Level;
	// hw_FakeFlat returns the sector itself unless it has a Transfer_Heights control sector
	sector_t* fakesector = (!sector->GetHeightSec() || sector->heightsec == sector) ? sector : hw_FakeFlat(sector, di->in_area, false);

	if (gl_render_things && (sub->sprites.Size() > 0 || Level->ParticlesInSubsec[sub->Index()] != NO_PARTICLE))
		di->RenderParticles(sub, fakesector);

	if (sub->polys != nullptr)
	{
		// AddPolyobjs: the subsector's own segs and the polyobject's, in a mini BSP
		if (sub->BSP == nullptr || sub->BSP->bDirty) sub->BuildPolyBSP();
		if (sub->BSP->Nodes.Size() == 0)
		{
			subsector_t* ps = &sub->BSP->Subsectors[0];
			seg_t* line = ps->firstline;
			for (int count = ps->numlines; count--; line++)
				if (line->linedef) WalkLine(di, line, sub, fakesector);
		}
		else WalkPolyNode(di, &sub->BSP->Nodes.Last(), sub, fakesector);
	}
	else
	{
		int subi = sub->Index();
		if (W.dirty[subi]) RebuildList(sub, subi);
		if (WalkList(di, sub, subi, fakesector, hidden)) RebuildList(sub, subi);
	}

	if (sector->validcount != validcount)
	{
		sector->validcount = validcount;
		if (!(sector->MoreFlags & SECMF_DRAWN))
		{
			sector->MoreFlags |= SECMF_DRAWN;
			SkipSectorDrawn(sector);
		}
		pvs.secs++;
		if (gl_render_things && (sector->touching_renderthings || sector->sectorportal_thinglist))
		{
			// all hidden: the sprites they would give cannot be seen
			if (hidden && SK.on && sector->sectorportal_thinglist == nullptr && ThingsHidden(sector)) pvs.skipThings++;
			else RenderSectorThings(di, sub, sector, fakesector);
		}
	}
	pvs.subs++;
	if (hidden)
	{
		HiddenSubsector(di, sub, sector, fakesector);
		return;
	}
	MarkSubsector(di, sub, sector, fakesector);
	if (CF.on) CullLeafWalls(sub);
}

// HWDrawInfo::RenderBSPNode
static void WalkNode(HWDrawInfo* di, void* node)
{
	while (!((size_t)node & 1))
	{
		node_t* bsp = (node_t*)node;
		if (cullHidden && SkipHidden(di, bsp)) return;
		pvs.nodes++;
		int side = R_PointOnSide(di->viewx, di->viewy, bsp);
		WalkNode(di, bsp->children[side]);
		side ^= 1;
		if (!di->mClipper->CheckBox(bsp->bbox[side]))
		{
			if (!(di->no_renderflags[bsp->Index()] & SSRF_SEEN)) return;
		}
		node = bsp->children[side];
		if (CF.on && !cullHidden && !((size_t)node & 1) && CullHidden(node))
		{
			pvs.culledTrees++;
			cullHidden = true;
			WalkNode(di, node);
			cullHidden = false;
			return;
		}
	}
	WalkSubsector(di, (subsector_t*)((uint8_t*)node - 1));
}

static bool CanWalk(HWDrawInfo* di)
{
	auto& vp = di->Viewpoint;
	return !pv_gzwalk && W.level == di->Level && di->Level->nodes.Size() > 0 && di->mClipPortal == nullptr && di->mCurrentPortal == nullptr
		&& !vp.IsAllowedOoB() && !vp.IsOrtho();
}

// HWDrawInfo::RenderBSP
static void Walk(HWDrawInfo* di, bool drawpsprites)
{
	auto& vp = di->Viewpoint;
	ClearDitherTargets();
	di->viewx = FLOAT2FIXED(vp.Pos.X);
	di->viewy = FLOAT2FIXED(vp.Pos.Y);
	validcount++;
	double tw = emscripten_get_now();
	CullBegin(di);
	SkipBegin(di);
	cullHidden = false;
	WalkNode(di, di->Level->HeadNode());
	cullLastOn = CF.on;
	CF.on = false;
	pvs.walk += emscripten_get_now() - tw;
	if (drawpsprites) di->PreparePlayerSprites(vp.sector, di->in_area);
}

// ---------------------------------------------------------------------------
// GZDoom's render hacks for missing textures add subsectors' planes to sectors
// (AddOtherFloorPlane), each drawn as its own triangle fan: hundreds of draws a
// frame on some maps. A run of them with the same lights goes out as one draw
// of the same triangles in the same order (HWFlat::DrawOtherPlanes, hooked).
// ---------------------------------------------------------------------------

CVAR(Bool, pv_mergeplanes, true, 0)

static void MergeOtherPlanes(TMap<int, gl_subsectorrendernode*>& planes)
{
	auto vd = screen->mVertexData;
	auto tris = [](const gl_subsectorrendernode* n) { return n->sub->numlines >= 3 ? 3 * (n->sub->numlines - 2) : 0u; };
	TMap<int, gl_subsectorrendernode*>::Iterator it(planes);
	TMap<int, gl_subsectorrendernode*>::Pair* pair;
	while (it.NextPair(pair))
	{
		for (gl_subsectorrendernode* node = pair->Value; node != nullptr; node = node->next)
		{
			unsigned total = tris(node);
			int run = 1;
			gl_subsectorrendernode* end = node->next;
			for (; end != nullptr && end->lightindex == node->lightindex; end = end->next, run++) total += tris(end);
			if (run < 2 || total == 0) continue;
			auto alloc = vd->AllocVertices(total);
			FFlatVertex* out = alloc.first;
			for (gl_subsectorrendernode* n = node; n != end; n = n->next)
			{
				const FFlatVertex* fan = vd->GetBuffer(n->vertexindex);
				for (unsigned i = 1; i + 1 < n->sub->numlines; i++) { *out++ = fan[0]; *out++ = fan[i]; *out++ = fan[i + 1]; }
			}
			node->vertexindex = alloc.second;
			node->vertexcount = (int)total;
			node->next = end;
			pvs.mergedPlanes += run;
		}
	}
}

void PV_MergeOtherPlanes(HWDrawInfo* di)
{
	if (!pv_mergeplanes) return;
	MergeOtherPlanes(di->otherFloorPlanes);
	MergeOtherPlanes(di->otherCeilingPlanes);
}

// pv_walkcheck: GZDoom's walk from the same start; compare what both changed
struct WalkCheckState
{
	std::vector<uint8_t> mapped, drawnSub, drawnSec;
	area_t area = area_default;
	void Save(FLevelLocals* L, area_t a)
	{
		mapped.resize(L->lines.Size()); drawnSub.resize(L->subsectors.Size()); drawnSec.resize(L->sectors.Size());
		for (unsigned i = 0; i < L->lines.Size(); i++) mapped[i] = (L->lines[i].flags & ML_MAPPED) != 0;
		for (unsigned i = 0; i < L->subsectors.Size(); i++) drawnSub[i] = (L->subsectors[i].flags & SSECMF_DRAWN) != 0;
		for (unsigned i = 0; i < L->sectors.Size(); i++) drawnSec[i] = (L->sectors[i].MoreFlags & SECMF_DRAWN) != 0;
		area = a;
	}
	void Restore(FLevelLocals* L) const
	{
		for (unsigned i = 0; i < L->lines.Size(); i++) if (!mapped[i]) L->lines[i].flags &= ~ML_MAPPED;
		for (unsigned i = 0; i < L->subsectors.Size(); i++) if (!drawnSub[i]) L->subsectors[i].flags &= ~SSECMF_DRAWN;
		for (unsigned i = 0; i < L->sectors.Size(); i++) if (!drawnSec[i]) L->sectors[i].MoreFlags &= ~SECMF_DRAWN;
	}
};

static void WalkCheck(HWDrawInfo* di, const WalkCheckState& before, int ourValid)
{
	auto L = di->Level;
	auto& vp = di->Viewpoint;
	WalkCheckState ours;
	ours.Save(L, di->in_area);
	std::vector<uint8_t> reached(L->sectors.Size());
	for (unsigned i = 0; i < L->sectors.Size(); i++) reached[i] = L->sectors[i].validcount == ourValid;
	// rerun with GZDoom's walk from the same start
	before.Restore(L);
	di->in_area = before.area;
	di->mClipper->Clear();
	angle_t a1 = di->FrustumAngle();
	di->mClipper->SafeAddClipRangeRealAngles(vp.Angles.Yaw.BAMs() + a1, vp.Angles.Yaw.BAMs() - a1);
	bool things = gl_render_things;
	gl_render_things = false;
	quietSky = false;
	pvBenchQuiet = true;
	double t0 = emscripten_get_now();
	di->RenderBSP(L->HeadNode(), false);
	pvs.gzwalk += emscripten_get_now() - t0;
	pvBenchQuiet = false;
	gl_render_things = things;
	int dSec = 0, dLine = 0, dSub = 0, dDrawn = 0, firstSec = -1, firstLine = -1;
	for (unsigned i = 0; i < L->sectors.Size(); i++)
	{
		bool gz = L->sectors[i].validcount == validcount;
		// (a sector of a hidden node walked lightly is not reached: its things were hidden)
		if (gz != (bool)reached[i] && !(gz && SK.skipStamp.size() == L->sectors.Size() && SK.skipStamp[i] == ourValid)) { dSec++; if (firstSec < 0) firstSec = i; }
		if (((L->sectors[i].MoreFlags & SECMF_DRAWN) != 0) != (bool)ours.drawnSec[i]) dDrawn++;
	}
	for (unsigned i = 0; i < L->lines.Size(); i++)
		if (((L->lines[i].flags & ML_MAPPED) != 0) != (bool)ours.mapped[i]) { dLine++; if (firstLine < 0) firstLine = i; }
	for (unsigned i = 0; i < L->subsectors.Size(); i++)
		if (((L->subsectors[i].flags & SSECMF_DRAWN) != 0) != (bool)ours.drawnSub[i]) dSub++;
	static int reports = 0;
	if (dSec || dLine || dSub || dDrawn || di->in_area != ours.area || quietSky != frameSky)
	{
		if (reports++ < 20)
			Printf("pv_walkcheck: DIFFERENT at (%.0f,%.0f) angle %.0f: sectors %d (first %d), mapped lines %d (first %d), drawn subsectors %d, drawn sectors %d, area %d vs %d, sky %d vs %d\n",
				vp.Pos.X, vp.Pos.Y, vp.Angles.Yaw.Degrees(), dSec, firstSec, dLine, firstLine, dSub, dDrawn, (int)ours.area, (int)di->in_area, (int)frameSky, (int)quietSky);
	}
	else pvs.walkok++;
	pvs.walkchecks++;
	// keep the union (equal when the check passes)
	for (unsigned i = 0; i < L->lines.Size(); i++) if (ours.mapped[i]) L->lines[i].flags |= ML_MAPPED;
	for (unsigned i = 0; i < L->subsectors.Size(); i++) if (ours.drawnSub[i]) L->subsectors[i].flags |= SSECMF_DRAWN;
	for (unsigned i = 0; i < L->sectors.Size(); i++) if (ours.drawnSec[i]) L->sectors[i].MoreFlags |= SECMF_DRAWN;
	di->in_area = ours.area;
	// subsector lists depend on these flags: when GZDoom's walk marked more, they
	// are all rebuilt (when the check passed, nothing changed, and the hidden nodes
	// walked lightly in the next frames are checked as well)
	if (dLine || dSub || dDrawn)
	{
		std::fill(W.dirty.begin(), W.dirty.end(), 1);
		SkipRecountAll();
	}
}

// HWDrawInfo::CreateScene, minus building walls and flats (they are in the
// vertex buffers already, except for the sides and sectors GZDoom still
// processes: see PV_BspLine and MarkSubsector).
static void CreateScene(HWDrawInfo* di, bool drawpsprites)
{
	auto& vp = di->Viewpoint;
	angle_t a1 = di->FrustumAngle();
	di->mClipper->SafeAddClipRangeRealAngles(vp.Angles.Yaw.BAMs() + a1, vp.Angles.Yaw.BAMs() - a1);
	vp.FrustAngle = a1;
	if (vp.IsAllowedOoB())
	{
		double a2 = 20.0 + 0.5 * vp.FieldOfView.Degrees();
		if (a2 > 179.0) a2 = 179.0;
		double pitchmult = !!(portalState.PlaneMirrorFlag & 1) ? -1.0 : 1.0;
		di->vClipper->SafeAddClipRangeDegPitches(pitchmult * vp.HWAngles.Pitch.Degrees() - a2, pitchmult * vp.HWAngles.Pitch.Degrees() + a2);
		vp.PitchSin *= pitchmult;
	}
	portalState.StartFrame();
	screen->mVertexData->Map();
	screen->mLights->Map();
	screen->mBones->Map();
	SetupThingCone(di);
	BeginVisible();
	frameSky = false;
	pv_bsp_skip = true;
	if (CanWalk(di))
	{
		WalkCheckState before;
		bool check = pv_walkcheck && di->Level->sectors.Size() > 0;
		if (check) before.Save(di->Level, di->in_area);
		Walk(di, drawpsprites);
		if (check) WalkCheck(di, before, validcount);
	}
	else di->RenderBSP(di->Level->HeadNode(), drawpsprites);
	pv_bsp_skip = false;
	visCollect = false;
	// HWDrawInfo::CreateScene: the hacks for missing textures and open
	// sectors, from what the walk recorded
	di->HandleMissingTextures(di->in_area);
	di->HandleHackedSubsectors();
	di->PrepareUnhandledMissingTextures();
	di->DispatchRenderHacks();
	screen->mLights->Unmap();
	screen->mBones->Unmap();
	screen->mVertexData->Unmap();
}

//==========================================================================
//
// Entry from HWDrawInfo::DrawScene (patched): returns true when the scene
// was drawn here.
//
//==========================================================================

static bool jsReady()
{
	return EM_ASM_INT({ return (Module.pvDraw && Module.pvReady) ? 1 : 0; }) != 0;
}

bool PV_DrawScene(HWDrawInfo* di, int drawmode)
{
	if (!pv_fast || di->Level == nullptr || !jsReady()) return false;
	if (drawmode != DM_MAINVIEW && drawmode != DM_PORTAL) return false;
	auto Level = di->Level;
	if (drawmode == DM_MAINVIEW && pvDepth == 0)
	{
		if (!B.built || B.level != Level || B.serial != pv_level_serial || B.lm != di->lightmode)
		{
			BuildLevel(di);
			Fs[0].recsDirty = 1;
			Fs[0].texfilter = gl_texture_filter;
			Fs[0].aniso = gl_texture_filter_anisotropic;
			EM_ASM({ Module.pvNewLevel($0); }, (int)(uintptr_t)&Fs[0]);
		}
		UpdateLevel(di);
	}
	else if (!B.built || B.level != Level || pvDepth == 0 || pvDepth >= MAXDEPTH) return false;

	auto& vp = di->Viewpoint;
	auto& state = *screen->RenderState();
	const int depth = pvDepth;
	PVFrame& F = Fs[depth];
	SpriteBuf& S = sbuf[depth];
	pvDepth++;
	pvs.frames += depth == 0;

	double tb = emscripten_get_now();
	if (vp.camera != nullptr)
	{
		ActorRenderFlags savedflags = vp.camera->renderflags;
		CreateScene(di, drawmode == DM_MAINVIEW);
		vp.camera->renderflags = savedflags;
	}
	else CreateScene(di, false);
	VisOut& V = EndVisible(depth);
	const bool sceneSky = frameSky;
	pvs.bsp += emscripten_get_now() - tb;
	if (depth == 0) { pvs.visTris += V.idx.size() / 3; pvs.visOwners += V.owners.size(); pvs.skyViews += sceneSky; }
	F.visIdx = (int)(uintptr_t)V.idx.data(); F.nVisIdx = (int)V.idx.size();
	F.visGroups = (int)(uintptr_t)V.groups.data(); F.visSerial = V.serial;
	const int nStatic = (int)(B.recs.size() / REC), nDyn = (int)(D.recs.size() / REC);
	static std::vector<TEntry> seq;
	double ts = emscripten_get_now();
	SortTranslucent(di, seq);
	pvs.sort += emscripten_get_now() - ts;
	EmitSprites(di, F, S, nStatic + nDyn, seq);

	// HWDrawInfo::DrawScene's RenderFirstSkyPortal: GZDoom has a sky only when
	// a sky wall is in view, else the background stays the clear color. A sky
	// portal of a side GZDoom processed itself is drawn by GZDoom (its first
	// sky portal, then the depth of its walls); otherwise the dome is drawn
	// here and pvdraw.js draws the sky walls' depth.
	if (!portalState.RenderFirstSkyPortal(depth, di, state) && sceneSky) DrawSky(di, state);

	memcpy(F.proj, di->VPUniforms.mProjectionMatrix.get(), 16 * sizeof(float));
	memcpy(F.view, di->VPUniforms.mViewMatrix.get(), 16 * sizeof(float));
	F.cam[0] = di->VPUniforms.mCameraPos.X; F.cam[1] = di->VPUniforms.mCameraPos.Y; F.cam[2] = di->VPUniforms.mCameraPos.Z; F.cam[3] = 0;
	F.globvis = di->VPUniforms.mGlobVis;
	F.fogradial = gl_fogmode == 2;
	F.banded = (di->VPUniforms.mPalLightLevels & 0xff) != 0;
	F.recs = (int)(uintptr_t)B.recs.data();
	F.nRecs = nStatic;
	F.texfilter = gl_texture_filter;
	F.aniso = gl_texture_filter_anisotropic;
	F.timer = (float)((double)(screen->FrameTime - state.firstFrame) / 1000.);
	F.extralight = (float)getExtraLight();
	F.clip[0] = di->VPUniforms.mClipLine.X; F.clip[1] = di->VPUniforms.mClipLine.Y;
	F.clip[2] = di->VPUniforms.mClipLine.Z; F.clip[3] = di->VPUniforms.mClipLine.W;
	F.mirror = (portalState.MirrorFlag ^ portalState.PlaneMirrorFlag) & 1;
	F.depth = depth;
	F.dynVerts = (int)(uintptr_t)D.verts.data(); F.nDynVerts = (int)D.verts.size();
	F.dynIdx = (int)(uintptr_t)D.idx.data(); F.nDynIdx = (int)D.idx.size();
	F.dynGroups = (int)(uintptr_t)D.groups.data(); F.nDynGroups = (int)D.groups.size() / 5;
	F.dynRecs = (int)(uintptr_t)D.recs.data(); F.nDynRecs = nDyn;
	F.dynSerial = D.serial;
	F.recRuns = (int)(uintptr_t)B.recRuns.data(); F.nRecRuns = depth == 0 ? (int)B.recRuns.size() / 2 : 0;
	F.vertRuns = (int)(uintptr_t)B.vertRuns.data(); F.nVertRuns = depth == 0 ? (int)B.vertRuns.size() / 2 : 0;
	F.verts = (int)(uintptr_t)B.verts.data();
	F.animMap = (int)(uintptr_t)animMap.data(); F.nAnimMap = (int)animMap.size() / 2; F.animSerial = animSerial;

	// opaque world + opaque sprites
	F.pass = 0;
	F.sprFirst = F.sprCount = 0;
	EM_ASM({ Module.pvDraw($0); }, (int)(uintptr_t)&F);
	F.recsDirty = 0;

	GZDoomState(state);
	DrawRenderHacks(di, state);
	DrawLit(di, state);
	// models stay with GZDoom's own renderer
	if (di->drawlists[GLDL_MODELS].Size() > 0)
	{
		state.SetRenderStyle(STYLE_Source);
		state.AlphaFunc(Alpha_GEqual, gl_mask_threshold);
		di->drawlists[GLDL_MODELS].Draw(di, state, false);
	}
	// decals (HWDrawInfo::RenderScene, part 4)
	if (di->Decals[0].Size() > 0)
	{
		state.SetRenderStyle(STYLE_Translucent);
		state.SetDepthFunc(DF_LEqual);
		di->DrawDecals(state, di->Decals[0]);
		di->Decals[0].Clear();
		state.SetDepthFunc(DF_Less);
		state.SetDepthMask(true);
	}

	// portals: after the opaque objects, before the translucent ones (HWDrawInfo::DrawScene)
	double tp = emscripten_get_now();
	portalState.EndFrame(di, state);
	pvs.portals += emscripten_get_now() - tp;

	// translucent pass (HWDrawInfo::RenderTranslucent): GZDoom's border list,
	// then its sorted list, with runs of translucent sprites drawn here
	auto translucentState = [&]()
	{
		state.AlphaFunc(Alpha_GEqual, gl_mask_sprite_threshold);
		state.SetRenderStyle(STYLE_Translucent);
		state.EnableBrightmap(true);
	};
	translucentState();
	di->drawlists[GLDL_TRANSLUCENTBORDER].Draw(di, state, true);
	state.SetDepthMask(false);
	state.ClearClipSplit();
	state.EnableClipDistance(1, true);
	state.EnableClipDistance(2, true);
	auto& tl = di->drawlists[GLDL_TRANSLUCENT];
	for (auto& sg : S.segs)
	{
		if (sg.kind == 0)
		{
			F.pass = 1;
			F.sprFirst = sg.a; F.sprCount = sg.n;
			EM_ASM({ Module.pvDraw($0); }, (int)(uintptr_t)&F);
			GZDoomState(state);
			translucentState();
			state.SetDepthMask(false);
		}
		else
		{
			state.SetClipSplit(sg.lo, sg.hi);
			tl.DoDraw(di, state, true, sg.a);
			pvs.transItems++;
		}
	}
	state.EnableClipDistance(1, false);
	state.EnableClipDistance(2, false);
	state.ClearClipSplit();
	state.EnableBrightmap(false);
	state.AlphaFunc(Alpha_GEqual, 0.5f);
	state.SetDepthMask(true);
	state.SetRenderStyle(STYLE_Translucent);
	pvDepth--;
	return true;
}

//==========================================================================
//
// JavaScript API
//
//==========================================================================

extern "C" {

EMSCRIPTEN_KEEPALIVE int pv_verts() { return (int)(uintptr_t)B.verts.data(); }
EMSCRIPTEN_KEEPALIVE int pv_nverts() { return (int)B.verts.size(); }
EMSCRIPTEN_KEEPALIVE int pv_idx() { return (int)(uintptr_t)B.idx.data(); }
EMSCRIPTEN_KEEPALIVE int pv_nidx() { return (int)B.idx.size(); }
EMSCRIPTEN_KEEPALIVE int pv_groups() { return (int)(uintptr_t)B.groups.data(); }
EMSCRIPTEN_KEEPALIVE int pv_ngroups() { return (int)B.groups.size() / 5; }
EMSCRIPTEN_KEEPALIVE int pv_ntex() { return (int)texs.size(); }

// texture info: w, h, sprite
static int texinfo[4];
EMSCRIPTEN_KEEPALIVE int pv_texinfo(int id)
{
	if (id < 0 || id >= (int)texs.size()) return 0;
	texinfo[0] = texs[id].w; texinfo[1] = texs[id].h; texinfo[2] = texs[id].sprite; texinfo[3] = 0;
	return (int)(uintptr_t)texinfo;
}

// RGBA pixels of a texture (valid until the next call)
static std::vector<uint8_t> pixels;
EMSCRIPTEN_KEEPALIVE int pv_texpixels(int id)
{
	if (id < 0 || id >= (int)texs.size()) return 0;
	auto& t = texs[id];
	FTexture* src = t.layer ? t.layer : t.tex->GetTexture();
	FTextureBuffer tb = src->CreateTexBuffer(t.translation, t.flags | CTF_ProcessData);
	if (!tb.mBuffer) return 0;
	t.w = tb.mWidth; t.h = tb.mHeight;
	size_t n = (size_t)tb.mWidth * tb.mHeight;
	pixels.resize(n * 4);
	const uint8_t* s = tb.mBuffer;
	uint8_t* d = pixels.data();
	for (size_t i = 0; i < n; i++, s += 4, d += 4) { d[0] = s[2]; d[1] = s[1]; d[2] = s[0]; d[3] = s[3]; }
	return (int)(uintptr_t)pixels.data();
}

EMSCRIPTEN_KEEPALIVE void pv_exec(const char* cmd)
{
	AddCommandString(cmd);
}

}

// the launcher's "Uncapped frame rate" (PVDraw.setUncapped, paced by the GPU)
CCMD(pv_uncap)
{
	if (!EM_ASM_INT({ return window.PVDraw && PVDraw.setUncapped && PVDraw.setUncapped(true) ? 1 : 0; }))
		emscripten_set_main_loop_timing(EM_TIMING_SETIMMEDIATE, 0);
	Printf("pv: frame rate uncapped\n");
}

CCMD(pv_cap)
{
	if (!EM_ASM_INT({ return window.PVDraw && PVDraw.setUncapped && PVDraw.setUncapped(false) ? 1 : 0; }))
		emscripten_set_main_loop_timing(EM_TIMING_RAF, 1);
	Printf("pv: frame rate capped to the display\n");
}

// pv_lines x y [radius]: what HWWall::Process produces for the sides near a point
CCMD(pv_lines)
{
	if (argv.argc() < 3) { Printf("pv_lines x y [radius]\n"); return; }
	double px = atof(argv[1]), py = atof(argv[2]), rad = argv.argc() > 3 ? atof(argv[3]) : 256.0;
	auto Level = primaryLevel;
	HWMeshHelper mh;
	HWWallDispatcher disp(Level, &mh, getRealLightmode(Level, true));
	auto show = [](const char* what, HWWall& w) {
		Printf("    %s type %d tex %s z %.0f..%.0f / %.0f..%.0f flags %x portal %d/%d light %d%s\n", what, w.type,
			w.texture ? w.texture->GetName().GetChars() : "-", w.zbottom[0], w.ztop[0], w.zbottom[1], w.ztop[1], w.flags, w.portaltype, w.portalplane,
			w.lightlevel, w.lightlist ? " (split)" : "");
	};
	int shown = 0;
	ProcessScope scope;
	for (auto& side : Level->sides)
	{
		line_t* ln = side.linedef;
		if (!ln) continue;
		DVector2 a = ln->v1->fPos(), b = ln->v2->fPos(), d = b - a, q(px, py);
		double t = d.LengthSquared() > 0 ? clamp(((q - a) | d) / d.LengthSquared(), 0.0, 1.0) : 0.0;
		if ((a + d * t - q).Length() > rad) continue;
		side_t* other = ln->sidedef[0] == &side ? ln->sidedef[1] : ln->sidedef[0];
		Printf("line %d side %d: sec %d back %d segs %d flags %x special %d (%.0f,%.0f)-(%.0f,%.0f)%s\n", ln->Index(), side.Index(),
			side.sector ? side.sector->sectornum : -1, other && other->sector ? other->sector->sectornum : -1, side.numsegs, ln->flags, ln->special, a.X, a.Y, b.X, b.Y,
			B.built && B.ownerDyn.size() > (size_t)side.Index() && B.ownerDyn[side.Index()] ? " [dynamic]" : "");
		if (++shown > 60) { Printf("...\n"); break; }
		ClearMesh(mh);
		unsigned n0 = 0;
		ProcessSide(disp, side);
		for (unsigned i = n0; i < mh.list.Size(); i++) show("wall", mh.list[i]);
		for (unsigned i = 0; i < mh.translucent.Size(); i++) show("trans", mh.translucent[i]);
		for (unsigned i = 0; i < mh.portals.Size(); i++) show("portal", mh.portals[i]);
	}
}

// tests: "pv_freezetime 1" holds the render clock where it is, so animated
// textures, warping and sky scrolling stop and two renderers can be compared
CVAR(Bool, pv_freezetime, false, 0)
uint64_t PV_FrameTime(uint64_t now)
{
	static uint64_t frozen = 0;
	if (!pv_freezetime) { frozen = 0; return now; }
	if (frozen == 0) frozen = now;
	return frozen;
}

CCMD(pv_stats)
{
	double n = pvs.frames > 0 ? pvs.frames : 1;
	Printf("pv_stats over %.0f frames (ms or count per frame): bsp %.3f, emit %.3f (sort %.3f), "
		"update %.3f (per tic %.3f, %.0f checked), refresh %.3f (%.1f owners), lights %.3f, dynamic %.3f, portals %.3f; sprites %.0f; "
		"dynamic owners %d, hot %d/%d, candidates %d/%d; main view draws %.0f of %d static triangles (%.0f owners); GZDoom draws %.1f translucent items, %.1f hack planes, %.1f lit surfaces (%.1f lit owners); %.1f lit sprites, %.1f brightmapped sprites; sky in %.0f%% of frames\n",
		pvs.frames, pvs.bsp / n, pvs.emit / n, pvs.sort / n,
		pvs.update / n, pvs.tic / n, pvs.checked / n, pvs.refresh / n, pvs.owners / n, pvs.lit / n, pvs.dyn / n, pvs.portals / n, pvs.sprites / n,
		(int)D.owners.size(), (int)T.hotSec.size(), (int)T.hotSide.size(), (int)T.candSec.size(), (int)T.candSide.size(),
		pvs.visTris / n, (int)B.idx.size() / 3, pvs.visOwners / n, pvs.transItems / n, pvs.hackFlats / n, pvs.litDraws / n, pvs.litOwners / n, pvs.litSprites / n, pvs.brightSprites / n, 100. * pvs.skyViews / n);
	Printf("pv_stats walk %.3f ms: %.0f nodes, %.0f subsectors (%.0f hidden, %.0f hidden nodes), %.0f sectors; %.0f walls raised the horizon, %.0f sprites culled; culling in %.0f%% of frames; %.0f hack planes merged\n",
		pvs.walk / n, pvs.nodes / n, pvs.subs / n, pvs.culledSubs / n, pvs.culledTrees / n, pvs.secs / n, pvs.occWalls / n, pvs.culledThings / n, 100. * pvs.cullFrames / n, pvs.mergedPlanes / n);
	Printf("pv_stats skip: %.0f hidden nodes walked lightly (%.0f subsectors looked at), things of %.0f hidden sectors skipped; %.0f things of big sectors given to GZDoom, %.0f left out (hidden cells); %.0f segs seen from behind found from their lines%s\n",
		pvs.skipNodes / n, pvs.lightSubs / n, pvs.skipThings / n, pvs.thingsSeen / n, pvs.cellSkipped / n, pvs.backSkipped / n,
		pv_backcheck ? (pvs.backWrong > 0 ? " (WRONG ones found!)" : " (all checked)") : "");
	Printf("pv_stats game tics: %.2f a frame, %.3f ms each: %.3f resetting interpolation, %.3f thinkers\n", pvs.ticks / n, pvs.tickAll / std::max(1.0, pvs.ticks), pvs.tickInterp / std::max(1.0, pvs.ticks), pvs.tickThink / std::max(1.0, pvs.ticks));
	Printf("pv_stats hidden walked in full: %.0f dirty, %.0f translucent, %.0f other special, %.0f things; hidden nodes not skipped: %.0f special, %.0f things\n", pvs.hfDirty / n, pvs.hfTrans / n, pvs.hfOther / n, pvs.hfThings / n, pvs.sfSpecial / n, pvs.sfThings / n);
	if (pvs.walkchecks > 0)
		Printf("pv_walkcheck: %.0f of %.0f frames identical to GZDoom's walk (GZDoom's walk %.3f ms without things)\n",
			pvs.walkok, pvs.walkchecks, pvs.gzwalk / pvs.walkchecks);
	memset(&pvs, 0, sizeof(pvs));
}

CCMD(pv_rebuild)
{
	B.built = 0;
}

// Test helpers. pv_special num [args]: run a line special as the player would
// (doors, lifts, lights...); pv_tags [radius]: tagged sectors near the player;
// pv_portals: sides drawn by GZDoom's portal code.
CCMD(pv_special)
{
	if (argv.argc() < 2) { Printf("pv_special num [arg1..arg5]\n"); return; }
	int a[5] = {};
	for (int i = 0; i < 5 && i + 2 < argv.argc(); i++) a[i] = atoi(argv[i + 2]);
	int r = P_ExecuteSpecial(primaryLevel, atoi(argv[1]), nullptr, players[consoleplayer].mo, false, a[0], a[1], a[2], a[3], a[4]);
	Printf("special %d -> %d\n", atoi(argv[1]), r);
}

CCMD(pv_tags)
{
	auto Level = primaryLevel;
	AActor* mo = players[consoleplayer].mo;
	if (!mo) return;
	double rad = argv.argc() > 1 ? atof(argv[1]) : 1024.0;
	for (auto& sec : Level->sectors)
	{
		int tag = Level->GetFirstSectorTag(&sec);
		bool near = (sec.centerspot - mo->Pos().XY()).Length() <= rad;
		for (auto t : sec.e->XFloor.attached) if ((t->centerspot - mo->Pos().XY()).Length() <= rad) near = true;
		if (tag == 0 || !near) continue;
		Printf("sector %d tag %d at (%.0f,%.0f) floor %.0f ceil %.0f light %d special %d ffloors %d attached %d%s\n", sec.Index(), tag, sec.centerspot.X, sec.centerspot.Y,
			sec.floorplane.ZatPoint(sec.centerspot), sec.ceilingplane.ZatPoint(sec.centerspot), sec.lightlevel, sec.special,
			sec.e->XFloor.ffloors.Size(), sec.e->XFloor.attached.Size(), B.built && B.ownerDyn.size() > (size_t)SectorOwner(sec.Index()) && B.ownerDyn[SectorOwner(sec.Index())] ? " [dynamic]" : "");
	}
}

CCMD(pv_portals)
{
	auto Level = primaryLevel;
	for (int s : B.portalSides)
	{
		side_t& side = Level->sides[s];
		line_t* l = side.linedef;
		Printf("side %d line %d special %d (%.0f,%.0f)-(%.0f,%.0f)\n", s, l->Index(), l->special, l->v1->fX(), l->v1->fY(), l->v2->fX(), l->v2->fY());
	}
}
