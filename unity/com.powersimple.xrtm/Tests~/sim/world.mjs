// The room simulator: a deterministic, virtual-time model of an AltspaceVR space, for the XR Time Machine runtime.
//
// Every player is the real built runtime (Runtime~/dist/xrtm.js) running in its own VM context, with:
//   - its own clock, off by a set skew (devices disagree about the time), and its own network latency (and jitter);
//   - a space-state server: protected writes need a moderator or the owner; changes reach each player in server order,
//     each after its own delay; every player keeps its own copy (as in the app);
//   - one-shots through the server to everyone else (never back to the sender), which can be dropped;
//   - the scene's objects (from the editor's hierarchy export, or a stand-in list), arriving over the first seconds,
//     clickable only if they have a collider on the UI layer;
//   - a video player that takes time to prepare, lands seeks late and a little off, plays slightly fast or slow, and
//     can be made to fail; a YouTube player page that reports its time once a second and answers messages late;
//   - poses from the player's headset (the actor moves), IndexedDB, localStorage.
// Time only moves when the test says so (sim.run(ms)); the same seed gives the same run, every time.
import vm from 'node:vm';
import { readFileSync, existsSync } from 'node:fs';
import { runtimeSource } from './load.mjs';
import { standInHierarchy } from './hier.mjs';

// ---- seeded randomness ----
export function rng(seed = 1) {
  let s = seed >>> 0 || 1;
  const next = () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  return { next, between: (a, b) => a + (b - a) * next(), int: (a, b) => Math.floor(a + (b - a + 1) * next()), chance: (p) => next() < p, pick: (arr) => arr[Math.floor(next() * arr.length)] };
}

// ---- virtual time ----
class Clock {
  constructor(start) { this.t = start; this.q = []; this.seq = 0; this.errors = []; }
  schedule(at, fn, owner) {
    const task = { at: Math.max(at, this.t), seq: this.seq++, fn, owner, dead: false };
    // sorted insert (the queue stays small enough)
    let lo = 0, hi = this.q.length;
    while (lo < hi) { const m = (lo + hi) >> 1; const x = this.q[m]; if (x.at < task.at || (x.at === task.at && x.seq < task.seq)) lo = m + 1; else hi = m; }
    this.q.splice(lo, 0, task);
    return task;
  }
  async run(ms) {
    const end = this.t + ms;
    for (;;) {
      await drain();
      const next = this.q[0];
      if (!next || next.at > end) break;
      this.q.shift();
      if (next.dead || next.owner?.gone) continue;
      this.t = next.at;
      try { next.fn(); } catch (e) { this.errors.push(e); }
    }
    this.t = end;
    await drain();
  }
}
const drain = () => new Promise((r) => setImmediate(r));

// ---- the world ----
export class World {
  constructor({ seed = 1, start = Date.UTC(2026, 11, 18, 2, 0, 0), chaos = {}, hierarchy = null, media = {}, config = {}, log = false } = {}) {
    this.r = rng(seed);
    this.clock = new Clock(start);
    this.chaos = { drop: 0, latency: [20, 90], jitter: 30, spikes: 0, ...chaos };
    this.state = { public: {}, protected: {} };
    this.clients = [];
    this.users = new Map();
    this.media = { dur: {}, ...media };      // url or YouTube id -> length (s); fail rules: see SimVideo
    this.config = config;
    this.logOn = log;
    this.hier = hierarchy || loadHierarchy();
    this.src = runtimeSource();
    this.stats = { oneShots: 0, dropped: 0, writes: 0, refused: 0 };
  }
  get now() { return this.clock.t; }
  run(ms) { return this.clock.run(ms); }
  lat(c) { const [a, b] = c.lat || this.chaos.latency; let l = this.r.between(a, b) + this.r.next() * this.chaos.jitter; if (this.chaos.spikes && this.r.chance(this.chaos.spikes)) l += this.r.between(500, 3000); return l; }

  // in order per receiver, like a socket
  deliver(c, fn, extra = 0) {
    const at = Math.max(this.now + this.lat(c) + extra, (c.lastIn || 0) + 0.01);
    c.lastIn = at;
    this.clock.schedule(at, () => { if (!c.gone) fn(); }, c);
  }

  async join(opts) {
    const c = new Player(this, opts);
    this.clients.push(c);
    this.users.set(c.uid, c);
    for (const o of this.clients) if (o !== c && !o.gone) this.deliver(o, () => o.emit('user-joined', c.userData()));
    await c.boot();
    return c;
  }
  leave(c) {
    c.gone = true;
    this.users.delete(c.uid);
    for (const o of this.clients) if (!o.gone) this.deliver(o, () => o.emit('user-left', c.userData()));
  }

  // the server
  // one client's messages reach the server in the order sent (one websocket): latency varies, order doesn't
  upAt(from) { const at = Math.max(this.now + this.lat(from), (from.upLast || 0) + 1); from.upLast = at; return at; }
  write(from, key, text, prot) {
    return new Promise((resolve, reject) => {
      this.clock.schedule(this.upAt(from), () => {
        if (prot && !(from.admin || from.owner)) {
          this.stats.refused++;
          this.deliver(from, () => { from.emit('space-state-error', { code: 'not_authorized', key }); reject(Object.assign(new Error('not authorized'), { code: 'not_authorized' })); });
          return;
        }
        this.stats.writes++;
        const scope = prot ? 'protected' : 'public';
        this.state[scope][key] = text;
        for (const c of this.clients) if (!c.gone) this.deliver(c, () => { c.state[scope][key] = text; c.emit('space-state', { full: false, changes: [{ path: key, value: text }] }); });
        this.deliver(from, () => resolve());
      }, from);
    });
  }
  remove(from, key) {
    return new Promise((resolve, reject) => {
      this.clock.schedule(this.upAt(from), () => {
        if (!(from.admin || from.owner)) { this.deliver(from, () => reject(Object.assign(new Error('not authorized'), { code: 'not_authorized' }))); return; }
        delete this.state.protected[key];
        for (const c of this.clients) if (!c.gone) this.deliver(c, () => { delete c.state.protected[key]; c.emit('space-state', { full: false, changes: [{ path: key, deleted: true }] }); });
        this.deliver(from, () => resolve());
      }, from);
    });
  }
  oneShot(from, text) {
    if (text.length > 4089) throw new Error('one-shot too big');
    this.stats.oneShots++;
    this.clock.schedule(this.now + this.lat(from), () => {
      for (const c of this.clients) {
        if (c === from || c.gone) continue;
        if (this.chaos.drop && this.r.chance(this.chaos.drop)) { this.stats.dropped++; continue; }
        this.deliver(c, () => c.emit('one-shot', { fromId: from.sid, fromAdmin: !!from.owner, data: text }));
      }
    }, from);
  }

  deck() { try { return JSON.parse(this.state.protected['xrtm1.deck']); } catch { return null; } }
  clientBySid(sid) { return this.clients.find((c) => c.sid === sid); }
  // the room's clock (the deck's clock device), at true time `t`
  roomNow(t = this.now) { const d = this.deck(); const c = d && this.clientBySid(d.clk); return t + (c ? c.skew : 0); }
}

function loadHierarchy() {
  const p = process.env.XRTM_HIERARCHY || 'B:/VRWorlds/AltspaceVR/Sphererebro/Sphererebro_AltspaceVR/Logs/xrtm.hierarchy.json';
  if (existsSync(p)) {
    const j = JSON.parse(readFileSync(p, 'utf8'));
    if (j.objects.some((o) => o.name === 'XRTM_Console')) return { source: p, objects: j.objects };
  }
  return { source: 'stand-in (no XRTM objects in the export yet)', objects: standInHierarchy() };
}

// ---- one player ----
let uidSeq = 0;
class Player {
  constructor(world, { name = 'Guest', admin = false, owner = false, skew = 0, lat = null, vr = true, config = {}, actor = false, loadMs = 1500, uid, dbs } = {}) {
    Object.assign(this, { world, name, admin, owner, skew, lat, vr, actor, loadMs });
    this.uid = uid || `u${++uidSeq}`;
    this.sid = `s${uidSeq}-${Math.floor(world.r.next() * 1e6)}`;
    this.state = { public: { ...world.state.public }, protected: { ...world.state.protected } };
    this.listeners = new Map();
    this.objects = new Map();     // scene objects by name (once arrived)
    this.made = [];               // objects the script made
    this.logs = [];
    this.attached = [];
    this.storage = new Map();
    this.dbs = dbs || new Map();
    this.cfg = { ...world.config, ...config };
    this.bornAt = world.now;
  }
  get now() { return this.world.now + this.skew; }
  userData() { return { uid: this.uid, id: this.sid, name: this.name, isSpaceAdmin: this.admin, state: {} }; }
  emit(name, detail) { for (const f of (this.listeners.get(name) || []).slice()) { try { f({ detail }); } catch (e) { this.world.clock.errors.push(e); } } }
  log(...a) { const s = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); this.logs.push(`${((this.world.now - this.bornAt) / 1000).toFixed(1)} ${s}`); if (this.world.logOn) console.log(`[${this.name}]`, s); }

  async boot() {
    const w = this.world, me = this;
    // scene objects arrive over the first seconds
    for (const o of w.hier.objects) {
      const at = w.now + w.r.between(100, 3000);
      w.clock.schedule(at, () => { if (!me.objects.has(o.name)) me.objects.set(o.name, new SimObject(me, o)); }, me);
    }
    const timer = (repeat) => (fn, ms = 0) => {
      const box = { dead: false };
      const tick = () => { if (box.dead) return; if (repeat) box.task = w.clock.schedule(w.now + Math.max(1, ms), tick, me); fn(); };
      box.task = w.clock.schedule(w.now + Math.max(repeat ? 1 : 0, ms), tick, me);
      return box;
    };
    const clear = (box) => { if (box) { box.dead = true; if (box.task) box.task.dead = true; } };
    const SimDate = class extends Date {
      constructor(...a) { if (a.length) super(...a); else super(me.now); }
      static now() { return me.now; }
    };
    const winListeners = {};
    this.BS = makeBS(this);
    const ctx = vm.createContext({
      BS: this.BS, console, Math, JSON, structuredClone, Promise, Date: SimDate,
      setTimeout: timer(false), setInterval: timer(true), clearTimeout: clear, clearInterval: clear,
      performance: { now: () => me.now - me.bornAt },
      indexedDB: fakeIndexedDB(this.dbs, (fn) => w.clock.schedule(w.now + 1, fn, me)),
      IDBKeyRange: { bound: (lower, upper) => ({ lower, upper }) },
      location: { origin: 'https://sphererebro.worldspace.host', hostname: 'sphererebro.worldspace.host' },
      navigator: { storage: { estimate: async () => ({ quota: 5e10, usage: 1e8 }) } },
      localStorage: { getItem: (k) => (me.storage.has(k) ? me.storage.get(k) : null), setItem: (k, v) => me.storage.set(k, String(v)) },
      addEventListener: (n, f) => { winListeners[n] = f; },
      removeEventListener: () => {},
      CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o?.detail; } },
      dispatchEvent: () => true,
      XRTM_CONFIG: { log: (...a) => me.log(...a), allowEveryone: false, ...this.cfg },
      XRTM_HOOKS: this.cfg.hooks || {},
    });
    ctx.window = ctx; ctx.globalThis = ctx;
    this.ctx = ctx;
    vm.runInContext(w.src, ctx, { filename: 'xrtm.js' });
    // the page is up a moment after the player arrives
    w.clock.schedule(w.now + this.loadMs, () => winListeners['bs-loaded']?.(), me);
    if (this.actor) this.startPoses();
  }
  get XRTM() { return this.ctx.XRTM; }
  get ready() { return !!this.ctx.XRTM?.ready; }
  get gone() { return this._gone; }
  set gone(v) { this._gone = v; }

  // the headset: a head walking a slow circle, hands swinging, 30 times a second
  startPoses() {
    const w = this.world, me = this;
    const tick = () => {
      if (me.gone) return;
      const s = (w.now - me.bornAt) / 1000;
      const head = { position: { x: Math.sin(s * 0.3) * 2, y: 1.6, z: Math.cos(s * 0.3) * 2 - 87 }, rotation: { x: 0, y: Math.sin(s * 0.15), z: 0, w: Math.cos(s * 0.15) } };
      const hand = (k) => ({ position: { x: head.position.x + k * 0.3, y: 1.1 + Math.sin(s * 2 + k) * 0.1, z: head.position.z + 0.2 }, rotation: { x: 0, y: 0, z: 0, w: 1 } });
      me.poseNow = { s, head: head.position };
      me.emit('pose-update', { head, leftHand: hand(-1), rightHand: hand(1) });
      w.clock.schedule(w.now + 33, tick, me);
    };
    w.clock.schedule(w.now + 33, tick, me);
  }

  // ---- what a test does to a player ----
  // a click on a scene object, as the app delivers it: only with a collider on the UI or Menu layer
  click(name, { twice = false } = {}) {
    const o = this.objects.get(name);
    if (!o) throw new Error(`${this.name}: no object ${name} (yet)`);
    if (!o.spec.collider || (o.spec.layer !== 5 && o.spec.layer !== 22)) throw new Error(`${name} can't be clicked (collider ${o.spec.collider}, layer ${o.spec.layer})`);
    if (o.hiddenScale()) throw new Error(`${name} is hidden (scaled away)`);
    o.fire('click');
    if (twice) this.world.clock.schedule(this.world.now + this.world.r.between(20, 120), () => o.fire('click'), this);
  }
  text(name) { return this.objects.get(name)?.comp('Text')?.text ?? null; }
  isLit(name) { const o = this.objects.get(name + '_Lit'); return !!o && !o.hiddenScale(); }
  video(surface = 'XRTM_Screen_Video') { return this.objects.get(surface)?.comp('VideoPlayer'); }
  browser(surface = 'XRTM_Screen_Browser') { return this.objects.get(surface)?.comp('Browser'); }
  shown(name) { const o = this.objects.get(name); return !!o && !o.hiddenScale(); }
}

// ---- scene objects and components ----
class SimObject {
  constructor(player, spec, made = false) {
    this.p = player; this.spec = spec; this.name = spec.name; this.made = made;
    this.handlers = {}; this.comps = []; this.localScale = { x: spec.scale ? 1 : 1, y: 1, z: 1 };
    this.position = spec.pos ? { x: spec.pos[0], y: spec.pos[1], z: spec.pos[2] } : { x: 0, y: 0, z: 0 };
    this.rotation = { x: 0, y: 0, z: 0, w: 1 };
    if (Array.isArray(spec.ls)) this.localScale = { x: spec.ls[0], y: spec.ls[1], z: spec.ls[2] };
    for (const c of spec.components || []) {
      if (c === 'BSText') this.comps.push(Object.assign(new Comp('Text'), { text: spec.text ?? '' }));
      if (c === 'BSVideoPlayer') this.comps.push(new SimVideo(player, this));
      if (c === 'BSBrowser') this.comps.push(new SimBrowser(player, this));
    }
    this.watchers = [];
  }
  comp(type) { return this.comps.find((c) => c.type === type) || null; }
  GetComponent(ct) { return this.comp(ct); }
  async Async() { return this; }
  async AddComponent(c) { c.go = this; this.comps.push(c); if (c.type === 'AttachedObject') this.p.attached.push(c); return c; }
  async SetActive(v) { this.active = v; }
  async SetPosition(...a) { this.position = a.length === 1 ? { ...a[0] } : { x: a[0], y: a[1], z: a[2] }; }
  async SetRotation(q) { this.rotation = { ...q }; }
  async SetLocalScale(v) { this.localScale = { x: v.x, y: v.y, z: v.z }; }
  async SetLocalPosition(v) { this.localPosition = { ...v }; }
  async SetLocalEulerAngles(v) { this.localEuler = { ...v }; }
  async SetParent(p) { this.parent = p; }
  On(n, f) { (this.handlers[n] ||= []).push(f); }
  Off(n, f) { this.handlers[n] = (this.handlers[n] || []).filter((x) => x !== f); }
  fire(n, detail = {}) { for (const f of this.handlers[n] || []) f({ detail }); }
  Destroy() { this.destroyed = true; }
  async WatchTransform(_p, cb) { this.watchers.push(cb); cb({ position: { ...this.position }, rotation: { ...this.rotation } }); }
  hiddenScale() { return this.localScale.x < 0.01 || this.ancestorsHidden(); }
  ancestorsHidden() {
    // a holder scaled away hides what's in it (the export's path says who the parents are)
    const path = this.spec.path || '';
    const parts = path.split('/');
    for (let i = parts.length - 2; i >= 0; i--) { const o = this.p.objects.get(parts[i]); if (o && o.localScale.x < 0.01) return true; }
    return false;
  }
}
class Comp { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } }

// The video player. Fail rules by URL: "fail-load" never prepares; "flaky" fails its first two loads; "stall@<s>" stops
// moving at s seconds; "drift" plays 0.4% fast. Its length: world.media.dur[url] or 600 s.
class SimVideo {
  constructor(p, obj) {
    this.type = 'VideoPlayer'; this.p = p; this.obj = obj;
    this._url = ''; this.loop = false; this.volume = 1; this.prepared = false; this.playing = false;
    this.base = 0; this.since = 0; this.loads = 0; this.seeks = 0; this.toggles = 0; this.rate = 1;
  }
  get w() { return this.p.world; }
  pos() { const t = this.playing ? this.base + ((this.w.now - this.since) / 1000) * this.rate : this.base; const s = this.stall(); return Math.min(s ?? Infinity, Math.min(this.dur(), t)); }
  dur() { return this.w.media.dur[this._url] ?? 600; }
  stall() { const m = this._url.match(/stall@(\d+)/); return m ? Number(m[1]) : null; }
  set url(u) {
    this._url = u; this.prepared = false; this.playing = false; this.base = 0; this.loads++;
    this.rate = /drift/.test(u) ? 1.004 : 1 + this.w.r.between(-0.0005, 0.0005);
    const n = this.loads, flakyFail = /flaky/.test(u) && (this.w.media.flakyCount = (this.w.media.flakyCount || 0) + 1) <= 2;
    if (/fail-load/.test(u) || flakyFail || !u) return;
    this.w.clock.schedule(this.w.now + this.w.r.between(300, 2500), () => {
      if (this.loads !== n) return;
      this.prepared = true; this.playing = true; this.since = this.w.now;   // plays on awake
    }, this.p);
  }
  get url() { return this._url; }
  set time(t) {
    this.seeks++;
    const n = this.loads;
    this.w.clock.schedule(this.w.now + this.w.r.between(150, 600), () => {
      if (this.loads !== n || !this.prepared) return;
      this.base = Math.max(0, Math.min(this.dur(), t + this.w.r.between(-0.12, 0.12)));
      this.since = this.w.now;
    }, this.p);
  }
  PlayToggle() { this.toggles++; if (!this.prepared) return; this.base = this.pos(); this.since = this.w.now; this.playing = !this.playing; }
  Stop() { this.playing = false; this.base = 0; this.prepared = false; this._url = ''; }
  GetProperty(pn) {
    return new Promise((resolve) => this.w.clock.schedule(this.w.now + this.w.r.between(5, 40), () => resolve(
      pn === 'time' ? (this.prepared ? this.pos() : 0) : pn === 'isPlaying' ? this.playing && this.prepared && (this.stall() == null || this.pos() < this.stall()) : pn === 'duration' ? (this.prepared ? this.dur() : 0) : pn === 'isPrepared' ? this.prepared : undefined,
    ), this.p));
  }
}

// The world's YouTube player page in a browser. Ids starting "err" report an error and never play.
class SimBrowser {
  constructor(p, obj) {
    this.type = 'Browser'; this.p = p; this.obj = obj; this._url = ''; this.page = null; this.loads = 0; this.messages = [];
  }
  get w() { return this.p.world; }
  set url(u) {
    this._url = u; this.loads++; this.page = null;
    const m = String(u).match(/[?&]v=([^&]+)/);
    if (!m) return;
    const q = new URL(u, 'https://x/').searchParams;
    const id = m[1], n = this.loads;
    const page = { id, base: Number(q.get('t')) || 0, since: 0, playing: false, ready: false, muted: q.get('m') === '1', dur: this.w.media.dur[id] ?? 900 };
    this.w.clock.schedule(this.w.now + this.w.r.between(1000, 4000), () => {
      if (this.loads !== n) return;
      if (/^err/.test(id)) { this.send({ from: 'polysplayer', event: 'error', id, code: 150 }); return; }
      page.ready = true; page.playing = true; page.since = this.w.now;
      this.page = page;
      const report = () => {
        if (this.loads !== n || this.p.gone) return;
        this.send({ from: 'polysplayer', event: 'time', id, t: this.pos(), d: page.dur, s: page.playing ? 1 : this.pos() >= page.dur ? 0 : 2 });
        this.w.clock.schedule(this.w.now + 1000, report, this.p);
      };
      report();
    }, this.p);
  }
  get url() { return this._url; }
  pos() { const g = this.page; if (!g) return 0; return Math.min(g.dur, g.playing ? g.base + (this.w.now - g.since) / 1000 : g.base); }
  send(m) { this.obj.fire('browser-message', JSON.stringify(m)); }
  RunActions(json) {
    const a = JSON.parse(json).actions?.[0];
    if (a?.actionType !== 'postmessage') return;
    const m = JSON.parse(a.strParam1);
    this.messages.push(m);
    const n = this.loads;
    this.w.clock.schedule(this.w.now + this.w.r.between(100, 400), () => {
      const g = this.page;
      if (!g || this.loads !== n) return;
      if (typeof m.seek === 'number') { g.base = Math.max(0, Math.min(g.dur, m.seek + this.w.r.between(-0.2, 0.2))); g.since = this.w.now; }
      if (m.pause) { g.base = this.pos(); g.playing = false; }
      if (m.play && !g.playing) { g.base = this.pos(); g.since = this.w.now; g.playing = true; }
      if ('mute' in m) g.muted = !!m.mute;
    }, this.p);
  }
}

function makeBS(p) {
  const w = p.world;
  const V = class { constructor(x, y, z, w2) { this.x = x; this.y = y; this.z = z; this.w = w2; } };
  const scene = {
    On(n, f) { (p.listeners.get(n) || p.listeners.set(n, []).get(n)).push(f); },
    Off(n, f) { const a = p.listeners.get(n) || []; const i = a.indexOf(f); if (i >= 0) a.splice(i, 1); },
    async WaitForUnityLoaded() {},
    async IsVR() { return p.vr; },
    Find(name) { return new Promise((r) => w.clock.schedule(w.now + w.r.between(1, 8), () => r(p.objects.get(name) || null), p)); },
    SpaceStateSet(key, text, o) { return w.write(p, key, text, !!o?.protected); },
    SpaceStateDelete(key) { return w.remove(p, key); },
    OneShot(text) { w.oneShot(p, String(text)); },
    get spaceStateJson() { return p.state; },
    get users() { return Object.fromEntries([...w.users.values()].map((c) => [c.uid, { ...c.userData(), isLocal: c === p }])); },
    get localUser() { return { ...p.userData(), isLocal: true }; },
  };
  class GameObject extends SimObject {
    constructor(o = {}) { super(p, { name: o.name || 'made', components: [] }, true); p.made.push(this); }
  }
  const comp = (type) => class extends Comp { constructor(o) { super(type, o); } };
  class AttachedObject extends Comp {
    constructor(o) { super('AttachedObject', o); }
    async Attach(uid) { this.attachedTo = uid; }
    async Detach() { this.attachedTo = null; }
  }
  return {
    Scene: { GetInstance: () => scene },
    PersistFileBridge: { info: async () => ({ canWrite: !!p.owner, worldId: 9, slug: 'sphererebro', url: 'https://sphererebro.worldspace.host' }) },
    GameObject, AttachedObject,
    Text: comp('Text'), Material: comp('Material'), Sphere: comp('Sphere'), Box: comp('Box'), Billboard: comp('Billboard'), Cylinder: comp('Cylinder'), BoxCollider: comp('BoxCollider'),
    CT: { Text: 'Text', VideoPlayer: 'VideoPlayer', Browser: 'Browser', AttachedObject: 'AttachedObject', Light: 'Light' },
    PN: { time: 'time', isPlaying: 'isPlaying', duration: 'duration', isPrepared: 'isPrepared', position: 'position', rotation: 'rotation', localScale: 'localScale' },
    AvatarBoneName: { HEAD: 0, LEFTARM_LOWER: 7 },
    Vector2: V, Vector3: V, Vector4: V, Quaternion: V,
    L: { UI: 5 },
  };
}

// ---- IndexedDB, just what the library uses (after the 0.7 test fake), on virtual time ----
function fakeIndexedDB(dbs, later) {
  const keyOf = (path, v) => (Array.isArray(path) ? JSON.stringify(path.map((k) => v[k])) : v[path]);
  return {
    open(name) {
      const req = {};
      later(() => {
        let db = dbs.get(name);
        const fresh = !db;
        if (!db) dbs.set(name, (db = { stores: new Map() }));
        req.result = {
          createObjectStore(n, { keyPath }) { db.stores.set(n, { keyPath, rows: new Map() }); },
          transaction() {
            const t = { objectStore(n) {
              const s = db.stores.get(n);
              return {
                put(v) { s.rows.set(keyOf(s.keyPath, v), structuredClone(v)); },
                delete(k) { if (k && k.lower) { for (const [key, v] of s.rows) if (v.id === k.lower[0]) s.rows.delete(key); } else s.rows.delete(k); },
                getAll(range) { const r = {}; later(() => { r.result = [...s.rows.values()].filter((v) => !range || v.id === range.lower[0]).map((v) => structuredClone(v)); r.onsuccess?.(); }); return r; },
              };
            } };
            later(() => t.oncomplete?.());
            return t;
          },
        };
        if (fresh) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}
