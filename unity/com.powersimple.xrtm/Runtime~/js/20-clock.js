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
