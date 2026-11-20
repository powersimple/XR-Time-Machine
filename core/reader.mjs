// Reads a recording folder without loading it all: a show is hours of poses (hundreds of MB), so the pose file is
// indexed once by time and then read a few seconds at a time. Everything else (events, state, objects) is small
// and read whole. Used by the viewer and by the in-world playback export.
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { add, lerp, rotate, slerp } from './studio/math.mjs';

export const CHUNK_MS = 10_000;

const readJsonl = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);

// Byte offset of the first pose line of every CHUNK_MS of the recording. Kept beside the file; rebuilt if it grew.
async function poseIndex(dir) {
  const path = join(dir, 'poses.jsonl');
  const cache = join(dir, 'poses.index.json');
  const size = existsSync(path) ? statSync(path).size : 0;
  if (existsSync(cache)) {
    try { const c = JSON.parse(readFileSync(cache, 'utf8')); if (c.size === size && c.chunkMs === CHUNK_MS) return c; } catch { /* rebuild */ }
  }
  const offsets = [0];
  let lastT = 0, lines = 0;
  if (size) {
    let pos = 0, carry = Buffer.alloc(0);
    for await (const buf of createReadStream(path, { highWaterMark: 1 << 20 })) {
      const data = carry.length ? Buffer.concat([carry, buf]) : buf;
      const base = pos - carry.length;
      let start = 0;
      for (let nl = data.indexOf(10, start); nl !== -1; nl = data.indexOf(10, start)) {
        // every line starts {"t":<number>,  so the time is read without parsing the line
        const m = /^\{"t":([0-9.]+)/.exec(data.toString('latin1', start, Math.min(nl, start + 24)));
        if (m) {
          const t = Number(m[1]);
          while (t >= offsets.length * CHUNK_MS) offsets.push(base + start);
          lastT = t; lines++;
        }
        start = nl + 1;
      }
      carry = data.subarray(start);
      pos += buf.length;
    }
  }
  const index = { size, chunkMs: CHUNK_MS, offsets, lastT, lines };
  try { writeFileSync(cache, JSON.stringify(index)); } catch { /* a read-only folder: index again next time */ }
  return index;
}

export async function openRecording(dir, { codecs = {}, names = null } = {}) {
  const session = JSON.parse(readFileSync(join(dir, 'session.json'), 'utf8'));
  const codec = codecs[session.source?.boneCodec] ?? null;
  const index = await poseIndex(dir);
  const events = readJsonl(join(dir, 'events.jsonl'));
  const state = readJsonl(join(dir, 'state.jsonl'));
  const objectLines = readJsonl(join(dir, 'objects.jsonl'));
  // A recording that never reached stop() has no durationMs: take what's on disk.
  const durationMs = Math.round(session.durationMs ?? Math.max(index.lastT, session.aliveMs ?? 0, events.at(-1)?.t ?? 0));

  const peers = new Map();
  for (const [id, p] of Object.entries(session.peers ?? {})) {
    peers.set(id, { id, name: p.displayName ?? id, userId: p.userId, sessions: p.sessions ?? [{ joinedMs: p.joinedMs, leftMs: p.leftMs }], voiceFile: p.voiceFile ?? null, turns: [] });
  }
  const open = new Map();
  for (const e of events) {
    if (e.type === 'speaking_started') open.set(e.peer, e.startedMs ?? e.t);
    if (e.type === 'speaking_stopped' && open.has(e.peer)) { peers.get(e.peer)?.turns.push([open.get(e.peer), e.endedMs ?? e.t]); open.delete(e.peer); }
  }
  for (const [id, start] of open) peers.get(id)?.turns.push([start, durationMs]);

  // Objects: what they are, and their moves in time order.
  const objects = new Map();
  for (const l of objectLines) {
    if (l.type === 'object') objects.set(l.id, { id: l.id, name: l.name ?? l.id, typeKey: l.typeKey, firstMs: l.t, deletedMs: null, owners: [[l.t, l.owner ?? null]], moves: [] });
    else if (l.type === 'object_owner') objects.get(l.id)?.owners.push([l.t, l.owner ?? null]);
    else if (l.type === 'object_deleted') { const o = objects.get(l.id); if (o) o.deletedMs = l.t; }
    else if (l.pos) objects.get(l.id)?.moves.push([l.t, l.pos, l.rot ?? [0, 0, 0, 1]]);
  }

  // The moderator's own device records too: the world plugin's .xrtm file, written beside this folder by the Windows
  // helper (Documents\AltspaceVR\XRTimeMachine\<id>.xrtm next to <id>.bot\). It holds what only a world script
  // sees: tracked objects the room doesn't sync, and chapters. Folded in here, on this recording's clock. The two
  // clocks are the same PC's, so the offset is just the difference between the two start times.
  let device = null;
  const followId = session.follows?.id ? String(session.follows.id).replace(/[^A-Za-z0-9_-]/g, '') : null;
  const devicePath = followId ? join(dir, '..', `${followId}.xrtm`) : null;
  if (devicePath && existsSync(devicePath)) {
    const lines = readJsonl(devicePath);
    const head = lines[0];
    const offset = head?.format === 'xrtm' ? Date.parse(head.startedUtc) - Date.parse(session.recordedAt) : NaN;
    if (Number.isFinite(offset) && Math.abs(offset) < 3_600_000) {
      device = { path: devicePath, offsetMs: offset, objects: 0, chapters: 0 };
      const known = (name) => [...objects.values()].some((o) => !o.device && (o.id === name || o.name === name) && o.moves.length > 1);
      for (const l of lines.slice(1)) {
        const t = Math.max(0, l.t + offset);
        if (l.type === 'object' && !known(l.name) && !objects.has(`device:${l.name}`)) {
          objects.set(`device:${l.name}`, { id: `device:${l.name}`, name: l.name, typeKey: 'tracked', device: true, firstMs: 0, deletedMs: null, owners: [[0, null]], moves: [] });
          device.objects++;
        } else if (l.type === 'object_pose' && l.p) objects.get(`device:${l.name}`)?.moves.push([t, l.p, l.r ?? [0, 0, 0, 1]]);
        else if (l.type === 'chapter' && !events.some((e) => e.type === 'chapter' && e.label === l.label && Math.abs(e.t - t) < 3000)) {
          events.push({ t, type: 'chapter', label: l.label, source: 'device' });
          device.chapters++;
        }
      }
      events.sort((a, b) => a.t - b.t);
    }
  }

  // Names from the world's project (id -> name); anything still unnamed gets a plain number, never its id.
  let unnamed = 0;
  for (const o of objects.values()) {
    if (names?.[o.id]) o.name = names[o.id];
    else if (o.name === o.id) o.name = `Unnamed object ${++unnamed}`;
  }

  // The pose lines of chunk n (CHUNK_MS each), parsed.
  function readChunk(n) {
    if (n < 0 || n >= index.offsets.length) return [];
    const from = index.offsets[n], to = n + 1 < index.offsets.length ? index.offsets[n + 1] : index.size;
    if (to <= from) return [];
    const fd = openSync(join(dir, 'poses.jsonl'), 'r');
    const buf = Buffer.alloc(to - from);
    try { readSync(fd, buf, 0, buf.length, from); } finally { closeSync(fd); }
    return buf.toString('utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  }

  // World-space joints of one pose line (null without a bone codec or bones: draw a capsule at the root).
  function jointsOf(line) {
    if (!codec || !line.bones) return null;
    const local = codec.joints(Buffer.from(line.bones, 'base64'));
    return local ?? null; // already in world space: the pose carries the hip's world position and rotation
  }

  return { dir, session, codec, durationMs, peers, events, state, objects, device, chunks: index.offsets.length, poseLines: index.lines, readChunk, jointsOf };
}

// Room state at time t from the recorded lines: { public, protected }.
export function roomStateAt(stateLines, t) {
  const s = { public: {}, protected: {} };
  for (const l of stateLines) {
    if (l.t > t) break;
    if (l.type !== 'room') continue;
    if (l.full) { s.public = { ...l.public }; s.protected = { ...l.protected }; continue; }
    for (const c of l.changes ?? []) { if (c.deleted) delete s[l.scope ?? 'public'][c.path]; else s[l.scope ?? 'public'][c.path] = c.value; }
  }
  return s;
}

// Where an object is at time t: its last recorded place (objects are written only when they move).
export function objectAt(o, t) {
  if (t < o.firstMs || (o.deletedMs !== null && t >= o.deletedMs)) return null;
  const m = o.moves;
  if (!m.length || t < m[0][0]) return m.length ? { pos: m[0][1], rot: m[0][2] } : null;
  let lo = 0, hi = m.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (m[mid][0] <= t) lo = mid; else hi = mid - 1; }
  const a = m[lo], b = m[lo + 1];
  if (b && b[0] - a[0] <= 250) { const k = (t - a[0]) / (b[0] - a[0]); return { pos: lerp(a[1], b[1], k), rot: slerp(a[2], b[2], k) }; }
  return { pos: a[1], rot: a[2] };
}
