// A capture report: reads a whole recording and says, per person and per channel, what was captured and what
// looks wrong. This is the quick answer to "did the capture work?" before anyone opens the viewer.
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

const GAP_MS = 2500;        // a hole in someone's poses longer than this, while present, is reported
const clockText = (ms) => { const s = Math.round(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

export function captureReport(rec) {
  const problems = [];
  const notes = [];
  const per = new Map([...rec.peers.keys()].map((id) => [id, { poses: 0, bones: 0, first: null, last: null, maxGap: 0, gapAt: 0 }]));
  for (let n = 0; n < rec.chunks; n++) {
    for (const l of rec.readChunk(n)) {
      const p = per.get(l.peer);
      if (!p) continue;
      if (p.last !== null && l.t - p.last > p.maxGap && present(rec.peers.get(l.peer), p.last, l.t)) { p.maxGap = l.t - p.last; p.gapAt = p.last; }
      p.first ??= l.t; p.last = l.t; p.poses++;
      if (l.bones) p.bones++;
    }
  }
  const s = rec.session;
  if (s.status !== 'complete') notes.push(`status is "${s.status}"${s.status === 'recording' ? ': the recorder did not finish (run: npm run recover -- <folder>)' : ''}`);
  if (s.video) problems.push('the session says video was recorded: it must never be');

  const rows = [];
  let bytes = 0, voiceCount = 0, speechMs = 0;
  for (const p of rec.peers.values()) {
    const c = per.get(p.id);
    const presentMs = p.sessions.reduce((n, x) => n + ((x.leftMs ?? rec.durationMs) - x.joinedMs), 0);
    const spoke = p.turns.reduce((n, [a, b]) => n + (b - a), 0);
    let voice = 'no audio';
    if (p.voiceFile) {
      const path = join(rec.dir, p.voiceFile);
      if (!existsSync(path)) { voice = 'FILE MISSING'; problems.push(`${p.name}: voice file ${p.voiceFile} is missing`); }
      else {
        const b = statSync(path).size; bytes += b; voiceCount++; speechMs += spoke;
        voice = `${p.voiceFile.split('.').pop()} ${size(b)}, spoke ${clockText(spoke)}`;
        if (b < 200) problems.push(`${p.name}: voice file is empty`);
      }
    }
    if (presentMs > 3000 && c.poses === 0) problems.push(`${p.name}: present ${clockText(presentMs)} but no poses were recorded`);
    else if (c.maxGap > GAP_MS) problems.push(`${p.name}: ${(c.maxGap / 1000).toFixed(1)} s without a pose at ${clockText(c.gapAt)}`);
    const bonePct = c.poses ? Math.round((c.bones / c.poses) * 100) : 0;
    if (c.poses > 30 && bonePct < 50) notes.push(`${p.name}: full-body pose on only ${bonePct}% of samples (the rest are position only)`);
    rows.push({ id: p.id, name: p.name, presentMs, poses: c.poses, hz: presentMs > 0 ? +(c.poses / (presentMs / 1000)).toFixed(1) : 0, bonePct, maxGapMs: Math.round(c.maxGap), voice, spokeMs: spoke });
  }
  for (const f of ['poses.jsonl', 'events.jsonl', 'state.jsonl', 'objects.jsonl']) { const path = join(rec.dir, f); if (existsSync(path)) bytes += statSync(path).size; }

  if (rec.peers.size === 0) problems.push('nobody was recorded');
  if (rec.peers.size > 0 && voiceCount === 0) problems.push('no voice tracks at all: was anyone unmuted? did the bot receive audio?');
  const roomLines = rec.state.filter((l) => l.type === 'room');
  const userLines = rec.state.filter((l) => l.type === 'user');
  if (!roomLines.some((l) => l.full)) notes.push('no room-state snapshot (older recording, or the source has no room state)');
  const moved = [...rec.objects.values()].filter((o) => o.moves.length > 1);
  const media = mediaTimeline(rec.state);
  const markers = rec.events.filter((e) => /^take_|chapter|recorder_device/.test(e.type));
  const trouble = rec.events.filter((e) => e.type === 'connection' && (e.what === 'media_lost' || (e.what === 'media_recovery' && e.phase === 'failed')));
  if (trouble.length) notes.push(`${trouble.length} connection problem(s) during the recording (see events.jsonl)`);
  const voiceProblems = rec.events.filter((e) => e.type === 'voice_problem');
  for (const v of voiceProblems) problems.push(`voice encoder: ${v.message}`);

  const perHour = rec.durationMs > 0 ? bytes / (rec.durationMs / 3_600_000) : 0;
  const name = (n, w) => String(n).slice(0, w).padEnd(w);
  const text = [
    `Capture report: ${rec.dir}`,
    `  ${clockText(rec.durationMs)} long  ·  ${rec.peers.size} people  ·  ${voiceCount} voice tracks (${s.voiceCodec ?? 'wav'})  ·  ${rec.objects.size} objects (${moved.length} moved)  ·  ${roomLines.length} room-state lines  ·  ${userLines.length} user-state lines  ·  video: none`,
    `  ${size(bytes)} on disk (${size(perHour)} an hour at this rate)  ·  speech ${clockText(speechMs)}  ·  markers ${markers.length}`,
    '',
    `  ${name('Person', 22)}${name('present', 9)}${name('poses', 8)}${name('per s', 7)}${name('body', 6)}${name('gap', 7)}voice`,
    ...rows.map((r) => `  ${name(r.name, 22)}${name(clockText(r.presentMs), 9)}${name(r.poses, 8)}${name(r.hz, 7)}${name(`${r.bonePct}%`, 6)}${name(`${(r.maxGapMs / 1000).toFixed(1)}s`, 7)}${r.voice}`),
    '',
    media.length ? `  On screen: ${media.slice(0, 12).map((m) => `${clockText(m.t)} ${m.text}`).join('  |  ')}${media.length > 12 ? `  … ${media.length - 12} more` : ''}` : '  On screen: no media state recorded',
    moved.length ? `  Moved: ${moved.map((o) => `${o.name} (${o.moves.length} samples)`).join(', ')}` : '  Moved: nothing was moved',
    ...(notes.length ? ['', ...notes.map((n) => `  note: ${n}`)] : []),
    '',
    problems.length ? `  ${problems.length} PROBLEM(S):\n${problems.map((p) => `    ✗ ${p}`).join('\n')}` : '  No problems found.',
  ].join('\n');
  return { text, problems, notes, rows, bytes, media };
}

const present = (peer, a, b) => peer.sessions.some((x) => a >= x.joinedMs && b <= (x.leftMs ?? Infinity));

// What the room's screens were doing, from room state: any key that names a video, or its volume, mute or stop.
// Works for The Polys' console keys ("polysconsole_video": "<youtube id>@<start>") and anything shaped like them.
export function mediaTimeline(stateLines) {
  const out = [];
  const isMedia = (path) => /video|media|playlist|vol|mute|stop|pause|play|screen|stage|label|cue|show/i.test(path) && !/^xrtm\.|^__|count/i.test(path);
  const show = (path, value) => `${path.replace(/^.*[._]/, '')}=${typeof value === 'string' ? value : JSON.stringify(value)}`.slice(0, 80);
  for (const l of stateLines) {
    if (l.type !== 'room') continue;
    if (l.full) {
      const all = { ...l.public, ...l.protected };
      const parts = Object.keys(all).filter(isMedia).map((k) => show(k, all[k]));
      if (parts.length) out.push({ t: l.t, text: parts.join(' '), full: true });
      continue;
    }
    for (const c of l.changes ?? []) if (isMedia(c.path)) out.push({ t: l.t, path: c.path, text: c.deleted ? `${c.path} cleared` : show(c.path, c.value) });
  }
  return out;
}
