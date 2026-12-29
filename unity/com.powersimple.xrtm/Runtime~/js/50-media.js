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
