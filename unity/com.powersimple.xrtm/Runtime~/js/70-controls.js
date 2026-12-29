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
