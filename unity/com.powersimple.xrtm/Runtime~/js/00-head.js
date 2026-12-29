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
