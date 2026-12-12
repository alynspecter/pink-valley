// Loads a converted map (.pvm: deflate-raw of 'PVMP' + JSON header + typed arrays).
const TYPES = { Float32Array, Int32Array, Uint32Array, Uint8Array, Int16Array, Uint16Array };

export const LF = {
  blocking: 1 << 0, blockmonsters: 1 << 1, twosided: 1 << 2, dontpegtop: 1 << 3, dontpegbottom: 1 << 4, secret: 1 << 5, blocksound: 1 << 6,
  dontdraw: 1 << 7, mapped: 1 << 8, repeatspecial: 1 << 9, playercross: 1 << 10, playeruse: 1 << 11, monstercross: 1 << 12, monsteruse: 1 << 13,
  impact: 1 << 14, playerpush: 1 << 15, monsterpush: 1 << 16, missilecross: 1 << 17, blockplayers: 1 << 18, blockeverything: 1 << 19,
  blockprojectiles: 1 << 20, blockhitscan: 1 << 21, blockuse: 1 << 22, blocklandmonsters: 1 << 23, blockfloaters: 1 << 24,
  jumpover: 1 << 25, wrapmidtex: 1 << 26, clipmidtex: 1 << 27, midtex3d: 1 << 28, blocksight: 1 << 29, checkswitchrange: 1 << 30,
};
export const SDF = { lightabsolute: 1, light_topabsolute: 2, light_midabsolute: 4, light_bottomabsolute: 8, nofakecontrast: 16, smoothlighting: 32, clipmidtex: 64, wrapmidtex: 128 };
export const SECF = { lightfloorabsolute: 1, lightceilingabsolute: 2, silent: 4, hidden: 8, waterzone: 16 };
export const TF = { skill1: 1, skill2: 2, skill3: 4, skill4: 8, skill5: 16, ambush: 32, single: 64, coop: 128, dm: 256, dormant: 512, friend: 1024, standing: 2048, strifeally: 4096, invisible: 8192, nocount: 16384 };

export async function loadMap(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`map ${url}: ${res.status}`);
  const buf = await new Response(res.body.pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'PVMP') throw new Error('bad map file');
  const hl = dv.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl)));
  const base = 8 + hl;
  const m = { ...header };
  for (const s of header.sections) m[s.name] = new TYPES[s.type](buf, base + s.offset, s.length);
  return m;
}
