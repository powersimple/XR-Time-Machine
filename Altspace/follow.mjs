// Follows the world's XR Time Machine controls: the recorder bot records while a moderator's sleeve (or panel) is
// recording, and stops when they stop. Nothing is written to the room except the bot's own user state (its status,
// so the sleeve can show "recorder connected"): the session carries no load from it.
//
// How a moderator's device says "recording": the protected room-state key "xrtm.recs.<session id>", holding
//   { id, by, byUid, bySid, startedUtc, aliveUtc }   (JSON text), refreshed every 30 s, deleted on stop.
// Rules:
//   - a key appears                      -> start recording into <outRoot>/<id>.bot/ (one recording, however many keys)
//   - every key is deleted while its device is still here -> a real Stop: finish the files
//   - the key goes because its device left (a crash, a flat battery, a dropped connection)
//                                        -> keep recording for lingerMs; a new Start from anyone carries straight on
//                                           in the same recording (a "take" marker says where); else finish then
//   - a key whose device has gone and which hasn't been refreshed for staleMs counts as gone
import { join } from 'node:path';

export const REC_PREFIX = 'xrtm.recs.';
export const DECK_KEY = 'xrtm1.deck';   // XR Time Machine 1.0's deck: its "ex" is who the room leaves out of recordings
export const STATUS_KEY = 'xrtm';
export const FOLLOWER_VERSION = '0.7.0';

// Who the deck leaves out of recordings, room-wide: user ids (deck.ex is { uid: name }).
export function excludedUids(values) {
  let d = values?.[DECK_KEY];
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { return []; } }
  return d && d.ex && typeof d.ex === 'object' ? Object.keys(d.ex).sort() : [];
}

// Every "xrtm.recs.*" entry in a flat room-state map, parsed: [{ key, rec }].
export function recordingKeys(values) {
  const out = [];
  const add = (key, raw) => {
    let rec = raw;
    if (typeof raw === 'string') { try { rec = JSON.parse(raw); } catch { return; } }
    if (rec && typeof rec === 'object' && rec.id) out.push({ key, rec });
  };
  for (const [key, raw] of Object.entries(values ?? {})) {
    if (key.startsWith(REC_PREFIX)) add(key, raw);
    // the same keys seen as one nested value
    else if (key === REC_PREFIX.slice(0, -1) && raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) add(`${REC_PREFIX}${k}`, v);
  }
  return out;
}

export function createFollower({ client, clock, outRoot, makeRecorder, lingerMs = 300_000, staleMs = 100_000, statusMs = 15_000, log = console.log, onFinished = () => {} }) {
  const seen = new Map(); // key -> { rec, seenAt, text }
  let current = null;     // { id, outDir, recorder, keys: Set, lingerSince: number | null, takes }
  let busy = Promise.resolve();
  let closed = false;

  const present = (rec) => client.getPeers().some((p) => !p.isLocal && (
    (rec.bySid && (p.peerId === rec.bySid || p.roomSessionId === rec.bySid)) || (rec.byUid && p.userId === rec.byUid)));

  function readKeys() {
    const now = clock.now();
    const found = new Map(recordingKeys(client.getRoomState?.().values).map((k) => [k.key, k.rec]));
    for (const [key, rec] of found) {
      const text = JSON.stringify(rec);
      const s = seen.get(key);
      if (!s || s.text !== text) seen.set(key, { rec, seenAt: now, text }); // new, or refreshed (its heartbeat, a chapter)
    }
    for (const key of [...seen.keys()]) if (!found.has(key)) seen.delete(key);
    // live: refreshed lately, or its device is still in the room (a heartbeat can fail without the device going)
    return [...seen].filter(([, s]) => now - s.seenAt < staleMs || present(s.rec)).map(([key, s]) => ({ key, rec: s.rec }));
  }

  async function publish() {
    const st = status();
    try { await client.setOwnUserState?.(STATUS_KEY, JSON.stringify(st)); } catch (error) { log(`follow: could not publish status (${error.message})`); }
  }

  function status() {
    const s = current?.recorder.stats?.() ?? {};
    return {
      role: 'recorder', v: FOLLOWER_VERSION, state: current ? (current.lingerSince !== null ? 'lingering' : 'recording') : 'idle',
      ...(current ? { id: current.id, seconds: Math.round(current.recorder.elapsedMs() / 1000), peers: s.peers ?? 0, voices: s.voices ?? 0, objects: s.objects ?? 0 } : {}),
      at: new Date().toISOString(),
    };
  }

  async function finish(why) {
    const done = current;
    current = null;
    done.recorder.mark('take_stopped', { why });
    const session = await done.recorder.stop();
    log(`Stopped ${done.id} (${why}): ${(session.durationMs / 1000).toFixed(1)} s, ${Object.keys(session.peers).length} people, ${Object.values(session.peers).filter((p) => p.voiceFile).length} voice tracks → ${done.outDir}`);
    await publish();
    onFinished(session, done.outDir);
  }

  async function step() {
    if (closed) return;
    const live = readKeys();
    if (live.length && !current) {
      const first = live[0].rec;
      const id = String(first.id).replace(/[^A-Za-z0-9_-]/g, '');
      const outDir = join(outRoot, `${id}.bot`);
      current = { id, outDir, recorder: makeRecorder(outDir, id, { follows: { id: first.id, by: first.by, startedUtc: first.startedUtc } }), keys: new Set(), marks: new Map(), lingerSince: null };
      log(`Recording ${id} (started by ${first.by ?? 'a moderator'}) → ${outDir}`);
    }
    if (!current) return;
    // the PEOPLE page: whoever the deck leaves out isn't recorded (body, voice, user state) while they are
    if (current.recorder.exclude) current.recorder.exclude(excludedUids(client.getRoomState?.().values));
    for (const { key, rec } of live) {
      // a chapter marked on the sleeve: the key carries a running count and the newest label
      const marks = Number(rec.marks) || 0;
      if (current.keys.has(key) && marks > (current.marks.get(key) ?? 0)) current.recorder.mark('chapter', { label: rec.mark ?? `Chapter ${marks}`, by: rec.by });
      current.marks.set(key, marks);
      if (current.keys.has(key)) continue;
      current.keys.add(key);
      current.recorder.mark(current.lingerSince !== null ? 'take_resumed' : 'take_started', { id: rec.id, by: rec.by, startedUtc: rec.startedUtc });
      if (current.lingerSince !== null) log(`${rec.by ?? 'A moderator'} pressed Record: carrying on in the same recording`);
      current.lingerSince = null;
      await publish();
    }
    const gone = [...current.keys].filter((key) => !live.some((l) => l.key === key));
    for (const key of gone) current.keys.delete(key);
    if (current.keys.size === 0 && current.lingerSince === null) {
      // Stopped on purpose (the device that held the key is still here), or the device went?
      const lastRec = gone.map((key) => lastKnown.get(key)).filter(Boolean);
      const deliberate = lastRec.length === 0 || lastRec.some((rec) => present(rec));
      if (deliberate || lingerMs <= 0) { await finish(deliberate ? 'stopped by the moderator' : 'the recording device left'); return; }
      current.lingerSince = clock.now();
      current.recorder.mark('recorder_device_left', { lingerMs });
      log(`The device that pressed Record has left without stopping: still recording for up to ${Math.round(lingerMs / 1000)} s (Record again to carry on, Ctrl-C to stop now)`);
      await publish();
    } else if (current.lingerSince !== null && clock.now() - current.lingerSince >= lingerMs) {
      await finish('nobody pressed Record again');
    }
  }
  // what each key last held, so a deleted key's device can still be looked for
  const lastKnown = new Map();
  const remember = () => { for (const { key, rec } of recordingKeys(client.getRoomState?.().values)) lastKnown.set(key, rec); };

  // One step at a time, in order: state changes arrive in bursts.
  const sync = () => { remember(); busy = busy.then(step).catch((error) => log(`follow: ${error.message}`)); return busy; };

  const offs = [
    client.on('roomStateChanged', sync), client.on('roomStateSnapshot', sync),
    client.on('peerLeft', sync), client.on('peerJoined', sync),
    clock.every(2000, sync),
    clock.every(statusMs, () => { if (current) publish(); }),
  ];
  sync();
  publish();

  return {
    sync,
    settled: () => busy, // resolves when every change seen so far has been acted on (files finished included)
    get current() { return current && { id: current.id, outDir: current.outDir, lingering: current.lingerSince !== null }; },
    status,
    async close(why = 'the recorder was closed') {
      closed = true;
      for (const off of offs) { try { off?.(); } catch { /* gone already */ } }
      await busy;
      if (current) await finish(why);
    },
  };
}
