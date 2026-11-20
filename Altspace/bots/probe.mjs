// Joins a world for a few seconds as the recorder would, records nothing, and reports what a recording there
// would capture: can a guest bot get in, how many people, are their poses and bodies arriving, which room-state keys
// exist (screen media lives there), which synced objects, is there a room clock.
//   npm run probe -- <world slug> [--seconds 8]
import { bonePoseCodec, BONE_POSE_CODEC_ID, classifyJoinFailure, createRoomClient, describeJoinFailure, guardTransformTick, hardLeave, resolveWorld } from 'altspace.js';
import { altspaceSource } from '../adapter.mjs';
import { recordingKeys } from '../follow.mjs';

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--seconds');
const seconds = Number(args.includes('--seconds') ? args[args.indexOf('--seconds') + 1] : 8);
if (!target) { console.error('Usage: npm run probe -- <world slug>'); process.exit(1); }

const signIn = args.includes('--sign-in') || process.env.XRTM_SIGN_IN === '1';
const { client, probe, altspace } = await createRoomClient({ clientId: process.env.ALTSPACE_CLIENT_ID, displayName: 'XR Time Machine (recorder)', ...(signIn ? { signIn: true } : {}) });
guardTransformTick(client, () => {});
if (!client.transforms.extensions.get(BONE_POSE_CODEC_ID)) client.transforms.extensions.register(bonePoseCodec);
let world;
try {
  world = await resolveWorld(target, { worldsDomain: altspace.config.worldsDomain, getBySlug: (slug) => altspace.worlds.getBySlug(slug) });
  if ('error' in world) throw new Error(world.error);
  await client.joinRoom({ roomId: world.roomId, requestedInstance: world.instance });
} catch (error) {
  const failure = classifyJoinFailure(error, probe);
  console.log(`CANNOT JOIN ${target}: ${failure.kind}: ${failure.reason}. ${describeJoinFailure(failure)}`);
  await hardLeave(client).catch(() => {});
  altspace.dispose();
  process.exit(2);
}
const source = altspaceSource(client);
let frames = 0;
const speakers = new Set();
const off = source.onVoiceFrame((f) => { frames++; speakers.add(f.peerId); });
const changes = new Map();
const seen = new Map();
const timer = setInterval(() => {
  for (const p of source.peers()) {
    if (p.isLocal) continue;
    const pose = source.samplePose(p.id);
    if (!pose) continue;
    const key = `${pose.position}|${pose.rotation}`;
    if (seen.get(p.id) !== key) { seen.set(p.id, key); changes.set(p.id, (changes.get(p.id) ?? 0) + 1); }
    if (pose.bones) changes.set(`${p.id}:bones`, true);
  }
}, 1000 / 60);
await new Promise((r) => setTimeout(r, seconds * 1000));
clearInterval(timer);
off();

const others = source.peers().filter((p) => !p.isLocal);
const state = source.roomState() ?? { public: {}, protected: {} };
const objects = source.objects();
console.log(`Joined ${world.slug ?? target} as a guest bot: yes`);
console.log(`People here besides the bot: ${others.length}`);
for (const p of others) console.log(`  person: poses ${changes.has(p.id) ? `yes (${(changes.get(p.id) / seconds).toFixed(1)} changes/s)` : 'none yet'}, full body ${changes.get(`${p.id}:bones`) ? 'yes' : 'no'}, user-state keys: ${Object.keys(p.profile ?? {}).join(', ') || 'none'}`);
console.log(`Voice: ${frames} frames from ${speakers.size} people in ${seconds} s (nothing was kept)`);
console.log(`Room state: ${Object.keys(state.public).length} public keys, ${Object.keys(state.protected).length} protected keys`);
console.log(`  public:    ${Object.keys(state.public).slice(0, 40).join(', ') || '-'}`);
console.log(`  protected: ${Object.keys(state.protected).slice(0, 40).join(', ') || '-'}`);
console.log(`  recordings in progress (xrtm.recs.*): ${recordingKeys(client.getRoomState().values).length}`);
console.log(`Synced objects: ${objects.length}`);
const byType = {};
for (const o of objects) (byType[o.typeKey ?? '?'] ??= []).push(o);
for (const [type, list] of Object.entries(byType).slice(0, 12)) {
  const o = list[0];
  console.log(`  ${list.length} × type "${type}", e.g. id "${o.id}" name ${JSON.stringify(o.name ?? null)} meta ${JSON.stringify(o.meta ?? {}).slice(0, 120)} position ${JSON.stringify(source.sampleObject(o.id)?.position?.map((v) => +v.toFixed(2)) ?? null)}`);
}
console.log(`Room clock: ${client.roomTimeStatus}${client.roomTimeMs !== undefined ? ` (${Math.round(client.roomTimeMs / 1000)} s since the room began)` : ''}`);
await hardLeave(client, { timeoutMs: 3000 }).catch(() => {});
altspace.dispose();
process.exit(0);
