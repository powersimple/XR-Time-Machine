// Replay, driven by XR Time Machine 1.0's deck ("xrtm.replay" v2), with people left out. No world: a stand-in SDK
// records what each replay bot would publish. Run: node test/replay.test.mjs
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { virtualClock } from '../../core/clock.mjs';
import { startRecorder } from '../../core/recorder.mjs';
import { createReplay, REPLAY_KEY } from '../replay.mjs';

let failed = 0, passed = 0;
const ok = (cond, what, detail = '') => { if (cond) { passed++; console.log(`ok: ${what}`); } else { failed++; console.log(`FAIL: ${what} ${detail}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- a recording: Al walks along x, Bea stands at x = 5 ----
const dir = join('recordings', 'test-replay-exclude');
rmSync(dir, { recursive: true, force: true });
{
  let x = 0;
  const source = {
    platform: 'test',
    peers: () => [{ id: 'a', displayName: 'Al', userId: 'u1' }, { id: 'b', displayName: 'Bea', userId: 'u2' }, { id: 'c', displayName: 'Cy', userId: 'u3' }],
    on: () => () => {}, onVoiceFrame: () => () => {},
    samplePose: (id) => ({ position: id === 'a' ? [(x += 0.01), 800, 0] : id === 'b' ? [5, 800, 0] : [9, 800, 0], rotation: [0, 0, 0, 1] }),
  };
  const clock = virtualClock();
  const r = startRecorder({ source, clock, outDir: dir, label: 'test-replay-exclude' });
  await clock.runFor(20_000);
  await r.stop();
}

// ---- a stand-in SDK: one fake room client per bot; the room state is shared ----
const room = { values: {} };
const bots = [];
const sdk = {
  BONE_POSE_CODEC_ID: 'bones',
  PcmClock: class { start() {} stop() {} add() { return () => {}; } },
  userStateOps: () => [], emptyUserState: () => ({}),
  hardLeave: async () => {},
  attachPcmVoice: async () => { throw new Error('no audio in this test'); },
  async createRoomClient({ displayName }) {
    const handlers = {};
    const bot = { name: displayName, pub: null };
    bots.push(bot);
    const client = {
      transforms: { extensions: { get: () => true, register() {} }, createPublisher: async (o) => { bot.pub = o; } },
      on: (n, f) => { (handlers[n] ||= []).push(f); return () => {}; },
      fire: (n) => (handlers[n] || []).forEach((f) => f()),
      joinRoom: async () => {}, batchOwnUserState: async () => {}, setOwnUserState: async () => {},
      getRoomState: () => room, setRoomState: async (k, v) => { room.values[k] = v; }, deleteRoomState: async (k) => { delete room.values[k]; },
    };
    bot.client = client;
    return { client, altspace: { dispose() {} } };
  },
};
const write = (layer) => {
  room.values[REPLAY_KEY] = JSON.stringify({ v: 2, from: 'xrtm1', seq: ++seq, layers: [layer] });
  for (const b of bots) b.client.fire('roomStateChanged');
};
let seq = 0;
const posOf = (name) => bots.find((b) => b.name === `${name} (replay)`)?.pub?.source.sample().position;

const logs = [];
const replay = await createReplay({ dir, sdk, clientId: 'x', roomId: 'r', instance: 'i', exclude: 'u3', log: (m) => logs.push(m) });
ok([...replay.cast].sort().join() === 'Al,Bea', '--exclude: Cy (u3) is never brought back', replay.cast.join());

// the deck plays the layer from 4 s
write({ id: 'L1', rec: 'test-replay-exclude', t: 4, playing: true, at: Date.now(), mute: false, exclude: [] });
await sleep(300);
ok(replay.status().playing && Math.abs(replay.status().t - 4300) < 250, `v2: the deck's layer plays it from where the deck says (${replay.status().t} ms)`);
const bea0 = posOf('Bea');
ok(bea0 && bea0[1] === 800, 'v2: Bea is on stage');

// the PEOPLE page leaves Bea out
write({ id: 'L1', rec: 'test-replay-exclude', t: 4.3, playing: true, at: Date.now(), mute: false, exclude: ['u2'] });
await sleep(100);
const bea1 = posOf('Bea'), al1 = posOf('Al');
ok(bea1 && bea1[1] < 600, `exclusion: Bea goes offstage while she's left out (y ${bea1?.[1]})`);
ok(al1 && al1[1] === 800, 'exclusion: Al stays on stage');

// back in, and a pause from the deck
write({ id: 'L1', rec: 'test-replay-exclude', t: 6, playing: false, at: Date.now(), mute: false, exclude: [] });
await sleep(100);
ok(posOf('Bea')?.[1] === 800 && !replay.status().playing && Math.abs(replay.status().t - 6000) < 5, 'v2: back on stage, paused at the deck\'s time');

// another recording's layer is not ours
write({ id: 'L2', rec: 'some-other-take', t: 1, playing: true, at: Date.now(), mute: false, exclude: ['u1'] });
await sleep(100);
ok(!replay.status().playing && posOf('Al')?.[1] === 800, 'v2: a layer naming another recording is ignored');

await replay.close();
console.log(failed ? `\n${failed} of ${failed + passed} checks FAILED` : `\nAll ${passed} replay checks pass.`);
process.exit(failed ? 1 : 0);
