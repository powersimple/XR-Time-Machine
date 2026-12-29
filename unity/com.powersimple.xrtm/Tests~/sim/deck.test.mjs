// The deck reducer and the clock, on their own: every rule the room relies on.
import assert from 'node:assert/strict';
import { pure } from './load.mjs';

const { Deck, SkewClock, U } = pure();
const who = { sid: 'A', name: 'Ben' };
let pass = 0;
const test = (name, fn) => { try { fn(); pass++; } catch (e) { console.log('FAIL', name, '\n ', e.message); process.exitCode = 1; } };
const near = (a, b, eps = 1e-6, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);
const R = (d, cmd, now) => { const r = Deck.reduce(d, cmd, now, who); assert.ok(r.ok, `${cmd.op}: ${r.why}`); return r.deck; };

test('load, play, time moves, pause holds', () => {
  let d = R(Deck.empty(), { op: 'load', src: 'https://cdn.example/a.mp4', dur: 100 }, 1000);
  assert.equal(d.layers[0].kind, 'video');
  assert.equal(d.sel, 'L1');
  assert.equal(d.clk, 'A');
  near(Deck.view(d, 'L1', 5000).t, 0);
  d = R(d, { op: 'play' }, 2000);
  near(Deck.view(d, 'L1', 12000).t, 10);
  d = R(d, { op: 'pause' }, 12000);
  near(Deck.view(d, 'L1', 50000).t, 10);
  assert.equal(Deck.view(d, 'L1', 50000).state, 'paused');
});

test('toggle, seek, nudge, stop, ends at its length, play at the end restarts', () => {
  let d = R(Deck.empty(), { op: 'load', src: 'a.mp4', dur: 30 }, 0);
  d = R(d, { op: 'toggle' }, 0);
  assert.equal(Deck.view(d, 'L1', 1000).state, 'playing');
  d = R(d, { op: 'seek', t: 20 }, 1000);
  near(Deck.view(d, 'L1', 3000).t, 22);
  d = R(d, { op: 'nudge', dt: -10 }, 3000);
  near(Deck.view(d, 'L1', 3000).t, 12);
  near(Deck.view(d, 'L1', 60000).t, 30);
  assert.equal(Deck.view(d, 'L1', 60000).state, 'ended');
  d = R(d, { op: 'toggle' }, 60000);   // play at the end: from the top
  near(Deck.view(d, 'L1', 61000).t, 1);
  d = R(d, { op: 'stop' }, 61000);
  near(Deck.view(d, 'L1', 70000).t, 0);
  assert.equal(Deck.view(d, 'L1', 70000).playing, false);
});

test('kinds from sources', () => {
  assert.equal(U.kindOf('https://youtu.be/dQw4w9WgXcQ'), 'youtube');
  assert.equal(U.kindOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10'), 'youtube');
  assert.equal(U.kindOf('https://cdn.x/y/clip.mp4?sig=1'), 'video');
  assert.equal(U.kindOf('https://cdn.x/live/index.m3u8'), 'video');
  assert.equal(U.kindOf('https://example.com/page'), 'page');
  assert.equal(U.kindOf('rec:abc'), 'rec');
  assert.equal(U.kindOf('bot:2026-11-22'), 'bot');
  assert.equal(U.kindOf('fvp:https://firer.at/room'), 'fvp');
});

test('a locked child follows its parent: waits, plays, finishes', () => {
  let d = R(Deck.empty(), { op: 'load', src: 'rec:actor', dur: 300 }, 0);
  d = R(d, { op: 'play' }, 0);
  // at parent 10 s a 20 s video goes in, locked, starting now
  d = R(d, { op: 'load', src: 'b.mp4', dur: 20, parent: 'L1' }, 10000);
  const c = Deck.byId(d, 'L2');
  assert.equal(c.lock, true);
  near(c.off, 10);
  near(Deck.view(d, 'L2', 15000).t, 5);
  assert.equal(Deck.view(d, 'L2', 15000).state, 'playing');
  assert.equal(Deck.view(d, 'L2', 31000).state, 'done');
  // scrub the parent back before the child's start: the child waits
  d = R(d, { op: 'seek', id: 'L1', t: 4 }, 31000);
  assert.equal(Deck.view(d, 'L2', 31000).state, 'waiting');
  near(Deck.view(d, 'L2', 37000).t, 0, 1e-6, 'starts exactly at its offset');
  near(Deck.view(d, 'L2', 38000).t, 1);
  // pausing the child pauses the parent (they're one clock)
  d = R(d, { op: 'pause', id: 'L2' }, 38000);
  assert.equal(Deck.view(d, 'L1', 50000).playing, false);
  near(Deck.view(d, 'L2', 50000).t, 1);
  // seeking the child moves the parent
  d = R(d, { op: 'seek', id: 'L2', t: 12 }, 50000);
  near(Deck.view(d, 'L1', 50000).t, 22);
  // nudging a waiting child is measured from its own (negative) time
  d = R(d, { op: 'seek', id: 'L1', t: 0 }, 50000);
  d = R(d, { op: 'nudge', id: 'L2', dt: 3 }, 50000);
  near(Deck.view(d, 'L1', 50000).t, 3);
});

test('unlock keeps it where it is, on its own clock; lock again keeps the offset', () => {
  let d = R(Deck.empty(), { op: 'load', src: 'rec:actor', dur: 300 }, 0);
  d = R(d, { op: 'play' }, 0);
  d = R(d, { op: 'load', src: 'b.mp4', dur: 60, parent: 'L1' }, 10000);
  d = R(d, { op: 'lock', id: 'L2', on: false }, 20000);
  near(Deck.view(d, 'L2', 20000).t, 10);
  assert.equal(Deck.view(d, 'L2', 25000).playing, true);
  d = R(d, { op: 'pause', id: 'L1' }, 25000);
  assert.equal(Deck.view(d, 'L2', 30000).playing, true, 'unlocked: the parent no longer stops it');
  d = R(d, { op: 'lock', id: 'L2', on: true }, 30000);
  near(Deck.view(d, 'L2', 30000).t, 20);
  assert.equal(Deck.view(d, 'L2', 31000).playing, false, 'locked again: follows the paused parent');
});

test('nesting: depth limit, no cycles, a recording never inside itself', () => {
  let d = Deck.empty();
  for (let i = 0; i < 4; i++) d = R(d, { op: 'load', src: `v${i}.mp4`, parent: i ? `L${i}` : undefined }, 0);
  const r = Deck.reduce(d, { op: 'load', src: 'v5.mp4', parent: 'L4' }, 0, who);
  assert.equal(r.ok, false);
  assert.match(r.why, /deep/);
  const cyc = Deck.reduce(d, { op: 'parent', id: 'L1', parent: 'L3' }, 0, who);
  assert.equal(cyc.ok, false);
  let e = R(Deck.empty(), { op: 'load', src: 'rec:x' }, 0);
  const self = Deck.reduce(e, { op: 'load', src: 'rec:x', parent: 'L1' }, 0, who);
  assert.equal(self.ok, false);
  assert.match(self.why, /itself/);
  // a deck with a cycle in it (hand-made, or damaged) is refused
  const bad = JSON.parse(JSON.stringify(d));
  bad.layers[0].parent = 'L4';
  assert.equal(Deck.valid(bad), false);
  assert.equal(Deck.valid(d), true);
});

test('unload: its children stay, on their own clocks, where they were', () => {
  let d = R(Deck.empty(), { op: 'load', src: 'rec:a', dur: 100 }, 0);
  d = R(d, { op: 'play' }, 0);
  d = R(d, { op: 'load', src: 'b.mp4', dur: 50, parent: 'L1' }, 5000);
  d = R(d, { op: 'unload', id: 'L1' }, 15000);
  assert.equal(d.layers.length, 1);
  const c = d.layers[0];
  assert.equal(c.parent, null);
  near(Deck.view(d, c.id, 15000).t, 10);
  assert.equal(Deck.view(d, c.id, 16000).playing, true);
});

test('exclusion: the room list, a layer list, carried to nested layers', () => {
  let d = R(Deck.empty(), { op: 'load', src: 'rec:a' }, 0);
  d = R(d, { op: 'load', src: 'rec:b', parent: 'L1' }, 0);
  d = R(d, { op: 'exclude', uid: 'u7', name: 'Pat', on: true }, 0);
  d = R(d, { op: 'exclude', uid: 'u9', id: 'L1', on: true }, 0);
  assert.deepEqual([...Deck.excluded(d, 'L2')].sort(), ['u7', 'u9']);
  assert.deepEqual([...Deck.excluded(d, 'L1')].sort(), ['u7', 'u9']);
  d = R(d, { op: 'exclude', uid: 'u7', on: 'flip' }, 0);
  assert.deepEqual([...Deck.excluded(d, 'L2')], ['u9']);
});

test('mute, solo (and what solo lets through), mini', () => {
  let d = R(Deck.empty(), { op: 'load', src: 'a.mp4' }, 0);
  d = R(d, { op: 'load', src: 'b.mp4', parent: 'L1' }, 0);
  d = R(d, { op: 'load', src: 'c.mp4' }, 0);
  assert.equal(Deck.audible(d, 'L3'), true);
  d = R(d, { op: 'set', id: 'L1', key: 'solo', value: 'flip' }, 0);
  assert.equal(Deck.audible(d, 'L1'), true);
  assert.equal(Deck.audible(d, 'L2'), true, 'inside a soloed layer');
  assert.equal(Deck.audible(d, 'L3'), false);
  d = R(d, { op: 'set', id: 'L1', key: 'mute', value: true }, 0);
  assert.equal(Deck.audible(d, 'L1'), false);
  d = R(d, { op: 'set', id: 'L3', key: 'place', value: 'flip' }, 0);
  assert.equal(Deck.byId(d, 'L3').place, 'mini');
});

test('refusals leave the deck alone; no-ops do not bump the revision', () => {
  const d = R(Deck.empty(), { op: 'load', src: 'a.mp4' }, 0);
  const r1 = Deck.reduce(d, { op: 'toEnd' }, 0, who);
  assert.equal(r1.ok, false);
  assert.equal(r1.deck, d);
  const r2 = Deck.reduce(d, { op: 'select', id: 'L1' }, 0, who);
  assert.equal(r2.deck, d);
  let full = Deck.empty();
  for (let i = 0; i < Deck.MAX_LAYERS; i++) full = R(full, { op: 'load', src: `v${i}.mp4` }, 0);
  assert.equal(Deck.reduce(full, { op: 'load', src: 'one-more.mp4' }, 0, who).ok, false);
});

test('the deck stays small enough for space state', () => {
  let d = Deck.empty();
  for (let i = 0; i < Deck.MAX_LAYERS; i++) d = R(d, { op: 'load', src: 'https://cdn.example.com/' + 'x'.repeat(200) + i + '.mp4', title: 'T'.repeat(80) }, 0);
  for (let i = 0; i < 40; i++) d = R(d, { op: 'exclude', uid: 'user-' + 'u'.repeat(30) + i, name: 'N'.repeat(40) }, 0);
  assert.ok(JSON.stringify(d).length < 16000);
});

test('rebase onto another clock keeps every layer where it is', () => {
  let d = R(Deck.empty(), { op: 'load', src: 'a.mp4', dur: 1000 }, 100000);
  d = R(d, { op: 'play' }, 100000);
  // device B's clock is 2500 ms behind A's: B's time = A's time - 2500
  const b = Deck.rebase(d, 2500, 'B');
  near(Deck.view(b, 'L1', 110000 - 2500).t, Deck.view(d, 'L1', 110000).t);
  assert.equal(b.clk, 'B');
});

test('the skew clock: median of the quickest round trips', () => {
  let local = 1000;
  const c = SkewClock.create({ now: () => local });
  c.setRef('B');
  // B is 3000 ms ahead; trips of 40..400 ms, some lopsided
  const trips = [[40, 20], [400, 380], [60, 30], [100, 50], [300, 20], [50, 25]];
  for (const [rtt, out] of trips) { const t0 = local; local += rtt; c.sample('B', t0, t0 + out + 3000, local); }
  assert.ok(Math.abs(c.offset - 3000) <= 15, 'offset ' + c.offset);
  assert.equal(c.sample('C', 0, 0, 1), false, 'not the reference: ignored');
});

console.log(`deck: ${pass} passed${process.exitCode ? ', some FAILED' : ''}`);
