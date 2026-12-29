// Checks everything a show recording needs beyond the golden harness (which proves poses, events and WAV voices
// sample for sample): Opus voice tracks, room state (screen media), user state, moved objects, following the
// moderator's Record/Stop, a device that drops mid-recording, pose de-duplication, a crash with Opus tracks, and
// the capture report.     npm run test:capture
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMockRoomClient } from '../mock/mock-room.mjs';
import { buildScene, VOICE_SAMPLE_RATE } from '../mock/scenario.mjs';
import { scenarios } from '../mock/scenarios/index.mjs';
import { virtualClock } from '../../core/clock.mjs';
import { startRecorder } from '../../core/recorder.mjs';
import { recoverRecording } from '../../core/recover.mjs';
import { openRecording, objectAt, roomStateAt } from '../../core/reader.mjs';
import { captureReport } from '../../core/check.mjs';
import { decodeVoiceFile, findFfmpeg } from '../../core/voice-sink.mjs';
import { altspaceSource } from '../adapter.mjs';
import { codecs } from '../codec.mjs';
import { createFollower, recordingKeys, excludedUids } from '../follow.mjs';

let failed = 0, passed = 0;
const ok = (cond, what, detail = '') => { if (cond) { passed++; console.log(`ok: ${what}`); } else { failed++; console.log(`FAIL: ${what}${detail ? `  (${detail})` : ''}`); } };
const fresh = (name) => { const d = join('recordings', name); rmSync(d, { recursive: true, force: true }); return d; };
const lines = (dir, f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

if (!findFfmpeg()) { console.log('FAIL: ffmpeg with libopus is not installed: Opus voice tracks cannot be recorded on this machine'); process.exit(1); }

// ---------- 1. a show night, recorded with Opus ----------
{
  const scene = buildScene(scenarios.show);
  const clock = virtualClock({ stalls: scene.faults.clockStalls });
  const { client, durationMs } = createMockRoomClient({ clock, scene });
  const dir = fresh('test-capture-show');
  await client.joinRoom({});
  const recorder = startRecorder({ source: altspaceSource(client), clock, outDir: dir, label: 'show', voiceCodec: 'opus' });
  await clock.runFor(durationMs);
  const session = await recorder.stop();
  await client.leaveRoom();

  ok(session.status === 'complete' && session.video === false && session.voiceCodec === 'opus', 'show: complete, Opus, no video');
  ok(Object.keys(session.peers).length === 24, 'show: all 24 people are in the roster', `${Object.keys(session.peers).length}`);
  ok(session.startRoomTimeMs > 0, 'show: the room clock at the start is recorded');

  // room state: the snapshot, every change at its time, and the same final state
  const state = lines(dir, 'state.jsonl');
  const snap = state[0];
  ok(snap.full && JSON.stringify(snap.protected) === JSON.stringify(scene.initialState.protected), 'screen media: the starting state is recorded whole');
  const room = state.filter((l) => l.type === 'room' && !l.full);
  let stateOk = room.length === scene.roomChanges.length, worst = 0;
  scene.roomChanges.forEach((c, i) => {
    const got = room[i];
    if (!got || got.scope !== c.scope || got.changes[0].path !== c.path || got.changes[0].value !== c.value) stateOk = false;
    else worst = Math.max(worst, Math.abs(got.t - c.atMs));
  });
  ok(stateOk && worst <= 150, `screen media: all ${scene.roomChanges.length} changes recorded in order, worst timing ${worst} ms`);
  ok(JSON.stringify(roomStateAt(state, durationMs)) === JSON.stringify(scene.roomStateAt(durationMs)), 'screen media: replaying the changes gives the room state at the end');
  ok(roomStateAt(state, 40_000).protected.polysconsole_video === 'dQw4w9WgXcQ@12' && roomStateAt(state, 20_000).protected.polysconsole_vol === '25', 'screen media: the video and volume at a given moment can be read back');

  const user = state.filter((l) => l.type === 'user');
  ok(user.length === scene.userChanges.length && user.every((u, i) => u.peer === `p-${scene.userChanges[i].who}` && u.changes[0].path === scene.userChanges[i].path && Math.abs(u.t - scene.userChanges[i].atMs) <= 40),
    `user state: ${scene.userChanges.length} changes (mute, raised hand, avatar) recorded against the right people`);

  // objects
  const rec = await openRecording(dir, { codecs });
  ok(rec.objects.size === scene.objects.length, `objects: all ${scene.objects.length} synced objects were seen`);
  let worstM = 0, samples = 0;
  for (const o of scene.objects) {
    const got = rec.objects.get(o.id);
    for (let t = 200; t < durationMs; t += 137) {
      const want = scene.objectExistsAt(o, t) ? scene.objectPoseAt(o, t).position : null;
      const have = got && objectAt(got, t);
      if (!want || !have) continue; // around creation and deletion either may be a tick apart
      worstM = Math.max(worstM, Math.hypot(have.pos[0] - want[0], have.pos[1] - want[1], have.pos[2] - want[2]));
      samples++;
    }
  }
  ok(worstM < 0.03, `objects: positions match the scene at ${samples} moments, worst ${(worstM * 1000).toFixed(1)} mm`);
  const trophy = rec.objects.get('Poly Trophy Body 01');
  ok(JSON.stringify(trophy.owners.slice(1).map((x) => x[1])) === JSON.stringify(['p-host', 'p-lena']), 'objects: who carried the trophy is recorded (host, then Lena)');
  ok(rec.objects.get('Poly Trophy Body 03').moves.length === 1, 'objects: one that never moved costs one line');
  const mono = rec.objects.get('Mini Monolith 2022');
  ok(Math.abs(mono.firstMs - 50_000) < 60 && Math.abs(mono.deletedMs - 110_000) < 60, 'objects: appearing and being removed are recorded');

  // Opus voice tracks against the scene's voices: loudness envelope, timing and length
  let voiceOk = true, detail = '';
  for (const id of ['host', 'lena', 'pia']) {
    const c = scene.byId.get(id);
    const file = session.peers[`p-${id}`].voiceFile;
    const pcm = decodeVoiceFile(join(dir, file));
    const truth = scene.voiceSamples(c, 0, Math.round((durationMs / 1000) * VOICE_SAMPLE_RATE));
    // loudness in every 20 ms window, scene against decoded track: a shift, a dropout or a burst all show up here
    const win = 960, n = Math.min(Math.floor(pcm.length / win), Math.floor(truth.length / win));
    let bad = 0, worstDiff = 0;
    for (let i = 0; i < n; i++) {
      let x = 0, y = 0;
      for (let k = 0; k < win; k++) { const a = truth[i * win + k], b = pcm[i * win + k] / 32768; x += a * a; y += b * b; }
      const d = Math.abs(Math.sqrt(x / win) - Math.sqrt(y / win));
      if (d > 0.01) bad++;
      worstDiff = Math.max(worstDiff, d);
    }
    const lengthErr = Math.abs(pcm.length - truth.length) / VOICE_SAMPLE_RATE;
    if (!(file.endsWith('.opus') && bad <= n * 0.002 && worstDiff < 0.03 && lengthErr < 0.05)) { voiceOk = false; detail += `${id}: ${bad} of ${n} windows off, worst ${worstDiff.toFixed(3)}, length off ${lengthErr.toFixed(3)} s; `; }
  }
  ok(voiceOk, 'voices: Opus tracks match the scene (loudness in every 20 ms window, same length, no bursts or dropouts)', detail);
  const opusBytes = Object.values(session.peers).filter((p) => p.voiceFile).reduce((s, p) => s + statSync(join(dir, p.voiceFile)).size, 0);
  const voicesN = Object.values(session.peers).filter((p) => p.voiceFile).length;
  ok(voicesN === 19 && opusBytes < voicesN * 120 * 48000 * 2 / 15, `voices: ${voicesN} separate tracks, ${(opusBytes / 1e6).toFixed(1)} MB in all (WAV would be ${(voicesN * 120 * 96000 / 1e6).toFixed(0)} MB)`);
  ok(!Object.keys(session.peers).some((id) => ['p-milo', 'p-quin', 'p-uma', 'p-yara', 'p-cass'].includes(id) && session.peers[id].voiceFile), 'voices: people muted throughout have no track');

  const report = captureReport(rec);
  ok(report.problems.length === 0, 'the capture report finds no problems', report.problems.join('; '));
  ok(report.rows.every((r) => r.poses > 0 && r.bonePct >= 90), 'the capture report: every person has poses, with full-body data');
}

// ---------- 2. a still audience costs almost nothing ----------
{
  const still = { position: [1, 800, 2], rotation: [0, 0, 0, 1], bones: new Uint8Array([1, 2, 3]) };
  let x = 0;
  const source = {
    platform: 'test', peers: () => [{ id: 'a', displayName: 'Still' }, { id: 'b', displayName: 'Walker' }],
    on: () => () => {}, onVoiceFrame: () => () => {},
    samplePose: (id) => (id === 'a' ? still : { position: [(x += 0.01), 800, 0], rotation: [0, 0, 0, 1] }),
  };
  const clock = virtualClock();
  const dir = fresh('test-capture-dedupe');
  const recorder = startRecorder({ source, clock, outDir: dir, dedupePoses: true });
  await clock.runFor(10_000);
  await recorder.stop();
  const p = lines(dir, 'poses.jsonl');
  const a = p.filter((l) => l.peer === 'a'), b = p.filter((l) => l.peer === 'b');
  ok(a.length >= 10 && a.length <= 12 && b.length >= 298, `de-duplication: someone sitting still writes ${a.length} poses in 10 s; someone walking writes ${b.length}`);
  let gap = 0; for (let i = 1; i < a.length; i++) gap = Math.max(gap, a[i].t - a[i - 1].t);
  ok(gap <= 1040, `de-duplication: a still person is still written every second (longest gap ${Math.round(gap)} ms)`);
}

// ---------- 2b. leaving people out (XR Time Machine's PEOPLE page) ----------
{
  ok(JSON.stringify(excludedUids({ 'xrtm1.deck': JSON.stringify({ ex: { u2: 'Bea', u1: 'Al' } }) })) === '["u1","u2"]' && excludedUids({}).length === 0 && excludedUids({ 'xrtm1.deck': 'not json' }).length === 0,
    'exclusion: the deck\'s room-wide list is read as user ids');
  const voiceHandlers = [];
  const source = {
    platform: 'test',
    peers: () => [{ id: 'a', displayName: 'Al', userId: 'u1' }, { id: 'b', displayName: 'Bea', userId: 'u2' }, { id: 'c', displayName: 'Al (replay)', userId: 'bot9' }],
    on: () => () => {}, onVoiceFrame: (f) => { voiceHandlers.push(f); return () => {}; },
    samplePose: () => ({ position: [0, 800, 0], rotation: [0, 0, 0, 1] }),
  };
  const clock = virtualClock();
  const dir = fresh('test-capture-exclude');
  const recorder = startRecorder({ source, clock, outDir: dir });
  const talk = clock.every(20, () => { for (const id of ['a', 'b']) for (const f of voiceHandlers) f({ peerId: id, samples: new Float32Array(960).fill(0.1), channels: 1, sampleRate: 48000 }); });
  await clock.runFor(3000);
  recorder.exclude(['u2']);                       // Bea is left out from 3 s
  await clock.runFor(3000);
  recorder.exclude([]);                           // and back in at 6 s
  await clock.runFor(2000);
  talk();
  const session = await recorder.stop();
  const p = lines(dir, 'poses.jsonl');
  const bea = p.filter((l) => l.peer === 'b'), al = p.filter((l) => l.peer === 'a');
  const beaGap = bea.filter((l) => l.t > 3100 && l.t < 5900).length;
  ok(beaGap === 0 && bea.some((l) => l.t > 6100) && al.filter((l) => l.t > 3100 && l.t < 5900).length > 70,
    `exclusion: no body for Bea while she's left out (${beaGap} poses), hers again after, Al's throughout`);
  ok(p.every((l) => l.peer !== 'c'), 'exclusion: a replay bot is never recorded as a person');
  const ex = session.markers.filter((m) => m.type === 'exclude');
  ok(ex.length === 2 && ex[0].added[0] === 'u2' && ex[1].removed[0] === 'u2' && Math.abs(ex[0].t - 3000) < 50, 'exclusion: the timeline says when she was left out and when she came back');
  ok(session.excludedVoiceFrames > 100 && session.peers.b.voiceFile, `exclusion: her voice isn't written while she's out (${session.excludedVoiceFrames} frames dropped), her track exists for the rest`);
}

// ---------- 3. following the moderator's Record and Stop ----------
{
  ok(recordingKeys({ 'xrtm.recs.abc': JSON.stringify({ id: 'r1' }), 'xrtm.play': '{}', other: 1 }).length === 1 && recordingKeys({ 'xrtm.recs': { abc: { id: 'r2' } } })[0].rec.id === 'r2', 'follow: finds recording keys, flat or nested');
  const scene = buildScene(scenarios.crowd);
  const clock = virtualClock();
  const { client } = createMockRoomClient({ clock, scene });
  await client.joinRoom({});
  const outRoot = fresh('test-capture-follow');
  const logs = [], finished = [];
  const follower = createFollower({
    client, clock, outRoot, lingerMs: 3000, staleMs: 4000, statusMs: 1000, log: (m) => logs.push(m),
    makeRecorder: (outDir, label, meta) => startRecorder({ source: altspaceSource(client), clock, outDir, label, voiceCodec: 'opus', dedupePoses: true, meta }),
    onFinished: (s, d) => finished.push({ s, d }),
  });
  const key = (who, id) => [`xrtm.recs.rs-p-${who}`, JSON.stringify({ id, by: who, bySid: `rs-p-${who}`, startedUtc: 'x', aliveUtc: String(clock.now()) })];
  const P = { scope: 'protected' };
  await clock.runFor(2000);
  ok(follower.current === null && JSON.parse(client.ownUserState.xrtm).state === 'idle', 'follow: waits, and says so in its own user state (the sleeve reads this)');
  await client.setRoomState(...key('ana', 'take-one'), P);       // Ana presses Record
  await clock.runFor(300);
  ok(follower.current?.id === 'take-one' && JSON.parse(client.ownUserState.xrtm).state === 'recording', 'follow: starts when a moderator presses Record');
  await clock.runFor(3000);
  await client.setRoomState(key('ana')[0], JSON.stringify({ id: 'take-one', by: 'ana', bySid: 'rs-p-ana', startedUtc: 'x', marks: 1, mark: 'Finale' }), P); // MARK on her sleeve
  await clock.runFor(2700);
  await client.deleteRoomState(key('ana')[0], P);                // Ana presses Stop (she's still here)
  await clock.runFor(2500);
  await follower.settled();
  ok(follower.current === null && finished.length === 1 && Math.abs(finished[0].s.durationMs - 6000) < 2300, `follow: stops when she presses Stop (${(finished[0]?.s.durationMs / 1000).toFixed(1)} s recorded)`);
  ok(finished[0]?.s.status === 'complete' && finished[0].s.follows.id === 'take-one' && finished[0].s.markers.map((m) => m.type).join() === 'take_started,chapter,take_stopped' && finished[0].s.markers[1].label === 'Finale', 'follow: the recording is complete, marked with its take and the chapter pressed on the sleeve');
  // the moderator's own device file beside it (the world plugin's .xrtm, through the Windows helper): tracked objects and chapters fold in
  writeFileSync(join(outRoot, 'take-one.xrtm'), [
    { type: 'header', format: 'xrtm', version: 0, id: 'take-one', startedUtc: new Date(Date.parse(finished[0].s.recordedAt) - 500).toISOString() },
    { t: 10, type: 'object', name: 'Poly Trophy Body 07' },
    { t: 1500, type: 'object_pose', name: 'Poly Trophy Body 07', p: [1, 801, 2], r: [0, 0, 0, 1] },
    { t: 2500, type: 'object_pose', name: 'Poly Trophy Body 07', p: [2, 801, 2], r: [0, 0, 0, 1] },
    { t: 3500, type: 'chapter', label: 'Finale' }, { t: 4000, type: 'chapter', label: 'Only on the device' },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const merged = await openRecording(join(outRoot, 'take-one.bot'), { codecs });
  const tracked = merged.objects.get('device:Poly Trophy Body 07');
  ok(tracked?.moves.length === 2 && tracked.moves[0][0] === 1000 && merged.device.chapters === 1 && merged.events.filter((e) => e.type === 'chapter').length === 2,
    "device file: the moderator's own recording adds its tracked objects and chapters, on the bot's clock, without doubling a chapter the bot already has");
  ok(existsSync(join(outRoot, 'take-one.bot', 'session.json')), 'follow: it lands in <recording id>.bot');

  // Dee (leaves the scene at 11.1 s) presses Record, then her headset drops; another moderator clears her key.
  await client.setRoomState(...key('dee', 'take-two'), P);       // t = 10.5 s
  await clock.runFor(1500);                                      // t = 12 s: Dee has gone
  ok(follower.current?.id === 'take-two', 'follow: a second recording starts');
  await client.deleteRoomState(key('dee')[0], P);
  await clock.runFor(1000);
  ok(follower.current?.lingering === true && JSON.parse(client.ownUserState.xrtm).state === 'lingering', 'device dropped: the bot keeps recording (lingering), it does not stop');
  await client.setRoomState(...key('ana', 'take-two-b'), P);     // Ana presses Record: carry on in the same recording
  await clock.runFor(1500);
  ok(follower.current?.id === 'take-two' && follower.current.lingering === false, 'device dropped: Record from another moderator carries on in the same recording');
  await client.deleteRoomState(key('ana')[0], P);
  await clock.runFor(2500);
  await follower.settled();
  const two = finished[1]?.s;
  ok(two && two.markers.map((m) => m.type).join() === 'take_started,recorder_device_left,take_resumed,take_stopped', 'device dropped: the timeline is marked started, device left, resumed, stopped', two?.markers.map((m) => m.type).join());

  // Nobody presses Record again: it finishes by itself after the linger time.
  await client.setRoomState(...key('zed', 'take-three'), P);     // "zed" was never in the room: a key left by a device that's gone
  await clock.runFor(800);
  await client.deleteRoomState(key('zed')[0], P);
  await clock.runFor(1000);
  ok(follower.current?.lingering === true, 'linger: recording continues after the key goes');
  await clock.runFor(4500);
  await follower.settled();
  ok(follower.current === null && finished.length === 3 && finished[2].s.status === 'complete', 'linger: with no new Record it finishes cleanly by itself');
  await follower.close();
  await client.leaveRoom();
}

// ---------- 4. a crash with Opus tracks ----------
{
  const dir = fresh('test-capture-crash');
  const child = fork(fileURLToPath(new URL('./crash-child.mjs', import.meta.url)), ['campfire', dir], { stdio: 'inherit', env: { ...process.env, XRTM_TEST_CODEC: 'opus' } });
  await new Promise((resolve) => child.once('message', resolve));
  await new Promise((resolve) => setTimeout(resolve, 5000));
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 800)); // the encoders see their input close and finish their files
  const { session } = recoverRecording(dir);
  ok(session.status === 'recovered' && session.durationMs > 3500, `crash: recovered ${(session.durationMs / 1000).toFixed(1)} s of a recording killed at 5 s`);
  let shortest = Infinity;
  for (const p of Object.values(session.peers)) if (p.voiceFile) shortest = Math.min(shortest, decodeVoiceFile(join(dir, p.voiceFile)).length / 48000);
  ok(shortest > 2.5 && shortest < 6, `crash: every Opus track still plays (shortest ${shortest.toFixed(1)} s)`);
  const rec = await openRecording(dir, { codecs });
  ok(rec.durationMs > 3500 && rec.state.length >= 1, 'crash: the recovered recording opens for playback');
}

console.log(failed ? `\n${failed} of ${failed + passed} checks FAILED` : `\nAll ${passed} capture checks pass.`);
process.exit(failed ? 1 : 0);
