// The mod's ZScript event handlers (ZMAPINFO AddEventHandlers), ported:
// carnage, SANGRESANGRESANGRE, SANGREPARAMUERTOS, HERRAMIENTAS.
const fr = (a, b) => a + Math.random() * (b - a);
const ri = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

export class Events {
  constructor(world) { this.W = world; this.explodey = 1; /* CVARINFO: server int explodey = 1 */ }
  inv(t, cls) { return this.W.countInv(t, cls); }
  spawnAt(cls, t, vx, vy, vz) {
    const a = this.W.spawn(cls, t.x, t.y, t.z + t.height / 2, 0);
    if (a) { a.vx = vx; a.vy = vy; a.vz = vz; }
    return a;
  }

  // WorldThingDamaged
  damaged(thing, source, damage, type) {
    const W = this.W, p = W.player?.mo; if (!thing) return;
    // carnage
    if (p && this.inv(p, 'ACARNAGE') === 1) W.giveInv(p, 'HEALTHBONUS', 1);
    // SANGRESANGRESANGRE
    if (!thing.flags.noblood && this.inv(thing, 'DINOFETI') === 0) {
      const s = this.spawnAt('SANGREPARATODOS', thing, fr(-1, 1), fr(-1, 1), fr(2, 3));
      if (s) W.audio?.sound('exdim/r', s, 0.7, 5);
    }
    if (this.inv(thing, 'DINOFETI') >= 1) this.spawnAt('CONFETI', thing, fr(-1, 1), fr(-1, 1), fr(2, 10));
    // HERRAMIENTAS
    if (p) {
      const MAR = this.inv(p, 'HERRAM'), SAW = this.inv(p, 'HERRAS'), A = W.actions;
      const burst = (cls) => { for (const [vx, vy, vz] of [[0, 3, 10], [-3, 0, 13], [3, 0, 13], [0, -3, 12], [0, 0, 12], [0, -1, 10], [0, 1, 10]]) A.fns.a_spawnitemex.call(A, thing, cls, 0, 0, 0, vx, vy, vz, 0, 32); };
      const dist3 = Math.hypot(thing.x - p.x, thing.y - p.y, thing.z + thing.height / 2 - (p.z + p.height / 2));
      if (!thing.flags.noblood && MAR === 1 && dist3 <= 200) burst('CARNE');
      if (MAR === 1 && this.inv(thing, 'DINOFETI') >= 1) burst('DULCE');
      if (SAW === 1 && !thing.flags.noblood) burst('CARNESAW');
      if (SAW === 1 && this.inv(thing, 'DINOFETI') >= 1) burst('DULCESAW');
    }
  }

  // WorldThingDied
  died(thing, source) {
    const W = this.W, p = W.player?.mo; if (!thing) return;
    if (p && this.inv(p, 'ACARNAGE') === 1) W.giveInv(p, 'HEALTHBONUS', 10);
    const maxHealth = W.db.num(thing.info, 'health', 1000);
    const fet = this.inv(thing, 'DINOFETI'), cancer = this.inv(thing, 'cancer'), burn = this.inv(thing, 'quemadura');
    const boss = !!thing.flags.boss;
    if (this.explodey === 1 && fet === 0 && !thing.flags.noblood && cancer === 0 && burn === 0)
      for (let i = 0; i < maxHealth; i += 15) { const s = this.spawnAt('SANGREEXPLOSIVA', thing, fr(-10, 10), fr(-10, 10), fr(2, 4)); if (s) W.audio?.sound('exdim/r', s, 0.7, 4); }
    if (fet === 0 && !thing.flags.noblood && cancer === 0 && burn === 0 && !boss)
      for (let i = 0; i < maxHealth; i += 15) this.spawnAt('TOOTH', thing, fr(-1, 1), fr(-1, 1), fr(2, 10));
    if (burn >= 1) {
      for (let i = 0; i < maxHealth; i += 10) this.spawnAt('CARBONIZADO', thing, fr(-1, 1), fr(-1, 1), fr(2, 10));
      if (fet >= 1 && !boss) for (let i = 0; i < maxHealth; i += 20) this.spawnAt('CONFETI', thing, fr(-20, 20), fr(-20, 20), fr(2, 4));
    }
  }

  // classes the handlers can spawn (preloaded so gore shows up immediately)
  static spawnClasses() { return ['SANGREPARATODOS', 'CONFETI', 'SANGREEXPLOSIVA', 'TOOTH', 'CARBONIZADO', 'CARNE', 'DULCE', 'CARNESAW', 'DULCESAW', 'HEALTHBONUS']; }
}
export { ri };
