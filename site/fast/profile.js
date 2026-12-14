// Development helper: window.pvProfile(seconds) samples the page with the JS
// Self-Profiling API (needs the `Document-Policy: js-profiling` header and an
// engine linked with --profiling-funcs for readable wasm names) and returns
// the top functions by self time and by inclusive time.
'use strict';

window.pvProfile = async function (seconds = 10, top = 40) {
  if (typeof Profiler === 'undefined') throw new Error('Profiler API unavailable (serve with Document-Policy: js-profiling)');
  const prof = new Profiler({ sampleInterval: 1, maxBufferSize: 1000000 });
  await new Promise((r) => setTimeout(r, seconds * 1000));
  const t = await prof.stop();
  const name = (fi) => { const f = t.frames[fi]; return f.name || ('(anon ' + (t.resources[f.resourceId] || '').split('/').pop() + ':' + f.line + ')'); };
  const self = new Map(), incl = new Map();
  let busy = 0;
  for (const s of t.samples) {
    if (s.stackId === undefined) continue;
    busy++;
    let st = t.stacks[s.stackId];
    const top = name(st.frameId);
    self.set(top, (self.get(top) || 0) + 1);
    const seen = new Set();
    while (st) {
      const n = name(st.frameId);
      if (!seen.has(n)) { seen.add(n); incl.set(n, (incl.get(n) || 0) + 1); }
      st = st.parentId === undefined ? null : t.stacks[st.parentId];
    }
  }
  const total = t.samples.length;
  const fmt = (m) => [...m].sort((a, b) => b[1] - a[1]).slice(0, top).map(([n, c]) => `${(100 * c / total).toFixed(1).padStart(5)}%  ${n}`).join('\n');
  return `samples ${total}, busy ${(100 * busy / total).toFixed(1)}%\n--- self ---\n${fmt(self)}\n--- inclusive ---\n${fmt(incl)}`;
};
