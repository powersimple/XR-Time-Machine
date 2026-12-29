// Records a session as data: every participant's root transform and body pose, each voice as its own track,
// the room's shared state (which carries the media on its screens), everyone's user state, and synced objects.
// No video, ever: that is made afterwards, from the data.
// Platform-agnostic: it reads from a source (see ./source.mjs), which a platform plugin such as Altspace provides.
//
// Output (a plain dev format until MCAP lands; see PLAN.md). Everything is on one clock: t = ms since the start.
//   session.json        source, roster with join/leave sessions, timing, rates, files. Written at start, on every
//                       roster change, every few seconds and at stop ("status": "recording" until then), so a
//                       crash leaves it usable.
//   poses.jsonl         one line per participant per sample: { t, peer, pos, rot, bones }  (t to 0.1 ms; bones = base64, source's codec)
//   events.jsonl        joins/leaves, speaking start/stop, markers (takes, chapters), connection trouble
//   state.jsonl         room state: one full snapshot, then every change; and every user-state change
//                       { t, type: 'room', full, public, protected } | { t, type: 'room', scope, changes }
//                       { t, type: 'user', peer, full?, changes }
//   objects.jsonl       synced objects: { t, type: 'object', id, typeKey, owner, ... } when first seen,
//                       'object_owner' / 'object_deleted', and { t, id, pos, rot } whenever one moves
//   voice-<peer>.opus   Ogg Opus, mono, aligned to recording start, encoded while recording (or .wav: see voiceCodec)
// Streams are appended line by line and flushed by Node as they go; nothing grows in memory with length.
import { mkdirSync, writeFileSync, createWriteStream, renameSync } from 'node:fs';
import { join } from 'node:path';
import { SAMPLE_RATE, downmix, floatToS16, resampleLinear } from './audio.mjs';
import { assertSource } from './source.mjs';
import { VoiceTrack } from './voice-track.mjs';
import { voiceExtension, voiceSink } from './voice-sink.mjs';

const POSE_HZ = 30;
const OBJECT_HZ = 15;
const KEEPALIVE_MS = 1000;      // with dedupePoses: a still participant is still written this often
const SESSION_EVERY_MS = 5000;  // session.json is refreshed this often, so a crash loses little of the stats

// voiceCodec: 'wav' (exact; the golden harness) or 'opus' (live recording: small files, needs ffmpeg).
// dedupePoses: don't repeat a pose that hasn't changed (a seated audience costs almost nothing).
export function startRecorder({ source, clock, outDir, label = 'recording', voiceCodec = 'wav', voiceKbps = 40, dedupePoses = false, meta = {}, log = console.warn }) {
  assertSource(source);
  mkdirSync(outDir, { recursive: true });
  const t0 = clock.now();
  const at = () => Math.round(clock.now() - t0);
  // Pose times keep 0.1 ms: at walking speed a rounded millisecond is already a millimetre of error.
  const atFine = () => Math.round((clock.now() - t0) * 10) / 10;
  const stream = (name) => createWriteStream(join(outDir, name));
  const poses = stream('poses.jsonl');
  const events = stream('events.jsonl');
  const state = stream('state.jsonl');
  const objects = stream('objects.jsonl');
  const roster = new Map(); // peer id -> { displayName, userId, profile, sessions: [{ joinedMs, leftMs? }], present }
  const voices = new Map(); // peer id -> VoiceTrack
  const voiceFiles = new Map(); // peer id -> file name
  const lastPose = new Map(); // peer id -> { key, t }
  const seenObjects = new Map(); // object id -> { key, owner }
  const stats = { poseSamples: 0, voiceFrames: 0, voiceErrors: 0, stateChanges: 0, objectSamples: 0 };
  const markers = [];
  // Left out (XR Time Machine's PEOPLE page, or a replay bot): their poses, voice and user state aren't recorded while
  // they are; an event says when. By user id, so it holds across a reconnect.
  const excluded = new Set();
  const isReplayBot = (r) => /\(replay\)\s*$/.test(r?.displayName ?? '');
  const left = (id) => { const r = roster.get(id); return !!r && (isReplayBot(r) || (r.userId != null && excluded.has(String(r.userId)))); };
  stats.excludedPoses = 0; stats.excludedVoiceFrames = 0;
  let stopped = false;
  let roomTime;
  try { roomTime = source.roomTime?.(); } catch { /* optional */ }

  const line = (s, o) => s.write(`${JSON.stringify(o)}\n`);
  const event = (type, data, t = at()) => line(events, { t, type, ...data });
  const guarded = (what, fn) => (...a) => { if (stopped) return; try { fn(...a); } catch (error) { log(`recorder ${what}: ${error.message}`); } };

  function addPeer(p) {
    if (p.isLocal) return;
    let r = roster.get(p.id);
    if (r?.present) return;
    if (!r) roster.set(p.id, (r = { displayName: p.displayName, userId: p.userId, profile: p.profile, sessions: [], present: false }));
    r.displayName = p.displayName ?? r.displayName; // a reconnect may bring a new name
    r.present = true;
    r.sessions.push({ joinedMs: at() });
    event('peer_joined', { peer: p.id, name: r.displayName, ...(r.sessions.length > 1 ? { rejoin: true } : {}) });
    writeSession('recording');
  }

  function removePeer(p) {
    const r = roster.get(p.id);
    if (!r?.present) return;
    r.present = false;
    r.sessions.at(-1).leftMs = at();
    lastPose.delete(p.id);
    voices.get(p.id)?.flush(); // commit held-back audio and close any open speech turn
    event('peer_left', { peer: p.id, name: r.displayName });
    writeSession('recording');
  }

  function voiceFor(id) {
    let v = voices.get(id);
    if (!v) {
      const file = `voice-${String(id).replace(/[^A-Za-z0-9_.-]/g, '_')}.${voiceExtension(voiceCodec)}`;
      const sink = voiceSink(join(outDir, file), voiceCodec, {
        kbps: voiceKbps,
        onProblem: (m) => { log(`recorder voice: ${m}`); if (!stopped) event('voice_problem', { peer: id, message: m }); },
      });
      v = new VoiceTrack(sink, {
        onSpeaking: (kind, ms) => event(kind === 'started' ? 'speaking_started' : 'speaking_stopped', { peer: id, [kind === 'started' ? 'startedMs' : 'endedMs']: ms }),
      });
      voices.set(id, v);
      voiceFiles.set(id, file);
    }
    return v;
  }

  const offs = [source.on('peerJoined', guarded('join', addPeer)), source.on('peerLeft', guarded('leave', removePeer))];
  for (const p of source.peers()) addPeer(p);

  const stopPoses = clock.every(1000 / POSE_HZ, () => {
    const t = atFine();
    for (const [id, r] of roster) {
      if (!r.present) continue;
      if (left(id)) { stats.excludedPoses++; continue; }
      let pose;
      try { pose = source.samplePose(id); } catch (error) { log(`recorder pose ${id}: ${error.message}`); continue; }
      if (!pose) continue;
      const bones = pose.bones ? Buffer.from(pose.bones).toString('base64') : undefined;
      if (dedupePoses) {
        const key = `${pose.position}|${pose.rotation}|${bones}`;
        const last = lastPose.get(id);
        if (last && last.key === key && t - last.t < KEEPALIVE_MS) continue;
        lastPose.set(id, { key, t });
      }
      line(poses, { t, peer: id, pos: pose.position, rot: pose.rotation, bones });
      stats.poseSamples++;
    }
  });

  // ---- room state and user state: every change, as it happens ----
  if (source.roomState) {
    try {
      const snap = source.roomState();
      if (snap) line(state, { t: at(), type: 'room', full: true, public: snap.public ?? {}, protected: snap.protected ?? {} });
    } catch (error) { log(`recorder room state: ${error.message}`); }
  }
  if (source.onRoomState) offs.push(source.onRoomState(guarded('room state', (e) => {
    stats.stateChanges++;
    if (e.full) line(state, { t: at(), type: 'room', full: true, public: e.public ?? {}, protected: e.protected ?? {} });
    else line(state, { t: at(), type: 'room', scope: e.scope, changes: e.changes });
  })));
  if (source.onUserState) offs.push(source.onUserState(guarded('user state', (e) => {
    if (left(e.peerId)) return;
    stats.stateChanges++;
    line(state, { t: at(), type: 'user', peer: e.peerId, ...(e.full ? { full: true } : {}), ...(e.removed ? { removed: true } : {}), changes: e.changes ?? [] });
  })));
  if (source.onConnection) offs.push(source.onConnection(guarded('connection', (e) => event('connection', e))));

  // ---- synced objects: what exists, who holds it, and where it is whenever it moves ----
  function noteObject(o, why) {
    if (!o?.id) return;
    const known = seenObjects.get(o.id);
    if (!known) {
      seenObjects.set(o.id, { key: '', owner: o.owner });
      line(objects, { t: at(), type: 'object', id: o.id, typeKey: o.typeKey, name: o.name, owner: o.owner, origin: o.origin, meta: o.meta, ...(why ? { why } : {}) });
    } else if (o.owner !== undefined && known.owner !== o.owner) {
      known.owner = o.owner;
      line(objects, { t: at(), type: 'object_owner', id: o.id, owner: o.owner, ...(why ? { why } : {}) });
    }
  }
  if (source.objects) { try { for (const o of source.objects()) noteObject(o); } catch (error) { log(`recorder objects: ${error.message}`); } }
  if (source.onObject) offs.push(source.onObject(guarded('object', (e) => {
    if (e.kind === 'deleted') { if (seenObjects.delete(e.id)) line(objects, { t: at(), type: 'object_deleted', id: e.id, reason: e.reason }); return; }
    noteObject(e.object, e.reason);
  })));
  const stopObjects = source.sampleObject ? clock.every(1000 / OBJECT_HZ, () => {
    const t = atFine();
    for (const [id, known] of seenObjects) {
      let pose;
      try { pose = source.sampleObject(id); } catch (error) { log(`recorder object ${id}: ${error.message}`); continue; }
      if (!pose?.position) continue;
      const key = `${pose.position}|${pose.rotation}`;
      if (key === known.key) continue; // only when it moved
      known.key = key;
      line(objects, { t, id, pos: pose.position, rot: pose.rotation });
      stats.objectSamples++;
    }
  }) : () => {};

  const stopVoice = source.onVoiceFrame((frame) => {
    if (stopped) return;
    // a left-out voice isn't written: the gap is silence on that track, as a mute is
    if (left(frame.peerId)) { stats.excludedVoiceFrames++; return; }
    try {
      let mono = downmix(frame.samples, frame.channels);
      if (frame.sampleRate !== SAMPLE_RATE) mono = resampleLinear(mono, frame.sampleRate, SAMPLE_RATE);
      let sum = 0;
      for (const s of mono) sum += s * s;
      voiceFor(frame.peerId).push(floatToS16(mono), Math.sqrt(sum / mono.length), clock.now() - t0);
      stats.voiceFrames++;
    } catch (error) {
      stats.voiceErrors++;
      if (stats.voiceErrors <= 5 || stats.voiceErrors % 1000 === 0) log(`recorder voice: ${error.message}`);
    }
  });

  function writeSession(status, extra = {}) {
    const { voiceParts = {}, ...rest } = extra;
    const session = {
      format: 'xr-time-machine-dev', version: 2, status, label, recordedAt: new Date(Date.now() - at()).toISOString(),
      source: { platform: source.platform, boneCodec: source.boneCodec ?? null },
      ...meta,
      // Where time 0 of this recording falls on the clock it was recorded against.
      startClockMs: t0,
      ...(roomTime !== undefined ? { startRoomTimeMs: roomTime } : {}), // the room's own clock: lines up several recorders
      clock: clock.kind ?? 'wall', // 'virtual' means a deterministic mock run, so timing can be checked exactly
      aliveMs: at(), // how far the recording had got when this was written
      poseHz: POSE_HZ, objectHz: OBJECT_HZ, dedupePoses, voiceSampleRate: SAMPLE_RATE, voiceCodec, ...(voiceCodec === 'opus' ? { voiceKbps } : {}),
      video: false, // by design
      files: { poses: 'poses.jsonl', events: 'events.jsonl', state: 'state.jsonl', objects: 'objects.jsonl' },
      ...stats, objectsSeen: seenObjects.size, markers, excluded: [...excluded], ...rest,
      // a voice heard from someone the roster never listed (a race at join): the file is kept and named here
      voicesWithoutPeer: [...voiceFiles].filter(([id]) => !roster.has(id)).map(([id, file]) => ({ id, file })),
      peers: Object.fromEntries([...roster].map(([id, r]) => [id, {
        displayName: r.displayName, userId: r.userId, profile: r.profile, sessions: r.sessions,
        joinedMs: r.sessions[0].joinedMs, ...(r.present ? {} : { leftMs: r.sessions.at(-1).leftMs }),
        voiceFile: voiceFiles.get(id) ?? null,
        ...(voiceParts[id] ? { voiceParts: voiceParts[id] } : {}),
      }])),
    };
    // Write then rename, so a crash mid-write never leaves a half-written session.json.
    try {
      writeFileSync(join(outDir, 'session.json.tmp'), JSON.stringify(session, null, 2));
      renameSync(join(outDir, 'session.json.tmp'), join(outDir, 'session.json'));
    } catch (error) { log(`recorder session.json: ${error.message}`); } // e.g. a scanner holding the file: the next write retries
    return session;
  }
  writeSession('recording');
  const stopSessionWrites = clock.every(SESSION_EVERY_MS, () => { if (!stopped) writeSession('recording'); });

  // A marker on the timeline: a take starting or stopping, a chapter. Goes in events.jsonl and session.json.
  function mark(type, data = {}) {
    if (stopped) return;
    const m = { t: at(), type, ...data };
    markers.push(m);
    event(type, data, m.t);
    writeSession('recording');
  }

  async function stop() {
    if (stopped) throw new Error('recorder already stopped');
    stopped = true;
    stopPoses();
    stopObjects();
    stopVoice();
    stopSessionWrites();
    for (const off of offs) { try { off?.(); } catch { /* gone already */ } }
    const durationMs = at();
    const voiceStats = {};
    await Promise.all([...voices].map(async ([id, v]) => {
      try { voiceStats[id] = await v.close(); } catch (error) { voiceStats[id] = { runs: v.runs, ok: false, note: error.message }; log(`recorder voice ${id}: ${error.message}`); }
    }));
    await Promise.all([poses, events, state, objects].map((s) => new Promise((resolve) => s.end(resolve))));
    const problems = Object.entries(voiceStats).filter(([, s]) => s.ok === false).map(([id, s]) => `${id}: ${s.note ?? 'failed'}`);
    return writeSession('complete', {
      durationMs,
      voiceRuns: Object.fromEntries(Object.entries(voiceStats).map(([id, s]) => [id, s.runs])),
      voiceParts: Object.fromEntries(Object.entries(voiceStats).filter(([, s]) => s.parts?.length).map(([id, s]) => [id, s.parts])),
      ...(problems.length ? { voiceProblems: problems } : {}),
    });
  }

  // Who is left out now (user ids). Each change is a marker: { type: 'exclude', uids, added, removed }.
  function exclude(uids) {
    if (stopped) return;
    const next = new Set([...(uids ?? [])].map(String));
    const added = [...next].filter((u) => !excluded.has(u)), removed = [...excluded].filter((u) => !next.has(u));
    if (!added.length && !removed.length) return;
    excluded.clear(); for (const u of next) excluded.add(u);
    for (const [id, r] of roster) if (r.userId != null && added.includes(String(r.userId))) { lastPose.delete(id); voices.get(id)?.flush(); }
    mark('exclude', { uids: [...next], added, removed });
  }

  return {
    stop, mark, exclude, outDir,
    get excluded() { return [...excluded]; },
    elapsedMs: at,
    stats: () => ({ ...stats, peers: [...roster.values()].filter((r) => r.present).length, voices: voices.size, objects: seenObjects.size }),
  };
}
