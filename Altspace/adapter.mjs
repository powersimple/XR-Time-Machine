// Altspace plugin: turns an altspace.js room client (live, or the mock in ./mock/) into a core recording source.
// See ../core/source.mjs for the contract.
import { BONE_POSE_CODEC_ID, BONE_POSE_CODEC_VERSION } from 'altspace.js';

export function altspaceSource(client) {
  const sessions = new Map(); // peer id -> roomSessionId, which is what transforms are keyed by
  const peerOfSession = new Map(); // roomSessionId -> peer id
  const toPeer = (p) => {
    if (p.roomSessionId) { sessions.set(p.peerId, p.roomSessionId); peerOfSession.set(p.roomSessionId, p.peerId); }
    return { id: p.peerId, displayName: p.displayName, userId: p.userId, profile: p.userState, isLocal: !!p.isLocal };
  };
  const peerFor = (roomSessionId) => {
    if (!roomSessionId) return undefined;
    if (!peerOfSession.has(roomSessionId)) for (const p of client.getPeers?.() ?? []) toPeer(p);
    return peerOfSession.get(roomSessionId) ?? `session:${roomSessionId}`;
  };
  const toObject = (o) => ({
    id: o.objectId, typeKey: o.typeKey, origin: o.origin, owner: peerFor(o.ownerRoomSessionId),
    name: o.metadata?.name ?? o.metadata?.label, meta: o.metadata,
  });
  // Room state arrives flat; which paths are protected comes as a list of prefixes.
  const split = (values, prefixes = []) => {
    const out = { public: {}, protected: {} };
    for (const [path, value] of Object.entries(values ?? {})) {
      const prot = prefixes.some((p) => path === p || path.startsWith(`${p}.`) || path.startsWith(p));
      out[prot ? 'protected' : 'public'][path] = value;
    }
    return out;
  };

  return {
    platform: 'altspace',
    boneCodec: `altspace.bonepose.v${BONE_POSE_CODEC_VERSION}`,
    peers: () => client.getPeers().map(toPeer),
    on(event, fn) {
      if (event !== 'peerJoined' && event !== 'peerLeft') throw new RangeError(`altspaceSource: unknown event ${event}`);
      return client.on(event, (p) => fn(toPeer(p)));
    },
    samplePose(id) {
      const roomSessionId = sessions.get(id) ?? client.getPeer?.(id)?.roomSessionId;
      if (!roomSessionId) return undefined;
      const view = client.transforms.view({ kind: 'participant', roomSessionId, transformKey: 'root' });
      const pose = view?.sample(Number.MAX_SAFE_INTEGER, 0);
      if (!pose) return undefined;
      return { position: pose.position, rotation: pose.rotation, bones: view.extension?.(BONE_POSE_CODEC_ID) };
    },
    onVoiceFrame: (fn) => client.voice.onRemotePcmFrame(fn),

    roomState() {
      const s = client.getRoomState?.();
      return s ? split(s.values, s.protectedPrefixes) : null;
    },
    onRoomState(fn) {
      const offs = [
        client.on('roomStateChanged', (e) => fn({ scope: e.scope, changes: e.changes })),
        // after every join and rejoin: the whole state again, so nothing changed during a dropout is missed
        client.on('roomStateSnapshot', (e) => fn({ full: true, public: e.public, protected: e.protected })),
      ];
      return () => offs.forEach((off) => off?.());
    },
    onUserState(fn) {
      const offs = [
        client.on('userStateChanged', (e) => fn({ peerId: peerFor(e.roomSessionId), changes: e.changes })),
        client.on('userStateRemoved', (e) => fn({ peerId: peerFor(e.roomSessionId), removed: true })),
        client.on('userStateSnapshot', (e) => {
          for (const [rs, values] of Object.entries(e.users ?? {})) fn({ peerId: peerFor(rs), full: true, changes: Object.entries(values).map(([path, value]) => ({ path, value })) });
        }),
      ];
      return () => offs.forEach((off) => off?.());
    },
    objects() {
      const o = client.getObjects?.();
      return o ? [...o.objects.values()].map(toObject) : [];
    },
    onObject(fn) {
      const offs = [
        client.on('objectCreated', (e) => fn({ kind: 'created', object: toObject(e.object) })),
        client.on('objectOwnerChanged', (e) => fn({ kind: 'owner', object: toObject(e.object), reason: e.reason })),
        client.on('objectDeleted', (e) => fn({ kind: 'deleted', id: e.objectId, reason: e.reason })),
        client.on('objectSnapshot', (e) => { for (const o of e.objects ?? []) fn({ kind: 'created', object: toObject(o) }); }),
      ];
      return () => offs.forEach((off) => off?.());
    },
    sampleObject(id) {
      const view = client.transforms.view({ kind: 'object', objectId: id, transformKey: 'root' });
      const pose = view?.sample(Number.MAX_SAFE_INTEGER, 0);
      if (pose) return { position: pose.position, rotation: pose.rotation };
      // not moving right now: the object's last committed place
      const tr = client.getObjects?.().objects.get(id)?.state?.transform;
      return tr ? { position: tr.position, rotation: tr.rotation } : undefined;
    },
    onConnection(fn) {
      const offs = [
        client.on('connectionStateChanged', (state) => fn({ what: 'connection', state })),
        client.on('mediaLost', (reason) => fn({ what: 'media_lost', reason })),
        client.on('mediaRecovery', (e) => fn({ what: 'media_recovery', phase: e.phase, reason: e.reason, attempts: e.attempts })),
        client.on('roomJoined', () => fn({ what: 'room_joined' })),
      ];
      return () => offs.forEach((off) => off?.());
    },
    roomTime: () => (client.roomTimeStatus === 'synchronized' || client.roomTimeStatus === 'stale' ? client.roomTimeMs : undefined),
  };
}
