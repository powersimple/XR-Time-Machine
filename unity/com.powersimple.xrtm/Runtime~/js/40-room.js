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
