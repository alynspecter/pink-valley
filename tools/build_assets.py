"""
Pink Valley web asset builder.

Takes the desktop install (THE_PINK_VALLEY - ENG.pk3 + freedoom2.wad) and writes
browser-friendly, GitHub-friendly (<100 MB per file) game data into site/data/:

  freedoom2.wad  - IWAD with the 31 unused Freedoom maps stripped (MAP01 kept so
                   GZDoom still recognises it as Freedoom: Phase 2)
  pv-core.pk3    - everything except maps and music; model skins capped at
                   MAX_SKIN px, unreferenced duplicate model files dropped, PNGs
                   losslessly recompressed (colour type / palette untouched)
  pv-maps.pk3    - MAPS/ (max deflate)
  pv-music.pk3   - music/ re-encoded from MP3 to Ogg Vorbis
  pv-web.pk3     - small web-only fixes (missing view-border graphics)

Usage:
  python tools/build_assets.py "C:/path/to/Pink Valley" [--music-q 1] [--max-skin 512]

Needs: pillow, imageio-ffmpeg, pyoxipng  (pip install pillow imageio-ffmpeg pyoxipng)
"""
import argparse
import concurrent.futures as cf
import io
import json
import os
import re
import struct
import subprocess
import sys
import tempfile
import time
import zipfile

import imageio_ffmpeg
import oxipng
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'site', 'data')
MOD_NAME = 'THE_PINK_VALLEY - ENG.pk3'

MAP_LUMPS = {b'THINGS', b'LINEDEFS', b'SIDEDEFS', b'VERTEXES', b'SEGS', b'SSECTORS', b'NODES',
             b'SECTORS', b'REJECT', b'BLOCKMAP', b'BEHAVIOR', b'SCRIPTS', b'TEXTMAP', b'ZNODES',
             b'DIALOGUE', b'ENDMAP', b'__EUREKA'}
MAPNAME = re.compile(rb'MAP\d\d$')


def log(*a):
    print(*a, flush=True)


# ---------------------------------------------------------------- IWAD trim
def trim_iwad(src, dst, keep=(b'MAP01',)):
    data = open(src, 'rb').read()
    ident, n, off = struct.unpack('<4sii', data[:12])
    lumps = [struct.unpack('<ii8s', data[off + 16 * i: off + 16 * i + 16]) for i in range(n)]
    out = io.BytesIO()
    out.write(b'\0' * 12)
    directory = []
    skipping = False
    for pos, size, name in lumps:
        nm = name.rstrip(b'\0')
        if MAPNAME.match(nm):
            skipping = nm not in keep
        elif skipping and nm not in MAP_LUMPS:
            skipping = False
        if skipping:
            continue
        lpos = out.tell()
        out.write(data[pos:pos + size])
        directory.append(struct.pack('<ii8s', lpos if size else 0, size, name))
    diroff = out.tell()
    out.write(b''.join(directory))
    buf = bytearray(out.getvalue())
    buf[:12] = struct.pack('<4sii', ident, len(directory), diroff)
    open(dst, 'wb').write(buf)
    log(f'  freedoom2.wad: {len(data)/1e6:.1f} MB -> {len(buf)/1e6:.1f} MB ({n} -> {len(directory)} lumps)')


# ---------------------------------------------------------------- helpers
def png_recompress(b):
    try:
        return oxipng.optimize_from_memory(
            b, level=2, fix_errors=False, force=False,
            bit_depth_reduction=False, color_type_reduction=False,
            palette_reduction=False, grayscale_reduction=False,
            optimize_alpha=False, strip=oxipng.StripChunks.none())
    except Exception:
        return b


def shrink_skin(b, max_px):
    im = Image.open(io.BytesIO(b))
    w, h = im.size
    if max(w, h) <= max_px:
        return b
    s = max_px / max(w, h)
    im = im.resize((max(1, round(w * s)), max(1, round(h * s))), Image.LANCZOS)
    o = io.BytesIO()
    im.save(o, 'PNG')
    return o.getvalue()


def encode_ogg(args):
    name, b, q = args
    ff = imageio_ffmpeg.get_ffmpeg_exe()
    with tempfile.TemporaryDirectory() as td:
        src = os.path.join(td, 'in.bin')
        dst = os.path.join(td, 'out.ogg')
        open(src, 'wb').write(b)
        r = subprocess.run([ff, '-hide_banner', '-loglevel', 'error', '-y', '-i', src,
                            '-vn', '-map_metadata', '-1', '-c:a', 'libvorbis', '-q:a', str(q),
                            '-ar', '44100', dst], capture_output=True)
        if r.returncode != 0 or not os.path.exists(dst):
            return name, b, 'kept (' + r.stderr.decode(errors='replace').strip()[:80] + ')'
        o = open(dst, 'rb').read()
        if len(o) >= len(b):
            return name, b, 'kept (no gain)'
        return name, o, 'ogg'


def audio_kind(b):
    if b[:3] == b'ID3' or (len(b) > 1 and b[0] == 0xFF and (b[1] & 0xE0) == 0xE0):
        return 'mp3'
    if b[:4] == b'RIFF':
        return 'wav'
    return None


def write_pk3(path, entries, level=9):
    """entries: list of (ZipInfo-like name, bytes, compress?)"""
    with zipfile.ZipFile(path, 'w') as z:
        for name, b, comp in entries:
            zi = zipfile.ZipInfo(name, date_time=(2024, 11, 20, 0, 0, 0))
            zi.compress_type = zipfile.ZIP_DEFLATED if comp else zipfile.ZIP_STORED
            z.writestr(zi, b, compresslevel=level if comp else None)
    log(f'  {os.path.basename(path)}: {os.path.getsize(path)/1e6:.1f} MB ({len(entries)} files)')


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src')
    ap.add_argument('--music-q', type=float, default=1, help='vorbis quality (-1..10); 1 ~ 80 kbps')
    ap.add_argument('--max-skin', type=int, default=512)
    ap.add_argument('--skip-music', action='store_true')
    ap.add_argument('--web-only', action='store_true', help='only rebuild pv-web.pk3')
    ap.add_argument('--jobs', type=int, default=os.cpu_count() or 4)
    a = ap.parse_args()
    os.makedirs(OUT, exist_ok=True)
    t0 = time.time()
    if a.web_only:
        build_web_pk3()
        return

    log('[1/4] IWAD')
    trim_iwad(os.path.join(a.src, 'freedoom2.wad'), os.path.join(OUT, 'freedoom2.wad'))

    z = zipfile.ZipFile(os.path.join(a.src, MOD_NAME))
    infos = [i for i in z.infolist() if not i.is_dir()]

    # Which model files are actually referenced? Scan every non-binary-asset lump
    # (MODELDEF, DECORATE, ZSCRIPT, TEXTURES, OBJs, map wads...) for basenames.
    model_files = [i for i in infos if i.filename.lower().startswith('models/')]
    haystack = []
    for i in infos:
        lo = i.filename.lower()
        if lo.startswith(('music/', 'sprites/', 'sounds/')) or lo.endswith('.png'):
            continue
        haystack.append(z.read(i).lower())
    haystack = b'\n'.join(haystack)
    dropped = set()
    for i in model_files:
        base = os.path.basename(i.filename).lower().encode('latin1')
        stem = os.path.splitext(base)[0]
        if base not in haystack and (b'"' + stem + b'"') not in haystack:
            dropped.add(i.filename)
    log(f'  model files: {len(model_files)}, unreferenced (dropped): {len(dropped)}')

    log('[2/4] core (images)')
    core, maps, music = [], [], []
    png_jobs = []
    for i in infos:
        lo = i.filename.lower()
        if i.filename in dropped:
            continue
        if lo.startswith('maps/'):
            maps.append(i)
        elif lo.startswith('music/'):
            music.append(i)
        else:
            core.append(i)

    def proc_core(i):
        b = z.read(i)
        if b[:8] == b'\x89PNG\r\n\x1a\n':
            if i.filename.lower().startswith('models/'):
                b = shrink_skin(b, a.max_skin)
            b = png_recompress(b)
            return i.filename, b, False  # PNGs are already deflated
        comp = audio_kind(b) is None and b[:4] != b'OggS'
        return i.filename, b, comp

    with cf.ThreadPoolExecutor(a.jobs) as ex:
        core_entries = list(ex.map(proc_core, core))
    before = sum(i.file_size for i in core)
    log(f'  core payload {before/1e6:.1f} MB -> {sum(len(e[1]) for e in core_entries)/1e6:.1f} MB')
    write_pk3(os.path.join(OUT, 'pv-core.pk3'), core_entries)

    log('[3/4] maps')
    write_pk3(os.path.join(OUT, 'pv-maps.pk3'), [(i.filename, z.read(i), True) for i in maps])

    log('[4/4] music')
    music_out = os.path.join(OUT, 'pv-music.pk3')
    if a.skip_music and os.path.exists(music_out):
        log('  skipped (kept existing)')
    else:
        jobs = [(i.filename, z.read(i), a.music_q) for i in music]
        entries = []
        with cf.ThreadPoolExecutor(a.jobs) as ex:
            for name, b, how in ex.map(lambda j: encode_ogg(j) if audio_kind(j[1]) else (j[0], j[1], 'kept'), jobs):
                entries.append((name, b, False))
                log(f'    {name:28s} {how}  {len(b)/1e6:6.2f} MB')
        write_pk3(music_out, entries)

    build_web_pk3()
    total = sum(os.path.getsize(os.path.join(OUT, f)) for f in os.listdir(OUT))
    log(f'done in {time.time()-t0:.0f}s; total {total/1e6:.1f} MB. Now run tools/make_manifest.py')


def build_web_pk3():
    """pv-web.pk3: small web-only fixes.

    The freedoom2.wad shipped with Pink Valley lacks the view-border patches
    (BRDR_*), so GZDoom spams 'Unknown texture "brdr_b"' every frame whenever the
    3D view doesn't fill the screen. Supply plain dark ones.
    """
    entries = []
    for name, (w, h) in {'BRDR_T': (8, 8), 'BRDR_B': (8, 8), 'BRDR_L': (8, 8), 'BRDR_R': (8, 8),
                         'BRDR_TL': (8, 8), 'BRDR_TR': (8, 8), 'BRDR_BL': (8, 8), 'BRDR_BR': (8, 8)}.items():
        o = io.BytesIO()
        Image.new('RGB', (w, h), (20, 8, 14)).save(o, 'PNG')
        entries.append((f'graphics/{name}.png', o.getvalue(), False))
    write_pk3(os.path.join(OUT, 'pv-web.pk3'), entries)


if __name__ == '__main__':
    main()
