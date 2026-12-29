    // ======== 00-head.js ========
// XR Time Machine 1.0 (com.powersimple.xrtm): the world runtime.
// Recording, layered playback (videos, YouTube, web pages, recordings, nested in each other), a console on the desk, a
// palette on a moderator's arm and a diorama that plays it all in miniature, kept in step across the room.
// Everything a world can change is in window.XRTM_CONFIG (XR Time Machine ▸ Script ▸ Write Script Block writes it from
// Assets/XRTM/xrtm.project.json); window.XRTM_HOOKS lets the world's own script join in.
(function () {
    "use strict";
    if (typeof window === "undefined" || window.__xrtm1) return;
    window.__xrtm1 = true;
    const XRTM_VERSION = "1.0.0";

    const DEFAULTS = {
        enabled: true,
        world: "",
        keys: { deck: "xrtm1.deck", recs: "xrtm.recs", off: "xrtm1.off", replay: "xrtm.replay", player: "xrtm.player" },
        allowEveryone: false,          // tests and private worlds only: everyone may drive
        roleRecheckMs: 10000,
        pendingMs: 5000,               // a write not echoed in this long is given up on
        pingMs: 30000,
        tickMs: 250,                   // the deck and the stand-ins
        syncMs: 1000,                  // the screens are checked this often
        drawMs: 500,                   // the console's time and rail
        pressMs: 350,                  // a second press of a key sooner than this is the same press, delivered twice
        confirmMs: 6000,
        nudge: 10,                     // back / forward, seconds
        sceneWaitMs: 20000,            // the scene arrives over a few seconds
        partWaitMs: 5000,              // after the console turns up, each other part may take this long
        console: { segments: 48, railLen: 0.44 },
        palette: { enabled: true, bone: "LEFTARM_LOWER", along: -0.1, lift: 0.045, side: 0.03, roll: 0, scale: 1, segments: 24, railLen: 0.128, miniScale: 0.006 },
        diorama: { scale: 0.04, origin: null },   // origin null: each recording is centred on where it starts
        screens: [{ name: "main", video: "XRTM_Screen_Video", browser: "XRTM_Screen_Browser", videoHolder: "XRTM_Screen_Video_Show", browserHolder: "XRTM_Screen_Browser_Show" }],
        media: {
            items: [],                 // { title, src, kind?, dur?, surface?, loop? }: what the MEDIA page offers
            playerPage: null,          // the world's index.html (YouTube player page); default: this world's own
            blankPage: "about:blank",
            pageWidth: 1280, pageHeight: 720,
            hardSeek: 0.4,             // seconds off before a playing screen is moved (a seek lands within ~0.15 s)
            fineSeek: 0.2,             // ...and off by more than this for several samples running: seek again
            fineSeeksPer30s: 3,
            pausedTolerance: 0.3,
            settleMs: 2000,            // after a load or a seek, this long before it's judged
            seekLead: 0.3, maxLead: 2, // a seek lands this far ahead (learned per screen)
            loadTimeoutMs: 20000, stuckMs: 8000, failLimit: 3,
        },
        rec: { aheadMs: 2000, batchChars: 3500 },
        record: { poseHz: 20, flushMs: 2000, heartbeatMs: 10000 },
        worldKeys: [],                 // { label, call: "SB.actions.Show", args? }: the WORLD page
        ghostColor: [0.95, 0.72, 0.38, 0.45],
        inkColor: [0.83, 0.64, 0.29, 1],
        log: null,
    };
    const merge = (a, b) => {
        if (b == null) return a;
        if (Array.isArray(a) || typeof a !== "object" || a === null) return b;
        const out = { ...a };
        for (const k of Object.keys(b)) out[k] = typeof a[k] === "object" && a[k] !== null && !Array.isArray(a[k]) ? merge(a[k], b[k]) : b[k];
        return out;
    };
    const cfg = merge(DEFAULTS, window.XRTM_CONFIG || {});
    if (!cfg.media.playerPage) cfg.media.playerPage = (typeof location !== "undefined" ? location.origin : "") + "/index.html";
    const log = typeof cfg.log === "function" ? cfg.log : (...a) => console.log("[XRTM]", ...a);

    // ======== 10-util.js ========
    // ---- small things everything uses ---------------------------------------------------------------------------------------
    const U = (() => {
        const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
        const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
        const pad = (n) => String(n).padStart(2, "0");
        // 3725.4 -> "1:02:05"; 65 -> "01:05"
        function clock(sec) {
            sec = Math.max(0, Math.floor(num(sec)));
            const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
            return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
        }
        function parseJson(raw) {
            if (raw == null) return null;
            if (typeof raw !== "string") return raw;
            try { return JSON.parse(raw); } catch { return null; }
        }
        // Space-state key parts: letters, digits, - and _ only, 64 at most.
        const keyPart = (s) => String(s ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
        // YouTube ids from any of the usual link shapes (or a bare id)
        function youTubeId(src) {
            const s = String(src || "").trim();
            if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
            const m = s.match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/|\/live\/)([A-Za-z0-9_-]{11})/);
            return m ? m[1] : null;
        }
        function kindOf(src) {
            const s = String(src || "");
            if (/^rec:/.test(s)) return "rec";
            if (/^bot:/.test(s)) return "bot";
            if (/^fvp:/.test(s)) return "fvp";
            if (youTubeId(s) && !/\.(mp4|m3u8|webm|mov)(\?|$)/i.test(s)) return "youtube";
            if (/\.(mp4|m3u8|webm|mov|mkv)(\?|#|$)/i.test(s)) return "video";
            return "page";
        }
        // A circuit breaker: errors are logged, and after `max` in `windowMs` the part trips (stops) instead of spinning.
        function breaker({ max = 20, windowMs = 10000, onTrip, log }) {
            let hits = [], tripped = false;
            function hit(e, where) {
                const now = Date.now();
                hits = hits.filter((t) => now - t < windowMs);
                hits.push(now);
                log?.("error in", where, "-", e?.message || e);
                if (!tripped && hits.length >= max) { tripped = true; onTrip?.(where); }
            }
            const guard = (fn, where) => (...a) => {
                if (tripped) return;
                try {
                    const r = fn(...a);
                    if (r && typeof r.catch === "function") return r.catch((e) => hit(e, where));
                    return r;
                } catch (e) { hit(e, where); }
            };
            return { hit, guard, get tripped() { return tripped; } };
        }
        // Run async jobs one at a time, keeping only the newest waiting one (the reconciler: latest state wins).
        function latest(run, onError) {
            let busy = false, next = null;
            async function pump() {
                busy = true;
                while (next) {
                    const job = next; next = null;
                    try { await run(job); } catch (e) { onError?.(e); }
                }
                busy = false;
            }
            return (job) => { next = job; if (!busy) pump(); };
        }
        return { clamp, num, clock, parseJson, keyPart, youTubeId, kindOf, breaker, latest };
    })();

    // ======== 15-core.js ========
    // XR Time Machine core (carried over from 0.7, Polys Theatre): platform-agnostic and world-agnostic. Plain JavaScript, no libraries.
    // Knows the .xrtm line format, time, poses, playback scheduling, the storage budget and the error breaker.
    // Knows nothing about Altspace, Unity or any world: a platform adapter (src/adapter-*.js) supplies all of that.
    // Runs in a world page, a browser or Node.
    //
    // Format: .xrtm v0 is newline-delimited JSON, one record per line, append-only (crash-safe: every line
    // written before a crash is readable). First line is the header; every other line has t, milliseconds since
    // the header's startedUtc. Readers key on "format" and "version"; it will move to the MCAP container in PLAN.md.
    const XRTMCore = (() => {
        "use strict";

        const FORMAT = "xrtm";
        const FORMAT_VERSION = 1;   // v1 (2026-12-17) adds deck, media, exclude and mark lines; v0 recordings still play

        const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
        const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;

        // ---------- poses ----------

        // Millimetres and 4-place rotations: finer than any headset tracks, and about half the bytes of raw floats.
        function quantize(tr) {
            if (!tr?.position) return null;
            const p = tr.position;
            const q = tr.rotation;
            return {
                p: [round(p.x, 3), round(p.y, 3), round(p.z, 3)],
                ...(q ? { r: [round(q.x, 4), round(q.y, 4), round(q.z, 4), round(q.w, 4)] } : {}),
            };
        }

        // Remembers the last thing written per key, so a pose that hasn't changed isn't written again.
        function changeFilter() {
            const last = new Map();
            return (key, value) => {
                const text = JSON.stringify(value);
                if (last.get(key) === text) return false;
                last.set(key, text);
                return true;
            };
        }

        // ---------- recordings ----------

        // World, start time and device: two devices can start in the same second, even on one PC (one helper folder).
        function recordingId(slug, startedUtc, device) {
            const dev = String(device || "").replace(/[^A-Za-z0-9]/g, "").slice(-6) || "dev";
            return `${String(slug || "world").replace(/[^A-Za-z0-9_-]/g, "")}-${startedUtc.replace(/[:.]/g, "-").slice(0, 19)}-${dev}`;
        }

        function header({ id, name, startedUtc, world, by, device, app, appVersion, poseHz, layers }) {
            return {
                type: "header", format: FORMAT, version: FORMAT_VERSION, id, name, startedUtc,
                world, recorder: { by, device, app, appVersion },
                coordinates: "world space: metres, Y up, left-handed (Unity); relative to the world origin",
                clock: "t = milliseconds since startedUtc (0.1 ms)", poseHz,
                precision: "positions to 1 mm, rotations to 4 places; a pose is written only when it changes",
                layers,
                video: false, // never: pictures are made afterwards, from the data
            };
        }

        // Text to lines. A last line cut short by a crash is skipped.
        function parseLines(text) {
            const lines = [];
            for (const l of String(text).split("\n")) {
                if (!l) continue;
                try { lines.push(JSON.parse(l)); } catch { /* cut short */ }
            }
            return lines;
        }

        // Ready to play: the header checked, the body in time order, the length and the chapters.
        function prepare(lines, meta = {}) {
            const head = lines[0];
            if (head?.format !== FORMAT || !(head.version === 0 || head.version === 1)) throw new Error("not an .xrtm recording");
            const body = lines.slice(1).filter((l) => typeof l.t === "number").sort((a, b) => a.t - b.t);
            const end = body.find((l) => l.type === "end");
            return {
                id: meta.id || head.id,
                name: String(meta.name || head.name || head.id).slice(0, 80),
                recordedBy: String(head.recorder?.by || "someone").slice(0, 60),
                lines: body,
                durationMs: Math.round(end?.durationMs ?? (body.length ? body[body.length - 1].t : 0)),
                chapters: body.filter((l) => l.type === "chapter").slice(0, 100).map((l) => ({ t: Math.round(l.t), label: String(l.label || "").slice(0, 60) })),
            };
        }

        // ---------- playback scheduling ----------

        // Index of the first line after time t (lines sorted by t).
        function firstAfter(lines, t) {
            let lo = 0;
            let hi = lines.length;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (lines[mid].t <= t) lo = mid + 1; else hi = mid;
            }
            return lo;
        }

        // Everything true at time t, stamped t: who's here, the latest self pose, the latest object poses.
        function keyframe(lines, t) {
            const present = new Map();
            const objs = new Map();
            let pose = null;
            for (const l of lines) {
                if (l.t > t) break;
                if (l.type === "roster") { present.clear(); for (const u of l.users || []) present.set(u.sid || u.uid, u); }
                else if (l.type === "join") present.set(l.user.sid || l.user.uid, l.user);
                else if (l.type === "leave") present.delete(l.sid || l.uid);
                else if (l.type === "self_pose") pose = l;
                else if (l.type === "object_pose") objs.set(l.name, l);
            }
            return [
                { t, type: "roster", users: [...present.values()].slice(0, 60).map((u) => ({ uid: u.uid, sid: u.sid, name: u.name })) },
                pose && { ...pose, t },
                ...[...objs.values()].map((l) => ({ ...l, t })),
            ].filter(Boolean);
        }

        // Only what playback shows, small enough to send.
        function slim(l) {
            switch (l.type) {
                case "self_pose": case "object_pose": case "leave": return l;
                case "join": return { t: l.t, type: "join", user: { uid: l.user.uid, sid: l.user.sid, name: l.user.name } };
                case "user_state": return {
                    t: l.t, type: "user_state", uid: l.uid, sid: l.sid,
                    changes: (l.changes || []).map((c) => ({ path: c.path, deleted: !!c.deleted, value: JSON.stringify(c.value ?? null).length < 200 ? c.value : true })),
                };
                case "chapter": case "mark": return { t: l.t, type: "chapter", label: l.label };
                // v1: what the recording played (its deck), so it can play the same things again, nested in its layer
                case "deck": return { t: l.t, type: "deck", deck: l.deck };
                case "exclude": return { t: l.t, type: "exclude", uids: l.uids };
                default: return null;
            }
        }

        // Lines into batches of at most maxChars of JSON each. A line too big on its own is dropped (and reported).
        function pack(lines, maxChars, onTooBig) {
            const out = [];
            let batch = [];
            let size = 0;
            for (const l of lines) {
                const n = JSON.stringify(l).length + 1;
                if (n > maxChars) { onTooBig?.(l); continue; }
                if (size + n > maxChars && batch.length) { out.push(batch); batch = []; size = 0; }
                batch.push(l);
                size += n;
            }
            if (batch.length) out.push(batch);
            return out;
        }

        function describeChange(c) {
            const off = c.deleted || !c.value || c.value === "0" || c.value === "false";
            if (c.path === "handRaise") return off ? "lowered their hand" : "raised a hand";
            if (/mute/i.test(c.path)) return off ? "unmuted" : "muted";
            if (/avatar|persona/i.test(c.path)) return "changed avatar";
            return `changed ${c.path}`;
        }

        // ---------- who's here ----------

        // A state written by a device is live while that device is present. Devices are told apart by session id,
        // because one account can be in the space twice (two headsets, or a PC and a headset); the account id is
        // a fallback for platforms whose user list keeps one entry per account.
        function present(users, sid, uid) {
            const list = Object.values(users || {});
            return list.some((u) => u.id === sid || u.sid === sid) || (!!uid && list.some((u) => u.uid === uid));
        }

        // A session id made safe as one part of a shared-state path.
        const keyPart = (s) => String(s || "unknown").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);

        // ---------- storage budget ----------

        // Watches free space while recording. Levels:
        //   ok, low (under warnBytes: warn at the start), countdown (under countdownBytes: a lasting warning with
        //   the time left), stop (at stopBytes: stop, so the device keeps room to work).
        // Time left comes from how fast free space is actually falling, or from the expected write rate until
        // there are two readings to go on.
        function storageWatch({ warnBytes, countdownBytes, stopBytes }) {
            let last = null;
            let rate = 0; // bytes per second, smoothed
            return {
                update(free, nowMs, expectedRate = 0) {
                    if (free == null) return { level: "unknown", free: null, secondsLeft: null };
                    if (last && nowMs > last.at) {
                        const r = (last.free - free) / ((nowMs - last.at) / 1000);
                        if (r > 0) rate = rate ? rate * 0.7 + r * 0.3 : r;
                    }
                    last = { free, at: nowMs };
                    const use = Math.max(rate, expectedRate);
                    const secondsLeft = use > 0 ? Math.max(0, (free - stopBytes) / use) : null;
                    const level = free <= stopBytes ? "stop" : free < countdownBytes ? "countdown" : free < warnBytes ? "low" : "ok";
                    return { level, free, secondsLeft, rate: use };
                },
            };
        }

        function bytes(n) {
            if (n == null) return "?";
            if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
            return `${Math.max(0, Math.round(n / 1e6))} MB`;
        }

        function duration(seconds) {
            if (seconds == null) return "unknown time";
            const m = Math.floor(seconds / 60);
            if (m < 1) return "under a minute";
            if (m < 60) return `about ${m} min`;
            return `about ${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
        }

        // ---------- the error breaker ----------

        // Counts errors from everything the plugin runs; too many in a short time and it trips once.
        function breaker({ max, windowMs, onTrip, log }) {
            let hits = [];
            let tripped = false;
            function hit(e, where) {
                log?.(`error${where ? ` in ${where}` : ""}:`, e);
                if (tripped) return;
                const now = Date.now();
                hits = hits.filter((t) => now - t < windowMs);
                hits.push(now);
                if (hits.length >= max) {
                    tripped = true;
                    try { onTrip(e); } catch (err) { log?.("shutting down failed:", err); }
                }
            }
            // Wraps a callback: what it throws, or rejects with, is counted instead of reaching the world's code.
            function guard(fn, where) {
                return function guarded(...args) {
                    if (tripped) return undefined;
                    try {
                        const r = fn.apply(this, args);
                        if (r && typeof r.then === "function") return r.catch((e) => hit(e, where));
                        return r;
                    } catch (e) {
                        hit(e, where);
                        return undefined;
                    }
                };
            }
            return { hit, guard, get tripped() { return tripped; }, reset() { hits = []; tripped = false; } };
        }

        // ---------- time ----------

        function clock(ms) {
            const s = Math.floor((ms || 0) / 1000);
            return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0")).join(":");
        }

        // "1:02:03", "02:03" or "123" (seconds) to milliseconds; null if it isn't a time.
        function parseClock(text) {
            const s = String(text || "").trim();
            if (!/^\d+(\.\d+)?(:\d+(\.\d+)?){0,2}$/.test(s)) return null;
            return s.split(":").reduce((acc, n) => acc * 60 + Number(n), 0) * 1000;
        }

        return {
            FORMAT, FORMAT_VERSION, clamp, round,
            quantize, changeFilter, recordingId, header, parseLines, prepare,
            firstAfter, keyframe, slim, pack, describeChange,
            present, keyPart, storageWatch, bytes, duration, breaker, clock, parseClock,
        };
    })();

    // ======== 20-clock.js ========
    // ---- one clock for the room -------------------------------------------------------------------------------------------
    // JavaScript in a world has no shared clock. Every device's Date.now() is close (NTP) but can be off by seconds, which is
    // a visible lip-sync error. So the deck names a clock: the device of the moderator who started it (deck.clk). Everyone
    // else measures their offset to that device with ping one-shots (NTP style: keep the samples with the shortest round
    // trip, take their median) and reads the deck's anchors in that clock. When the clock's device leaves, the next
    // moderator to write re-bases the anchors into their own clock (Deck.rebase) and becomes the clock.
    const SkewClock = (() => {
        function create({ now = () => Date.now(), keep = 8 } = {}) {
            let ref = null;            // the sid whose clock we follow
            let samples = [];          // { rtt, off }
            let off = 0;               // their clock minus ours, ms
            function setRef(sid) {
                if (sid === ref) return;
                ref = sid; samples = []; off = 0;
            }
            // t0: our send time, t1: their reply time (their clock), t3: our receive time
            function sample(sid, t0, t1, t3) {
                if (sid !== ref) return false;
                const rtt = t3 - t0;
                if (!(rtt >= 0) || rtt > 10000) return false;
                samples.push({ rtt, off: t1 - (t0 + t3) / 2 });
                samples.sort((a, b) => a.rtt - b.rtt);
                samples = samples.slice(0, keep);
                // only samples whose round trip is close to the best one: a lag spike on one leg of a ping skews its offset by
                // up to half the spike, and a burst of pings taken inside one spike are all skewed the same way
                const min = samples[0].rtt;
                const good = samples.filter((s) => s.rtt <= min * 1.5 + 40);
                const best = good.slice(0, Math.max(1, Math.ceil(good.length / 2))).map((s) => s.off).sort((a, b) => a - b);
                off = best[Math.floor(best.length / 2)];
                return true;
            }
            return {
                setRef, sample,
                get ref() { return ref; },
                get offset() { return off; },
                get samples() { return samples.length; },
                // the best round trip so far (ms): a big one means every sample came through lag, so keep measuring
                get bestRtt() { return samples.length ? samples[0].rtt : Infinity; },
                // the room's time: the clock device's Date.now(), as best we know it
                now: () => now() + off,
                // their time -> ours
                local: (t) => t - off,
            };
        }
        return { create };
    })();

    // ======== 30-deck.js ========
    // ---- the deck: what plays, where, and when ------------------------------------------------------------------------------
    // One small JSON value in protected space state ("xrtm1.deck") says everything the room needs to show the same thing:
    // the layers (videos, YouTube, web pages, recordings, bot replays), how each is timed, how they nest, who is left out.
    // Nothing here touches the world: these are pure functions (state in, state out), so every device that reads the same
    // deck shows the same thing, and the simulator can prove it.
    //
    // A layer's time comes from an anchor { at, t, rate, paused }: at room time `at` (ms, the deck's clock) it was at `t`
    // seconds, moving at `rate` unless paused. A layer can sit inside another (parent) and be locked to it: then it has no
    // clock of its own, it is at (parent's time - off), and it plays only while the parent plays and it is in range. That is
    // how an actor's live read and a pre-recorded element stay in step, and how a recording that played a video (nesting)
    // plays it again at the same moment.
    const Deck = (() => {
        const MAX_LAYERS = 8, MAX_DEPTH = 3, MAX_BYTES = 15000;
        const KINDS = ["video", "youtube", "page", "fvp", "rec", "bot"];
        const SETTABLE = { mute: "bool", solo: "bool", loop: "bool", gain: "gain", place: "place", title: "text", surface: "text" };

        const empty = (clk = null) => ({ xrtm: 1, rev: 0, n: 0, clk, at: 0, by: "", sel: null, layers: [], ex: {} });
        const copy = (d) => JSON.parse(JSON.stringify(d));
        const byId = (d, id) => (d?.layers || []).find((l) => l.id === id) || null;
        const children = (d, id) => d.layers.filter((l) => l.parent === id);

        function depth(d, id) {
            let n = 0, l = byId(d, id);
            const seen = new Set();
            while (l && l.parent && !seen.has(l.id)) { seen.add(l.id); l = byId(d, l.parent); n++; }
            return n;
        }
        function height(d, id, seen = new Set()) {
            if (seen.has(id)) return 0;
            seen.add(id);
            return children(d, id).reduce((h, c) => Math.max(h, 1 + height(d, c.id, seen)), 0);
        }
        // is `a` the same as `b` or above it?
        function above(d, a, b) {
            const seen = new Set();
            for (let l = byId(d, b); l && !seen.has(l.id); l = byId(d, l.parent)) { if (l.id === a) return true; seen.add(l.id); }
            return false;
        }
        // the layer whose clock this one runs on (itself, or the nearest unlocked ancestor), and the offset between them
        function master(d, id) {
            let l = byId(d, id), off = 0;
            const seen = new Set();
            while (l && l.parent && l.lock && !seen.has(l.id)) { seen.add(l.id); off += l.off || 0; const p = byId(d, l.parent); if (!p) break; l = p; }
            return { m: l, off };
        }

        function bound(l, t) {
            if (l.dur > 0) return l.loop ? ((t % l.dur) + l.dur) % l.dur : U.clamp(t, 0, l.dur);
            return Math.max(0, t);
        }
        function ownRaw(l, now) {
            const a = l.a || { at: now, t: 0, rate: 1, paused: true };
            return a.paused ? a.t : a.t + ((now - a.at) / 1000) * (a.rate || 1);
        }

        // What a layer is doing at room time `now`: { t (shown), raw, playing, state }.
        // state: playing | paused | ended | waiting (locked, its moment hasn't come) | done (locked, its moment has passed)
        function view(d, id, now, guard = 0) {
            const l = byId(d, id);
            if (!l || guard > MAX_DEPTH + 1) return { t: 0, raw: 0, playing: false, state: "paused" };
            if (l.parent && l.lock && byId(d, l.parent)) {
                const p = view(d, l.parent, now, guard + 1);
                const raw = p.t - (l.off || 0);
                if (raw < 0) return { t: 0, raw, playing: false, state: "waiting" };
                if (l.dur > 0 && !l.loop && raw >= l.dur) return { t: l.dur, raw, playing: false, state: "done" };
                return { t: bound(l, raw), raw, playing: p.playing, state: p.playing ? "playing" : "paused" };
            }
            const raw = ownRaw(l, now);
            const ended = l.dur > 0 && !l.loop && raw >= l.dur;
            const playing = !l.a?.paused && !ended;
            return { t: bound(l, raw), raw, playing, state: ended ? "ended" : playing ? "playing" : "paused" };
        }

        // Who is left out of a layer: the whole room's list, the layer's own, and its ancestors' (a recording's exclusions
        // carry into what it plays).
        function excluded(d, id) {
            const out = new Set(Object.keys(d.ex || {}));
            const seen = new Set();
            for (let l = byId(d, id); l && !seen.has(l.id); l = byId(d, l.parent)) { seen.add(l.id); (l.ex || []).forEach((u) => out.add(u)); }
            return out;
        }
        function audible(d, id) {
            const l = byId(d, id);
            if (!l || l.mute) return false;
            const anySolo = d.layers.some((x) => x.solo);
            return !anySolo || l.solo || d.layers.some((x) => x.solo && above(d, x.id, id));
        }

        const anchorAt = (now, t, paused, rate = 1) => ({ at: Math.round(now), t: Math.round(t * 1000) / 1000, rate, paused: !!paused });

        // ---- commands ------------------------------------------------------------------------------------------------------
        // reduce(deck, cmd, now, who) -> { deck, ok, why }. A refused command returns the same deck and a reason.
        function reduce(d0, cmd, now, who = {}) {
            const d = copy(d0 || empty(who.sid));
            const no = (why) => ({ deck: d0, ok: false, why });
            const op = cmd?.op;
            const target = () => byId(d, cmd.id || d.sel);
            let changed = true;

            switch (op) {
                case "load": {
                    const src = String(cmd.src || "").trim();
                    if (!src) return no("nothing to load");
                    const kind = cmd.kind || U.kindOf(src);
                    if (!KINDS.includes(kind)) return no("unknown kind " + kind);
                    if (d.layers.length >= MAX_LAYERS) return no(`${MAX_LAYERS} layers at most: take one out first`);
                    const parent = cmd.parent ? byId(d, cmd.parent) : null;
                    if (cmd.parent && !parent) return no("no layer " + cmd.parent);
                    if (parent && depth(d, parent.id) + 1 > MAX_DEPTH) return no(`layers nest ${MAX_DEPTH} deep at most`);
                    if (parent && kind === "rec" && sameSource(d, parent.id, src)) return no("a recording can't play inside itself");
                    const id = "L" + (++d.n);
                    const start = U.num(cmd.t, 0);
                    const l = {
                        id, kind, src, title: String(cmd.title || "").slice(0, 80), dur: Math.max(0, U.num(cmd.dur, 0)),
                        a: anchorAt(now, start, !cmd.play), parent: parent ? parent.id : null, lock: !!parent && cmd.lock !== false,
                        off: 0, mute: !!cmd.mute, solo: false, gain: U.clamp(U.num(cmd.gain, 1), 0, 2), loop: !!cmd.loop,
                        place: cmd.place === "mini" ? "mini" : "full", surface: cmd.surface || "main", ex: [],
                    };
                    // locked into a parent: by default it starts "now" in the parent's timeline (or at cmd.off)
                    if (l.lock) l.off = cmd.off != null ? U.num(cmd.off) : Math.round((view(d, parent.id, now).t - start) * 1000) / 1000;
                    d.layers.push(l);
                    d.sel = id;
                    break;
                }
                case "unload": {
                    const l = target();
                    if (!l) return no("no layer selected");
                    // its children stay, on their own clocks, where they are now
                    for (const c of children(d, l.id)) {
                        const v = view(d0, c.id, now);
                        c.parent = l.parent; c.lock = false; c.off = 0;
                        c.a = anchorAt(now, v.t, !v.playing);
                    }
                    d.layers = d.layers.filter((x) => x.id !== l.id);
                    if (d.sel === l.id) d.sel = d.layers.length ? d.layers[d.layers.length - 1].id : null;
                    break;
                }
                case "clear": d.layers = []; d.sel = null; break;
                case "play": case "pause": case "toggle": case "stop": case "toStart": case "toEnd": case "seek": case "nudge": case "rate": {
                    const l = target();
                    if (!l) return no("nothing loaded");
                    const { m, off } = master(d, l.id);
                    const vm = view(d0, m.id, now);
                    const vl = view(d0, l.id, now);
                    let t = vm.t, paused = !vm.playing, rate = m.a?.rate || 1;
                    if (op === "play" || (op === "toggle" && !vm.playing)) {
                        paused = false;
                        if (m.dur > 0 && !m.loop && vm.t >= m.dur - 0.05) t = 0;       // play at the end: from the top
                    } else if (op === "pause" || op === "toggle") paused = true;
                    else if (op === "stop") { paused = true; t = 0; }
                    else if (op === "toStart") t = 0;
                    else if (op === "toEnd") { if (!(m.dur > 0)) return no("its length isn't known yet"); t = m.dur; paused = true; }
                    else if (op === "seek") t = U.num(cmd.t, 0) + off;
                    else if (op === "nudge") t = (l === m ? vm.t : vl.raw + off) + U.num(cmd.dt, 0);
                    else if (op === "rate") rate = U.clamp(U.num(cmd.rate, 1), 0.25, 2);
                    m.a = anchorAt(now, bound(m, t), paused, rate);
                    break;
                }
                case "select": {
                    if (cmd.id != null && !byId(d, cmd.id)) return no("no layer " + cmd.id);
                    if (d.sel === (cmd.id ?? null)) changed = false;
                    d.sel = cmd.id ?? null;
                    break;
                }
                case "set": {
                    const l = target();
                    if (!l) return no("no layer selected");
                    const kind = SETTABLE[cmd.key];
                    if (!kind) return no("can't set " + cmd.key);
                    let v = cmd.value;
                    if (kind === "bool") v = v === "flip" ? !l[cmd.key] : !!v;
                    else if (kind === "gain") v = U.clamp(U.num(v, 1), 0, 2);
                    else if (kind === "place") v = v === "flip" ? (l.place === "mini" ? "full" : "mini") : v === "mini" ? "mini" : "full";
                    else v = String(v ?? "").slice(0, 80);
                    if (l[cmd.key] === v) changed = false;
                    l[cmd.key] = v;
                    break;
                }
                case "dur": {
                    // a device learned a layer's length (the first to know tells the room); never shortens a known one
                    const l = target();
                    const dur = U.num(cmd.dur, 0);
                    if (!l || !(dur > 0) || (l.dur > 0 && Math.abs(l.dur - dur) < 0.5)) return no("no change");
                    l.dur = Math.round(dur * 1000) / 1000;
                    break;
                }
                case "lock": {
                    const l = target();
                    if (!l) return no("no layer selected");
                    const on = cmd.on === "flip" ? !l.lock : !!cmd.on;
                    if (on && !l.parent) return no("it isn't inside another layer");
                    if (on === l.lock) { changed = false; break; }
                    const v = view(d0, l.id, now);
                    if (on) {
                        const p = view(d0, l.parent, now);
                        l.off = Math.round((p.t - v.t) * 1000) / 1000;
                        l.lock = true;
                    } else {
                        l.lock = false; l.off = 0;
                        l.a = anchorAt(now, v.t, !v.playing, l.a?.rate || 1);
                    }
                    break;
                }
                case "parent": {
                    const l = target();
                    if (!l) return no("no layer selected");
                    const p = cmd.parent ? byId(d, cmd.parent) : null;
                    if (cmd.parent && !p) return no("no layer " + cmd.parent);
                    if (p && above(d, l.id, p.id)) return no("a layer can't go inside itself");
                    if (p && depth(d, p.id) + 1 + height(d, l.id) > MAX_DEPTH) return no(`layers nest ${MAX_DEPTH} deep at most`);
                    if (p && l.kind === "rec" && sameSource(d, p.id, l.src)) return no("a recording can't play inside itself");
                    const v = view(d0, l.id, now);
                    l.parent = p ? p.id : null;
                    l.lock = !!p && cmd.lock !== false;
                    if (l.lock) l.off = Math.round((view(d0, p.id, now).t - v.t) * 1000) / 1000;
                    else { l.off = 0; l.a = anchorAt(now, v.t, !v.playing, l.a?.rate || 1); }
                    break;
                }
                case "exclude": {
                    const uid = String(cmd.uid || "");
                    if (!uid) return no("who?");
                    const on = cmd.on === "flip" ? null : !!cmd.on;
                    if (cmd.id) {
                        const l = byId(d, cmd.id);
                        if (!l) return no("no layer " + cmd.id);
                        const has = l.ex.includes(uid), want = on == null ? !has : on;
                        if (has === want) { changed = false; break; }
                        l.ex = want ? l.ex.concat(uid) : l.ex.filter((u) => u !== uid);
                    } else {
                        const has = uid in d.ex, want = on == null ? !has : on;
                        if (has === want) { changed = false; break; }
                        if (want) d.ex[uid] = String(cmd.name || uid).slice(0, 40); else delete d.ex[uid];
                    }
                    break;
                }
                default: return no("unknown command " + op);
            }
            if (!changed) return { deck: d0, ok: true, why: "no change" };
            d.rev = (d0?.rev || 0) + 1;
            d.at = Math.round(now);
            d.by = String(who.name || who.sid || "").slice(0, 40);
            if (!d.clk) d.clk = who.sid || null;
            if (JSON.stringify(d).length > MAX_BYTES) return no("the deck is full (too much in it to share)");
            return { deck: d, ok: true };
        }

        // a recording can't nest inside a layer playing the same recording (directly or further up)
        function sameSource(d, parentId, src) {
            const seen = new Set();
            for (let l = byId(d, parentId); l && !seen.has(l.id); l = byId(d, l.parent)) { if (l.src === src) return true; seen.add(l.id); }
            return false;
        }

        // Move the deck onto another device's clock: `off` is (old clock - new clock) in ms.
        function rebase(d0, off, clk) {
            const d = copy(d0);
            for (const l of d.layers) if (l.a) l.a.at = Math.round(l.a.at - off);
            d.at = Math.round(d.at - off);
            d.clk = clk;
            return d;
        }

        // Is this a deck we can use? (anything read from space state is checked before it is trusted)
        function valid(d) {
            if (!d || d.xrtm !== 1 || !Array.isArray(d.layers) || typeof d.rev !== "number") return false;
            const ids = new Set();
            for (const l of d.layers) {
                if (!l || typeof l.id !== "string" || ids.has(l.id) || !KINDS.includes(l.kind)) return false;
                if (!l.a || typeof l.a.at !== "number" || typeof l.a.t !== "number") return false;
                ids.add(l.id);
            }
            for (const l of d.layers) if (l.parent && !ids.has(l.parent)) return false;
            for (const l of d.layers) {
                // walk up: a cycle, or too deep, and the deck is refused
                let n = 0;
                for (let x = l; x.parent; x = byId(d, x.parent)) if (++n > MAX_DEPTH) return false;
            }
            if (!d.ex || typeof d.ex !== "object") d.ex = {};
            return true;
        }

        return { MAX_LAYERS, MAX_DEPTH, KINDS, empty, reduce, view, master, excluded, audible, rebase, valid, byId, children, depth, above };
    })();

    // ======== 40-room.js ========
    // ---- the room: shared state, one-shots, who may drive -----------------------------------------------------------------
    const Room = (() => {
        function create(scene, cfg, log) {
            const keys = cfg.keys;

            // ---- protected space state, through the JSON API (the legacy one as a fallback) ----
            function read(key) {
                const j = scene.spaceStateJson;
                const raw = j?.protected?.[key] ?? j?.public?.[key];
                if (raw !== undefined) return U.parseJson(raw);
                const legacy = scene.spaceState;   // older app builds: one flat bag
                return legacy ? U.parseJson(legacy.protected?.[key] ?? legacy[key]) : null;
            }
            async function write(key, value) {
                const text = JSON.stringify(value);
                try {
                    if (typeof scene.SpaceStateSet === "function") await scene.SpaceStateSet(key, text, { protected: true });
                    else scene.SetProtectedSpaceProps({ [key]: text });
                    return { ok: true };
                } catch (e) {
                    log("state write refused:", key, e?.code || e?.message || e);
                    return { ok: false, code: e?.code || "error" };
                }
            }
            async function remove(key) {
                try { if (typeof scene.SpaceStateDelete === "function") await scene.SpaceStateDelete(key, { protected: true }); return true; }
                catch (e) { log("state delete refused:", key, e?.code || e); return false; }
            }
            // fn(key or null for "anything"): called after any change to the space's state
            function onChange(fn) {
                scene.On("space-state", (e) => {
                    const ch = e?.detail?.changes;
                    if (e?.detail?.full || !Array.isArray(ch)) fn(null);
                    else for (const c of ch) fn(c.path);
                });
                scene.On("space-state-changed", () => fn(null));
            }
            function onError(fn) { scene.On("space-state-error", (e) => fn(e?.detail || {})); }

            // ---- one-shots: small messages to everyone else here, never stored, never echoed back ----
            const handlers = new Map();
            function send(kind, body) {
                const text = JSON.stringify({ x: "xrtm1", k: kind, from: me().sid, ...body });
                if (text.length > 4000) { log("one-shot too big, not sent:", kind, text.length); return false; }
                try { scene.OneShot(text); return true; } catch (e) { log("one-shot failed:", e?.message || e); return false; }
            }
            function on(kind, fn) { (handlers.get(kind) || handlers.set(kind, []).get(kind)).push(fn); }
            scene.On("one-shot", (e) => {
                const d = e?.detail || {};
                const m = U.parseJson(d.data);
                if (!m || m.x !== "xrtm1" || typeof m.k !== "string") return;
                for (const fn of handlers.get(m.k) || []) fn(m, { fromId: d.fromId, fromAdmin: !!d.fromAdmin });
            });

            // ---- who is here, who am I ----
            function me() {
                const u = scene.localUser || {};
                return { uid: String(u.uid ?? ""), sid: String(u.id ?? u.uid ?? ""), name: String(u.name || "someone") };
            }
            function people() {
                return Object.values(scene.users || {}).map((u) => ({ uid: String(u.uid), sid: String(u.id ?? u.uid), name: String(u.name || "someone"), local: !!u.isLocal }));
            }
            const present = (sid) => !!sid && people().some((p) => p.sid === sid || p.uid === sid);

            // ---- who may drive: owners and moderators (space admins), checked again every time it matters ----
            const role = { known: false, may: false, why: "", at: 0, owner: false };
            async function mayDrive(force = false) {
                if (!force && role.known && Date.now() - role.at < cfg.roleRecheckMs) return role.may;
                let owner = false, admin = false;
                try { admin = !!scene.localUser?.isSpaceAdmin; } catch { /* older app */ }
                try { owner = !!(await BS.PersistFileBridge?.info?.(scene))?.canWrite; } catch { /* no bridge */ }
                if (cfg.allowEveryone) admin = true;
                Object.assign(role, { known: true, may: owner || admin, owner, at: Date.now(), why: owner ? "owner" : admin ? "moderator" : "" });
                return role.may;
            }
            function refused() { role.may = false; role.at = Date.now(); role.known = true; }

            return { read, write, remove, onChange, onError, send, on, me, people, present, mayDrive, refused, role, keys };
        }
        return { create };
    })();

    // ---- the deck, shared: commands in, the room's deck out ----------------------------------------------------------------
    // A moderator's press becomes a command, reduced locally (their console answers at once) and written to the space. Everyone
    // (the presser too) takes the deck from the space when it changes: the space is the truth. A press made on top of a write
    // that hasn't come back yet waits for it, so quick presses don't undo each other.
    const DeckSync = (() => {
        function create(room, clock, cfg, log, onDeck) {
            let confirmed = Deck.empty(), shown = confirmed, pending = [];   // pending: { rev, at }
            let notice = (t) => log(t);
            // one write at a time, in the order they were made: two quick presses must reach the store in that order, or the
            // store keeps the older deck (seen in the simulator: the clip's length, then a seek, landing the other way round)
            let queue = Promise.resolve();
            const writeInOrder = (deck) => { const w = queue.then(() => room.write(room.keys.deck, deck)); queue = w.catch(() => {}); return w; };

            function adopt(d, why) {
                if (!Deck.valid(d)) { if (d) log("deck in the space isn't usable, ignored"); return; }
                confirmed = d;
                const now = Date.now();
                pending = pending.filter((p) => p.rev > d.rev && now - p.at < cfg.pendingMs);
                // a newer press of ours is on its way: keep showing it
                if (pending.length && shown.rev > d.rev) return;
                shown = d;
                clock.setRef(d.clk);
                onDeck(shown, why);
            }
            function readNow(why) { adopt(room.read(room.keys.deck) || Deck.empty(), why); }

            async function command(cmd) {
                if (!(await room.mayDrive())) { notice("Moderators and the owner drive XR Time Machine"); return { ok: false, why: "not allowed" }; }
                const me = room.me();
                let base = shown;
                // the deck's clock has left the room: move it onto ours
                if (base.clk && base.clk !== me.sid && !room.present(base.clk)) {
                    base = Deck.rebase(base, clock.ref === base.clk ? clock.offset : 0, me.sid);
                    clock.setRef(me.sid);
                }
                const now = base.clk && base.clk !== me.sid ? clock.now() : Date.now();
                const r = Deck.reduce(base, cmd, now, me);
                if (!r.ok) { notice(r.why); return r; }
                if (r.deck === base && base === shown) return r;   // nothing changed
                shown = r.deck;
                clock.setRef(shown.clk);
                pending.push({ rev: shown.rev, at: Date.now() });
                onDeck(shown, "local");
                const w = await writeInOrder(shown);
                if (!w.ok) {
                    pending = pending.filter((p) => p.rev !== r.deck.rev);
                    if (/not_authorized|not_space_admin|jwt/.test(w.code)) room.refused();
                    notice(w.code === "not_authorized" || w.code === "not_space_admin" ? "Moderators only" : "Couldn't save that: try again");
                    shown = confirmed;
                    onDeck(shown, "refused");
                    return { ok: false, why: w.code };
                }
                return r;
            }

            room.onChange((key) => { if (key == null || key === room.keys.deck) readNow("space"); });
            return {
                command, readNow,
                get deck() { return shown; },
                get confirmed() { return confirmed; },
                set notice(fn) { notice = fn; },
                now: () => (shown.clk && shown.clk !== room.me().sid ? clock.now() : Date.now()),
            };
        }
        return { create };
    })();

    // ---- the clock pings: everyone measures their offset to the deck's clock device ----------------------------------------
    const ClockPing = (() => {
        function create(room, clock, cfg, timers) {
            let seq = 0;
            const out = new Map();
            room.on("ping", (m) => {
                if (m.to !== room.me().sid) return;
                room.send("pong", { to: m.from, id: m.id, t0: m.t0, t1: Date.now() });
            });
            room.on("pong", (m) => {
                if (m.to !== room.me().sid || !out.has(m.id)) return;
                out.delete(m.id);
                clock.sample(m.from, m.t0, m.t1, Date.now());
            });
            function ping() {
                const ref = clock.ref, me = room.me().sid;
                if (!ref || ref === me || !room.present(ref)) return;
                const id = ++seq;
                out.set(id, true);
                if (out.size > 20) out.delete(out.keys().next().value);
                room.send("ping", { to: ref, id, t0: Date.now() });
            }
            // a burst at the start (or when the clock changes), then now and then
            let lastRef = null, burst = 0;
            timers.every(() => {
                if (clock.ref !== lastRef) { lastRef = clock.ref; burst = 6; }
                if (burst > 0) { burst--; ping(); }
            }, 500, "clock burst");
            timers.every(ping, cfg.pingMs, "clock ping");
            // no good sample yet (every round trip so far came through lag): keep measuring, every 2 s, until one is
            // (8 more at most per clock device: one-shots go to everyone in the room, so a slow link mustn't ping forever)
            let retryRef = null, retries = 0;
            timers.every(() => {
                if (clock.ref !== retryRef) { retryRef = clock.ref; retries = 0; }
                if (retries < 8 && (clock.bestRtt > 350 || clock.samples < 4)) { retries++; ping(); }
            }, 2000, "clock retry");
            return { ping };
        }
        return { create };
    })();

    // ======== 50-media.js ========
    // ---- media: videos, YouTube, web pages, kept to the deck's time ---------------------------------------------------------
    // Each surface (a screen: a video player and a browser, found by name) shows at most one layer: the top one (latest
    // loaded) that wants it and is in its time. Each device keeps its own screen to the deck's time: it looks at where the
    // player is now and then, and seeks when it's off by more than a hard limit (after a settling time, and learning how long
    // its own seeks take). A layer that won't load or won't move is tried again, and after `failLimit` tries it's marked
    // unavailable on this device (the console says so) until it's loaded again.
    const Media = (() => {
        // ---- the backends: one way of showing a layer each ----------------------------------------------------------------
        // The BS VideoPlayer: a CDN file (mp4, m3u8). Time and play state are asked for; pausing is a toggle.
        function videoBackend(obj, cfg, log) {
            const vp = obj.GetComponent?.(BS.CT.VideoPlayer);
            if (!vp) return null;
            let url = "";
            const prop = async (pn) => { try { return await vp.GetProperty(pn); } catch { return undefined; } };
            return {
                kind: "video", obj,
                load(src, t) { url = src; vp.loop = false; vp.url = src; if (t > 1) this.seek(t); },
                get url() { return url; },
                async sample() {
                    const [t, playing, dur, prepared] = await Promise.all([prop(BS.PN.time), prop(BS.PN.isPlaying), prop(BS.PN.duration), prop(BS.PN.isPrepared)]);
                    return { t: U.num(t, NaN), playing: !!playing, dur: U.num(dur, 0), ready: prepared !== false && Number.isFinite(Number(t)) };
                },
                seek(t) { try { vp.time = Math.max(0, t); } catch (e) { log("video seek failed", e?.message || e); } },
                async setPlaying(on, s) { if ((s ? s.playing : (await this.sample()).playing) !== on) vp.PlayToggle(); },
                volume(v) { try { vp.volume = v; } catch { /* not ready */ } },
                stop() { try { vp.Stop(); } catch { /* not loaded */ } url = ""; },
            };
        }

        // The world's player page in a BS Browser (index.html?v=<id>): it reports { from: "polysplayer", event: "time",
        // t, d, s } about once a second and takes { seek } / { pause } / { play } / { mute } / { volume } messages.
        function youTubeBackend(obj, cfg, log) {
            const br = obj.GetComponent?.(BS.CT.Browser);
            if (!br) return null;
            let url = "", vid = null, last = null, errors = 0;
            const post = (m) => { try { br.RunActions(JSON.stringify({ actions: [{ actionType: "postmessage", strParam1: JSON.stringify(m) }] })); } catch (e) { log("page message failed", e?.message || e); } };
            obj.On("browser-message", (e) => {
                const m = U.parseJson(e?.detail);
                if (!m || m.from !== "polysplayer") return;
                if (m.event === "time" && (!vid || !m.id || m.id === vid)) last = { t: U.num(m.t), d: U.num(m.d), s: m.s, at: Date.now() };
                if (m.event === "error") errors++;
            });
            return {
                kind: "youtube", obj,
                load(src, t, muted) {
                    vid = U.youTubeId(src);
                    last = null; errors = 0;
                    url = `${cfg.media.playerPage}?v=${vid}&t=${Math.floor(Math.max(0, t))}&m=${muted ? 1 : 0}&w=${cfg.media.pageWidth}&h=${cfg.media.pageHeight}`;
                    br.url = url;
                },
                get url() { return url; },
                get errors() { return errors; },
                async sample() {
                    if (!last || Date.now() - last.at > 4000) return { t: NaN, playing: false, dur: last?.d || 0, ready: false };
                    const playing = last.s === 1;
                    return { t: last.t + (playing ? (Date.now() - last.at) / 1000 : 0), playing, dur: last.d, ready: true, ended: last.s === 0 };
                },
                seek(t) { post({ seek: Math.max(0, t) }); if (last) last = { ...last, t, at: Date.now() }; },
                async setPlaying(on) { post(on ? { play: true } : { pause: true }); if (last) last = { ...last, s: on ? 1 : 2, at: Date.now() }; },
                volume(v) { post({ volume: Math.round(v * 100) }); post({ mute: v <= 0 }); },
                stop() { br.url = cfg.media.blankPage; url = ""; vid = null; last = null; },
            };
        }

        // Any web page (and a Fire-V-Player room): shown, not timed. (Fire-V-Player keeps its own sync between its own
        // viewers; XR Time Machine only puts its page up and takes it down.)
        function pageBackend(obj, cfg) {
            const br = obj.GetComponent?.(BS.CT.Browser);
            if (!br) return null;
            let url = "";
            return {
                kind: "page", obj, untimed: true,
                load(src) { url = src.replace(/^fvp:/, ""); br.url = url; },
                get url() { return url; },
                async sample() { return { t: NaN, playing: false, dur: 0, ready: true }; },
                seek() {}, async setPlaying() {}, volume() {},
                stop() { br.url = cfg.media.blankPage; url = ""; },
            };
        }

        // ---- a surface: one screen, its backends, and the sync loop for whichever layer it shows ---------------------------
        function surface(name, objs, cfg, log, hooks) {
            const vid = objs.video ? videoBackend(objs.video, cfg, log) : null;
            const yt = objs.browser ? youTubeBackend(objs.browser, cfg, log) : null;
            const pg = objs.browser ? pageBackend(objs.browser, cfg) : null;
            const backendFor = (kind) => (kind === "video" ? vid : kind === "youtube" ? yt : kind === "page" || kind === "fvp" ? pg : null);
            const shown = { video: null, browser: null };      // what each object shows: layer id
            let cur = null;                                    // { id, src, kind, be, failures, settleUntil, lead, lastT, stuckSince, unavailable, seeks }
            const status = new Map();                          // layer id -> "ok" | "loading" | "unavailable" | "held"

            // shown and hidden by their holders (unit-scale parents): scaled to almost nothing, never switched off (an object
            // switched off loses its id, and a hidden video player stops being driven)
            async function show(kind, on) {
                const o = objs[kind + "Holder"];
                if (!o || o._xrtmShown === on) return;
                o._xrtmShown = on;
                const s = on ? 1 : 0.0001;
                try { await o.SetLocalScale(new BS.Vector3(s, s, s)); } catch { /* gone */ }
            }

            // the layer this surface should show now (deck order: the last one loaded is on top)
            function pick(deck, now) {
                const want = deck.layers.filter((l) => (l.surface || "main") === name && backendFor(l.kind) && l.place !== "mini");
                for (let i = want.length - 1; i >= 0; i--) {
                    const v = Deck.view(deck, want[i].id, now);
                    if (v.state !== "waiting" && v.state !== "done") return { l: want[i], v, others: want.filter((x) => x !== want[i]) };
                }
                return { l: null, v: null, others: want };
            }

            async function tick(deck, now) {
                const { l, v, others } = pick(deck, now);
                for (const o of others) if (status.get(o.id) !== "unavailable") status.set(o.id, "held");
                if (!l) { await release(); return; }
                const be = backendFor(l.kind);
                const gain = Deck.audible(deck, l.id) ? l.gain ?? 1 : 0;
                if (!cur || cur.id !== l.id || cur.src !== l.src) {
                    if (cur && cur.be !== be) { cur.be.stop(); }
                    cur = { id: l.id, src: l.src, kind: l.kind, be, failures: 0, settleUntil: 0, lead: cfg.media.seekLead, lastT: NaN, stuckSince: 0, unavailable: false, seeks: 0, loadedAt: 0 };
                    await load(v, gain);
                }
                if (cur.unavailable) { status.set(l.id, "unavailable"); return; }
                await show(be === vid ? "video" : "browser", true);
                await show(be === vid ? "browser" : "video", false);
                be.volume(gain);
                if (be.untimed) { status.set(l.id, "ok"); return; }

                const s = await be.sample();
                const t0 = Date.now();
                if (s.dur > 0 && !(l.dur > 0)) hooks.duration(l.id, s.dur);
                if (!s.ready || !Number.isFinite(s.t)) {
                    status.set(l.id, "loading");
                    if (t0 - cur.loadedAt > cfg.media.loadTimeoutMs) await fail(v, gain, "didn't load");
                    return;
                }
                const want = Deck.view(deck, l.id, hooks.now()).t;
                const err = s.t - want;
                // the right play state first (a paused screen holds the deck's frame)
                if (s.playing !== v.playing && !s.ended) await be.setPlaying(v.playing, s);
                if (!v.playing) {
                    if (Math.abs(err) > cfg.media.pausedTolerance && t0 > cur.settleUntil) { be.seek(want); cur.settleUntil = t0 + cfg.media.settleMs; cur.seeks++; }
                    status.set(l.id, "ok"); cur.stuckSince = 0;
                    return;
                }
                // playing: is it moving?
                if (Number.isFinite(cur.lastT) && Math.abs(s.t - cur.lastT) < 0.05 && t0 > cur.settleUntil) {
                    cur.stuckSince ||= t0;
                    if (t0 - cur.stuckSince > cfg.media.stuckMs) { await fail(v, gain, "stopped moving"); return; }
                } else cur.stuckSince = 0;
                cur.lastT = s.t;
                if (t0 < cur.settleUntil) { status.set(l.id, "ok"); return; }
                // learn how far behind a seek lands on this device (half of what's left over each time)
                // (only from an error a landing can explain: a scrub in between is a new target, not a lesson)
                if (cur.justSeeked) { if (Math.abs(err) < 1) cur.lead = U.clamp(cur.lead - err * 0.35, 0, cfg.media.maxLead); cur.justSeeked = false; }
                // two tiers. Hard: well off, seek now. Fine: a little off for several samples running (the average, so one
                // noisy sample doesn't), seek again, a few times a half-minute at most (each seek is a small visible hitch).
                // A seek lands anywhere in a spread (the decoder's keyframes, its own delay), so a second try usually lands closer.
                cur.avg = Number.isFinite(cur.avg) ? cur.avg * 0.5 + err * 0.5 : err;
                cur.n = (cur.n || 0) + 1;
                cur.fine = (cur.fine || []).filter((t) => t0 - t < 30000);
                const hard = Math.abs(err) > cfg.media.hardSeek;
                const fine = !hard && cur.n >= 2 && Math.abs(cur.avg) > cfg.media.fineSeek && cur.fine.length < cfg.media.fineSeeksPer30s;
                if (hard || fine) {
                    be.seek(want + cur.lead);
                    cur.seeks++;
                    if (fine) cur.fine.push(t0);
                    cur.justSeeked = true;
                    cur.avg = NaN; cur.n = 0;
                    cur.settleUntil = t0 + cfg.media.settleMs;
                    hooks.log?.(`${name}: ${l.id} off by ${err.toFixed(2)} s${fine ? " (fine)" : ""}, seek to ${want.toFixed(1)} (+${cur.lead.toFixed(2)})`);
                }
                status.set(l.id, "ok");
                cur.err = err;
            }

            async function load(v, gain) {
                cur.loadedAt = Date.now();
                cur.lastT = NaN; cur.stuckSince = 0;
                cur.settleUntil = Date.now() + cfg.media.settleMs;
                status.set(cur.id, "loading");
                cur.be.load(cur.src, v.t, gain <= 0);
                hooks.media?.({ ev: "load", id: cur.id, src: cur.src, kind: cur.kind, t: v.t });
            }
            async function fail(v, gain, why) {
                cur.failures++;
                log(`${name}: ${cur.id} ${why} (try ${cur.failures} of ${cfg.media.failLimit})`);
                if (cur.failures >= cfg.media.failLimit) {
                    cur.unavailable = true;
                    status.set(cur.id, "unavailable");
                    cur.be.stop();
                    hooks.notice?.(`${cur.id} won't play on this device (${why})`);
                    return;
                }
                cur.be.stop();
                await load(v, gain);
            }
            async function release() {
                if (cur) { cur.be.stop(); hooks.media?.({ ev: "unload", id: cur.id }); cur = null; }
                await show("video", false);
                await show("browser", false);
            }

            return { name, tick, release, status, get current() { return cur; }, has: (kind) => !!backendFor(kind) };
        }

        // ---- all the surfaces -----------------------------------------------------------------------------------------------
        async function create(scene, cfg, log, hooks, find) {
            const surfaces = [];
            for (const s of cfg.screens) {
                const get = async (n) => (n ? await find(n) : null);
                const objs = { video: await get(s.video), browser: await get(s.browser), videoHolder: await get(s.videoHolder), browserHolder: await get(s.browserHolder) };
                if (!objs.video && !objs.browser) { log("screen", s.name, "has nothing to show on (objects not found)"); continue; }
                surfaces.push(surface(s.name, objs, cfg, log, hooks));
            }
            const busy = new Set();
            async function tick(deck, now) {
                await Promise.all(surfaces.map(async (s) => {
                    if (busy.has(s)) return;          // a slow sample never piles up
                    busy.add(s);
                    try { await s.tick(deck, now); } catch (e) { log("screen", s.name, e?.message || e); } finally { busy.delete(s); }
                }));
            }
            function status(id) { for (const s of surfaces) if (s.status.has(id)) return s.status.get(id); return null; }
            return { tick, status, surfaces, releaseAll: () => Promise.all(surfaces.map((s) => s.release())) };
        }
        return { create, videoBackend, youTubeBackend, pageBackend };
    })();

    // ======== 60-rec.js ========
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

    // ======== 70-controls.js ========
    // ---- the controls: the console on the desk, the palette on a moderator's arm --------------------------------------------
    // Both are scene objects built in the editor (XR Time Machine ▸ Hierarchy), found here by name. A key is its collider
    // (on the UI layer) plus a lit ring that grows to show it's on, and maybe a label. Every device shows the same deck; only
    // owners and moderators can press (and the palette only goes on their arm).
    const Controls = (() => {
        const PAGES = ["media", "recs", "people", "world"];
        const PAGE_NAMES = { media: "MEDIA", recs: "RECORDINGS", people: "PEOPLE", world: "WORLD" };

        function qMul(a, b) {
            const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
            return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
        }

        async function create(scene, X) {
            const { cfg, log, find, timers } = X;
            const say = { text: "", until: 0 };
            let page = "media", pageAt = 0, confirm = null;   // confirm: { what, until, run }
            const keyAt = new Map();                          // key name -> last press (the app can deliver one press twice)

            // ---- the parts ----
            async function part(name) { const o = await find(name, W); if (!o) X.missing.push(name); return o; }
            async function text(name) { const o = await part(name); return o ? { o, c: o.GetComponent?.(BS.CT.Text), last: null } : null; }
            function setText(t, s) { if (t?.c && t.last !== s) { t.last = s; try { t.c.text = s; } catch { /* not ready */ } } }
            async function lit(o, on) { if (!o || o._lit === on) return; o._lit = on; const s = on ? 1 : 0.0001; try { await o.SetLocalScale(new BS.Vector3(s, s, s)); } catch { /* gone */ } }

            // every part is looked for at once (the scene arrives over a few seconds; each waits up to partWaitMs)
            const W = cfg.partWaitMs;
            const LABELLED = /^(layer\d?|mute|solo|mini|drop|sync|slot\d)$/;   // the keys with words on them (XrtmHierarchy.cs)
            async function makePanel(prefix, keys, segs, railLen) {
                const p = { prefix, keys: {}, lits: {}, labels: {}, segs: [], fill: null, bead: null, railLen, texts: {} };
                await Promise.all(keys.map(async (k) => {
                    const [o, litO, lab] = await Promise.all([part(prefix + k), find(prefix + k + "_Lit", W), LABELLED.test(k) ? find(prefix + k + "_Label", W) : null]);
                    if (!o) return;
                    p.keys[k] = o;
                    p.lits[k] = litO;
                    if (lab) p.labels[k] = { o: lab, c: lab.GetComponent?.(BS.CT.Text), last: null };
                    o.On("click", X.guard(() => press(p, k), "press " + k));
                }));
                const segObjs = await Promise.all(Array.from({ length: segs }, (_, i) => find(prefix + "Seg_" + String(i).padStart(2, "0"), W)));
                segObjs.forEach((o, i) => {
                    if (!o) return;
                    p.segs.push(o);
                    o.On("click", X.guard(() => press(p, "seg", (i + 0.5) / segs), "scrub"));
                });
                [p.fill, p.bead] = await Promise.all([find(prefix + "Rail_Fill", W), find(prefix + "Rail_Bead", W)]);
                return p;
            }

            const consoleKeys = ["toStart", "back", "toggle", "stop", "fwd", "toEnd", "rec", "mark", "confirm", "cancel", "palette", "page",
                "layer1", "layer2", "layer3", "layer4", "mute", "solo", "mini", "drop", "sync", "prev", "slot1", "slot2", "slot3", "slot4", "slot5", "slot6", "next"];
            const paletteKeys = ["back", "toggle", "fwd", "stop", "rec", "layer", "mini", "hide"];
            const con = await makePanel("XRTM_C_", consoleKeys, cfg.console.segments, cfg.console.railLen);
            const [tTime, tStatus, tPage, tTitle] = await Promise.all(["XRTM_C_Time", "XRTM_C_Status", "XRTM_C_PageName", "XRTM_C_Title"].map(text));
            con.texts = { time: tTime, status: tStatus, page: tPage, title: tTitle };
            const pal = await makePanel("XRTM_P_", paletteKeys, cfg.palette.segments, cfg.palette.railLen);
            pal.texts = { time: await text("XRTM_P_Time") };
            const palette = await find("XRTM_Palette", W);
            const paletteMini = await find("XRTM_P_Mini", W);
            const dioramaMount = await find("XRTM_D_Mount", W);
            const caption = await text("XRTM_D_Caption");

            // where the miniatures go: the diorama's mount (world space), or the palette's little stage while it's on an arm
            const mounts = { dio: null, pal: null };
            const watch = async (o, key) => {
                if (!o?.WatchTransform) return;
                try { await o.WatchTransform([BS.PN.position, BS.PN.rotation], (t) => {
                    if (!t?.position) return;
                    const q = t.rotation || { x: 0, y: 0, z: 0, w: 1 };
                    const yaw = Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x)) * 180 / Math.PI;
                    mounts[key] = { p: [t.position.x, t.position.y, t.position.z], yaw };
                }); } catch (e) { log("watch", key, e?.message || e); }
            };
            Object.defineProperty(mounts, "mini", { get: () => (onArm && mounts.pal ? { ...mounts.pal, k: cfg.palette.miniScale } : mounts.dio ? { ...mounts.dio, k: cfg.diorama.scale } : null) });
            await watch(dioramaMount, "dio");
            await watch(paletteMini, "pal");

            // ---- the palette on the arm ----
            let attached = null, onArm = false;
            async function paletteOn(on) {
                if (!palette || onArm === on) return;
                if (on && !(await X.room.mayDrive())) return;
                try {
                    if (on) {
                        const P = cfg.palette;
                        const roll = [0, 0, Math.sin((P.roll || 0) * Math.PI / 360), Math.cos((P.roll || 0) * Math.PI / 360)];
                        const rot = qMul(qMul(roll, [0.7071068, 0, 0.7071068, 0]), [-0.7071068, 0, 0, 0.7071068]);   // back of the arm, keys up
                        if (!attached) attached = await palette.AddComponent(new BS.AttachedObject({
                            avatarAttachmentPoint: BS.AvatarBoneName?.[P.bone] ?? BS.AvatarBoneName?.LEFTARM_LOWER,
                            attachmentPosition: new BS.Vector3(-P.lift, P.side, P.along),
                            attachmentRotation: new BS.Quaternion(...rot),
                            autoSync: false,
                        }));
                        await attached.Attach(X.room.me().uid);
                        const k = P.scale || 1;
                        await palette.SetLocalScale(new BS.Vector3(k, k, k));
                    } else {
                        await attached?.Detach?.();
                        await palette.SetPosition(new BS.Vector3(0, -1000, 0));
                    }
                    onArm = on;
                    X.store.local("palette", on ? "1" : "0");
                } catch (e) { log("palette", e?.message || e); }
            }

            // ---- presses ----
            function note(s, ms = 4000) { say.text = s; say.until = Date.now() + ms; log("console:", s); X.redraw(); }
            X.deckSync.notice = (s) => note(s);
            async function dip(o) {
                if (!o?.SetLocalPosition || o._dipping) return;
                o._dipping = true;
                try {
                    // a short press-in: the key squashes and springs back
                    await o.SetLocalScale?.(new BS.Vector3(1, 0.6, 1));
                    timers.later(async () => { try { await o.SetLocalScale?.(new BS.Vector3(1, 1, 1)); } catch { /* gone */ } o._dipping = false; }, 120, "key up");
                } catch { o._dipping = false; }
            }
            async function press(p, k, arg) {
                const name = p.prefix + k;
                const t = Date.now();
                if (t - (keyAt.get(name) || 0) < cfg.pressMs) return;       // the same press, delivered twice
                keyAt.set(name, t);
                if (!(await X.room.mayDrive())) { note("Moderators and the owner drive XR Time Machine"); return; }
                if (k !== "seg") dip(p.keys[k]);
                const d = X.deckSync.deck, sel = Deck.byId(d, d.sel);
                const cmd = (c) => X.deckSync.command(c);
                switch (k) {
                    case "toggle": return cmd({ op: "toggle" });
                    case "stop": return cmd({ op: "stop" });
                    case "back": return cmd({ op: "nudge", dt: -cfg.nudge });
                    case "fwd": return cmd({ op: "nudge", dt: cfg.nudge });
                    case "toStart": return cmd({ op: "toStart" });
                    case "toEnd": return cmd({ op: "toEnd" });
                    case "seg": {
                        if (!sel) return note("Nothing loaded");
                        const len = sel.dur > 0 ? sel.dur : 0;
                        if (!len) return note("Its length isn't known yet");
                        return cmd({ op: "seek", t: arg * len });
                    }
                    case "rec":
                        if (X.recorder.current) return ask("Stop recording?", () => X.recorder.stop().then((m) => m && note(`Saved ${U.clock(m.durationMs / 1000)}`)));
                        return ask("Record? Press ✓", () => X.recorder.start().then(() => note("Recording")).catch((e) => note(e.message)));
                    case "mark": { const m = X.recorder.mark(); return note(m ? `${m} at ${U.clock(X.recorder.elapsed())}` : "Marks go in a recording: press REC first"); }
                    case "confirm": if (confirm && Date.now() < confirm.until) { const c = confirm; confirm = null; X.redraw(); return c.run(); } return;
                    case "cancel": confirm = null; return note("Cancelled", 1500);
                    case "palette": return paletteOn(!onArm);
                    case "hide": return paletteOn(false);
                    case "page": page = PAGES[(PAGES.indexOf(page) + 1) % PAGES.length]; pageAt = 0; return X.redraw();
                    case "prev": pageAt = Math.max(0, pageAt - 6); return X.redraw();
                    case "next": pageAt += 6; return X.redraw();
                    case "layer1": case "layer2": case "layer3": case "layer4": {
                        const roots = d.layers;
                        const l = roots[Number(k.slice(5)) - 1 + layerPage * 4];
                        return l ? cmd({ op: "select", id: d.sel === l.id ? null : l.id }) : note("Empty: load something from the MEDIA or RECORDINGS page");
                    }
                    case "layer": {   // the palette's: the next layer
                        if (!d.layers.length) return note("Nothing loaded");
                        const i = d.layers.findIndex((l) => l.id === d.sel);
                        return cmd({ op: "select", id: d.layers[(i + 1) % d.layers.length].id });
                    }
                    case "mute": case "solo": return sel ? cmd({ op: "set", key: k, value: "flip" }) : note("Pick a layer first");
                    case "mini": return sel ? cmd({ op: "set", key: "place", value: "flip" }) : note("Pick a layer first");
                    case "drop": return sel ? ask(`Take ${sel.id} out?`, () => cmd({ op: "unload", id: sel.id })) : note("Pick a layer first");
                    case "sync": {
                        if (!sel) return note("Pick a layer first");
                        if (sel.parent) return cmd({ op: "lock", on: "flip" });
                        // not inside anything yet: lock it into the layer before it, from this moment
                        const i = d.layers.indexOf(d.layers.find((l) => l.id === sel.id));
                        const host = [...d.layers.slice(0, i)].reverse().find((l) => !Deck.above(d, sel.id, l.id));
                        return host ? cmd({ op: "parent", parent: host.id, lock: true }).then((r) => r?.ok && note(`${sel.id} now follows ${host.id}`)) : note("Load it after the layer it should follow");
                    }
                    default:
                        if (k.startsWith("slot")) return slot(Number(k.slice(4)) - 1 + pageAt);
                }
            }
            function ask(q, run) { confirm = { what: q, until: Date.now() + cfg.confirmMs, run }; note(q, cfg.confirmMs); }
            let layerPage = 0;

            // ---- the slots: what the current page lists ----
            let recList = [], recListAt = 0;
            async function items() {
                if (page === "media") return (cfg.media.items || []).map((m) => ({ label: m.title || m.src, run: () => X.deckSync.command({ op: "load", src: m.src, kind: m.kind, title: m.title, dur: m.dur, surface: m.surface, loop: m.loop, play: false }) }));
                if (page === "recs") {
                    if (Date.now() - recListAt > 5000) { recListAt = Date.now(); recList = await X.lib.list(); }
                    return recList.filter((r) => r.status !== "recording").map((r) => ({ label: r.name || r.id, run: () => X.deckSync.command({ op: "load", src: "rec:" + r.id, kind: "rec", title: r.name, dur: (r.durationMs || 0) / 1000 }) }));
                }
                if (page === "people") {
                    const d = X.deckSync.deck;
                    return X.room.people().map((u) => ({
                        label: (u.uid in (d.ex || {}) ? "✕ " : "") + u.name,
                        on: u.uid in (d.ex || {}),
                        run: () => X.deckSync.command({ op: "exclude", uid: u.uid, name: u.name, on: "flip" }).then((r) => r?.ok && note(`${u.name} ${u.uid in (X.deckSync.deck.ex || {}) ? "left out of recordings and playback" : "back in"}`)),
                    }));
                }
                return (cfg.worldKeys || []).map((w) => ({ label: w.label, run: () => callWorld(w) }));
            }
            function callWorld(w) {
                const fn = String(w.call || "").split(".").reduce((o, k) => (o == null ? o : o[k]), typeof window !== "undefined" ? window : globalThis);
                if (typeof fn !== "function") return note(`${w.label}: not in this world`);
                try { fn(...(w.args || [])); } catch (e) { note(`${w.label}: ${e?.message || e}`); }
            }
            async function slot(i) { const list = await items(); const it = list[i]; if (!it) return; const r = await it.run(); if (r && r.ok === false && r.why) note(r.why); }

            // ---- drawing (everyone: the console shows the room's deck) ----
            let drawing = false, again = false;
            async function draw() {
                if (drawing) { again = true; return; }
                drawing = true;
                try {
                    do { again = false; await drawOnce(); } while (again);
                } finally { drawing = false; }
            }
            async function drawOnce() {
                const d = X.deckSync.deck, now = X.deckSync.now();
                const sel = Deck.byId(d, d.sel);
                const v = sel ? Deck.view(d, sel.id, now) : null;
                const frac = sel && sel.dur > 0 ? U.clamp(v.t / sel.dur, 0, 1) : 0;
                for (const p of [con, pal]) {
                    await lit(p.lits.toggle, !!v?.playing);
                    await lit(p.lits.rec, !!X.recorder.current);
                    await lit(p.lits.mini, sel?.place === "mini");
                    if (p.fill?.SetLocalScale) { const x = Math.max(0.0001, frac * p.railLen); if (p._fill !== x) { p._fill = x; await p.fill.SetLocalScale(new BS.Vector3(x, 1, 1)); } }
                    if (p.bead?.SetLocalPosition) { const x = frac * p.railLen; if (p._bead !== x) { p._bead = x; await p.bead.SetLocalPosition(new BS.Vector3(x, 0.002, 0)); } }
                    setText(p.texts.time, sel ? `${U.clock(v.t)}${sel.dur > 0 ? " / " + U.clock(sel.dur) : ""}` : "--:--");
                }
                await lit(con.lits.mute, !!sel?.mute);
                await lit(con.lits.solo, !!sel?.solo);
                await lit(con.lits.sync, !!(sel?.parent && sel.lock));
                await lit(con.lits.confirm, !!confirm && Date.now() < confirm.until);
                await lit(con.lits.palette, onArm);
                for (let i = 0; i < 4; i++) {
                    const l = d.layers[i + layerPage * 4];
                    const key = "layer" + (i + 1);
                    await lit(con.lits[key], !!l && l.id === d.sel);
                    setText(con.labels[key], l ? `${l.id} ${SHORT[l.kind] || ""}`.trim() : `L${i + 1}`);
                }
                setText(pal.labels.layer, sel ? sel.id : "L–");
                const list = await items();
                for (let i = 0; i < 6; i++) {
                    const it = list[pageAt + i];
                    setText(con.labels["slot" + (i + 1)], it ? clip(it.label, 14) : "—");
                    await lit(con.lits["slot" + (i + 1)], !!it?.on);
                }
                setText(con.texts.page, PAGE_NAMES[page] + (list.length > 6 ? ` ${Math.floor(pageAt / 6) + 1}/${Math.ceil(list.length / 6)}` : ""));
                const status = Date.now() < say.until ? say.text : summary(d, sel, v);
                setText(con.texts.status, status);
                setText(caption, sel && sel.place === "mini" ? `${sel.title || sel.id}  ${v ? U.clock(v.t) : ""}` : "");
            }
            const SHORT = { video: "VID", youtube: "YT", page: "WEB", fvp: "FVP", rec: "REC", bot: "BOT" };
            const clip = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + "…" : String(s));
            function summary(d, sel, v) {
                if (!d.layers.length) return X.recorder.current ? `REC ${U.clock(X.recorder.elapsed())}` : "";
                const st = sel ? X.media.status(sel.id) : null;
                const parts = [];
                if (sel) parts.push(`${sel.id} ${clip(sel.title || sel.src, 24)}`, st === "unavailable" ? "UNAVAILABLE HERE" : st === "loading" ? "loading" : v.state);
                if (sel?.parent) parts.push(`${sel.lock ? "follows" : "in"} ${sel.parent}`);
                parts.push(`${d.layers.length} layer${d.layers.length > 1 ? "s" : ""}`);
                if (Object.keys(d.ex || {}).length) parts.push(`${Object.keys(d.ex).length} left out`);
                if (X.recorder.current) parts.push(`REC ${U.clock(X.recorder.elapsed())}`);
                return parts.join(" · ").toUpperCase();
            }

            // the palette comes back for a moderator who had it on
            if (cfg.palette.enabled && X.store.local("palette") === "1") timers.later(() => paletteOn(true), 1500, "palette back");

            return { draw, press: (where, k, arg) => press(where === "palette" ? pal : con, k, arg), paletteOn, mounts, note, get page() { return page; }, panels: { con, pal } };
        }
        return { create };
    })();

    // ======== 90-main.js ========
// ---- start: when the world's scene is up ------------------------------------------------------------------------------
    const hooks = window.XRTM_HOOKS || {};
    const API = window.XRTM = { version: XRTM_VERSION, cfg, ready: false, missing: [] };

    function makeTimers(guard) {
        const offs = new Set();
        return {
            every(fn, ms, where) { const id = setInterval(guard(fn, where), ms); const off = () => { clearInterval(id); offs.delete(off); }; offs.add(off); return off; },
            later(fn, ms, where) { const id = setTimeout(guard(fn, where), ms); return () => clearTimeout(id); },
            stopAll() { for (const off of [...offs]) off(); },
        };
    }

    async function start() {
        const scene = BS.Scene.GetInstance();
        await scene.WaitForUnityLoaded?.();
        if (!cfg.enabled) { log("off in this world (XRTM_CONFIG.enabled = false)"); return; }
        let timers;
        const brk = U.breaker({ max: 40, windowMs: 10000, log, onTrip: (where) => { log("too many errors (last in", where + "): XR Time Machine stops here"); timers?.stopAll(); } });
        const guard = brk.guard;
        timers = makeTimers(guard);

        // the scene arrives over a few seconds: wait for the console (or give up and carry on without it), then the rest
        const found = new Map();
        async function find(name, waitMs = 2000) {
            if (found.has(name)) return found.get(name);
            const until = Date.now() + waitMs;
            for (;;) {
                let o = null;
                try { o = await scene.Find(name); } catch { /* not yet */ }
                if (o) { found.set(name, o); return o; }
                if (Date.now() >= until) return null;
                await new Promise((r) => setTimeout(r, 250));
            }
        }
        await find("XRTM_Console", cfg.sceneWaitMs);

        const room = Room.create(scene, cfg, log);
        const clock = SkewClock.create();
        const X = { cfg, log, find, timers, guard, room, missing: API.missing, redraw: () => {} };
        X.store = { local(k, v) { try { if (v === undefined) return localStorage.getItem("xrtm1." + k); localStorage.setItem("xrtm1." + k, v); } catch { return null; } } };

        let ctl = null, recorder = null;
        const durAsked = new Set();
        const deckSync = DeckSync.create(room, clock, cfg, log, guard((d, why) => {
            recorder?.onDeck(d);
            ctl?.draw();
            try { hooks.onDeck?.(d, why); } catch (e) { log("hook onDeck:", e?.message || e); }
            botBridge(d);
        }, "deck"));
        X.deckSync = deckSync;
        ClockPing.create(room, clock, cfg, timers);

        const lib = Library.create(log);
        X.lib = lib;
        const mediaHooks = {
            now: () => deckSync.now(),
            log,
            notice: (s) => ctl?.note(s),
            media: (m) => { recorder?.onMedia({ ...m, room: Math.round(deckSync.now()) }); try { hooks.onMedia?.(m); } catch { /* the world's */ } },
            // a device learned a layer's length: a moderator's device tells the room (once per layer)
            duration: (id, dur) => {
                if (String(id).includes("/") || durAsked.has(id + "@" + Math.round(dur))) return;
                durAsked.add(id + "@" + Math.round(dur));
                room.mayDrive().then((may) => may && deckSync.command({ op: "dur", id, dur }));
            },
        };
        recorder = Recorder.create(scene, room, lib, () => deckSync.deck, () => deckSync.now(), cfg, log, timers, () => ctl?.draw());
        X.recorder = recorder;
        const recLayers = RecLayers.create(scene, room, lib, cfg, log, timers, mediaHooks);
        const media = await Media.create(scene, cfg, log, mediaHooks, find);
        X.media = media;
        ctl = await Controls.create(scene, X);
        X.redraw = () => ctl.draw();

        // the bot bridge: a "bot" layer is a replay on the recorder PC (npm run replay); the deck's clock device tells it
        let botSaid = "";
        function botBridge(d) {
            if (d.clk !== room.me().sid) return;
            const now = deckSync.now();
            const bots = d.layers.filter((l) => l.kind === "bot").map((l) => {
                const v = Deck.view(d, l.id, now);
                return { id: l.id, rec: l.src.replace(/^bot:/, ""), t: Math.round(v.t * 1000) / 1000, playing: v.playing, at: Math.round(now), mute: !Deck.audible(d, l.id), exclude: [...Deck.excluded(d, l.id)] };
            });
            const said = JSON.stringify(bots.map((b) => ({ ...b, at: 0, t: b.playing ? 0 : b.t })));
            if (said === botSaid) return;
            botSaid = said;
            room.write(cfg.keys.replay, { v: 2, from: "xrtm1", layers: bots, seq: d.rev });
        }

        deckSync.readNow("start");
        timers.every(async () => {
            const d = deckSync.deck, now = deckSync.now();
            await recLayers.conduct(d, now);
            await recLayers.show(d, now, ctl.mounts);
        }, cfg.tickMs, "layers");
        timers.every(async () => {
            const d = deckSync.deck, now = deckSync.now();
            const eff = { ...d, layers: d.layers.concat(recLayers.virtualLayers(d, now)) };
            await media.tick(eff, now);
        }, cfg.syncMs, "screens");
        timers.every(() => ctl.draw(), cfg.drawMs, "console");

        Object.defineProperty(API, "deck", { get: () => deckSync.deck, enumerable: true });
        Object.assign(API, {
            ready: true,
            command: (c) => deckSync.command(c),
            press: (k, arg, where) => ctl.press(where || "console", k, arg),
            palette: (on) => ctl.paletteOn(on),
            // the world's own XR Time Machine key (Sphererebro's desk) puts the palette on the arm, or takes it off
            toggle: () => ctl.press("console", "palette"),
            state: "on",
            status: () => ({ deck: deckSync.deck, now: deckSync.now(), clock: { ref: clock.ref, offset: clock.offset, samples: clock.samples }, screens: media.surfaces.map((s) => ({ name: s.name, current: s.current && { id: s.current.id, err: s.current.err, seeks: s.current.seeks, failures: s.current.failures, lead: s.current.lead, unavailable: s.current.unavailable } })), recording: recorder.current && { id: recorder.current.id, s: recorder.elapsed() }, missing: X.missing.slice(), tripped: brk.tripped }),
            recorder, lib, room, clock, internals: { recLayers, media, ctl },
        });
        log(`v${XRTM_VERSION} up${X.missing.length ? ` (missing: ${X.missing.slice(0, 6).join(", ")}${X.missing.length > 6 ? "…" : ""})` : ""}`);
        try { hooks.onReady?.(API); } catch (e) { log("hook onReady:", e?.message || e); }
    }

    window.addEventListener?.("bs-loaded", () => { start().catch((e) => log("didn't start:", e?.message || e)); });
})();
