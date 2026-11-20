// A stand-in for an altspace.js room client that plays a scene (see ./scenario.mjs and ./scenarios/).
// It implements the parts of the RoomClient API a recorder uses, with the same shapes:
//   on(event, fn) -> off, joinRoom(), getPeers(), getPeer(), transforms.view(target).sample()/.extension(),
//   voice.onRemotePcmFrame(), leaveRoom(), disconnect()  (so altspace.js's own hardLeave() works on it)
//   getRoomState(), roomStateSnapshot / roomStateChanged, userStateChanged, getObjects(), objectSnapshot /
//   objectCreated / objectOwnerChanged / objectDeleted, transforms.view({ kind: 'object' }), setOwnUserState(),
//   setRoomState() (a test's stand-in for a moderator's panel writing protected state), roomTimeMs
// Time comes from a clock (see ../../core/clock.mjs): virtual for instant runs, or wall-clock for real time.
// The scene's faults are played too: mutes, voice delivery stalls, frozen transforms, low transform rates.
import { BONE_POSE_CODEC_ID, encodeBonePose, guestAvatarTriple } from 'altspace.js';
import { buildScene, VOICE_SAMPLE_RATE } from './scenario.mjs';
import { campfire } from './scenarios/index.mjs';

const TICK_HZ = 60;
const BONE_POSE_HZ = 30;
const FRAME_MS = 10;
const FRAME_SAMPLES = (VOICE_SAMPLE_RATE * FRAME_MS) / 1000;

export function createMockRoomClient({ clock, scene = buildScene(campfire), displayName = 'Mock bot' }) {
  const listeners = new Map();
  const pcmHandlers = new Set();
  const stops = [];
  const present = new Map(); // peerId -> { c, view }
  const latest = new Map(); // roomSessionId -> { pose, bones, updatedAt }
  const queued = []; // voice frames held back during a delivery stall
  let joined = false;
  let voiceSample = 0;
  let boneSlot = -1;
  let stateCursor = 0, userCursor = 0, revision = 0;
  const roomState = { public: { ...scene.initialState.public }, protected: { ...scene.initialState.protected } };
  const liveObjects = new Map(); // object id -> SyncedObjectRecord
  const ownUserState = {};

  const local = { peerId: 'p-local', roomSessionId: 'rs-local', displayName, isLocal: true };
  const triple = guestAvatarTriple();

  function emit(event, value) {
    for (const fn of listeners.get(event) ?? []) {
      try { fn(value); } catch (error) { console.warn(`mock ${event} listener threw:`, error); }
    }
  }

  // A reconnect with the same peerId keeps its room session, as the SDK does when it gets the session back.
  const peerView = (c, session) => ({
    peerId: session.peerId, roomSessionId: `rs-${session.peerId}`, userId: c.userId, displayName: c.displayName, isLocal: false,
    userState: { ...triple, avatarImage: '', muted: '0', cam: '', handRaise: '' },
  });

  const sessionOf = (characterId) => {
    for (const p of present.values()) if (p.c.id === characterId) return p.view.roomSessionId;
    return 'rs-nobody';
  };
  const objectRecord = (o, t) => ({
    objectId: o.id, typeKey: o.typeKey, origin: 'scene', ownerRoomSessionId: sessionOf(scene.objectOwnerAt(o, t)),
    ownerDisconnectPolicy: 'release', ownershipGeneration: 1, locked: false, components: {}, metadata: { name: o.name },
    state: { transform: { position: [...scene.objectPoseAt(o, t).position], rotation: [...scene.objectPoseAt(o, t).rotation] }, ownershipGeneration: 1, updatedAtEpochMs: 0 },
    revision: 1, createdAtEpochMs: 0,
  });
  function applyRoomChange(c) {
    const scope = c.scope ?? 'public';
    if (c.deleted) delete roomState[scope][c.path]; else roomState[scope][c.path] = c.value;
    emit('roomStateChanged', { scope, revision: ++revision, changes: [c.deleted ? { path: c.path, deleted: true } : { path: c.path, value: c.value }] });
  }

  function tick() {
    const t = clock.now();
    // Room state changes that are due.
    while (stateCursor < scene.roomChanges.length && scene.roomChanges[stateCursor].atMs <= t) applyRoomChange(scene.roomChanges[stateCursor++]);
    // Joins and leaves.
    for (const [peerId, p] of present) {
      if (!scene.sessionAt(p.c, t) || scene.sessionAt(p.c, t).peerId !== peerId) {
        present.delete(peerId);
        latest.delete(p.view.roomSessionId);
        emit('peerLeft', p.view);
      }
    }
    for (const c of scene.characters) {
      const session = scene.sessionAt(c, t);
      if (session && !present.has(session.peerId)) {
        const view = peerView(c, session);
        present.set(session.peerId, { c, view });
        emit('peerJoined', view);
      }
    }
    // Synced objects: created, handed over, deleted (after joins, so an owner who just arrived is known).
    for (const o of scene.objects) {
      const exists = scene.objectExistsAt(o, t), rec = liveObjects.get(o.id);
      if (exists && !rec) { const r = objectRecord(o, t); liveObjects.set(o.id, r); if (joined && t > 0) emit('objectCreated', { object: r, revision: ++revision }); }
      else if (!exists && rec) { liveObjects.delete(o.id); emit('objectDeleted', { objectId: o.id, reason: 'deleted', revision: ++revision }); }
      else if (exists) {
        const owner = sessionOf(scene.objectOwnerAt(o, t));
        if (owner !== rec.ownerRoomSessionId) {
          const previous = rec.ownerRoomSessionId;
          const next = { ...objectRecord(o, t), ownershipGeneration: rec.ownershipGeneration + 1 };
          liveObjects.set(o.id, next);
          emit('objectOwnerChanged', { object: next, previousOwnerRoomSessionId: previous, reason: 'acquired', revision: ++revision });
        }
      }
    }
    // User state changes that are due (a mute icon, a raised hand).
    while (userCursor < scene.userChanges.length && scene.userChanges[userCursor].atMs <= t) {
      const u = scene.userChanges[userCursor++];
      const p = [...present.values()].find((x) => x.c.id === u.who);
      if (!p) continue;
      p.view.userState = { ...p.view.userState, [u.path]: u.value };
      emit('userStateChanged', { roomSessionId: p.view.roomSessionId, revision: ++revision, changes: [{ path: u.path, value: u.value }] });
      emit('peerUpdated', p.view);
    }
    // Transforms, at each peer's own rate, unless frozen.
    for (const { c, view } of present.values()) {
      const entry = latest.get(view.roomSessionId) ?? {};
      const due = entry.updatedAt === undefined || t - entry.updatedAt >= 1000 / scene.transformHz(c) - 0.5;
      if (due && !scene.isFrozen(c, t)) {
        entry.pose = scene.rootAt(c, t);
        entry.updatedAt = t;
      }
      latest.set(view.roomSessionId, entry);
    }
    // Bone poses at 30 Hz (in step with the clock, so a late tick still lands on the right slot).
    const slot = Math.floor((t * BONE_POSE_HZ) / 1000);
    if (slot !== boneSlot) {
      boneSlot = slot;
      for (const { c, view } of present.values()) {
        const entry = latest.get(view.roomSessionId);
        if (scene.isFrozen(c, t)) continue;
        entry.bones = scene.hasBonesAt(c, t) ? encodeBonePose(scene.bonePoseAt(c, t)) : undefined;
      }
    }
  }

  // Timers run late, so produce every 10 ms frame that is due by now. Frames made during a delivery stall
  // are held, then all delivered at once when it ends: a burst, as from a real network.
  function voiceTick() {
    const now = clock.now();
    while (((voiceSample + FRAME_SAMPLES) / VOICE_SAMPLE_RATE) * 1000 <= now) {
      const start = voiceSample;
      voiceSample += FRAME_SAMPLES;
      const frameMs = (start / VOICE_SAMPLE_RATE) * 1000;
      for (const { c, view } of present.values()) {
        if (scene.isMuted(c, frameMs)) continue;
        queued.push({ samples: scene.voiceSamples(c, start, FRAME_SAMPLES), sampleRate: VOICE_SAMPLE_RATE, channels: 1, peerId: view.peerId, producerId: `mic-${c.id}` });
      }
    }
    const stalled = scene.faults.voiceStalls.some((s) => now >= s.fromMs && now < s.toMs);
    if (stalled || !pcmHandlers.size) { if (!pcmHandlers.size) queued.length = 0; return; }
    for (const frame of queued.splice(0)) {
      if (!present.has(frame.peerId)) continue; // the peer left while their audio was held back
      for (const fn of pcmHandlers) {
        try { fn(frame); } catch { /* the real client swallows handler errors too */ }
      }
    }
  }

  const client = {
    isMock: true,
    scene,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    async joinRoom({ roomId = `mock-${scene.name}`, requestedInstance } = {}) {
      joined = true;
      stops.push(clock.every(1000 / TICK_HZ, tick), clock.every(FRAME_MS, voiceTick));
      tick();
      const result = { roomId, assignedInstance: requestedInstance ?? 'mock' };
      emit('roomJoined', result);
      emit('roomStateSnapshot', { revision, public: { ...roomState.public }, protected: { ...roomState.protected }, protectedPrefixes: Object.keys(roomState.protected) });
      emit('objectSnapshot', { revision, objects: [...liveObjects.values()] });
      return result;
    },
    getRoomState() {
      return { revision, values: { ...roomState.public, ...roomState.protected }, protectedPrefixes: Object.keys(roomState.protected) };
    },
    // Not a guest bot's right in a real room (protected writes need a moderator): tests use these to play the
    // moderator's sleeve starting and stopping a recording.
    async setRoomState(path, value, { scope = 'public' } = {}) { applyRoomChange({ scope, path, value }); return revision; },
    async deleteRoomState(path, { scope = 'public' } = {}) { applyRoomChange({ scope, path, deleted: true }); return revision; },
    getObjects() { return { revision, objects: new Map(liveObjects) }; },
    ownUserState,
    getOwnUserState() { return { ...ownUserState }; },
    async setOwnUserState(path, value) { ownUserState[path] = value; return ++revision; },
    get roomTimeMs() { return Math.round(1_000_000 + clock.now()); },
    roomTimeStatus: 'synchronized',
    getPeers() {
      return [local, ...[...present.values()].map((p) => p.view)];
    },
    getPeer(peerId) {
      return this.getPeers().find((p) => p.peerId === peerId);
    },
    transforms: {
      extensions: { register() {}, get: () => true },
      view(target) {
        if (target?.kind === 'object' && target.transformKey === 'root') {
          const o = scene.objects.find((x) => x.id === target.objectId);
          if (!o || !liveObjects.has(o.id)) return undefined;
          return { sample: () => { const p = scene.objectPoseAt(o, clock.now()); return { position: [...p.position], rotation: [...p.rotation] }; }, extension: () => undefined };
        }
        if (target?.kind !== 'participant' || target.transformKey !== 'root') return undefined;
        const rs = target.roomSessionId;
        if (!latest.has(rs)) return undefined;
        return {
          sample: () => {
            const e = latest.get(rs);
            return e?.pose && { position: [...e.pose.position], rotation: [...e.pose.rotation] };
          },
          extension: (codecId) => (codecId === BONE_POSE_CODEC_ID ? latest.get(rs)?.bones : undefined),
        };
      },
    },
    voice: {
      onRemotePcmFrame(fn) {
        pcmHandlers.add(fn);
        return () => pcmHandlers.delete(fn);
      },
    },
    async leaveRoom() {
      if (!joined) return;
      joined = false;
      for (const stop of stops.splice(0)) stop();
      for (const p of present.values()) emit('peerLeft', p.view);
      present.clear();
    },
    disconnect() {
      for (const stop of stops.splice(0)) stop();
    },
  };
  return { client, durationMs: scene.durationMs };
}
