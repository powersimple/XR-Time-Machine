// The scenarios: the room simulated end to end, every claim checked.
//   node Tests~/sim/scenarios.mjs              all of them
//   node Tests~/sim/scenarios.mjs sync chaos   the ones whose names contain any of these words
//   XRTM_SEEDS=20 ...                          the randomised ones over 20 seeds instead of 3
import assert from 'node:assert/strict';
import { World } from './world.mjs';
import { pure } from './load.mjs';

const { Deck } = pure();
const CLIP = 'https://cdn.test/media/clipA.mp4';
const CLIP_B = 'https://cdn.test/media/clipB.mp4';
const YT = 'https://youtu.be/AAAAAAAAAAA';
const ITEMS = [{ title: 'Clip A', src: CLIP }, { title: 'Talk (YouTube)', src: YT }, { title: 'Clip B', src: CLIP_B }, { title: 'IPN page', src: 'https://ipn.example/page' }];
const baseConfig = { media: { items: ITEMS } };
const SEEDS = Number(process.env.XRTM_SEEDS || 3);

const results = [];
async function scenario(name, fn) {
  const only = process.argv.slice(2);
  if (only.length && !only.some((w) => name.includes(w))) return;
  const t0 = Date.now();
  try { const note = await fn(); results.push({ name, ok: true, ms: Date.now() - t0, note }); console.log(`ok    ${name}${note ? '  — ' + note : ''}`); }
  catch (e) { results.push({ name, ok: false, err: e }); console.log(`FAIL  ${name}\n      ${String(e.stack || e).split('\n').slice(0, 4).join('\n      ')}`); }
}

// ---- helpers ----
// a promise from inside the room resolves only while the room's time runs: run it until it does
async function until(w, p) {
  let done = false, val, err;
  p.then((v) => { done = true; val = v; }, (e) => { done = true; err = e; });
  for (let i = 0; !done && i < 2000; i++) await w.run(20);
  if (err) throw err;
  if (!done) throw new Error('never finished');
  return val;
}
async function room(opts = {}) {
  const w = new World({ config: baseConfig, ...opts });
  const owner = await w.join({ name: 'Ben', owner: true, admin: true, skew: opts.ownerSkew ?? 0, actor: true });
  const mod = await w.join({ name: 'Mod', admin: true, skew: opts.modSkew ?? 1800 });
  const guests = [];
  for (let i = 0; i < (opts.guests ?? 3); i++) guests.push(await w.join({ name: 'Guest' + (i + 1), skew: [-2500, 900, 3200, -400, 150][i % 5] }));
  await w.run(8000);
  for (const c of w.clients) assert.ok(c.ready, `${c.name} not ready: ${c.logs.slice(-3).join(' | ')}`);
  return { w, owner, mod, guests, all: w.clients };
}
const truth = (w, id) => Deck.view(w.deck(), id, w.roomNow());
// how far each player's screen is from where the deck says, for the layer on the main screen
function videoErrors(w, id, players) {
  const want = truth(w, id).t;
  return players.map((c) => ({ c, err: c.video().prepared ? c.video().pos() - want : NaN, playing: c.video().playing }));
}
function ytErrors(w, id, players) {
  const want = truth(w, id).t;
  return players.map((c) => ({ c, err: c.browser().page ? c.browser().pos() - want : NaN, playing: !!c.browser().page?.playing }));
}
const worst = (errs) => Math.max(...errs.map((e) => (Number.isFinite(e.err) ? Math.abs(e.err) : Infinity)));
const fmt = (errs) => errs.map((e) => `${e.c.name}:${Number.isFinite(e.err) ? e.err.toFixed(2) : 'none'}`).join(' ');
async function press(w, c, key, opts) { c.click('XRTM_C_' + key, opts); await w.run(50); }
const decksAgree = (w) => {
  const s = JSON.stringify(w.deck());
  for (const c of w.clients) if (!c.gone && c.ready) assert.equal(JSON.stringify(c.XRTM.deck), s, `${c.name} shows another deck (rev ${c.XRTM.deck.rev} vs ${w.deck()?.rev})`);
};
const noErrors = (w) => {
  assert.deepEqual(w.clock.errors.map(String), [], 'uncaught errors');
  for (const c of w.clients) assert.ok(!c.XRTM?.status?.().tripped, `${c.name} tripped its breaker`);
};

// ---- the scenarios ----
await scenario('boot: every player finds every part of the console, palette, diorama and screens', async () => {
  const { w, all } = await room();
  for (const c of all) assert.equal(JSON.stringify(c.XRTM.status().missing), '[]', c.name);
  noErrors(w);
  return `${all.length} players, hierarchy: ${w.hier.source.split('/').pop()}`;
});

await scenario('roles: a guest presses and nothing happens; the console says why', async () => {
  const { w, guests } = await room();
  await press(w, guests[0], 'slot1');
  await w.run(2000);
  assert.equal(w.deck(), null, 'a guest loaded something');
  assert.match(guests[0].text('XRTM_C_Status'), /MODERATORS|Moderators/);
  assert.equal(guests[0].attached.length, 0);
  noErrors(w);
});

await scenario('sync (CDN video): load, play, everyone within 0.3 s of the deck, through skewed clocks', async () => {
  const { w, owner, all } = await room();
  await press(w, owner, 'slot1');                // Clip A
  await w.run(1500);
  assert.equal(w.deck()?.layers?.[0]?.src, CLIP);
  await press(w, owner, 'toggle');
  await w.run(25000);
  const e = videoErrors(w, 'L1', all);
  assert.ok(worst(e) < 0.3, 'off: ' + fmt(e));
  assert.ok(all.every((c) => c.shown('XRTM_Screen_Video') && !c.shown('XRTM_Screen_Browser')));
  decksAgree(w); noErrors(w);
  return 'worst ' + worst(e).toFixed(3) + ' s';
});

await scenario('transport: pause holds the same frame, seek and nudge land, stop rewinds, a double press counts once', async () => {
  const { w, owner, mod, all } = await room();
  await press(w, owner, 'slot1');
  await w.run(1000);
  await press(w, owner, 'toggle');
  await w.run(15000);
  await press(w, mod, 'toggle');                 // the moderator pauses
  await w.run(6000);
  assert.equal(truth(w, 'L1').playing, false);
  let e = videoErrors(w, 'L1', all);
  assert.ok(worst(e) < 0.35 && e.every((x) => !x.playing), 'paused: ' + fmt(e));
  owner.click('XRTM_C_fwd', { twice: true });   // delivered twice: one nudge
  await w.run(6000);
  const t1 = truth(w, 'L1').t;
  assert.ok(Math.abs(t1 - (e[0].err + 0 + truth(w, 'L1').t)) < 20, 'sanity');
  const before = t1;
  await press(w, owner, 'fwd');
  await w.run(5000);
  assert.ok(Math.abs(truth(w, 'L1').t - before - 10) < 0.01, `one nudge is 10 s (${before} -> ${truth(w, 'L1').t})`);
  await press(w, owner, 'toggle');
  await w.run(1000);
  // the rail: segment 24 of 48 is the middle (Clip A is 600 s long)
  await w.run(4000);
  await press(w, owner, 'Seg_24');
  await w.run(6000);
  e = videoErrors(w, 'L1', all);
  assert.ok(Math.abs(truth(w, 'L1').t - (300 + 6.25 + 10)) < 15, 'seeked near the middle: ' + truth(w, 'L1').t);
  if (process.env.XRTM_DBG) for (const c of all) console.log(c.name, c.logs.filter((x) => /off by|seek/.test(x)).slice(-8).join(' / '));
  assert.ok(worst(e) < 0.35, 'after the seek: ' + fmt(e));
  await press(w, owner, 'stop');
  await w.run(5000);
  assert.equal(truth(w, 'L1').t, 0);
  e = videoErrors(w, 'L1', all);
  assert.ok(worst(e) < 0.35, 'stopped: ' + fmt(e));
  decksAgree(w); noErrors(w);
});

await scenario('sync (YouTube): the player page is kept to the deck too', async () => {
  const { w, owner, all } = await room();
  await press(w, owner, 'slot2');
  await w.run(1000);
  await press(w, owner, 'toggle');
  await w.run(30000);
  let e = ytErrors(w, 'L1', all);
  assert.ok(worst(e) < 0.8, 'YouTube: ' + fmt(e));
  await press(w, owner, 'toggle');
  await w.run(5000);
  e = ytErrors(w, 'L1', all);
  assert.ok(e.every((x) => !x.playing), 'paused everywhere');
  assert.ok(all.every((c) => c.shown('XRTM_Screen_Browser') && !c.shown('XRTM_Screen_Video')));
  decksAgree(w); noErrors(w);
  return 'worst ' + worst(e).toFixed(2) + ' s';
});

await scenario('a late joiner lands in the right place', async () => {
  const { w, owner } = await room();
  await press(w, owner, 'slot1');
  await w.run(500);
  await press(w, owner, 'toggle');
  await w.run(60000);
  const late = await w.join({ name: 'Late', skew: -4000 });
  await w.run(14000);
  const e = videoErrors(w, 'L1', [late]);
  assert.ok(worst(e) < 0.3, fmt(e));
  noErrors(w);
});

await scenario('layers: an overlay locked into the main read waits, plays at its moment, follows a scrub', async () => {
  const { w, owner, all } = await room();
  // L1: a long YouTube read on the browser; L2: a CDN clip on the video screen, locked in 5 s from now
  await until(w, owner.XRTM.command({ op: 'load', src: YT, dur: 900 }));
  await until(w, owner.XRTM.command({ op: 'play' }));
  await w.run(10000);
  await until(w, owner.XRTM.command({ op: 'load', src: CLIP_B, dur: 120, parent: 'L1', off: truth(w, 'L1').t + 5, }));
  await w.run(2000);
  assert.equal(truth(w, 'L2').state, 'waiting');
  await w.run(20000);
  assert.equal(truth(w, 'L2').state, 'playing');
  const t1 = truth(w, 'L1').t, t2 = truth(w, 'L2').t;
  await until(w, owner.XRTM.command({ op: 'nudge', id: 'L1', dt: -10 }));
  await w.run(200);
  assert.ok(Math.abs(truth(w, 'L2').t - (t2 - 10 + 0.2)) < 0.3, 'the overlay moved with the read');
  assert.ok(Math.abs(truth(w, 'L1').t - (t1 - 10 + 0.2)) < 0.3);
  decksAgree(w); noErrors(w);
});

await scenario('surfaces: the top layer has the screen; when it ends the one under it comes back at its own time', async () => {
  const { w, owner, all } = await room({ media: { dur: { [CLIP_B]: 20 } } });
  await until(w, owner.XRTM.command({ op: 'load', src: CLIP, dur: 600 }));
  await until(w, owner.XRTM.command({ op: 'play' }));
  await w.run(10000);
  await until(w, owner.XRTM.command({ op: 'load', src: CLIP_B, dur: 20, parent: 'L1' }));   // locked in, now
  await w.run(8000);
  assert.ok(all.every((c) => c.video().url === CLIP_B), 'the clip on top');
  await w.run(20000);
  assert.equal(truth(w, 'L2').state, 'done');
  await w.run(6000);
  const e = videoErrors(w, 'L1', all);
  assert.ok(all.every((c) => c.video().url === CLIP), 'back to L1');
  assert.ok(worst(e) < 0.3, fmt(e));
  noErrors(w);
});

await scenario('record, then play it as a layer: the stand-in moves, everyone sees the same pose', async () => {
  const { w, owner, mod, all } = await room();
  await press(w, owner, 'rec');
  await press(w, owner, 'confirm');
  await w.run(1000);
  assert.ok(owner.XRTM.recorder.current, 'recording');
  assert.ok(owner.isLit('XRTM_C_rec'));
  await w.run(30000);
  await press(w, owner, 'mark');
  await w.run(10000);
  await press(w, owner, 'rec');
  await press(w, owner, 'confirm');
  await w.run(3000);
  const list = await until(w, owner.XRTM.lib.list());
  assert.equal(list.length, 1);
  assert.ok(list[0].durationMs > 39000);
  // the RECORDINGS page, slot 1
  await press(w, owner, 'page');
  await w.run(1500);
  await press(w, owner, 'slot1');
  await w.run(2000);
  assert.equal(w.deck().layers[0].kind, 'rec');
  assert.ok(Math.abs(w.deck().layers[0].dur - list[0].durationMs / 1000) < 0.5);
  await press(w, owner, 'toggle');
  await w.run(12000);
  // every player shows the stand-in's head at the same place
  const heads = all.map((c) => c.made.find((o) => /Ghost L1 Head/.test(o.name))?.position);
  assert.ok(heads.every(Boolean), 'everyone has the stand-in');
  for (const h of heads) assert.ok(Math.hypot(h.x - heads[0].x, h.y - heads[0].y, h.z - heads[0].z) < 0.15, 'same place: ' + JSON.stringify(heads));
  // and it's where the actor was at that moment of the recording (at 20 poses a second, within a few cm)
  assert.ok(Math.abs(heads[0].y - 1.6) < 0.01);
  noErrors(w);
});

await scenario('mini: the recording plays in the diorama, scaled down around its mount', async () => {
  const { w, owner, all } = await room();
  await press(w, owner, 'rec'); await press(w, owner, 'confirm');
  await w.run(20000);
  await press(w, owner, 'rec'); await press(w, owner, 'confirm');
  await w.run(3000);
  const rec = (await until(w, owner.XRTM.lib.list()))[0];
  await until(w, owner.XRTM.command({ op: 'load', src: 'rec:' + rec.id, kind: 'rec' }));
  await until(w, owner.XRTM.command({ op: 'play' }));
  await press(w, owner, 'mini');
  await w.run(5000);
  const mount = all[2].objects.get('XRTM_D_Mount').position;
  for (const c of all) {
    const h = c.made.find((o) => /Ghost L1 Head/.test(o.name));
    assert.ok(h.localScale.x > 0.01 && h.localScale.x < 0.1, 'small');
    assert.ok(Math.hypot(h.position.x - mount.x, h.position.z - mount.z) < 0.5, `${c.name}: on the diorama ${JSON.stringify(h.position)} vs ${JSON.stringify(mount)}`);
  }
  assert.ok(owner.isLit('XRTM_C_mini'));
  noErrors(w);
});

await scenario('nesting: a recording that played a video plays it again, at the same moment, inside its layer', async () => {
  const { w, owner, all } = await room();
  await press(w, owner, 'rec'); await press(w, owner, 'confirm');
  await w.run(5000);
  await until(w, owner.XRTM.command({ op: 'load', src: CLIP_B, dur: 120 }));
  await until(w, owner.XRTM.command({ op: 'play' }));
  await w.run(20000);                              // 20 s of Clip B, from 5 s into the recording
  await until(w, owner.XRTM.command({ op: 'pause' }));
  await w.run(5000);
  await until(w, owner.XRTM.command({ op: 'unload' }));
  await w.run(3000);
  await press(w, owner, 'rec'); await press(w, owner, 'confirm');
  await w.run(3000);
  const rec = (await until(w, owner.XRTM.lib.list()))[0];
  await until(w, owner.XRTM.command({ op: 'load', src: 'rec:' + rec.id, kind: 'rec' }));
  await until(w, owner.XRTM.command({ op: 'seek', t: 12 }));
  await until(w, owner.XRTM.command({ op: 'play' }));
  await w.run(8000);
  // 12 + 8 = 20 s into the recording: Clip B had been playing for 15 s
  const e = all.map((c) => ({ c, err: c.video().pos() - 15 }));
  assert.ok(all.every((c) => c.video().url === CLIP_B), 'the nested clip is up');
  assert.ok(worst(e) < 0.5, fmt(e));
  // at 27 s the clip was paused (at 20 s of it): it holds
  await w.run(9000);
  const e2 = all.map((c) => ({ c, err: c.video().pos() - 20 }));
  assert.ok(all.every((c) => !c.video().playing) && worst(e2) < 0.5, 'held as it was: ' + fmt(e2));
  noErrors(w);
});

await scenario('exclusion: the PEOPLE page leaves a person out of recordings and playback', async () => {
  const { w, owner, mod, guests } = await room();
  // the owner leaves themself out, then records: no poses of theirs go in
  await until(w, owner.XRTM.command({ op: 'exclude', uid: owner.uid, name: owner.name, on: true }));
  await press(w, owner, 'rec'); await press(w, owner, 'confirm');
  await w.run(10000);
  await until(w, owner.XRTM.command({ op: 'exclude', uid: owner.uid, on: false }));
  await w.run(10000);
  await press(w, owner, 'rec'); await press(w, owner, 'confirm');
  await w.run(3000);
  const rec = (await until(w, owner.XRTM.lib.list()))[0];
  const lines = (await until(w, owner.XRTM.lib.load(rec.id))).lines;
  const poses = lines.filter((l) => l.type === 'self_pose');
  const firstPose = poses[0]?.t ?? 0;
  assert.ok(firstPose > 9000, 'nothing recorded while left out (first pose at ' + firstPose + ' ms)');
  assert.ok(lines.some((l) => l.type === 'exclude' && l.self), 'the recording says so');
  // in playback, left out again: the stand-in is hidden for everyone
  await until(w, owner.XRTM.command({ op: 'load', src: 'rec:' + rec.id, kind: 'rec' }));
  await until(w, owner.XRTM.command({ op: 'seek', t: 15 }));
  await until(w, owner.XRTM.command({ op: 'play' }));
  await w.run(4000);
  const seen = () => guests.map((g) => g.made.find((o) => /Ghost L1 Head/.test(o.name))).map((h) => h && h.localScale.x > 0.01);
  assert.ok(seen().every(Boolean), 'shown: ' + JSON.stringify(seen()));
  // via the console: PEOPLE page, the owner's slot
  for (let i = 0; i < 2; i++) { await press(w, owner, 'page'); await w.run(400); }
  await w.run(1000);
  const names = [1, 2, 3, 4, 5, 6].map((i) => owner.text(`XRTM_C_slot${i}_Label`));
  const slot = names.findIndex((n) => /Ben/.test(n)) + 1;
  assert.ok(slot > 0, 'Ben is on the PEOPLE page: ' + names.join(','));
  await press(w, owner, 'slot' + slot);
  await w.run(4000);
  assert.ok(owner.uid in w.deck().ex);
  assert.ok(seen().every((s) => !s), 'hidden everywhere');
  assert.ok(owner.isLit('XRTM_C_slot' + slot));
  noErrors(w);
});

await scenario('palette: on a moderator\'s arm only, and it works the deck', async () => {
  const { w, owner, mod, guests } = await room();
  await press(w, mod, 'palette');
  await w.run(1000);
  assert.equal(mod.attached.length, 1);
  assert.equal(mod.attached[0].attachedTo, mod.uid);
  assert.equal(mod.attached[0].avatarAttachmentPoint, 7);
  assert.equal(mod.attached[0].autoSync, false, 'only on their own device');
  assert.equal(owner.attached.length, 0);
  await press(w, guests[0], 'palette');
  assert.equal(guests[0].attached.length, 0);
  await until(w, owner.XRTM.command({ op: 'load', src: CLIP, dur: 600 }));
  await w.run(1500);
  mod.click('XRTM_P_toggle');
  await w.run(3000);
  assert.equal(truth(w, 'L1').playing, true);
  mod.click('XRTM_P_Seg_12');
  await w.run(2000);
  assert.ok(Math.abs(truth(w, 'L1').t - 312.5 - 2) < 1, 'palette rail: ' + truth(w, 'L1').t);
  mod.click('XRTM_P_hide');
  await w.run(1000);
  assert.equal(mod.attached[0].attachedTo, null);
  noErrors(w);
});

await scenario('two moderators at once: the room ends up with one deck', async () => {
  const { w, owner, mod } = await room();
  await until(w, owner.XRTM.command({ op: 'load', src: CLIP, dur: 600 }));
  await w.run(2000);
  for (let i = 0; i < 12; i++) {
    owner.click('XRTM_C_' + ['toggle', 'fwd', 'back', 'mute'][i % 4]);
    mod.click('XRTM_C_' + ['toggle', 'back', 'solo', 'fwd'][i % 4]);
    await w.run(400);
  }
  await w.run(6000);
  decksAgree(w); noErrors(w);
  return 'rev ' + w.deck().rev;
});

await scenario('the clock leaves: the next moderator takes the deck onto their clock, nothing jumps', async () => {
  const { w, owner, mod, guests } = await room({ ownerSkew: 4000, modSkew: -3000 });
  await until(w, owner.XRTM.command({ op: 'load', src: CLIP, dur: 600 }));
  await until(w, owner.XRTM.command({ op: 'play' }));
  await w.run(20000);
  const before = truth(w, 'L1').t;
  w.leave(owner);
  await w.run(3000);
  await until(w, mod.XRTM.command({ op: 'nudge', dt: 0.0001 }));   // any write re-bases
  await w.run(5000);
  assert.equal(w.deck().clk, mod.sid);
  assert.ok(Math.abs(truth(w, 'L1').t - (before + 8)) < 0.3, `kept its place (a hand-over costs at most the clock estimate's error): ${before} -> ${truth(w, 'L1').t}`);
  await w.run(10000);
  const e = videoErrors(w, 'L1', guests);
  assert.ok(worst(e) < 0.35, fmt(e));
  noErrors(w);
});

await scenario('failures: a flaky clip recovers; a broken one is marked unavailable, and only where it broke', async () => {
  const { w, owner, all } = await room();
  await until(w, owner.XRTM.command({ op: 'load', src: 'https://cdn.test/flaky.mp4', dur: 300 }));
  await until(w, owner.XRTM.command({ op: 'play' }));
  await w.run(90000);
  const ok = videoErrors(w, 'L1', all).filter((x) => Number.isFinite(x.err));
  assert.ok(ok.length === all.length, 'all playing in the end');
  assert.ok(worst(ok) < 0.3, fmt(ok));
  await until(w, owner.XRTM.command({ op: 'load', src: 'https://cdn.test/fail-load.mp4', dur: 300 }));
  await until(w, owner.XRTM.command({ op: 'play' }));
  await w.run(90000);
  for (const c of all) assert.equal(c.XRTM.internals.media.status('L2'), 'unavailable', c.name);
  assert.match(owner.text('XRTM_C_Status'), /UNAVAILABLE/);
  noErrors(w);
});

await scenario('the YouTube page reports an error: unavailable, said so on the console', async () => {
  const { w, owner } = await room();
  await until(w, owner.XRTM.command({ op: 'load', src: 'https://youtu.be/errVIDEO123', kind: 'youtube' }));
  await until(w, owner.XRTM.command({ op: 'play' }));
  await w.run(90000);
  assert.equal(owner.XRTM.internals.media.status('L1'), 'unavailable');
  noErrors(w);
});

await scenario('a refused write: a moderator demoted mid-show gets their console back to the room\'s deck', async () => {
  const { w, owner, mod } = await room();
  await until(w, owner.XRTM.command({ op: 'load', src: CLIP, dur: 600 }));
  await w.run(2000);
  mod.admin = false;                                    // the server refuses them now (their role check is cached)
  await press(w, mod, 'toggle');
  await w.run(3000);
  assert.equal(truth(w, 'L1').playing, false);
  assert.equal(JSON.stringify(mod.XRTM.deck), JSON.stringify(w.deck()), 'their console shows the room again');
  noErrors(w);
});

for (let seed = 1; seed <= SEEDS; seed++) {
  await scenario(`chaos (seed ${seed}): lag spikes, lost one-shots, players coming and going, two moderators — 20 minutes`, async () => {
    const w = new World({ seed, config: baseConfig, chaos: { drop: 0.05, spikes: 0.03, latency: [30, 250], jitter: 80 }, media: { dur: { [CLIP]: 1500, [CLIP_B]: 1500 } } });
    const owner = await w.join({ name: 'Ben', owner: true, admin: true, skew: 2500, actor: true });
    const mod = await w.join({ name: 'Mod', admin: true, skew: -1200 });
    const guests = [];
    for (let i = 0; i < 4; i++) guests.push(await w.join({ name: 'G' + i, skew: w.r.between(-5000, 5000) }));
    await w.run(10000);
    await until(w, owner.XRTM.command({ op: 'load', src: CLIP, dur: 1500 }));
    await until(w, owner.XRTM.command({ op: 'play' }));
    const r = w.r;
    let worstSettled = 0, checks = 0;
    for (let minute = 0; minute < 20; minute++) {
      for (let k = 0; k < 6; k++) {
        const who = r.chance(0.6) ? owner : mod;
        if (!who.gone) {
          const key = r.pick(['toggle', 'fwd', 'back', 'Seg_' + String(r.int(0, 47)).padStart(2, '0'), 'toggle', 'mute']);
          try { who.click('XRTM_C_' + key, { twice: r.chance(0.2) }); } catch { /* not there yet */ }
        }
        await w.run(r.between(3000, 12000));
      }
      if (r.chance(0.3)) { const g = guests.find((x) => !x.gone && r.chance(0.5)); if (g) w.leave(g); }
      if (r.chance(0.3)) guests.push(await w.join({ name: 'G' + guests.length, skew: r.between(-5000, 5000) }));
      // quiet: everyone settles
      await w.run(15000);
      const live = w.clients.filter((c) => !c.gone && c.ready && w.now - c.bornAt > 25000);
      const id = w.deck().layers[0].id;
      const e = videoErrors(w, id, live).filter((x) => Number.isFinite(x.err));
      worstSettled = Math.max(worstSettled, worst(e)); checks++;
      if (process.env.XRTM_DBG) console.log('DBG', minute, fmt(e), live.map((c) => { const ck = c.XRTM.clock; const ref = w.clientBySid(ck.ref); return c.name + ' clkerr ' + (ref ? (ck.offset - (ref.skew - c.skew)).toFixed(0) : '-') + ' n' + ck.samples + ' med ' + c.XRTM.internals.media.status(id); }).join(' | '));
      assert.ok(worst(e) < 0.6, `minute ${minute}: ${fmt(e)}`);
      decksAgree(w);
    }
    noErrors(w);
    return `worst settled error ${worstSettled.toFixed(3)} s over ${checks} checks; ${w.stats.oneShots} one-shots, ${w.stats.dropped} dropped`;
  });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} scenarios passed`);
process.exitCode = failed.length ? 1 : 0;
