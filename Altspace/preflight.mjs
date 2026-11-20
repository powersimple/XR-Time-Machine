// Before a show: checks this computer and the world, and says GO or what to fix. Records nothing.
//   npm run preflight -- <world slug> [--sign-in]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { VERSION, isWrtcAvailable } from 'altspace.js';
import { decodeVoiceFile, findFfmpeg, opusSink } from '../core/voice-sink.mjs';

const args = process.argv.slice(2);
const world = args.find((a) => !a.startsWith('--'));
const signIn = args.includes('--sign-in') || process.env.XRTM_SIGN_IN === '1';
let bad = 0, warn = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const no = (m) => { bad++; console.log(`  FIX   ${m}`); };
const hm = (m) => { warn++; console.log(`  note  ${m}`); };
const atLeast = (v, min) => { const a = v.split('.').map(Number), b = min.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); } return true; };

console.log('This computer');
atLeast(process.versions.node, '22.12.0') ? ok(`Node ${process.versions.node}`) : no(`Node ${process.versions.node}: needs 22.12 or newer`);
atLeast(VERSION, '0.1.3') ? ok(`altspace.js ${VERSION}`) : no(`altspace.js ${VERSION}: worlds refuse bots older than 0.1.3 (npm install)`);
isWrtcAvailable() ? ok('WebRTC addon loads (rooms and voice)') : no('WebRTC addon missing: npm install');
process.env.ALTSPACE_CLIENT_ID ? ok('client id is set (.env)') : no('ALTSPACE_CLIENT_ID missing: copy .env.example to .env and fill it in');

// Opus: encode one second of a tone through the same path a recording uses, and read it back.
if (!findFfmpeg()) no('ffmpeg with libopus not found: voices would be WAV (345 MB per voice per hour). Install ffmpeg.');
else {
  const dir = join(tmpdir(), `xrtm-preflight-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  try {
    const sink = opusSink(join(dir, 'tone.opus'));
    const pcm = Int16Array.from({ length: 48000 }, (_, i) => Math.round(Math.sin((2 * Math.PI * 220 * i) / 48000) * 8000));
    sink.write(pcm);
    const r = await sink.close();
    const back = decodeVoiceFile(join(dir, 'tone.opus'));
    let peak = 0; for (const v of back) peak = Math.max(peak, Math.abs(v));
    r.ok && Math.abs(back.length - 48000) < 2000 && peak > 6000 && peak < 10000 ? ok(`Opus voice tracks: encoded and read back (${statSync(join(dir, 'tone.opus')).size} bytes for 1 s)`) : no(`Opus encoding gave an unexpected result (ok ${r.ok}, ${back.length} samples, peak ${peak})`);
  } catch (e) { no(`Opus encoding failed: ${e.message}`); }
  rmSync(dir, { recursive: true, force: true });
}

const outRoot = join(homedir(), 'Documents', 'AltspaceVR', 'XRTimeMachine');
try {
  mkdirSync(outRoot, { recursive: true });
  const f = statfsSync(outRoot), gb = (f.bavail * f.bsize) / 1e9;
  gb > 20 ? ok(`${gb.toFixed(0)} GB free where recordings go (${outRoot}); a 2-hour, 30-person show is about 3 GB`) : gb > 5 ? hm(`only ${gb.toFixed(1)} GB free where recordings go (${outRoot})`) : no(`${gb.toFixed(1)} GB free where recordings go (${outRoot}): not enough`);
} catch (e) { no(`cannot write to ${outRoot}: ${e.message}`); }

// The Windows helper: lets the desktop app's own recording (tracked objects, chapters) land beside the bot's.
try {
  const r = await fetch('http://localhost:47800/xrtm/ping', { signal: AbortSignal.timeout(1500) });
  const j = await r.json();
  j.ok ? ok(`Windows helper is running (${j.folder})`) : hm('Windows helper answered oddly');
} catch { hm('Windows helper is not running. Only needed if you press Record from the desktop app and want its tracked objects on this PC: powershell -ExecutionPolicy Bypass -File <world project>\\XRTimeMachine\\helper\\xrtm-helper.ps1'); }

if (!world) hm('no world given: add its slug to check that the bot can get in (npm run preflight -- thepolys)');
else {
  console.log(`\nThe world: ${world}`);
  const r = spawnSync(process.execPath, ['--env-file-if-exists=.env', 'bots/probe.mjs', world, '--seconds', '5', ...(signIn ? ['--sign-in'] : [])], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'], timeout: 11 * 60_000 });
  const out = r.stdout || '';
  if (/^Joined .* yes$/m.test(out)) {
    ok('the recorder bot can join');
    for (const line of out.split('\n').filter((l) => /^(People|Voice|Room state|Synced objects|Room clock|  recordings)/.test(l))) console.log(`        ${line.trim()}`);
    if (/Synced objects: 0\b/.test(out)) hm('the bot sees no synced objects here: moved objects come only from the device that presses Record (the desktop app with the helper running keeps them on this PC)');
  } else {
    no(out.trim().split('\n').pop() || 'the bot could not join');
    if (/world_access_denied/.test(out)) console.log('        A bot that is not signed in only enters Public worlds. Either set the world to Public (and not blocking AI agents)\n        for the show, or add --sign-in and approve the link once while signed in to Altspace as an account that may enter.');
  }
}

console.log(bad ? `\nNOT READY: ${bad} thing(s) to fix.` : `\nGO${warn ? ` (${warn} note${warn > 1 ? 's' : ''} above)` : ''}. Start the recorder with:  npm run show -- ${world ?? '<world>'}${signIn ? ' --sign-in' : ''}`);
process.exit(bad ? 1 : 0);
