// ACS virtual machine: runs the map's compiled BEHAVIOR bytecode the way
// GZDoom's DLevelScript does (35 Hz, delays, tag/script waits, prints).
import { loadBehavior, decodeAt, OP } from './acsload.js';
import { OPS } from './acsops.js';

const FIX = 65536;
const DYN = 0x40000000; // dynamic string ids
const S_RUN = 0, S_DELAY = 1, S_SUSPEND = 2, S_TAGWAIT = 3, S_POLYWAIT = 4, S_SCRIPTWAIT = 5, S_DEAD = 6;

export class ACSVM {
  constructor(world, behaviorBytes) {
    this.W = world;
    this.B = behaviorBytes && behaviorBytes.length ? loadBehavior(behaviorBytes) : null;
    this.running = []; // active script instances
    this.dyn = [];
    this.worldVars = world.acsWorldVars || (world.acsWorldVars = new Int32Array(256));
    this.globalVars = world.acsGlobalVars || (world.acsGlobalVars = new Int32Array(64));
    this.worldArrays = world.acsWorldArrays || (world.acsWorldArrays = Array.from({ length: 256 }, () => new Map()));
    this.globalArrays = world.acsGlobalArrays || (world.acsGlobalArrays = Array.from({ length: 64 }, () => new Map()));
    this.unknown = new Set();
    // decode all code once into instruction objects keyed by address
    this.code = new Map();
    if (this.B) {
      const dv = this.B.dv; const end = this.B.compact !== undefined && this.B.chunkIds ? dv.getUint32(dv.getUint32(4, true) - 8, true) : this.B.u8.length;
      for (let pc = 8; pc < end;) { const ins = decodeAt(this.B, pc); ins.name = OPS[ins.op][0]; this.code.set(pc, ins); if (ins.bad) break; pc = ins.next; }
    }
  }

  str(i) { if (i >= DYN) return this.dyn[i - DYN] ?? ''; return this.B?.strings[i] ?? ''; }
  newStr(s) { let i = this.dyn.indexOf(s); if (i < 0) { i = this.dyn.length; this.dyn.push(s); } return DYN + i; }

  findScript(numOrName) {
    if (!this.B) return null;
    if (typeof numOrName === 'string') { const lc = numOrName.toLowerCase(); for (const s of this.B.scripts.values()) if (s.name && s.name.toLowerCase() === lc) return s; return null; }
    return this.B.scripts.get(numOrName) || null;
  }

  // ---- lifecycle ----
  startOpen() { if (!this.B) return; for (const s of this.B.scripts.values()) if (s.type === 1) this.start(s, null, -1, 0, [], true); }
  startEnter(player) { if (!this.B) return; for (const s of this.B.scripts.values()) if (s.type === 4) this.start(s, player, -1, 0, [], true); }

  // ACS_Execute semantics: if already running and not "always", don't start again (unsuspend instead)
  start(script, activator, line, side, args, always = false) {
    if (typeof script !== 'object') script = this.findScript(script);
    if (!script) return null;
    if (!always) {
      const ex = this.running.find((r) => r.script === script && r.state !== S_DEAD);
      if (ex) { if (ex.state === S_SUSPEND) ex.state = S_RUN; return ex; }
    }
    const locals = new Int32Array(Math.max(script.vars || 20, script.argc, 20));
    for (let i = 0; i < script.argc; i++) locals[i] = args[i] | 0;
    const r = { script, pc: script.addr, locals, stack: [], activator, line, side, state: S_RUN, wait: 0, print: '', hud: null, frames: [] };
    this.running.push(r);
    // GZDoom runs new scripts on the next tic (not immediately) unless net... keep that order
    return r;
  }

  terminate(num) { for (const r of this.running) if (r.script.num === num || r.script === this.findScript(num)) r.state = S_DEAD; }
  suspend(num) { for (const r of this.running) if (r.script.num === num && r.state !== S_DEAD) r.state = S_SUSPEND; }

  tick() {
    const list = this.running;
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      switch (r.state) {
        case S_DELAY: if (--r.wait <= 0) { r.state = S_RUN; this.run(r); } break;
        case S_RUN: this.run(r); break;
        case S_TAGWAIT: if (!this.W.specials.tagBusy(r.wait)) { r.state = S_RUN; this.run(r); } break;
        case S_POLYWAIT: r.state = S_RUN; this.run(r); break;
        case S_SCRIPTWAIT: if (!this.running.some((o) => o !== r && o.state !== S_DEAD && (o.script.num === r.wait))) { r.state = S_RUN; this.run(r); } break;
      }
    }
    if (list.some((r) => r.state === S_DEAD)) this.running = list.filter((r) => r.state !== S_DEAD);
  }

  // ---- interpreter ----
  run(r) {
    const W = this.W, S = r.stack, L = r.locals, code = this.code;
    const pop = () => S.pop() | 0, push = (v) => S.push(v | 0);
    const mapVars = this.B.mapVars;
    for (let budget = 0; budget < 500000; budget++) {
      const ins = code.get(r.pc);
      if (!ins) { r.state = S_DEAD; return; }
      r.pc = ins.next;
      const a = ins.args;
      switch (ins.name) {
        case 'NOP': break;
        case 'TERMINATE': r.state = S_DEAD; return;
        case 'SUSPEND': r.state = S_SUSPEND; return;
        case 'RESTART': r.pc = r.script.addr; break;
        case 'PUSHNUMBER': case 'PUSHBYTE': push(a[0]); break;
        case 'PUSH2BYTES': case 'PUSH3BYTES': case 'PUSH4BYTES': case 'PUSH5BYTES': case 'PUSHBYTES': for (const v of a) push(v); break;
        case 'DUP': push(S[S.length - 1]); break;
        case 'DROP': S.pop(); break;
        case 'SWAP': { const x = pop(), y = pop(); push(x); push(y); break; }
        // arithmetic
        case 'ADD': { const y = pop(); push(pop() + y); break; }
        case 'SUBTRACT': { const y = pop(); push(pop() - y); break; }
        case 'MULTIPLY': { const y = pop(); push(Math.imul(pop(), y)); break; }
        case 'DIVIDE': { const y = pop(), x = pop(); push(y ? Math.trunc(x / y) : 0); break; }
        case 'MODULUS': { const y = pop(), x = pop(); push(y ? x % y : 0); break; }
        case 'FIXEDMUL': { const y = pop(), x = pop(); push(Math.round((x * y) / FIX)); break; }
        case 'FIXEDDIV': { const y = pop(), x = pop(); push(y ? Math.trunc((x * FIX) / y) : 0); break; }
        case 'EQ': { const y = pop(); push(pop() === y); break; }
        case 'NE': { const y = pop(); push(pop() !== y); break; }
        case 'LT': { const y = pop(); push(pop() < y); break; }
        case 'GT': { const y = pop(); push(pop() > y); break; }
        case 'LE': { const y = pop(); push(pop() <= y); break; }
        case 'GE': { const y = pop(); push(pop() >= y); break; }
        case 'ANDLOGICAL': { const y = pop(), x = pop(); push(!!x && !!y); break; }
        case 'ORLOGICAL': { const y = pop(), x = pop(); push(!!x || !!y); break; }
        case 'ANDBITWISE': { const y = pop(); push(pop() & y); break; }
        case 'ORBITWISE': { const y = pop(); push(pop() | y); break; }
        case 'EORBITWISE': { const y = pop(); push(pop() ^ y); break; }
        case 'LSHIFT': { const y = pop(); push(pop() << y); break; }
        case 'RSHIFT': { const y = pop(); push(pop() >> y); break; }
        case 'UNARYMINUS': push(-pop()); break;
        case 'NEGATELOGICAL': push(!pop()); break;
        case 'NEGATEBINARY': push(~pop()); break;
        // variables
        case 'ASSIGNSCRIPTVAR': L[a[0]] = pop(); break;
        case 'ASSIGNMAPVAR': mapVars[a[0]] = pop(); break;
        case 'ASSIGNWORLDVAR': this.worldVars[a[0]] = pop(); break;
        case 'ASSIGNGLOBALVAR': this.globalVars[a[0]] = pop(); break;
        case 'PUSHSCRIPTVAR': push(L[a[0]]); break;
        case 'PUSHMAPVAR': push(mapVars[a[0]]); break;
        case 'PUSHWORLDVAR': push(this.worldVars[a[0]]); break;
        case 'PUSHGLOBALVAR': push(this.globalVars[a[0]]); break;
        case 'PUSHWORLDARRAY': { const i = pop(); push(this.worldArrays[a[0]].get(i) || 0); break; }
        case 'PUSHMAPARRAY': { const i = pop(); push(this.B.arrays[mapVars[a[0]]]?.[i] || 0); break; }
        case 'ASSIGNMAPARRAY': { const v = pop(), i = pop(); const arr = this.B.arrays[mapVars[a[0]]]; if (arr) arr[i] = v; break; }
        case 'ASSIGNWORLDARRAY': { const v = pop(), i = pop(); this.worldArrays[a[0]].set(i, v); break; }
        case 'ADDWORLDARRAY': { const v = pop(), i = pop(); const m = this.worldArrays[a[0]]; m.set(i, ((m.get(i) || 0) + v) | 0); break; }
        case 'INCSCRIPTVAR': L[a[0]]++; break; case 'DECSCRIPTVAR': L[a[0]]--; break;
        case 'INCMAPVAR': mapVars[a[0]]++; break; case 'DECMAPVAR': mapVars[a[0]]--; break;
        case 'INCWORLDVAR': this.worldVars[a[0]]++; break; case 'DECWORLDVAR': this.worldVars[a[0]]--; break;
        case 'INCGLOBALVAR': this.globalVars[a[0]]++; break; case 'DECGLOBALVAR': this.globalVars[a[0]]--; break;
        case 'ADDSCRIPTVAR': L[a[0]] += pop(); break; case 'SUBSCRIPTVAR': L[a[0]] -= pop(); break;
        case 'MULSCRIPTVAR': L[a[0]] = Math.imul(L[a[0]], pop()); break;
        case 'DIVSCRIPTVAR': { const y = pop(); L[a[0]] = y ? Math.trunc(L[a[0]] / y) : 0; break; }
        case 'MODSCRIPTVAR': { const y = pop(); L[a[0]] = y ? L[a[0]] % y : 0; break; }
        case 'ADDMAPVAR': mapVars[a[0]] += pop(); break; case 'SUBMAPVAR': mapVars[a[0]] -= pop(); break;
        case 'MODMAPVAR': { const y = pop(); mapVars[a[0]] = y ? mapVars[a[0]] % y : 0; break; }
        case 'DIVMAPVAR': { const y = pop(); mapVars[a[0]] = y ? Math.trunc(mapVars[a[0]] / y) : 0; break; }
        case 'ADDWORLDVAR': this.worldVars[a[0]] += pop(); break; case 'SUBWORLDVAR': this.worldVars[a[0]] -= pop(); break;
        case 'MODWORLDVAR': { const y = pop(); this.worldVars[a[0]] = y ? this.worldVars[a[0]] % y : 0; break; }
        case 'DIVWORLDVAR': { const y = pop(); this.worldVars[a[0]] = y ? Math.trunc(this.worldVars[a[0]] / y) : 0; break; }
        // flow
        case 'GOTO': r.pc = a[0]; break;
        case 'IFGOTO': if (pop()) r.pc = a[0]; break;
        case 'IFNOTGOTO': if (!pop()) r.pc = a[0]; break;
        case 'CASEGOTO': if (S[S.length - 1] === a[0]) { S.pop(); r.pc = a[1]; } break;
        case 'CASEGOTOSORTED': { const v = S[S.length - 1]; const hit = a.find((c) => c[0] === v); if (hit) { S.pop(); r.pc = hit[1]; } break; }
        case 'DELAY': { const t = pop(); if (t > 0) { r.state = S_DELAY; r.wait = t; return; } break; }
        case 'DELAYDIRECT': case 'DELAYDIRECTB': if (a[0] > 0) { r.state = S_DELAY; r.wait = a[0]; return; } break;
        case 'TAGWAIT': r.state = S_TAGWAIT; r.wait = pop(); return;
        case 'TAGWAITDIRECT': r.state = S_TAGWAIT; r.wait = a[0]; return;
        case 'POLYWAIT': S.pop(); r.state = S_POLYWAIT; return;
        case 'POLYWAITDIRECT': r.state = S_POLYWAIT; return;
        case 'SCRIPTWAIT': r.state = S_SCRIPTWAIT; r.wait = pop(); return;
        case 'SCRIPTWAITDIRECT': r.state = S_SCRIPTWAIT; r.wait = a[0]; return;
        case 'RANDOM': { const hi = pop(), lo = pop(); push(W.random(lo, hi)); break; }
        case 'RANDOMDIRECT': case 'RANDOMDIRECTB': push(W.random(a[0], a[1])); break;
        // specials
        case 'LSPEC1': case 'LSPEC2': case 'LSPEC3': case 'LSPEC4': case 'LSPEC5': {
          const n = +ins.name[5]; const args = S.splice(S.length - n, n);
          W.specials.exec(a[0], args, r.activator, r.line, r.side, this); break;
        }
        case 'LSPEC5RESULT': { const args = S.splice(S.length - 5, 5); push(W.specials.exec(a[0], args, r.activator, r.line, r.side, this)); break; }
        case 'LSPEC1DIRECT': case 'LSPEC2DIRECT': case 'LSPEC3DIRECT': case 'LSPEC4DIRECT': case 'LSPEC5DIRECT':
        case 'LSPEC1DIRECTB': case 'LSPEC2DIRECTB': case 'LSPEC3DIRECTB': case 'LSPEC4DIRECTB': case 'LSPEC5DIRECTB':
          W.specials.exec(a[0], a.slice(1), r.activator, r.line, r.side, this); break;
        case 'LSPEC6DIRECT': W.specials.exec(a[0], a.slice(1), r.activator, r.line, r.side, this); break;
        // printing
        case 'BEGINPRINT': r.print = ''; break;
        case 'PRINTSTRING': r.print += this.str(pop()); break;
        case 'PRINTNUMBER': r.print += pop(); break;
        case 'PRINTCHARACTER': r.print += String.fromCharCode(pop()); break;
        case 'PRINTFIXED': r.print += (pop() / FIX).toFixed(4).replace(/\.?0+$/, ''); break;
        case 'PRINTNAME': r.print += 'Player'; S.pop(); break;
        case 'PRINTLOCALIZED': r.print += W.localize(this.str(pop())); break;
        case 'ENDPRINT': case 'ENDPRINTBOLD': W.hud?.print(r.print, ins.name === 'ENDPRINTBOLD'); break;
        case 'SAVESTRING': push(this.newStr(r.print)); break;
        case 'MOREHUDMESSAGE': r.hudOpt = []; break;
        case 'OPTHUDMESSAGE': r.hudOpt = r.hudOpt || []; r.hudMark = S.length; break;
        case 'ENDHUDMESSAGE': case 'ENDHUDMESSAGEBOLD': {
          const extra = r.hudMark !== undefined ? S.splice(r.hudMark) : [];
          const [type, id, color, x, y, hold] = S.splice(S.length - 6, 6);
          W.hud?.hudMessage({ text: r.print, type, id, color, x: x / FIX, y: y / FIX, hold: hold / FIX, extra: extra.map((v) => v / FIX), size: r.hudSize, font: r.font });
          r.hudMark = undefined; break;
        }
        case 'SETHUDSIZE': { const [w, h, st] = S.splice(S.length - 3, 3); r.hudSize = [w, h, st]; break; }
        case 'SETFONT': r.font = this.str(pop()); break;
        case 'SETFONTDIRECT': r.font = this.str(a[0]); break;
        // world queries / actions
        case 'THINGCOUNT': { const tid = pop(), type = pop(); push(W.thingCount(type, tid)); break; }
        case 'THINGCOUNTDIRECT': push(W.thingCount(a[0], a[1])); break;
        case 'THINGCOUNTNAME': { const tid = pop(), cls = this.str(pop()); push(W.thingCountName(cls, tid)); break; }
        case 'PLAYERCOUNT': push(1); break;
        case 'SINGLEPLAYER': push(1); break;
        case 'PLAYERNUMBER': push(r.activator?.player ? 0 : -1); break;
        case 'PLAYERHEALTH': push(r.activator?.health ?? 0); break;
        case 'GAMETYPE': push(0); break;
        case 'GAMESKILL': push(W.skillIndex ?? W.skill - 1); break;
        case 'TIMER': push(W.tic); break;
        case 'LINESIDE': push(r.side); break;
        case 'CLEARLINESPECIAL': if (r.line >= 0) W.level.m.lineI[r.line * 12 + 5] = 0; break;
        case 'SETLINESPECIAL': { const args = S.splice(S.length - 7, 7); W.setLineSpecial(args[0], args[1], args.slice(2)); break; }
        case 'SETLINEBLOCKING': { const [id, b] = S.splice(S.length - 2, 2); W.setLineBlocking(id, b); break; }
        case 'SETLINETEXTURE': { const [id, side, pos, tex] = S.splice(S.length - 4, 4); W.setLineTexture(id, side, pos, this.str(tex)); break; }
        case 'CHANGEFLOOR': { const tex = this.str(pop()), tag = pop(); W.changeFlat(tag, tex, false); break; }
        case 'CHANGEFLOORDIRECT': W.changeFlat(a[0], this.str(a[1]), false); break;
        case 'CHANGECEILING': { const tex = this.str(pop()), tag = pop(); W.changeFlat(tag, tex, true); break; }
        case 'CHANGECEILINGDIRECT': W.changeFlat(a[0], this.str(a[1]), true); break;
        case 'CHANGESKY': { const s2 = this.str(pop()), s1 = this.str(pop()); W.changeSky(s1, s2); break; }
        case 'SETMUSIC': case 'LOCALSETMUSIC': { const args = S.splice(S.length - 3, 3); W.audio?.setMusic(this.str(args[0]), args[1]); break; }
        case 'SETMUSICDIRECT': case 'LOCALSETMUSICDIRECT': W.audio?.setMusic(this.str(a[0]), a[1]); break;
        case 'MUSICCHANGE': { const ord = pop(), m = this.str(pop()); W.audio?.setMusic(m, ord); break; }
        case 'ACTIVATORSOUND': { const vol = pop(), snd = this.str(pop()); W.audio?.sound(snd, r.activator, vol / 127); break; }
        case 'THINGSOUND': { const vol = pop(), snd = this.str(pop()), tid = pop(); for (const t of W.byTid(tid)) W.audio?.sound(snd, t, vol / 127); break; }
        case 'SECTORSOUND': { const vol = pop(), snd = this.str(pop()); W.audio?.sound(snd, r.line >= 0 ? { lineSound: r.line } : null, vol / 127); break; }
        case 'AMBIENTSOUND': case 'LOCALAMBIENTSOUND': { const vol = pop(), snd = this.str(pop()); W.audio?.sound(snd, null, vol / 127); break; }
        case 'SOUNDSEQUENCE': S.pop(); break;
        case 'SETGRAVITY': W.level.gravity = pop() / FIX / 800; break;
        case 'SETGRAVITYDIRECT': W.level.gravity = a[0] / FIX / 800; break;
        case 'SETAIRCONTROL': S.pop(); break;
        case 'CHECKINVENTORY': push(W.countInv(r.activator, this.str(pop()))); break;
        case 'CHECKINVENTORYDIRECT': push(W.countInv(r.activator, this.str(a[0]))); break;
        case 'GIVEINVENTORY': { const n = pop(), c = this.str(pop()); W.giveInv(r.activator, c, n); break; }
        case 'GIVEINVENTORYDIRECT': W.giveInv(r.activator, this.str(a[0]), a[1]); break;
        case 'TAKEINVENTORY': { const n = pop(), c = this.str(pop()); W.takeInv(r.activator, c, n); break; }
        case 'TAKEINVENTORYDIRECT': W.takeInv(r.activator, this.str(a[0]), a[1]); break;
        case 'CLEARINVENTORY': W.clearInv(r.activator); break;
        case 'GIVEACTORINVENTORY': { const n = pop(), c = this.str(pop()), tid = pop(); for (const t of W.tidOrActivator(tid, r.activator)) W.giveInv(t, c, n); break; }
        case 'TAKEACTORINVENTORY': { const n = pop(), c = this.str(pop()), tid = pop(); for (const t of W.tidOrActivator(tid, r.activator)) W.takeInv(t, c, n); break; }
        case 'CHECKACTORINVENTORY': { const c = this.str(pop()), tid = pop(); const t = W.tidOrActivator(tid, r.activator)[0]; push(t ? W.countInv(t, c) : 0); break; }
        case 'CLEARACTORINVENTORY': { const tid = pop(); for (const t of W.tidOrActivator(tid, r.activator)) W.clearInv(t); break; }
        case 'CHECKWEAPON': push(W.player?.weaponName?.toLowerCase() === this.str(pop()).toLowerCase()); break;
        case 'SETWEAPON': push(W.player?.setWeapon?.(this.str(pop())) ? 1 : 0); break;
        case 'SPAWN': case 'SPAWNFORCED': { const [cls, x, y, z, tid, ang] = S.splice(S.length - 6, 6); push(W.acsSpawn(this.str(cls), x / FIX, y / FIX, z / FIX, tid, ang)); break; }
        case 'SPAWNDIRECT': push(W.acsSpawn(this.str(a[0]), a[1] / FIX, a[2] / FIX, a[3] / FIX, a[4], a[5])); break;
        case 'SPAWNSPOT': { const [cls, spot, tid, ang] = S.splice(S.length - 4, 4); push(W.spawnSpot(this.str(cls), spot, tid, ang, false, false)); break; }
        case 'SPAWNSPOTDIRECT': push(W.spawnSpot(this.str(a[0]), a[1], a[2], a[3], false, false)); break;
        case 'SPAWNSPOTFACING': { const [cls, spot, tid] = S.splice(S.length - 3, 3); push(W.spawnSpot(this.str(cls), spot, tid, 0, true, false)); break; }
        case 'SETACTORPROPERTY': { const [tid, prop, val] = S.splice(S.length - 3, 3); for (const t of W.tidOrActivator(tid, r.activator)) W.setActorProperty(t, prop, val, this); break; }
        case 'GETACTORPROPERTY': { const [tid, prop] = S.splice(S.length - 2, 2); const t = W.tidOrActivator(tid, r.activator)[0]; push(t ? W.getActorProperty(t, prop) : 0); break; }
        case 'SETACTORSTATE': { const [tid, st, exact] = S.splice(S.length - 3, 3); let n = 0; for (const t of W.tidOrActivator(tid, r.activator)) if (W.setActorStateName(t, this.str(st), exact)) n++; push(n); break; }
        case 'SETTHINGSPECIAL': { const [tid, sp, ...args] = S.splice(S.length - 7, 7); for (const t of W.tidOrActivator(tid, r.activator)) { t.special = sp; t.args = args; } break; }
        case 'FADETO': { const [rr, g, b, amt, secs] = S.splice(S.length - 5, 5); W.hud?.fadeTo(rr, g, b, amt / FIX, secs / FIX); break; }
        case 'FADERANGE': { const v = S.splice(S.length - 9, 9); W.hud?.fadeRange(v); break; }
        case 'CANCELFADE': W.hud?.cancelFade(); break;
        case 'GETLEVELINFO': push(W.levelInfo(pop())); break;
        case 'CALLFUNC': { const n = a[0], args = S.splice(S.length - n, n); push(this.callFunc(a[1], args, r)); break; }
        case 'STARTTRANSLATION': case 'TRANSLATIONRANGE1': case 'TRANSLATIONRANGE2': case 'ENDTRANSLATION': break;
        case 'CALL': case 'CALLDISCARD': case 'RETURNVOID': case 'RETURNVAL':
        default:
          if (!this.unknown.has(ins.name)) { this.unknown.add(ins.name); console.warn('ACS: unimplemented', ins.name, 'in script', r.script.num); }
          // keep stack sane for unknown ops: nothing popped
          break;
      }
    }
    console.warn('ACS: runaway script', r.script.num); r.state = S_DEAD;
  }

  callFunc(fn, a, r) {
    const W = this.W;
    switch (fn) {
      case 19: { const p = W.player?.mo; return p && p.armor > 0 && String(p.armorClass || '').toLowerCase() === this.str(a[0]).toLowerCase() ? 1 : 0; } // GetArmorType
      case 20: return W.spawnSpot(this.str(a[0]), a[1], a[2], a[3], false, true);
      case 21: return W.spawnSpot(this.str(a[0]), a[1], a[2], 0, true, true);
      case 22: { const t = W.tidOrActivator(a[0], r.activator)[0]; return t ? +(W.getActorProperty(t, a[1]) === a[2]) : 0; }
      case 61: { // PlaySound(tid, sound, channel, volume, looping, attenuation)
        const snd = this.str(a[1]); const vol = a.length > 3 ? a[3] / FIX : 1;
        for (const t of W.tidOrActivator(a[0], r.activator)) W.audio?.sound(snd, t, vol, a[2] ?? 0, !!a[4], a.length > 5 ? a[5] / FIX : 1);
        if (!a[0] && !r.activator) W.audio?.sound(snd, null, vol, a[2] ?? 0, !!a[4]);
        return 0;
      }
      case 62: for (const t of W.tidOrActivator(a[0], r.activator)) W.audio?.stopSound(t, a[1] ?? 0); return 0;
      case 70: for (const t of W.tidOrActivator(a[0], r.activator)) W.audio?.soundVolume(t, a[1], a[2] / FIX); return 0;
      case 94: W.specials.setSectorDamage(a[0], a[1], a[2] ? this.str(a[2]) : 'None', a[3] ?? 0, a[4] ?? 0); return 0;
      case 97: W.audio?.setMusicVolume(a[0] / FIX); return 0;
      case 401: for (const s of W.level.sectorsByTag.get(a[0]) || []) W.level.fogDensity[s] = a[1]; W.level.sectorsDirty = true; return 0;
      default:
        if (!this.unknown.has('F' + fn)) { this.unknown.add('F' + fn); console.warn('ACS: unimplemented function', fn); }
        return 0;
    }
  }
}
export { S_DEAD };
void OP;
