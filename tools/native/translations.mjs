// TRNSLATE lump -> translations.json { palette: [r,g,b,...], tables: { name: [[lo,hi,dlo,dhi], ...] } }
// Only palette-index ranges ("a:b=c:d") are used by the mod; GZDoom's FRemapTable::AddIndexRange.
export function parseTrnslate(text) {
  const tables = {};
  for (const m of text.matchAll(/^\s*([A-Za-z0-9_]+)\s*=\s*((?:"[^"]*"\s*,?\s*)+)/gm)) {
    const ranges = [];
    for (const r of m[2].matchAll(/"\s*(\d+)\s*:\s*(\d+)\s*=\s*(\d+)\s*:\s*(\d+)\s*"/g)) ranges.push(r.slice(1, 5).map(Number));
    if (ranges.length) tables[m[1].toLowerCase()] = ranges;
  }
  return tables;
}
// 256-entry remap for a table (index -> index)
export function remapTable(ranges) {
  const map = Array.from({ length: 256 }, (_, i) => i);
  for (let [lo, hi, a, b] of ranges) {
    if (lo > hi) { [lo, hi] = [hi, lo]; [a, b] = [b, a]; }
    if (lo === hi) { map[lo] = a; continue; }
    let pal = a * 65536; const step = Math.trunc(((b - a) * 65536) / (hi - lo));
    for (let i = lo; i <= hi; i++) { map[i] = pal >> 16; pal += step; }
  }
  return map;
}
