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
