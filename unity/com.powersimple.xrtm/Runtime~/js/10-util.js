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
