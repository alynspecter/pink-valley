// Player: Doom ticcmd-style input -> thrust, physics per 35 Hz tic,
// view height with bob, smooth camera interpolation between tics.
import { Weapons } from './weapon.js';
const DEG = Math.PI / 180;

export class Player {
  constructor(world, physics, actor) {
    this.world = world; this.phys = physics; this.mo = actor;
    actor.player = this; actor.flags.solid = true; actor.flags.shootable = true;
    this.viewHeight = 41; this.deltaViewHeight = 0; this.viewz = actor.z + 41;
    this.bob = 0; this.bvx = 0; this.bvy = 0; this.moving = false; this.jumpTics = 0;
    this.speedMul = world.db.num(actor.info, 'speed', 1);
    this.jumpZ = world.db.num(actor.info, 'player.jumpz', 8);
    this.useRange = world.db.num(actor.info, 'player.userange', 64);
    this.viewHeightDef = world.db.num(actor.info, 'player.viewheight', 41);
    this.viewHeight = this.viewHeightDef;
    this.prev = { x: actor.x, y: actor.y, z: this.viewz };
    this.noclip = false;
    this.weapons = new Weapons(this);
    this.onGive = (info) => { if (info.isA('weapon')) { world.loadClassSprites?.(info); this.weapons.give(info); } };
    this.onTake = (cls) => this.weapons.take(cls);
    this.setWeapon = (name) => { const i = world.db.get(name); if (!i || !actor.inv.has(i.name)) return false; return this.weapons.select(i); };
    this.slots = (actor.info.props['player.weaponslot#all'] || []).reduce((m, [n, ...ws]) => (m[+n] = ws.map((w) => w.toLowerCase()), m), {});
  }
  giveStartItems() { for (const [cls, n] of this.mo.info.props['player.startitem#all'] || []) this.world.giveInv(this.mo, cls, +(n || 1)); }
  slotKey(n) {
    const list = (this.slots[n] || []).filter((w) => this.mo.inv.has(w)); if (!list.length) return;
    const cur = this.weapons.pending?.name || this.weapons.weapon?.name; const i = list.indexOf(cur);
    this.weapons.select(this.world.db.get(list[(i + 1) % list.length]));
  }

  // cmd: {forward:-1..1, side:-1..1, run, jump, use, fly:{up,down}}
  tick(cmd) {
    const a = this.mo, P = this.phys, W = this.world;
    // palette flash counters (P_PlayerThink)
    if (this.damageCount) this.damageCount--;
    if (this.bonusCount) this.bonusCount--;
    if (this.poisonCount && !(W.tic & 15)) { this.poisonCount -= 5; if (this.poisonCount < 0) this.poisonCount = 0; }
    if (this.poison && a.health > 0) { const q = this.poison; if (++q.t >= q.period) { q.t = 0; W.damage(a, q.source || null, q.dmg, 'Poison', false); } if (--q.left <= 0) this.poison = null; }
    if (a.powers) W.tickPowers(a);
    if (this.camActor) {
      const c = this.camActor; this.prev.x = c.x; this.prev.y = c.y; this.prev.z = this.viewz;
      this.viewz = c.z + (c.camHeight ?? 0); if (!c.alive) this.camActor = null;
      this.weapons.tick({}); return;
    }
    this.prev.x = a.x; this.prev.y = a.y; this.prev.z = this.viewz;
    const onGround = a.z <= a.floorz + 0.01 || this.noclip;
    // Doom: forwardmove 25 walk / 50 run; thrust = move/32 per tic (x2048 fixed) scaled by speed
    const fm = cmd.forward * (cmd.run ? 50 : 25), sm = cmd.side * (cmd.run ? 40 : 24);
    const k = this.speedMul * (a.powers ? W.speedFactor(a) : 1) / 32 * (onGround ? 1 : 0.00390625);
    const ca = Math.cos(a.angle), sa = Math.sin(a.angle);
    if (fm) { a.vx += ca * fm * k; a.vy += sa * fm * k; }
    if (sm) { a.vx += sa * sm * k; a.vy -= ca * sm * k; }
    this.moving = !!(fm || sm);
    // PlayerPawn.Bob: player.Vel gets the raw command thrust (cmd * ORIG_FRICTION_FACTOR),
    // NOT scaled by the actor's Speed, so a slowed player still bobs fully
    if (fm) { this.bvx += ca * fm / 32; this.bvy += sa * fm / 32; }
    if (sm) { this.bvx += sa * sm / 32; this.bvy -= ca * sm / 32; }
    if (this.noclip) {
      a.x += a.vx; a.y += a.vy; a.vx *= 0.90625; a.vy *= 0.90625;
      if (cmd.up) a.z += 12; if (cmd.down) a.z -= 12;
      a.sector = this.world.level.sectorAt(a.x, a.y);
      this.viewz = a.z + this.viewHeight;
      this.weapons.tick(cmd);
      return;
    }
    if (cmd.jump && onGround && this.jumpTics <= 0) { a.vz = this.jumpZ; this.jumpTics = 18; }
    if (this.jumpTics > 0) this.jumpTics--;
    const oz = a.z;
    P.xyMovement(a);
    // P_XYMovement: player.Vel shares the body's friction and stop rule
    if (!this.moving && a.vx === 0 && a.vy === 0) this.bvx = this.bvy = 0;
    else if (a.z <= a.floorz + 0.01) { this.bvx *= 0.90625; this.bvy *= 0.90625; }
    P.zMovement(a);
    // stepped up: squish the view and let it recover (P_ZMovement)
    if (onGround && a.z > oz && a.z - oz <= 24 && a.vz <= 0) { this.viewHeight -= a.z - oz; this.deltaViewHeight = (this.viewHeightDef - this.viewHeight) / 8; }
    this.weapons.tick(cmd);
    if (a.health > 0) this.world.touchItems(a);
    if (cmd.use && !this.useHeld) this.use();
    this.useHeld = cmd.use;
    this.calcHeight(onGround);
  }

  calcHeight(onGround) {
    const a = this.mo;
    // bob (PlayerPawn.CalcHeight): bob = |vel|^2 * movebob(0.25), max 16;
    // view moves bob/2 * sin over ViewBobSpeed (20) tics
    if (this.noclip) this.bob = 0;
    else this.bob = Math.min(16, (this.bvx * this.bvx + this.bvy * this.bvy) * 0.25);
    // still: tiny idle breathing (StillBob 0 by default); moving: bob/2 * sin(maptime/20 tics)
    const bob = a.health > 0 ? this.bob * Math.sin((this.world.tic / 20) * 2 * Math.PI) * 0.5 : 0;
    // view height recovery after landing / stepping
    if (this.landed) { this.deltaViewHeight = this.landed / 8; this.landed = 0; }
    this.viewHeight += this.deltaViewHeight;
    if (this.viewHeight > this.viewHeightDef) { this.viewHeight = this.viewHeightDef; this.deltaViewHeight = 0; }
    if (this.viewHeight < this.viewHeightDef / 2) { this.viewHeight = this.viewHeightDef / 2; if (this.deltaViewHeight <= 0) this.deltaViewHeight = 1 / 65536; }
    if (this.deltaViewHeight) { this.deltaViewHeight += 0.25; if (!this.deltaViewHeight) this.deltaViewHeight = 1 / 65536; }
    // smooth step-ups: if z jumped up, start from below like Doom's viewheight squish
    this.viewz = a.z + this.viewHeight + bob;
    if (this.viewz > a.ceilingz - 4) this.viewz = a.ceilingz - 4;
  }

  use() {
    const hit = this.phys.useTrace(this.mo, this.useRange);
    if (hit) this.world.activateLine?.(this.mo, hit.line, hit.side, 'use');
  }

  // camera position interpolated between the last two tics
  camera(cam, frac) {
    const a = this.camActor || this.mo;
    cam.x = this.prev.x + (a.x - this.prev.x) * frac;
    cam.y = this.prev.y + (a.y - this.prev.y) * frac;
    cam.z = this.prev.z + (this.viewz - this.prev.z) * frac;
    cam.yaw = a.angle; cam.pitch = this.pitch || 0;
  }
}
export { DEG };
