// ---- recordings: the library on this device, the recorder, and recordings played as layers ---------------------------
const Library = (() => {
    // IndexedDB: "recordings" holds each recording's summary, "chunks" its lines in order (same store as 0.x, so
    // recordings made with 0.x are in the list).
    function create(log) {
        let db = null;
        async function open() {
            if (db) return db;
            if (typeof indexedDB === "undefined") throw new Error("no storage on this device");
            db = await new Promise((resolve, reject) => {
                const req = indexedDB.open("xrtm", 1);
                req.onupgradeneeded = () => { const d = req.result; d.createObjectStore("recordings", { keyPath: "id" }); d.createObjectStore("chunks", { keyPath: ["id", "seq"] }); };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            });
            return db;
        }
        async function tx(stores, mode, fn) {
            const d = await open();
            return new Promise((resolve, reject) => {
                const t = d.transaction(stores, mode);
                let result;
                t.oncomplete = () => resolve(result); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
                result = fn(t);
            });
        }
        const getAll = (store, range) => open().then((d) => new Promise((resolve, reject) => {
            const req = d.transaction(store).objectStore(store).getAll(range);
            req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        }));
        const cache = new Map();   // id -> prepared recording
        return {
            putMeta: (meta) => tx(["recordings"], "readwrite", (t) => t.objectStore("recordings").put(meta)),
            append: (id, seq, text) => tx(["chunks"], "readwrite", (t) => t.objectStore("chunks").put({ id, seq, text })),
            async list() {
                try { return (await getAll("recordings")).sort((a, b) => String(b.startedUtc || "").localeCompare(String(a.startedUtc || ""))); }
                catch (e) { log("library:", e?.message || e); return []; }
            },
            async has(id) { return (await this.list()).some((r) => r.id === id); },
            async load(id) {
                if (cache.has(id)) return cache.get(id);
                const chunks = (await getAll("chunks", typeof IDBKeyRange !== "undefined" ? IDBKeyRange.bound([id, 0], [id, Infinity]) : undefined)).filter((c) => c.id === id);
                const lines = XRTMCore.parseLines(chunks.sort((a, b) => a.seq - b.seq).map((c) => c.text).join(""));
                const meta = (await this.list()).find((r) => r.id === id) || {};
                const rec = XRTMCore.prepare(lines, meta);
                rec.header = lines[0];
                rec.decks = rec.lines.filter((l) => l.type === "deck" && Deck.valid(l.deck));
                cache.set(id, rec);
                if (cache.size > 4) cache.delete(cache.keys().next().value);
                return rec;
            },
        };
    }
    return { create };
})();

// ---- the recorder: this device's own person, and everything the room played while it ran ------------------------------
const Recorder = (() => {
    function create(scene, room, lib, deckOf, now, cfg, log, timers, onChange) {
        let rec = null, lines = [], seq = 0, t0 = 0, flushing = Promise.resolve(), offs = [], lastPose = 0, lastPoseText = "";
        let excludedNow = false;
        const t = () => Math.round((performance.now() - t0) * 10) / 10;
        const write = (type, data) => { if (rec) lines.push(JSON.stringify({ t: t(), type, ...data })); };

        function flush() {
            if (!rec || !lines.length) return flushing;
            const text = lines.join("\n") + "\n";
            lines = [];
            const n = seq++, id = rec.id;
            rec.bytes += text.length;
            flushing = flushing.then(() => lib.append(id, n, text).catch((e) => log("save failed:", e?.message || e)));
            return flushing;
        }
        // the deck as the recording sees it: what was loaded, how it was timed (in the room's clock), who was left out
        function deckLine(d) { write("deck", { room: Math.round(now()), deck: d }); }
        function excludeCheck(d) {
            const me = room.me();
            const ex = !!d?.ex && (me.uid in d.ex || me.sid in d.ex);
            if (ex !== excludedNow) { excludedNow = ex; write("exclude", { uids: Object.keys(d?.ex || {}), self: ex }); }
        }

        async function start() {
            if (rec) return rec;
            if (!(await room.mayDrive(true))) throw new Error("Moderators and the owner record");
            const me = room.me();
            const startedUtc = new Date().toISOString();
            let world = { slug: (typeof location !== "undefined" && location.hostname.split(".")[0]) || "world" };
            try { const i = await BS.PersistFileBridge.info(scene); world = { id: i.worldId ?? null, slug: i.slug ?? world.slug, url: i.url ?? null }; } catch { /* fine */ }
            const id = XRTMCore.recordingId(world.slug, startedUtc, me.sid);
            rec = { id, name: `${world.slug} ${startedUtc.slice(0, 16).replace("T", " ")}`, world, startedUtc, by: me.name, byUid: me.uid, bytes: 0, status: "recording", chapters: 0 };
            t0 = performance.now(); seq = 0; lines = []; excludedNow = false;
            lines.push(JSON.stringify({
                ...XRTMCore.header({ id, name: rec.name, startedUtc, world, by: me.name, device: { sid: me.sid }, app: "xrtm (AltspaceVR world runtime)", appVersion: XRTM_VERSION, poseHz: cfg.record.poseHz, layers: ["world-script", "deck"] }),
                room0: Math.round(now()), byUid: me.uid,
            }));
            write("roster", { users: room.people().map((p) => ({ uid: p.uid, sid: p.sid, name: p.name })) });
            const d = deckOf();
            deckLine(d); excludeCheck(d);
            await lib.putMeta({ ...rec });
            const on = (name, fn) => { const g = (e) => { try { if (rec) fn(e); } catch (err) { log("record", name, err?.message || err); } }; scene.On(name, g); offs.push(() => scene.Off?.(name, g)); };
            on("user-joined", (e) => write("join", { user: { uid: e.detail?.uid, sid: e.detail?.id, name: e.detail?.name } }));
            on("user-left", (e) => write("leave", { uid: e.detail?.uid, sid: e.detail?.id }));
            on("pose-update", (e) => {
                if (excludedNow) return;           // left out: nothing of this person goes in
                const n = performance.now();
                if (n - lastPose < 1000 / cfg.record.poseHz) return;
                const { head, leftHand, rightHand } = e.detail || {};
                const pose = { head: XRTMCore.quantize(head), left: XRTMCore.quantize(leftHand), right: XRTMCore.quantize(rightHand) };
                const text = JSON.stringify(pose);
                if (text === lastPoseText) return;
                lastPose = n; lastPoseText = text;
                write("self_pose", { uid: me.uid, sid: me.sid, ...pose });
            });
            // announce it, so the room knows (and the recorder bot follows) — refreshed while it runs
            const announce = () => room.write(`${room.keys.recs}.${U.keyPart(me.sid)}`, { id, by: me.name, byUid: me.uid, bySid: me.sid, startedUtc, aliveUtc: new Date().toISOString(), marks: rec?.chapters || 0 });
            await announce();
            offs.push(timers.every(() => rec && announce(), cfg.record.heartbeatMs, "recording heartbeat"));
            offs.push(timers.every(flush, cfg.record.flushMs, "recording save"));
            onChange();
            log("recording", id);
            return rec;
        }
        function mark(label) {
            if (!rec) return null;
            rec.chapters++;
            const text = label || `Mark ${rec.chapters}`;
            write("mark", { label: text });
            onChange();
            return text;
        }
        // what played: every change to the deck while recording, and what each screen actually did
        function onDeck(d) { if (rec) { deckLine(d); excludeCheck(d); } }
        function onMedia(m) { write("media", m); }
        let stopping = null;
        function stop(reason) {
            if (!rec) return Promise.resolve(null);
            stopping ??= (async () => {
                for (const off of offs.splice(0)) { try { off(); } catch { /* gone */ } }
                const done = rec, durationMs = t();
                write("end", { endedUtc: new Date().toISOString(), durationMs, ...(reason ? { reason } : {}) });
                await flush();
                rec = null;
                await flushing;
                const meta = { ...done, status: "complete", durationMs, endedUtc: new Date().toISOString() };
                await lib.putMeta(meta).catch(() => {});
                await room.remove(`${room.keys.recs}.${U.keyPart(room.me().sid)}`);
                onChange();
                log("stopped", done.id, Math.round(durationMs / 1000), "s");
                return meta;
            })().finally(() => { stopping = null; });
            return stopping;
        }
        return { start, stop, mark, onDeck, onMedia, get current() { return rec; }, elapsed: () => (rec ? (performance.now() - t0) / 1000 : 0) };
    }
    return { create };
})();

// ---- recordings as layers: one device sends, everyone shows ------------------------------------------------------------
// A recording lives on the device that made it. When it's a layer in the deck, that device sends the part about to play
// (a couple of seconds ahead) to everyone, and a keyframe when the layer jumps. Every device shows the stand-in at the
// layer's own time from the deck, so a pause, a seek or a nested start is the same everywhere. The recording's own deck
// lines come too: they say what it played, and when (nested layers: see virtualLayers).
const RecLayers = (() => {
    function create(scene, room, lib, cfg, log, timers, hooks) {
        const bufs = new Map();    // layer id -> { src, lines: [], have: Set, decks: [], header, durationMs, asked: 0 }
        const conducting = new Map(); // layer id -> { rec, sentTo (ms), lastT }
        const ghosts = new Map();  // layer id -> ghost
        const recId = (src) => String(src || "").replace(/^rec:/, "");

        // ---- receiving ----
        function buf(id, src) {
            let b = bufs.get(id);
            if (!b || b.src !== src) { b = { src, lines: [], have: new Set(), decks: [], header: null, durationMs: 0, asked: 0 }; bufs.set(id, b); }
            return b;
        }
        function take(id, src, lines) {
            const b = buf(id, src);
            for (const l of lines) {
                const k = l.type + "@" + l.t;
                if (b.have.has(k)) continue;
                b.have.add(k);
                if (l.type === "deck") { b.decks.push(l); b.decks.sort((a, c) => a.t - c.t); continue; }
                b.lines.push(l);
            }
            b.lines.sort((a, c) => a.t - c.t);
            // keep it bounded: a long recording streams through, it isn't kept whole
            if (b.lines.length > 6000) { const drop = b.lines.splice(0, b.lines.length - 4000); for (const l of drop) b.have.delete(l.type + "@" + l.t); }
        }
        room.on("rl", (m) => { if (m.id && Array.isArray(m.lines)) { take(m.id, m.src, m.lines); if (m.head) { const b = buf(m.id, m.src); b.header = m.head; b.durationMs = m.dur || 0; } } });
        room.on("rlneed", async (m) => { const c = conducting.get(m.id); if (c) { c.sentTo = -1; c.need = true; } });

        // ---- sending (only the device that has the recording) ----
        async function conduct(deck, now) {
            for (const l of deck.layers) {
                if (l.kind !== "rec") continue;
                let c = conducting.get(l.id);
                if (!c || c.src !== l.src) {
                    if (c === null) continue;
                    let rec = null;
                    try { if (await lib.has(recId(l.src))) rec = await lib.load(recId(l.src)); } catch (e) { log("recording", l.src, e?.message || e); }
                    if (!rec) { conducting.set(l.id, null); continue; }
                    c = { src: l.src, rec, sentTo: -1, lastT: -1, deckSent: false };
                    conducting.set(l.id, c);
                    if (!(l.dur > 0) && rec.durationMs > 0) hooks.duration(l.id, rec.durationMs / 1000);
                }
                const v = Deck.view(deck, l.id, now), tms = v.t * 1000;
                // the miniature is centred on where the recording starts (its first head position, on the floor below it)
                c.origin ??= (() => { const p = c.rec.lines.find((x) => x.type === "self_pose" && x.head?.p)?.head.p; return p ? [p[0], p[1] - 1.6, p[2]] : null; })();
                const head = { id: c.rec.id, name: c.rec.name, by: c.rec.recordedBy, byUid: c.rec.header?.byUid || null, room0: c.rec.header?.room0 ?? null, origin: c.origin };
                if (!c.deckSent) {   // what the recording played: small, sent once (and again to whoever asks)
                    const decks = c.rec.decks.map((x) => ({ t: x.t, type: "deck", room: x.room, deck: x.deck }));
                    for (const batch of XRTMCore.pack(decks, cfg.rec.batchChars)) send(l, batch, head, c.rec.durationMs);
                    c.deckSent = true;
                }
                const jumped = c.lastT >= 0 && (tms < c.lastT - 50 || tms > c.lastT + cfg.rec.aheadMs);
                if (jumped || c.sentTo < 0 || c.need) {
                    const kf = XRTMCore.keyframe(c.rec.lines, tms).map(XRTMCore.slim).filter(Boolean);
                    send(l, kf, head, c.rec.durationMs);
                    c.sentTo = tms;
                    if (c.need) { c.need = false; c.deckSent = false; }
                }
                c.lastT = tms;
                const upTo = tms + cfg.rec.aheadMs;
                if (upTo > c.sentTo) {
                    const from = XRTMCore.firstAfter(c.rec.lines, c.sentTo);
                    const to = XRTMCore.firstAfter(c.rec.lines, upTo);
                    const out = c.rec.lines.slice(from, to).map(XRTMCore.slim).filter(Boolean);
                    if (out.length) for (const batch of XRTMCore.pack(out, cfg.rec.batchChars)) send(l, batch, head, c.rec.durationMs);
                    take(l.id, l.src, out);
                    c.sentTo = upTo;
                }
            }
            for (const id of [...conducting.keys()]) if (!Deck.byId(deck, id)) conducting.delete(id);
        }
        function send(l, lines, head, dur) { take(l.id, l.src, lines); buf(l.id, l.src).header = head; room.send("rl", { id: l.id, src: l.src, head, dur, lines }); }

        // ---- showing ----
        function poseAt(b, tms) {
            let prev = null, next = null;
            // binary search the last self_pose at or before tms
            const L = b.lines;
            let lo = 0, hi = L.length;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (L[mid].t <= tms) lo = mid + 1; else hi = mid; }
            for (let i = lo - 1; i >= 0; i--) if (L[i].type === "self_pose") { prev = L[i]; break; }
            for (let i = lo; i < L.length; i++) if (L[i].type === "self_pose") { next = L[i]; break; }
            if (!prev) return null;
            if (!next || next.t - prev.t > 1000) return prev;
            const k = (tms - prev.t) / (next.t - prev.t);
            const lerp = (a, c) => (a && c ? a.map((x, i) => x + (c[i] - x) * k) : a);
            const part = (p, n) => (p && n ? { p: lerp(p.p, n.p), r: p.r && n.r ? slerpish(p.r, n.r, k) : p.r } : p);
            return { head: part(prev.head, next.head), left: part(prev.left, next.left), right: part(prev.right, next.right) };
        }
        function slerpish(a, b, k) {   // nlerp: plenty for 20 Hz samples
            const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3], s = dot < 0 ? -1 : 1;
            const q = a.map((x, i) => x + (s * b[i] - x) * k), n = Math.hypot(...q) || 1;
            return q.map((x) => x / n);
        }

        async function show(deck, now, mounts) {
            const live = new Set();
            for (const l of deck.layers) {
                if (l.kind !== "rec") continue;
                const b = bufs.get(l.id);
                const v = Deck.view(deck, l.id, now);
                if (!b || b.src !== l.src) {
                    if (now - (bufs.get(l.id)?.asked || 0) > 3000) { buf(l.id, l.src).asked = now; room.send("rlneed", { id: l.id }); }
                    continue;
                }
                const ex = Deck.excluded(deck, l.id);
                const who = b.header?.byUid;
                const hidden = v.state === "waiting" || v.state === "done" || (who && ex.has(String(who)));
                live.add(l.id);
                let g = ghosts.get(l.id);
                if (!g) { g = await makeGhost(l.id, b.header?.by || "someone"); ghosts.set(l.id, g); }
                g.origin = cfg.diorama.origin || b.header?.origin || [0, 0, 0];
                const pose = hidden ? null : poseAt(b, v.t * 1000);
                const m = l.place === "mini" ? mounts.mini : null;
                await g.put(pose, m, l.place === "mini" ? m?.k || cfg.diorama.scale : 1);
            }
            for (const [id, g] of ghosts) if (!live.has(id)) { await g.destroy(); ghosts.delete(id); }
            for (const id of [...bufs.keys()]) if (!Deck.byId(deck, id)) bufs.delete(id);
        }

        // The stand-in: a head with a visor and two hands, warm and see-through, and a name over it. In the miniature
        // the same, scaled down onto the diorama.
        async function makeGhost(id, by) {
            const objs = [];
            const tint = () => new BS.Material({ shaderName: "Unlit/DiffuseTransparent", color: new BS.Vector4(...cfg.ghostColor) });
            const part = async (name, shape, under) => {
                const o = new BS.GameObject({ name: `XRTM Ghost ${id} ${name}`, ...(under ? { parent: under } : {}) });
                await o.Async?.();
                await o.AddComponent(shape); await o.AddComponent(tint());
                objs.push(o);
                return o;
            };
            const head = await part("Head", new BS.Sphere({ radius: 0.11 }));
            const visor = await part("Visor", new BS.Box({ width: 0.16, height: 0.05, depth: 0.04 }), head);
            await visor.SetLocalPosition?.(new BS.Vector3(0, 0.02, 0.09));
            const left = await part("Left", new BS.Sphere({ radius: 0.045 }));
            const right = await part("Right", new BS.Sphere({ radius: 0.045 }));
            const tag = new BS.GameObject({ name: `XRTM Ghost ${id} Name` });
            await tag.Async?.();
            objs.push(tag);
            await tag.AddComponent(new BS.Text({ text: by, fontSize: 1.2, color: new BS.Vector4(...cfg.inkColor), horizontalAlignment: 1, verticalAlignment: 2, rectTransformSizeDelta: new BS.Vector2(2, 0.5) }));
            if (BS.Billboard) await tag.AddComponent(new BS.Billboard({ smoothing: 0, enableXAxis: false, enableYAxis: true, enableZAxis: false }));
            let shownScale = -1, hiddenNow = false;
            const v3 = (a) => new BS.Vector3(a[0], a[1], a[2]);
            const place = (p, m, k) => {
                if (!m) return p;
                // into the diorama: around the recording's own origin, turned with the mount, scaled down
                const o = ghost.origin || [0, 0, 0], yaw = (m.yaw || 0) * Math.PI / 180;
                const x = (p[0] - o[0]) * k, y = (p[1] - o[1]) * k, z = (p[2] - o[2]) * k;
                return [m.p[0] + x * Math.cos(yaw) + z * Math.sin(yaw), m.p[1] + y, m.p[2] - x * Math.sin(yaw) + z * Math.cos(yaw)];
            };
            const ghost = {
                origin: null,
                async put(pose, mount, k) {
                    if (!pose?.head?.p || (k !== 1 && !mount)) {
                        if (!hiddenNow) { hiddenNow = true; for (const o of [head, left, right, tag]) await o.SetLocalScale(new BS.Vector3(0.0001, 0.0001, 0.0001)); shownScale = -1; }
                        return;
                    }
                    hiddenNow = false;
                    if (shownScale !== k) { shownScale = k; for (const o of [head, left, right]) await o.SetLocalScale(new BS.Vector3(k, k, k)); await tag.SetLocalScale(new BS.Vector3(k, k, k)); }
                    const hp = place(pose.head.p, mount, k);
                    await head.SetPosition(v3(hp));
                    if (pose.head.r) await head.SetRotation(new BS.Quaternion(...pose.head.r));
                    await tag.SetPosition(new BS.Vector3(hp[0], hp[1] + 0.32 * k, hp[2]));
                    for (const [o, h] of [[left, pose.left], [right, pose.right]]) {
                        if (h?.p) { await o.SetPosition(v3(place(h.p, mount, k))); }
                        else await o.SetLocalScale(new BS.Vector3(0.0001, 0.0001, 0.0001));
                    }
                },
                async destroy() { for (const o of objs.reverse()) { try { o.Destroy(); } catch { /* gone */ } } },
            };
            return ghost;
        }

        // ---- nesting: what a recording played, played again inside its layer ----
        // For each recording layer, the recording's own deck at the layer's time says what it was showing and where;
        // those become extra layers ("L3/L1"), timed exactly as they were (their pauses and seeks too), on this device.
        function virtualLayers(deck, now, depth = 0) {
            if (depth >= Deck.MAX_DEPTH) return [];
            const out = [];
            for (const l of deck.layers) {
                if (l.kind !== "rec") continue;
                const b = bufs.get(l.id);
                if (!b || !b.decks.length || b.src !== l.src) continue;
                const v = Deck.view(deck, l.id, now);
                if (v.state === "waiting" || v.state === "done") continue;
                const tms = v.t * 1000;
                let at = null;
                for (const x of b.decks) { if (x.t <= tms) at = x; else break; }
                if (!at || !Deck.valid(at.deck)) continue;
                const roomThen = (at.room ?? 0) + (tms - at.t);     // the room's clock, back then
                for (const n of at.deck.layers) {
                    if (n.kind === "rec" && n.src === l.src) continue;   // never itself
                    const nv = Deck.view(at.deck, n.id, roomThen);
                    if (nv.state === "waiting" || nv.state === "done") continue;
                    out.push({
                        ...n, id: `${l.id}/${n.id}`, parent: null, lock: false, off: 0, nested: l.id,
                        mute: n.mute || !Deck.audible(deck, l.id), gain: (n.gain ?? 1) * (l.gain ?? 1),
                        place: l.place === "mini" ? "mini" : n.place,
                        a: { at: now, t: nv.t, rate: 1, paused: !(nv.playing && v.playing) },
                    });
                }
            }
            return out;
        }

        return { conduct, show, virtualLayers, buffers: bufs, ghosts };
    }
    return { create };
})();
