// Actor class database built from data/actors.json: inheritance, merged
// properties and flags, and one global state table with resolved jumps.
export class ClassDB {
  constructor(json) {
    this.raw = json.classes; this.ednums = json.ednums;
    this.cache = new Map();
    this.states = []; // global: {cls, sprite, frame, tics, bright, offset, action, next(id|-1 stop|'wait')}
    this.classBase = new Map();
    for (const [name, c] of Object.entries(this.raw)) {
      this.classBase.set(name, this.states.length);
      c.frames.forEach((f, i) => this.states.push({ owner: name, idx: i, ...f }));
    }
    // replacements (actor X replaces Y)
    this.replacement = new Map();
    for (const [name, c] of Object.entries(this.raw)) if (c.replaces) this.replacement.set(c.replaces, name);
    for (const s of this.states) s.nextId = this.resolveNext(s);
  }

  // Label lookup in the scope of class `cls` (walks up the hierarchy).
  findLabel(cls, label) {
    label = label.toLowerCase();
    for (let c = cls; c && this.raw[c]; c = this.raw[c].parent) {
      const L = this.raw[c].labels;
      if (label in L) return this.classBase.get(c) + L[label];
      // "Death.Fire" falls back to "Death"
    }
    const dot = label.lastIndexOf('.');
    if (dot > 0) return this.findLabel(cls, label.slice(0, dot));
    return -1;
  }

  resolveGoto(owner, target) {
    if (typeof target === 'number') return this.classBase.get(owner) + target;
    let t = String(target), off = 0;
    const plus = t.indexOf('+'); if (plus > 0) { off = +t.slice(plus + 1); t = t.slice(0, plus); }
    let scope = owner;
    if (/^super::/i.test(t)) { scope = this.raw[owner].parent; t = t.slice(7); }
    else if (t.includes('::')) { const [c, l] = t.split('::'); scope = c.toLowerCase(); t = l; }
    const id = this.findLabel(scope, t);
    return id < 0 ? -1 : id + off;
  }

  resolveNext(s) {
    const n = s.next;
    if (!n) {
      const c = this.raw[s.owner];
      if (s.flowOnly) return -1;
      return s.idx + 1 < c.frames.length ? this.classBase.get(s.owner) + s.idx + 1 : -1;
    }
    if (n.stop || n.fail) return -1;
    if (n.wait) return this.classBase.get(s.owner) + s.idx; // stay on this frame
    if ('goto' in n) return this.resolveGoto(s.owner, n.goto);
    return -1;
  }

  // Merged class info
  get(name) {
    name = name.toLowerCase();
    if (this.cache.has(name)) return this.cache.get(name);
    const raw = this.raw[name];
    if (!raw) return null;
    const parent = raw.parent ? this.get(raw.parent) : null;
    const info = {
      name, displayName: raw.name, parent,
      props: { ...(parent?.props || {}), ...raw.props },
      flags: { ...(parent?.flags || {}), ...raw.flags },
      vars: { ...(parent?.vars || {}), ...(raw.vars || {}) },
      funcs: { ...(parent?.funcs || {}), ...(raw.funcs || {}) },
      isA(n) { for (let c = this; c; c = c.parent) if (c.name === n) return true; return false; },
    };
    // flow-only label at a "stop": state id resolves to the flow frame -> -1
    info.label = (l) => { let id = this.findLabel(name, l); while (id >= 0 && this.states[id].flowOnly) id = this.states[id].nextId; return id; };
    this.cache.set(name, info);
    return info;
  }

  forEdNum(n) { const c = this.ednums[n]; if (!c) return null; return this.get(this.replacement.get(c) || c); }
  num(info, key, def = 0) { const v = info.props[key]; return v && v.length ? parseFloat(v[0]) : def; }
}
