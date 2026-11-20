// Record a room as data: every avatar's pose, every voice on its own Opus track, the room's state (screen media),
// user state and synced objects. Never video.
//
//   npm run record -- <world> --follow          THE SHOW SETTING: join and wait; record while a moderator's sleeve
//                                               (or F9 panel) is recording. Recordings go to
//                                               Documents\AltspaceVR\XRTimeMachine\<recording id>.bot\
//   npm run record -- <world>                   record now, until Ctrl-C
//   npm run record -- <world> --seconds 30      record now, for 30 s
//   npm run record:mock -- [--scenario show]    a scripted mock scene (default campfire), instantly, no network
//   npm run record:mock -- --realtime           the same scene in real time
// Options:  --wav            WAV voice tracks instead of Opus (Opus needs ffmpeg; without it WAV is used anyway)
//           --kbps 40        Opus bitrate per voice
//           --linger 300     follow: seconds to keep recording after the moderator's device drops without stopping
//           --out <folder>   where this recording goes     --out-root <folder>   follow: where recordings go
//           --name "…"       the bot's name in the people list
import { homedir } from 'node:os';
import { join } from 'node:path';
import { statfsSync } from 'node:fs';
import { startRecorder } from '../core/recorder.mjs';
import { virtualClock, wallClock } from '../core/clock.mjs';
import { bestVoiceCodec } from '../core/voice-sink.mjs';
import { altspaceSource } from './adapter.mjs';
import { createFollower } from './follow.mjs';

const args = process.argv.slice(2);
const VALUED = ['seconds', 'scenario', 'out', 'out-root', 'kbps', 'linger', 'name'];
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && VALUED.includes(args[i - 1].slice(2))));
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const time = () => new Date().toTimeString().slice(0, 8);
const say = (...a) => console.log(`[${time()}]`, ...a);

const voiceCodec = flag('wav') ? 'wav' : bestVoiceCodec();
const voiceKbps = Number(option('kbps', 40));
if (!flag('wav') && voiceCodec === 'wav') console.warn('ffmpeg with libopus was not found: voices will be WAV (about 345 MB per voice per hour). Install ffmpeg for Opus.');

if (flag('mock')) {
  const { createMockRoomClient } = await import('./mock/mock-room.mjs');
  const { buildScene } = await import('./mock/scenario.mjs');
  const { scenarios } = await import('./mock/scenarios/index.mjs');
  const name = option('scenario', 'campfire');
  if (!scenarios[name]) { console.error(`Unknown scenario ${name}. Try: ${Object.keys(scenarios).join(', ')}`); process.exit(1); }
  const scene = buildScene(scenarios[name]);
  const clock = flag('realtime') ? wallClock() : virtualClock({ stalls: scene.faults.clockStalls });
  const { client, durationMs } = createMockRoomClient({ clock, scene, displayName: 'Recorder' });
  const outDir = option('out', join('recordings', `mock-${name}-${stamp}`));
  await client.joinRoom({ roomId: `mock-${name}` });
  const recorder = startRecorder({ source: altspaceSource(client), clock, outDir, label: name, voiceCodec, voiceKbps, dedupePoses: flag('dedupe') });
  await clock.runFor(durationMs);
  // Stop recording before leaving, or the recorder logs everyone "leaving" as the bot disconnects.
  const session = await recorder.stop();
  await client.leaveRoom();
  report(session, outDir);
  process.exit(0);
}

const target = positional[0];
if (!target) {
  console.error('Usage: npm run record -- <world slug> --follow     (or: npm run record -- <world> [--seconds 30], npm run record:mock)');
  process.exit(1);
}
const { bonePoseCodec, BONE_POSE_CODEC_ID, classifyJoinFailure, createRoomClient, describeJoinFailure, guardTransformTick, hardLeave, resolveWorld } = await import('altspace.js');
const seconds = Number(option('seconds', 0));
const clock = wallClock();
// A guest bot only gets into Public worlds that allow bots. --sign-in: join as an Altspace account instead (the first
// time it prints a link to approve while signed in to Altspace as that account; after that it stays signed in).
const signIn = flag('sign-in') || process.env.XRTM_SIGN_IN === '1';
const { client, probe, altspace } = await createRoomClient({ clientId: process.env.ALTSPACE_CLIENT_ID, displayName: option('name', 'XR Time Machine (recorder)'), ...(signIn ? { signIn: true } : {}) });
let tickErrors = 0;
guardTransformTick(client, (error) => { if (++tickErrors <= 5) console.warn('transform tick failed:', error?.message ?? error); });
// Without the codec registered, bone-pose extensions from other peers aren't decoded.
if (!client.transforms.extensions.get(BONE_POSE_CODEC_ID)) client.transforms.extensions.register(bonePoseCodec);

// Nothing may take the recorder down mid-show: log it and carry on.
process.on('uncaughtException', (error) => console.error(`[${time()}] error (still recording):`, error?.stack ?? error));
process.on('unhandledRejection', (error) => console.error(`[${time()}] error (still recording):`, error?.message ?? error));

let recorder = null;   // record-now modes
let follower = null;   // --follow
let quitting = false;
async function quit(code = 0) {
  if (quitting) return;
  quitting = true;
  say('Stopping…');
  try {
    if (follower) await follower.close('Ctrl-C at the recorder');
    if (recorder) report(await recorder.stop(), recorder.outDir);
  } catch (error) { console.error('while stopping:', error.message); }
  await hardLeave(client, { timeoutMs: 3000 }).catch(() => {});
  altspace.dispose();
  // Exit explicitly: letting Node tear down @roamhq/wrtc on its own crashes in its finalizers.
  process.exit(code);
}
process.once('SIGINT', () => quit(0));
process.once('SIGTERM', () => quit(0));
process.once('SIGBREAK', () => quit(0)); // closing the window on Windows

let world;
try {
  world = await resolveWorld(target, { worldsDomain: altspace.config.worldsDomain, getBySlug: (slug) => altspace.worlds.getBySlug(slug) });
  if ('error' in world) throw new Error(world.error);
  await client.joinRoom({ roomId: world.roomId, requestedInstance: world.instance });
} catch (error) {
  const failure = classifyJoinFailure(error, probe);
  console.error(`Join failed (${failure.kind}: ${failure.reason}). ${describeJoinFailure(failure)}`);
  if (failure.reason === 'world_access_denied' && !signIn) {
    console.error('A bot that is not signed in only gets into Public worlds. Either set the world to Public (and not blocking AI agents) for the recording,');
    console.error('or run this again with --sign-in and approve the link while signed in to Altspace as an account that may enter the world.');
  }
  if (failure.reason === 'ai_agents_blocked') console.error("The world blocks AI agents, which is how every bot joins. Turn that off for the recording, or sign the bot in (--sign-in) and add its account to the world's bot allowlist.");
  await hardLeave(client).catch(() => {});
  altspace.dispose();
  process.exit(1);
}
const where = world.slug ?? world.roomId;
say(`Joined ${where}: ${client.getPeers().filter((p) => !p.isLocal).length} people here. Voices: ${voiceCodec === 'opus' ? `Opus ${voiceKbps} kbps` : 'WAV'}, one track each. No video.`);
// --if-empty: a technical test that must not capture anyone. Leaves at once if somebody is here, or arrives.
if (flag('if-empty')) {
  if (client.getPeers().some((p) => !p.isLocal)) { say('Someone is here: --if-empty records nothing. Leaving.'); await hardLeave(client).catch(() => {}); altspace.dispose(); process.exit(3); }
  client.on('peerJoined', (p) => { if (!p.isLocal) { say('Someone arrived: stopping (--if-empty).'); quit(3); } });
}

// If the connection is lost for good, keep trying to get back in: the recording stays open meanwhile.
let rejoining = false;
client.on('mediaRecovery', async (e) => {
  say(`connection ${e.phase}${e.reason ? ` (${e.reason})` : ''}`);
  if (e.phase !== 'failed' || rejoining || quitting) return;
  rejoining = true;
  for (let n = 1; !quitting; n++) {
    try { await client.joinRoom({ roomId: world.roomId, requestedInstance: world.instance }); say(`rejoined after ${n} tr${n === 1 ? 'y' : 'ies'}`); break; }
    catch (error) { say(`rejoin ${n} failed (${error.message}); trying again in 10 s`); await new Promise((r) => setTimeout(r, 10_000)); }
  }
  rejoining = false;
});

const make = (outDir, label, meta = {}) => startRecorder({
  source: altspaceSource(client), clock, outDir, label, voiceCodec, voiceKbps, dedupePoses: true,
  meta: { world: { slug: world.slug ?? null, roomId: world.roomId, instance: world.instance ?? null }, recorder: { app: 'xrtm recorder bot', host: process.platform }, ...meta },
  log: (m) => console.warn(`[${time()}] ${m}`),
});

// A line every 30 s while recording, so a glance at the window says it's alive.
function heartbeat(get) {
  return setInterval(() => {
    const r = get();
    if (!r) return;
    const s = r.stats();
    const secs = Math.round(r.elapsedMs() / 1000);
    say(`recording ${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}  ·  ${s.peers} people  ·  ${s.voices} voice tracks  ·  ${s.objects} objects  ·  ${s.poseSamples} poses  ·  ${freeText(r.outDir)}`);
  }, 30_000);
}
function freeText(dir) {
  try { const f = statfsSync(dir); const gb = (f.bavail * f.bsize) / 1e9; return `${gb.toFixed(1)} GB free${gb < 5 ? '  ← LOW' : ''}`; } catch { return ''; }
}

if (flag('follow')) {
  const outRoot = option('out-root', join(homedir(), 'Documents', 'AltspaceVR', 'XRTimeMachine'));
  let live = null;
  follower = createFollower({
    client, clock, outRoot, lingerMs: Number(option('linger', 300)) * 1000, log: say,
    makeRecorder: (outDir, label, meta) => (live = make(outDir, label, meta)),
    onFinished: (session, outDir) => { live = null; report(session, outDir); say('Waiting for the next Record…'); },
  });
  heartbeat(() => (follower.current ? live : null));
  say(`Following the recorder controls in ${where}. Recordings go to ${outRoot}`);
  say('Waiting for a moderator to press Record on the sleeve (or F9 panel). Ctrl-C quits.');
  await new Promise(() => {}); // quit() finishes up
}

const outDir = option('out', join('recordings', `${world.slug ?? 'world'}-${stamp}`));
recorder = make(outDir, where);
heartbeat(() => recorder);
if (seconds > 0) {
  say(`Recording ${where} for ${seconds} s (Ctrl-C stops early)…`);
  await clock.runFor(seconds * 1000);
  await quit(0);
} else {
  say(`Recording ${where} until Ctrl-C…`);
  await new Promise(() => {});
}

function report(session, outDir) {
  const voices = Object.values(session.peers).filter((p) => p.voiceFile).length;
  console.log(`Recorded ${(session.durationMs / 1000).toFixed(1)} s: ${Object.keys(session.peers).length} people, ${session.poseSamples} pose samples, ${voices} voice tracks (${session.voiceCodec}), ${session.stateChanges} state changes, ${session.objectsSeen} objects (${session.objectSamples} moves) → ${outDir}`);
  if (session.voiceProblems?.length) console.log(`  voice problems: ${session.voiceProblems.join('; ')}`);
  console.log(`  Play it back:  npm run view -- "${outDir}"`);
}
