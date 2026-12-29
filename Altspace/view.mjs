// Plays a recording back in a browser, to check a capture: every avatar as a skeleton in 3D, every voice as its
// own track (mute and solo each one), moved objects, what was on the screen, and every event, on one timeline.
//   npm run view -- <recording folder>      (or --latest: the newest in recordings/ and Documents\AltspaceVR\XRTimeMachine)
//   npm run view -- <folder> --check        print a capture report and exit (no browser)
//   npm run replay -- <folder> --world <world>   the same page, and its Play also plays the recording IN THE WORLD:
//                                           a bot for each recorded person, in their avatar, with their voice
//                                           (--max 12 people, --only "name", --exclude "uid,name"). A moderator's sleeve controls it too.
// It serves on this computer only (127.0.0.1).
import { createServer } from 'node:http';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { openRecording } from '../core/reader.mjs';
import { captureReport } from '../core/check.mjs';
import { yawOf } from '../core/studio/math.mjs';
import { codecs } from './codec.mjs';
import { loadNames, worldOf } from './names.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const port = Number(opt('port', 47810));
let dir = args.find((a, i) => !a.startsWith('--') && !(i > 0 && ['--port', '--world', '--max', '--only', '--exclude'].includes(args[i - 1])));
if (!dir) {
  const roots = ['recordings', join(homedir(), 'Documents', 'AltspaceVR', 'XRTimeMachine')].filter(existsSync);
  const all = roots.flatMap((r) => readdirSync(r).map((d) => join(r, d))).filter((d) => existsSync(join(d, 'session.json')));
  dir = all.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}
if (!dir || !existsSync(join(dir, 'session.json'))) { console.error('Usage: npm run view -- <recording folder>   (a folder with session.json)'); process.exit(1); }
dir = resolve(dir);

const rec = await openRecording(dir, { codecs, names: loadNames(worldOf(dir)) });
const report = captureReport(rec);
if (args.includes('--check')) { console.log(report.text); process.exit(report.problems.length ? 1 : 0); }

const drawn = rec.codec?.drawn ?? [];
const slot = new Map(drawn.map((j, i) => [j, i]));
const skeleton = rec.codec ? {
  bones: drawn.filter((j) => slot.has(rec.codec.parents[j])).map((j) => [slot.get(rec.codec.parents[j]), slot.get(j)]),
  head: slot.get(rec.codec.head), hips: slot.get(rec.codec.hips), leftHand: slot.get(rec.codec.leftHand), rightHand: slot.get(rec.codec.rightHand),
} : null;
const mm = (v) => Math.round(v * 1000) / 1000;

function summary() {
  return {
    name: basename(dir), dir, durationMs: rec.durationMs, chunks: rec.chunks, chunkMs: 10_000, skeleton,
    session: { ...rec.session, peers: undefined },
    peers: [...rec.peers.values()],
    events: rec.events, state: rec.state,
    objects: [...rec.objects.values()].map((o) => ({ ...o, moves: o.moves.map(([t, p, r]) => [t, p.map(mm), r]) })),
    report,
  };
}

// One chunk of poses, thinned to about 15 a second per person, as world-space joints.
function chunk(n) {
  const frames = {};
  const last = new Map();
  for (const l of rec.readChunk(n)) {
    if (l.t - (last.get(l.peer) ?? -1e9) < 60) continue;
    last.set(l.peer, l.t);
    const joints = rec.jointsOf(l);
    (frames[l.peer] ??= []).push([l.t, l.pos.map(mm), Math.round(yawOf(l.rot)), joints ? drawn.flatMap((j) => joints[j].map(mm)) : null]);
  }
  return { n, frames };
}

// ---- playing it in the world (--world) ----
const worldTarget = opt('world', null);
const inWorld = { target: worldTarget, state: worldTarget ? 'joining' : 'off', error: null, replay: null, log: [] };
const boot = Math.random().toString(36).slice(2);   // a page from an earlier run of this server may not drive this one
const worldStatus = () => ({ boot, target: inWorld.target, state: inWorld.state, error: inWorld.error, log: inWorld.log.slice(-6), ...(inWorld.replay ? inWorld.replay.status() : {}) });
function worldAct(body) {
  const r = inWorld.replay;
  if (!r || body.boot !== boot) return;
  if (body.action === 'play') r.play(Number.isFinite(body.t) ? body.t : undefined);
  else if (body.action === 'pause') {
    if (r.status().loop && body.t >= r.durationMs - 500) return;   // a page reaching the end must not stop a loop
    if (Number.isFinite(body.t)) r.seek(body.t);
    r.pause();
  }
  else if (body.action === 'seek' && Number.isFinite(body.t)) r.seek(body.t);
  else if (body.action === 'loop') r.setLoop(!!body.on);
}

const pageUrl = new URL('../core/viewer/index.html', import.meta.url);
const types = { '.opus': 'audio/ogg', '.ogg': 'audio/ogg', '.wav': 'audio/wav' };

const server = createServer((req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
    if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(readFileSync(pageUrl)); }
    if (url.pathname === '/api/session') return json(summary());
    if (url.pathname === '/api/poses') return json(chunk(Number(url.searchParams.get('chunk') || 0)));
    if (url.pathname === '/api/world' && req.method === 'POST') {
      let text = '';
      req.on('data', (d) => { text += d; if (text.length > 10_000) req.destroy(); });
      req.on('end', () => { try { worldAct(JSON.parse(text || '{}')); json(worldStatus()); } catch (error) { res.writeHead(400); res.end(String(error.message)); } });
      return undefined;
    }
    if (url.pathname === '/api/world') return json(worldStatus());
    if (url.pathname.startsWith('/voice/')) {
      const file = basename(decodeURIComponent(url.pathname.slice(7)));
      const path = join(dir, file);
      if (!/^voice-[A-Za-z0-9_.-]+\.(opus|wav|ogg)$/.test(file) || !existsSync(path)) { res.writeHead(404); return res.end(); }
      const size = statSync(path).size;
      const type = types[file.slice(file.lastIndexOf('.'))];
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (m) { // seeking needs byte ranges
        const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
        const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        res.writeHead(206, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
        return createReadStream(path, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size });
      return createReadStream(path).pipe(res);
    }
    res.writeHead(404); res.end();
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end(String(error?.message ?? error));
  }
});
server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use (another viewer?). Try --port ${port + 1}` : e.message); process.exit(1); });
server.listen(port, '127.0.0.1', () => {
  const at = `http://127.0.0.1:${port}/`;
  console.log(report.text);
  console.log(`\nPlayback of ${dir}\n  ${at}   (Ctrl-C closes it)`);
  if (worldTarget) {
    const say = (m) => { inWorld.log.push(m); console.log(m); };
    import('./replay.mjs').then(({ replayInWorld }) => replayInWorld({ dir, target: worldTarget, max: Number(opt('max', 12)), only: opt('only', null), exclude: opt('exclude', ''), loop: args.includes('--loop'), log: say }))
      .then(({ replay }) => { inWorld.replay = replay; inWorld.state = 'ready'; if (args.includes('--play')) replay.play(0); say(`In ${worldTarget}: ${replay.cast.join(', ')}. Press Play on the page, or on a moderator's sleeve.`); })
      .catch((error) => { inWorld.state = 'failed'; inWorld.error = String(error?.message ?? error); say(`Could not play in ${worldTarget}: ${inWorld.error}`); });
    const bye = async () => { try { await inWorld.replay?.close(); } finally { process.exit(0); } };
    process.once('SIGINT', bye); process.once('SIGTERM', bye); process.once('SIGBREAK', bye);
    process.on('uncaughtException', (e) => console.error('error (still playing):', e?.message ?? e));
    process.on('unhandledRejection', (e) => console.error('error (still playing):', e?.message ?? e));
  }
  if (!args.includes('--no-open')) {
    const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', at]] : process.platform === 'darwin' ? ['open', [at]] : ['xdg-open', [at]];
    try { spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true, windowsHide: true }).unref(); } catch { /* open it by hand */ }
  }
});
