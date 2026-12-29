// Plays a recording back IN THE WORLD: one bot for each recorded person, wearing that person's avatar, moving as
// they moved and speaking with their recorded voice, from where they stood. Everyone in the world sees and hears it.
//
//   npm run replay -- <recording folder> <world>        joins the cast, opens the control page, waits for Play
//   options:  --max 12        most people to bring back (the ones who spoke most come first)
//             --only "Ada"    only people whose name contains this
//             --play          start playing as soon as the cast is in
//             --loop          start again at the end
//             --exclude "u1,Ada"  leave these people out (user ids, or names containing this)
//
// From XR Time Machine 1.0: the deck's clock device writes "xrtm.replay" v2, { v: 2, layers: [{ id, rec, t (s), playing,
// at, mute, exclude: [uid] }] }. The layer whose "rec" names this recording drives it; whoever its "exclude" lists goes
// offstage and silent while listed (the PEOPLE page), and "mute" silences the whole cast.
//
// Controls, all the same transport:
//   - the control page (Play, the timeline, the keys) that this opens in the browser;
//   - a moderator's sleeve in the world, which writes the protected room key "xrtm.replay";
//   - createReplay()'s own play / pause / seek / step, for scripts.
// The player's status is the public room key "xrtm.player", so the sleeve can show the time.
//
// What it does not bring back yet: moved objects and what was on the screen.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { CHUNK_MS, openRecording } from '../core/reader.mjs';
import { findFfmpeg } from '../core/voice-sink.mjs';
import { codecs } from './codec.mjs';

export const REPLAY_KEY = 'xrtm.replay';   // protected: { seq, cmd: "play" | "pause" | "toggle" | "stop" | "seek" | "step" | "loop", t?, d? }
export const PLAYER_KEY = 'xrtm.player';   // public:    { name, t, playing, durationMs, cast, seq, at }
const RATE = 48_000, FRAME = 480;
const HOLD_MS = 5000;                       // a still person sends few poses: hold the last one this long

export async function createReplay({ dir, sdk, clientId, roomId, instance, max = 12, only = null, exclude = [], offstage = 300, loop = false, log = console.log }) {
  const rec = await openRecording(dir, { codecs });
  const D = rec.durationMs;
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) log('replay: ffmpeg was not found, so the cast will be silent');

  // ---- the transport: one clock for every body and every voice ----
  let playing = false, baseT = 0, baseAt = performance.now(), seq = 0, closed = false;
  const listeners = new Set();
  const now = () => Math.max(0, Math.min(D, playing ? baseT + (performance.now() - baseAt) : baseT));
  const actors = [];
  function set(nextPlaying, t = now(), why = '') {
    baseT = Math.max(0, Math.min(D, t));
    baseAt = performance.now();
    playing = !!nextPlaying && baseT < D;
    seq++;
    for (const a of actors) a.resync();
    publish();
    for (const fn of listeners) { try { fn(status(), why); } catch { /* a listener's own problem */ } }
  }
  const status = () => ({ name: rec.session.label ?? '', dir, t: Math.round(now()), playing, loop, durationMs: D, cast: actors.map((a) => a.name), seq });
  const ender = setInterval(() => { if (playing && now() >= D) { if (loop) set(true, 0, 'loop'); else set(false, D, 'end'); } }, 200);

  // ---- poses, read ten seconds at a time ----
  const cache = new Map();
  function chunk(n) {
    let c = cache.get(n);
    if (!c) {
      c = {};
      for (const l of rec.readChunk(n)) (c[l.peer] ??= []).push(l);
      cache.set(n, c);
      if (cache.size > 8) for (const k of cache.keys()) { if (Math.abs(k - n) > 3) cache.delete(k); }
    }
    return c;
  }
  function lineAt(id, t) {
    const n = Math.min(rec.chunks - 1, Math.floor(t / CHUNK_MS));
    for (let k = n; k >= 0 && k >= n - 1; k--) {
      const a = chunk(k)[id];
      if (!a?.length) continue;
      if (k < n) return a[a.length - 1];
      if (a[0].t > t) continue;
      let lo = 0, hi = a.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (a[mid].t <= t) lo = mid; else hi = mid - 1; }
      return a[lo];
    }
    return null;
  }
  const presentAt = (peer, t) => peer.sessions.some((s) => t >= (s.joinedMs ?? 0) && t < (s.leftMs ?? Infinity));
  function firstLine(peer) {
    const from = Math.floor((peer.sessions[0]?.joinedMs ?? 0) / CHUNK_MS);
    for (let n = from; n < rec.chunks && n < from + 60; n++) { const a = chunk(n)[peer.id]; if (a?.length) return a[0]; }
    return null;
  }

  // ---- who is left out: on the command line for good; from the deck (xrtm.replay v2) while it says so ----
  const uidOf = (peer) => String(rec.session.peers?.[peer.id]?.userId ?? '');
  const never = (Array.isArray(exclude) ? exclude : String(exclude ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  const neverIn = (peer) => never.some((x) => x === uidOf(peer) || peer.name.toLowerCase().includes(x.toLowerCase()));
  let leftOut = new Set(), castMuted = false;
  const isOut = (peer) => leftOut.has(uidOf(peer));

  // ---- who comes back: those with a body, the most talkative first ----
  const spoke = (p) => p.turns.reduce((s, [a, b]) => s + (b - a), 0);
  let people = [...rec.peers.values()].filter((p) => (!only || p.name.toLowerCase().includes(String(only).toLowerCase())) && !neverIn(p));
  people = people.map((p) => ({ p, first: firstLine(p) })).filter((x) => x.first).sort((a, b) => spoke(b.p) - spoke(a.p));
  const left = people.length - max;
  people = people.slice(0, max);
  if (!people.length) throw new Error('nobody in this recording has a body to play back');
  if (left > 0) log(`replay: ${left} more people are in the recording than --max ${max} brings back`);

  const pcmClock = new sdk.PcmClock();
  pcmClock.start();

  async function makeActor({ p: peer, first }) {
    const profile = rec.session.peers?.[peer.id]?.profile ?? {};
    const triple = profile.avatarCfg && profile.avatarBake ? { avatar: profile.avatar || 'Male', avatarCfg: profile.avatarCfg, avatarBake: profile.avatarBake } : null;
    const name = `${peer.name} (replay)`;
    const { client, altspace } = await sdk.createRoomClient({ clientId, displayName: name, voice: { receiveRemoteAudio: false } });
    sdk.guardTransformTick?.(client, () => {});
    if (!client.transforms.extensions.get(sdk.BONE_POSE_CODEC_ID)) client.transforms.extensions.register(sdk.bonePoseCodec);
    const dress = async () => {
      await client.batchOwnUserState(sdk.userStateOps({ ...sdk.emptyUserState(), ...(triple ?? {}), muted: '0' }), true);
      for (const k of ['avatarLen', 'avatarCrowd', 'avatarImage']) if (profile[k]) await client.setOwnUserState(k, profile[k]).catch(() => {});
    };
    client.on('roomJoined', () => void dress().catch((e) => log(`replay: ${name} could not put on the avatar (${e.message})`)));
    await client.joinRoom({ roomId, requestedInstance: instance });
    if (!triple) log(`replay: ${peer.name} has no recorded avatar, so people in the app won't see a body for them`);

    // the body
    let last = first, decoded = null, decodedFor = null;
    const cur = () => {
      const t = now();
      if (!presentAt(peer, t) || isOut(peer)) return null;
      const l = lineAt(peer.id, t);
      return l && t - l.t <= HOLD_MS ? l : null;
    };
    const bonesOf = (l) => {
      if (!l?.bones) return null;
      if (decodedFor !== l) { decodedFor = l; try { decoded = sdk.decodeBonePose(Buffer.from(l.bones, 'base64')); } catch { decoded = null; } }
      return decoded;
    };
    // not there at this moment of the recording: wait far under the floor, out of sight
    const down = (v) => [v[0], v[1] - offstage, v[2]];
    await client.transforms.createPublisher({
      target: { kind: 'participant', transformKey: 'root' },
      source: { coordinateSpace: 'world', sample: () => {
        const l = cur();
        if (l) { last = l; return { position: l.pos, rotation: l.rot, velocity: [0, 0, 0] }; }
        return { position: down(last.pos), rotation: last.rot, velocity: [0, 0, 0] };
      } },
      baseFieldMask: 'position-rotation-velocity', maximumPublishHz: 30, heartbeatMs: 1000, rotationThresholdDegrees: 0.01,
      rateLodPresetId: 'social-avatar', primaryLodReference: true,
      extensions: [{ codecId: sdk.BONE_POSE_CODEC_ID, sample: () => {
        const l = cur();
        const b = bonesOf(l ?? last);
        if (!b) return undefined;
        return l ? b : { hipWorldPos: down(b.hipWorldPos), rotations: b.rotations };
      } }],
    });

    // the voice: decoded from the recording's own time, kept in step with the transport
    let voice = null, proc = null, queue = [], queued = 0, startT = 0, written = 0, odd = null;
    const file = peer.voiceFile ? join(dir, peer.voiceFile) : null;
    if (file && ffmpeg) {
      try { voice = await sdk.attachPcmVoice(client, pcmClock); } catch (e) { log(`replay: ${name} has no voice (${e.message})`); }
    }
    const stopProc = () => { if (proc) { try { proc.stdout.destroy(); proc.kill(); } catch { /* gone already */ } proc = null; } queue = []; queued = 0; odd = null; };
    function resync() {
      stopProc();
      if (!voice) return;
      voice.buffer.clear();
      if (!playing) return;
      startT = now(); written = 0;
      const mine = proc = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', (startT / 1000).toFixed(3), '-i', file, '-f', 's16le', '-ar', String(RATE), '-ac', '1', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      mine.on('error', () => {});
      mine.stdout.on('data', (buf) => {
        if (proc !== mine) return;
        if (odd) { buf = Buffer.concat([odd, buf]); odd = null; }
        if (buf.length % 2) { odd = buf.subarray(buf.length - 1); buf = buf.subarray(0, buf.length - 1); }
        const pcm = new Int16Array(buf.length / 2);
        for (let i = 0; i < pcm.length; i++) pcm[i] = buf.readInt16LE(i * 2);
        queue.push(pcm); queued += pcm.length;
        if (queued > RATE * 3) mine.stdout.pause();
      });
    }
    const take = (n) => { // n samples off the front of the queue
      const out = new Int16Array(n);
      let got = 0;
      while (got < n && queue.length) {
        const head = queue[0], use = Math.min(n - got, head.length);
        out.set(head.subarray(0, use), got); got += use;
        if (use === head.length) queue.shift(); else queue[0] = head.subarray(use);
      }
      queued -= got;
      return out;
    };
    const offTick = pcmClock.add(() => {
      if (!voice || !playing || !proc) return;
      const target = ((now() - startT) / 1000) * RATE + RATE * 0.08;      // 80 ms ahead of the bodies' clock
      if (target - written > RATE * 0.4 && queued > 0) {                   // fell behind (the decoder was starting): skip to now
        const skip = Math.min(queued, Math.floor(target - written - RATE * 0.08));
        take(skip); written += skip;
      }
      const silent = castMuted || isOut(peer);   // left out or muted: the voice keeps its place but isn't heard
      while (written < target && queued >= FRAME && (silent || voice.buffer.bufferedMs < 120)) { const f = take(FRAME); if (!silent) voice.buffer.write(f); written += FRAME; }
      if (queued < RATE && proc.stdout.isPaused()) proc.stdout.resume();
    });

    return {
      name: peer.name, client, resync,
      async close() {
        offTick(); stopProc();
        try { voice?.close(); } catch { /* closed */ }
        await sdk.hardLeave(client, { timeoutMs: 3000 }).catch(() => {});
        try { altspace.dispose(); } catch { /* disposed */ }
      },
    };
  }

  for (const person of people) {
    try { actors.push(await makeActor(person)); log(`replay: ${person.p.name} is in`); }
    catch (error) {
      const failure = sdk.classifyJoinFailure ? sdk.classifyJoinFailure(error) : null;
      log(`replay: ${person.p.name} could not join (${failure?.reason ?? error.message})`);
      if (!actors.length) { clearInterval(ender); pcmClock.stop(); throw error; }
      if (failure?.reason && /full|capacity/i.test(failure.reason)) break;
    }
  }

  // ---- the sleeve's commands, and the status it reads ----
  const director = actors[0].client;
  let statusFailed = false;
  function publish() {
    if (closed || !director) return;
    director.setRoomState(PLAYER_KEY, JSON.stringify({ ...status(), dir: undefined, at: Date.now() }))
      .catch((e) => { if (!statusFailed) { statusFailed = true; log(`replay: could not publish the player's status to the room (${e.message}); the sleeve won't show the time`); } });
  }
  let lastCmd = null;
  const readCmd = () => {
    let raw = director.getRoomState?.().values?.[REPLAY_KEY];
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
    return raw && typeof raw === 'object' ? raw : null;
  };
  // xrtm.replay v2 (XR Time Machine 1.0): the layer that names this recording
  const names = new Set([dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop(), rec.session.follows?.id, rec.session.label].filter(Boolean).flatMap((n) => [String(n), String(n).replace(/\.bot$/, '')]));
  let lastV2 = null;
  function commandV2(c, first) {
    const l = (c.layers || []).find((x) => names.has(String(x.rec))) ?? null;
    if (!l) return;
    const ex = new Set((l.exclude || []).map(String));
    const exChanged = [...ex].join() !== [...leftOut].join() || !!l.mute !== castMuted;
    leftOut = ex; castMuted = !!l.mute;
    if (exChanged) { log(`replay: left out now: ${[...ex].join(', ') || 'nobody'}${castMuted ? ' (muted)' : ''}`); for (const a of actors) a.resync(); }
    const id = `${c.seq}|${l.playing}|${l.playing ? '' : l.t}`;
    if (id === lastV2 || first) { lastV2 = id; return; }
    lastV2 = id;
    // t is the deck's time for the layer when written; while playing, it has moved on since (clocks differ, so at most 5 s)
    const since = l.playing && Number.isFinite(l.at) ? Math.max(0, Math.min(5000, Date.now() - l.at)) : 0;
    set(!!l.playing, Math.round((Number(l.t) || 0) * 1000 + since), 'deck');
  }
  function command(first = false) {
    const c0 = readCmd();
    if (c0?.v === 2) return commandV2(c0, first);
    const c = c0;
    const id = c ? `${c.seq}|${c.cmd}|${c.t}|${c.d}` : null;
    if (id === lastCmd) return;
    lastCmd = id;
    if (first || !c) return;                 // whatever was there when we arrived is old news
    log(`replay: ${c.cmd}${c.t !== undefined ? ` ${Math.round(c.t / 1000)} s` : ''}${c.d !== undefined ? ` ${c.d / 1000} s` : ''} from ${c.by ?? 'the sleeve'}`);
    if (c.cmd === 'play') set(true, c.t ?? now(), 'sleeve');
    else if (c.cmd === 'pause') set(false, c.t ?? now(), 'sleeve');
    else if (c.cmd === 'toggle') set(!playing, now() >= D ? 0 : now(), 'sleeve');
    else if (c.cmd === 'seek' && Number.isFinite(c.t)) set(playing, c.t, 'sleeve');
    else if (c.cmd === 'stop') set(false, 0, 'sleeve');
    else if (c.cmd === 'step' && Number.isFinite(c.d)) set(playing, now() + c.d, 'sleeve');
    else if (c.cmd === 'loop') { loop = !loop; set(playing, now(), 'sleeve'); }
  }
  command(true);
  const offs = [director.on('roomStateChanged', () => command()), director.on('roomStateSnapshot', () => command())];
  const beat = setInterval(publish, 10_000);   // late arrivals and drift
  set(false, 0, 'ready');

  return {
    rec, durationMs: D, status, cast: actors.map((a) => a.name),
    play: (t) => set(true, t ?? (now() >= D ? 0 : now()), 'play'),
    pause: () => set(false, now(), 'pause'),
    seek: (t) => set(playing, t, 'seek'),
    step: (d) => set(playing, now() + d, 'step'),
    setLoop: (on) => { loop = !!on; set(playing, now(), 'loop'); },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async close() {
      if (closed) return;
      set(false, now(), 'close');
      closed = true;
      clearInterval(ender); clearInterval(beat);
      for (const off of offs) { try { off?.(); } catch { /* gone */ } }
      await director.deleteRoomState?.(PLAYER_KEY).catch(() => {});
      await Promise.all(actors.map((a) => a.close()));
      pcmClock.stop();
    },
  };
}

// Joins the world named on the command line and returns a replay of `dir` there.
export async function replayInWorld({ dir, target, max, only, exclude, loop, log = console.log }) {
  const sdk = await import('altspace.js');
  const lookup = sdk.createAltspaceClient();
  let world;
  try {
    world = await sdk.resolveWorld(target, { worldsDomain: lookup.config.worldsDomain, getBySlug: (slug) => lookup.worlds.getBySlug(slug) });
  } finally { try { lookup.dispose(); } catch { /* disposed */ } }
  if ('error' in world) throw new Error(world.error);
  const replay = await createReplay({ dir, sdk, clientId: process.env.ALTSPACE_CLIENT_ID, roomId: world.roomId, instance: world.instance, max, only, exclude, loop, log });
  return { replay, world };
}
