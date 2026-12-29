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
