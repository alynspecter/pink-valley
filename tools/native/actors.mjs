// DECORATE + ZScript actor parser -> plain JSON the engine can run.
// Keeps actions and expressions as source text; the engine compiles them.

const isWordCh = (c) => /[A-Za-z0-9_#\-\[\]\\.$?!]/.test(c);

function stripComments(src) {
  let out = '', i = 0, n = src.length;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '"') { const j = src.indexOf('"', i + 1); const e = j < 0 ? n : j + 1; out += src.slice(i, e); i = e; continue; }
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { const j = src.indexOf('*/', i + 2); const seg = src.slice(i, j < 0 ? n : j + 2); out += seg.replace(/[^\n]/g, ' '); i = j < 0 ? n : j + 2; continue; }
    out += c; i++;
  }
  return out;
}

// Generic tokenizer: words, strings, numbers, punctuation; newlines kept as '\n'.
function tokenize(src) {
  const toks = []; let i = 0; const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '\n') { toks.push({ t: 'nl' }); i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '"') { const j = src.indexOf('"', i + 1); toks.push({ t: 'str', v: src.slice(i + 1, j) }); i = j + 1; continue; }
    if (c === "'") { const j = src.indexOf("'", i + 1); toks.push({ t: 'name', v: src.slice(i + 1, j) }); i = j + 1; continue; }
    if (/[A-Za-z_]/.test(c)) { let j = i; while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++; toks.push({ t: 'id', v: src.slice(i, j) }); i = j; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1]))) { let j = i; while (j < n && /[0-9A-Fa-fxX.]/.test(src[j])) j++; toks.push({ t: 'num', v: src.slice(i, j) }); i = j; continue; }
    const two = src.slice(i, i + 2);
    if (['::', '==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-=', '*=', '/=', '<<', '>>'].includes(two)) { toks.push({ t: 'p', v: two }); i += 2; continue; }
    toks.push({ t: 'p', v: c }); i++;
  }
  return toks;
}

// Find matching close brace from index of '{' in raw text.
function matchBrace(src, i, open = '{', close = '}') {
  let depth = 0;
  for (let k = i; k < src.length; k++) {
    const c = src[k];
    if (c === '"') { k = src.indexOf('"', k + 1); continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return k; }
  }
  return src.length - 1;
}

// ---- States ------------------------------------------------------------------
function parseStates(body, zscript) {
  const frames = []; const labels = {}; const pendingLabels = [];
  let i = 0; const n = body.length;
  const skipWS = (nl = true) => { while (i < n && (body[i] === ' ' || body[i] === '\t' || body[i] === '\r' || (nl && body[i] === '\n'))) i++; };
  const word = () => {
    skipWS(false);
    if (body[i] === '"') { const j = body.indexOf('"', i + 1); const w = body.slice(i + 1, j); i = j + 1; return w; }
    let j = i; while (j < n && (isWordCh(body[j]) || (body[j] === ':' && body[j + 1] === ':') || (body[j - 1] === ':' && body[j] === ':' && body[j - 2] !== ':'))) j++;
    const w = body.slice(i, j); i = j; return w;
  };
  const group = (open, close) => { const e = matchBrace(body, i, open, close); const s = body.slice(i + 1, e); i = e + 1; return s; };
  const flowTarget = (f) => { for (const l of pendingLabels) labels[l] = f; pendingLabels.length = 0; };
  let lastFrameStart = -1;
  while (i < n) {
    skipWS();
    if (i >= n) break;
    if (body[i] === ';') { i++; continue; }
    const start = i;
    let w = word();
    if (!w) { i++; continue; }
    skipWS(false);
    if (body[i] === ':' && body[i + 1] !== ':') { i++; pendingLabels.push(w.toLowerCase()); continue; }
    const lw = w.toLowerCase();
    if (lw === 'loop' || lw === 'stop' || lw === 'wait' || lw === 'fail' || lw === 'goto') {
      let flow;
      if (lw === 'goto') { let t = word(); skipWS(false); if (body[i] === '+') { i++; t += '+' + word(); } flow = { goto: t }; }
      else if (lw === 'loop') flow = { goto: lastFrameStart };
      else flow = { [lw]: true };
      if (pendingLabels.length) { // label pointing straight at a flow statement
        frames.push({ flowOnly: true, ...flow }); flowTarget(frames.length - 1);
      } else if (frames.length) Object.assign(frames[frames.length - 1], { next: flow });
      continue;
    }
    // frame: SPRITE FRAMES TICS ...
    const sprite = w.toUpperCase();
    const letters = word().toUpperCase();
    skipWS(false);
    let tics;
    if (/^random/i.test(body.slice(i, i + 6))) { i += 6; skipWS(false); const g = group('(', ')'); tics = { random: g.split(',').map(Number) }; }
    else tics = Number(word());
    const mods = {}; let action = null;
    for (;;) {
      skipWS(zscript);
      if (i >= n || body[i] === '\n' || body[i] === ';' || body[i] === '}') { if (body[i] === ';') i++; break; }
      if (body[i] === '{') { action = { code: group('{', '}') }; if (zscript) break; continue; }
      const m = word(); const lm = m.toLowerCase();
      if (!m) { i++; continue; }
      if (lm === 'bright') mods.bright = true;
      else if (lm === 'fast' || lm === 'slow' || lm === 'nodelay' || lm === 'canraise') mods[lm] = true;
      else if (lm === 'offset') { skipWS(false); mods.offset = group('(', ')').split(',').map(Number); }
      else if (lm === 'light') { skipWS(false); mods.light = body[i] === '(' ? group('(', ')') : word(); }
      else {
        skipWS(false);
        let args = null;
        if (body[i] === '(') args = splitArgs(group('(', ')'));
        action = { fn: m, args: args || [] };
        if (!zscript) { // DECORATE: rest of line is ignored
          while (i < n && body[i] !== '\n') i++;
        }
      }
    }
    const first = frames.length;
    for (const ch of letters.length ? letters : ['A']) {
      frames.push({ sprite, frame: ch, tics, ...mods, action });
    }
    if (pendingLabels.length) { flowTarget(first); lastFrameStart = first; } // Loop returns to the most recent label
    if (i === start) i++;
  }
  for (const l of pendingLabels) labels[l] = frames.length; // label at end -> stop
  return { frames, labels };
}

function splitArgs(s) {
  const out = []; let depth = 0, cur = '', q = false;
  for (const c of s) {
    if (c === '"') q = !q;
    if (!q && (c === '(' || c === '[')) depth++;
    if (!q && (c === ')' || c === ']')) depth--;
    if (!q && depth === 0 && c === ',') { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const MULTI = new Set(['player.startitem', 'player.weaponslot', 'dropitem', 'damagefactor', 'painchance']);

// ---- properties block (DECORATE body minus States, or ZScript Default) -------------
function parseProps(text, zscript) {
  const props = {}; const flags = {};
  const stmts = zscript ? text.split(/;/) : text.split(/\n/);
  for (let s of stmts) {
    s = s.trim(); if (!s) continue;
    // flags can be several per line in DECORATE: +SOLID +SHOOTABLE
    const parts = zscript ? [s] : s.split(/(?=(?:^|\s)[+-][A-Za-z])/);
    for (let p of parts) {
      p = p.trim(); if (!p) continue;
      const fm = /^([+-])\s*([A-Za-z_][\w.]*)$/.exec(p);
      if (fm) { flags[fm[2].toLowerCase()] = fm[1] === '+'; continue; }
      const multi = p.match(/^[+-][A-Za-z_][\w.]*(\s+[+-][A-Za-z_][\w.]*)+$/);
      if (multi) { for (const f of p.split(/\s+/)) flags[f.slice(1).toLowerCase()] = f[0] === '+'; continue; }
      const km = /^([A-Za-z_][\w.]*)\s*(.*)$/s.exec(p);
      if (!km) continue;
      const key = km[1].toLowerCase(); const val = km[2].trim();
      if (key === 'monster') { Object.assign(flags, { shootable: true, countkill: true, solid: true, canpushwalls: true, canusewalls: true, activatemcross: true, canpass: true, ismonster: true }); continue; }
      if (key === 'projectile') { Object.assign(flags, { noblockmap: true, nogravity: true, dropoff: true, missile: true, activateimpact: true, activatepcross: true, noteleport: true }); continue; }
      if (key === 'clearflags') continue;
      const v = val ? splitArgs(val).map((v) => v.replace(/^"(.*)"$/s, '$1')) : [];
      if (MULTI.has(key)) (props[key + '#all'] || (props[key + '#all'] = [])).push(v);
      props[key] = v;
    }
  }
  return { props, flags };
}

// ---- DECORATE ---------------------------------------------------------------------------
export function parseDecorate(src, out) {
  src = stripComments(src);
  const re = /^\s*actor\s+([\w.]+)\s*(?::\s*([\w.]+))?\s*(?:replaces\s+([\w.]+))?\s*(-?\d+)?\s*(native)?\s*\{/gim;
  let m;
  while ((m = re.exec(src))) {
    const open = m.index + m[0].length - 1, close = matchBrace(src, open);
    let body = src.slice(open + 1, close);
    re.lastIndex = close + 1;
    let states = { frames: [], labels: {} };
    const sm = /\bstates\s*\{/i.exec(body);
    if (sm) {
      const so = sm.index + sm[0].length - 1, sc = matchBrace(body, so);
      states = parseStates(body.slice(so + 1, sc), false);
      body = body.slice(0, sm.index) + body.slice(sc + 1);
    }
    const { props, flags } = parseProps(body, false);
    out[m[1].toLowerCase()] = { name: m[1], parent: m[2] ? m[2].toLowerCase() : 'actor', replaces: m[3]?.toLowerCase(), ednum: m[4] ? +m[4] : undefined, props, flags, ...states, src: 'decorate' };
  }
}

// ---- ZScript ------------------------------------------------------------------------------
export function parseZScript(src, out, origin = 'zscript') {
  src = stripComments(src);
  const re = /^\s*class\s+(\w+)\s*(?::\s*(\w+))?\s*(?:replaces\s+(\w+))?\s*(?:native\s*|abstract\s*|play\s*|ui\s*)*\{/gim;
  let m;
  while ((m = re.exec(src))) {
    const open = m.index + m[0].length - 1, close = matchBrace(src, open);
    const body = src.slice(open + 1, close);
    re.lastIndex = close + 1;
    let props = {}, flags = {}, states = { frames: [], labels: {} };
    const dm = /\bdefault\s*\{/i.exec(body);
    if (dm) { const so = dm.index + dm[0].length - 1; ({ props, flags } = parseProps(body.slice(so + 1, matchBrace(body, so)), true)); }
    const sm = /\bstates\s*(?:\(\s*\w+\s*\))?\s*\{/i.exec(body);
    if (sm) { const so = sm.index + sm[0].length - 1; states = parseStates(body.slice(so + 1, matchBrace(body, so)), true); }
    // member functions (raw source, for the engine's hand-written ports)
    const funcs = {};
    const fre = /(?:^|\n)\s*((?:override|virtual|static|action|private|protected|clearscope|play|ui|final|native)\s+)*(void|bool|int|double|float|state|Actor|vector3|vector2|string|name|uint)\s+(\w+)\s*\(([^)]*)\)\s*(const\s*)?\{/gi;
    let f;
    while ((f = fre.exec(body))) { const fo = f.index + f[0].length - 1; const fc = matchBrace(body, fo); funcs[f[3].toLowerCase()] = { ret: f[2], args: f[4], body: body.slice(fo + 1, fc) }; fre.lastIndex = fc + 1; }
    const vars = [...body.replace(/\{[^{}]*\}/g, '').matchAll(/^\s*(?:(?:transient|private|meta|readonly)\s+)*(int|double|float|bool|Actor|string|name|uint|vector3|vector2)\s+([\w\s,]+);/gim)].flatMap((v) => v[2].split(',').map((x) => [x.trim().toLowerCase(), v[1].toLowerCase()]));
    out[m[1].toLowerCase()] = { name: m[1], parent: (m[2] || (m[1].toLowerCase() === 'actor' ? '' : 'actor')).toLowerCase(), replaces: m[3]?.toLowerCase(), props, flags, ...states, funcs, vars: Object.fromEntries(vars), src: origin };
  }
}

export function parseEdNums(text, map) {
  const re = /doomednums\s*\{([^}]*)\}/gi; let m;
  while ((m = re.exec(stripComments(text)))) {
    for (const line of m[1].split('\n')) {
      const k = /^\s*(\d+)\s*=\s*"?([\w]+)"?/.exec(line);
      if (k) map[k[1]] = k[2].toLowerCase();
    }
  }
}
