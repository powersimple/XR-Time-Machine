# XR Time Machine 1.0: the unified plugin (plan, 2026-12-17)

Built and tested in **Sphererebro** first. Written by Claude for Ben's overnight run. Each phase says what "done" means.
The morning handoff (Desktop) says what actually got done.

## Ground truth this plan rests on
- **A world carries no C# at runtime.** The app loads custom MonoBehaviours as missing scripts. So a "Unity plugin" means
  **editor tooling** (menus, installer, hierarchy builder, content manager, health check) **plus scene objects with BS
  components** (stable BSObjectIds, colliders on the UI layer) **plus one JavaScript runtime** written into
  `Assets/WebRoot/script.js`. Windows and Quest builds share all of it. Builds differ only in what the app supports
  (`BS.Recording` and `IsVR()` differ; nothing here relies on either).
- **Clicks:** only colliders on UI (5) or Menu (22) register. The app sometimes delivers a press **twice**. A UIPanel attached
  to a player took no presses on Quest, and a UIPanel toggled with SetActive never redraws. So **every control is a 3D key
  with its own collider.** No UIPanel for controls.
- **Objects:** a BSObjectId registers in Awake, so anything the script toggles must load **active**. Hide things with
  scale or position, never SetActive. The scene arrives gradually: wait for it to settle.
- **State:** JSON space state (`SpaceStateSet` and the `space-state` event) with `{protected:true}`. Limits: 16 KB per value,
  2048 keys. Space state lasts 24 h. One-shots: 4 KB or less, never echoed to the sender, not stored.
- **Time:** no JS room clock. `Date.now()` is NTP-close on most devices; we measure each device's skew against the
  conductor with one-shot pings.
- **Audio from a world script:** only `PlayOneShotFromUrl` (no seek or pause) and the VideoPlayer or Browser sound.
  **Isolated voices are replayed by the bots** (`Altspace/replay.mjs`), so voice exclusion lives in the bot recorder
  and replay.
- **Roles:** `localUser.isSpaceAdmin` (moderator or owner) and `PersistFileBridge.info().canWrite` (owner). They are
  re-checked live, never cached, and a protected-write refusal (`space-state-error`) demotes the device.

## Shape of the package (one source, every project)
```
B:\VRWorlds\XRTimeMachine\unity\com.powersimple.xrtm\    ← the single source (in the XRTM repo)
  package.json                     UPM package "com.powersimple.xrtm" 1.0.0
  Editor/                          C#, editor only (asmdef → BS.SDK)
    XrtmMenu.cs                    top menu "XR Time Machine/…"
    XrtmInstaller.cs               install / update / repair / uninstall, script.js block writer
    XrtmHierarchy.cs               builds the XRTM root in the open scene (idempotent)
    XrtmKeys.cs                    procedural pill/round keys, bezels, rails, legends
    XrtmContent.cs                 Assets/XRTM/Content/<Show>/… create, validate, archive
    XrtmDoctor.cs                  health check: ids, layers, colliders, active-at-load, script block
    XrtmArchive.cs                 "archive an event": group under === EVENTS ===/<Event>, switch off
    XrtmShots.cs                   review renders of the controls (for looks iteration)
    XrtmAutomation.cs              static entry points for unattended runs
  Runtime~/js/*.js                 the world runtime (Unity ignores ~ folders)
  Runtime~/build.mjs               bundles → Runtime~/dist/xrtm.js (no deps)
  Tests~/                          Node simulator + suites (no deps)
  Documentation~/                  user guide
```
- **Installed copy:** `Packages/com.powersimple.xrtm` (embedded, so the project's git carries it and other machines need
  nothing). **XR Time Machine > Update from Source** re-copies it from the source path.
- **Uniform content place in every project:** `Assets/XRTM/` → `xrtm.project.json` (this world's config),
  `Content/<Show>/show.json` + `media.json` + assets, `Recordings/` (imported `.xrtm`). Hierarchy root: one GameObject
  `XRTM` with `Console`, `Palette`, `Sleeve`, `Diorama`, `Screens`.
- **Uninstall** removes the script block (byte-for-byte restore), the `XRTM` root and the package. Content is **moved** to
  `XRTM~/uninstalled-<stamp>/`, never deleted (Ben's rule), and a checkbox asks whether to take content too.

## Top menu
`XR Time Machine/`
- Install or Repair in This Project · Update from Source · Uninstall…
- Hierarchy ▸ Build All · Add Console · Add Hand Palette · Add Sleeve Keys · Add Diorama · Add Media Screen · Rebuild Keys
- Content ▸ New Show… · New Media List… · Validate Content · Open Content Folder · Archive Event…
- Script ▸ Write Script Block · Turn Off in World · Turn On in World · Show Status
- Test ▸ Run Simulator Suite · Doctor (health check) · Review Shots of Controls
- Open Guide · About

## Runtime architecture (`xrtm.js`, v1.0)
1. **clock**: `now()` = `Date.now()` + skew to the conductor (NTP-style one-shot ping, median of 5, re-pinged every
   60 s). Every shared time is an *anchor* `{at: sharedMs, t: mediaSec, rate, paused}`; position = t + (now − at)·rate.
   Nothing per-frame goes over the network.
2. **store**: one protected JSON key per concern, schema-versioned (`v:1`, plus a `world` fingerprint so stale saves from an
   old build are ignored):
   - `xrtm1.deck`: `{v, rev, by, layers: {id: Layer}}`. The **layer stack**: live media, recordings, cue sequences, nested.
   - `xrtm1.exclude`: `{v, rev, uids: {uid: {name, body:true, voice:true}}}`. Who is left out of recordings.
   - `xrtm.recs.<sid>` (unchanged, so the recorder bot keeps following it), now also carrying `exclude`.
   - `xrtm.replay` / `xrtm.player`: unchanged bot remote.
3. **commands → reducer**: every button issues a *command* (`play`, `pause`, `seek`, `load`, `layerAdd`, `layerMute`, …).
   A pure reducer turns the current deck plus the command into the next deck (rev+1). The write goes out; **only the
   echo** is applied (so a late joiner runs the same path). Refusal → the key flashes "no" and the device re-checks its role.
4. **reconciler**: one serialized queue per screen or layer. Desired state (from the store) versus applied state;
   intermediate states coalesce, latest wins; nothing interleaves. This removes the `apply()` races.
5. **media backends** behind one interface (`load/play/pause/seek/time/state/on`):
   - `video`: BS.VideoPlayer (CDN mp4/HLS);
   - `youtube`: `index.html?v=` in a BS Browser, with postMessage control and time reports;
   - `page`: any web page in a BS Browser;
   - `fvp`: an adapter onto Fire-V-Player's Core (optional, off by default; GPL-3 code is never copied in).
   A drift loop on every client: read the time every 2 s; hard-seek past 0.75 s drift, with a settle window after
   loads and seeks; give up after 3 failures and show "unavailable". Every media change is **logged** (backend, url, t,
   paused, by, sharedMs).
6. **layers and nesting**: a Layer is `{id, kind: media|recording|cues, src, anchor, mute, solo, gain, place: full|mini,
   parent?, offset?}`. A child with `parent` takes its time from the parent (t_child = t_parent − offset), so an
   actor reading live over a pre-recorded element stays locked to it. A recording that itself contains `layer` events
   re-creates its sub-layers on playback (nesting, depth 3 or less, with a cycle guard).
7. **recorder (world side)**: `.xrtm` **v1** = v0 plus `media` lines, `deck` lines (layer changes), `exclude` lines and a
   `nest` reference when recorded during a playback. Excluded uids are filtered from every line it writes; the bot gets
   the same list through its key.
8. **player**: ghosts (head, visor, hands) per recorded person at **full size** or **in miniature** (the diorama: a
   1:25 copy on the plinth or the palette), driven by the anchor. Moved objects are re-enacted; media are re-enacted
   from the `media` lines.
9. **UI on scene keys** (built by the editor, found by name; a runtime fallback builds plain keys if they're missing):
   - **Console** (desk): transport (|◀ ◀◀ ▶/❚❚ ■ ▶▶ ▶|), a scrub rail of 48 touch segments with a gold bead, layer keys
     (mute/solo per layer), a REC key with confirm, an EXCLUDE page, and a media row.
   - **Hand palette** (moderator's left hand, `LEFTARM_LOWER`, local-only): a mini console plus a 1:40 diorama of the
     current playback, a scrub rail and a jog.
   - **Sleeve** (from 0.7): kept as the compact wrist control.
   - Keys: low pills or rounds, matt black, thin gold chamfer, gold legend **on** the key; a 3 mm press travel, warm
     glow when lit, 1 frame of feedback before network round trips. Per-key duplicate filter (350 ms), never global.
10. **roles**: re-evaluated on join, on state errors and every 30 s. Owner or moderator gets the console keys, the
    palette and the sleeve. Others see playback and the recording notice only.

## Bot side (XRTM repo, `Altspace/`, `core/`)
- `core/recorder.mjs` and `follow.mjs`: honour `exclude` (drop the poses, voice and user state of excluded uids from the
  moment they're excluded). Never record replay bots (`… (replay)`). Write the exclusion as events.
- `replay.mjs`: `--exclude uid,…`, and exclusions from the recording's own events.
- Golden harness: new scenarios for exclusion (body and voice both gone, the others untouched).

## Simulator harness ("simulate it in every aspect")
`Tests~/sim/`: a deterministic virtual-time world.
- N clients, each a `vm` context running the **built** `xrtm.js`.
- A fake server: JSON plus legacy state, protected locks, roles, one-shots with latency, jitter and drop, user state,
  presence.
- A per-client clock skew (±3 s).
- Fake VideoPlayer and Browser: prepare delay, stall, failure, drift, duplicate clicks.
- A scene object registry loaded from the editor's exported `xrtm.hierarchy.json`, so names match the real scene.
- Suites: clock, reducer, reconciler, media per backend, layers and nesting, exclusion, recorder lines, player
  (full and mini), roles, keys (double delivery, rapid presses), late join, reload, conductor leaves, two moderators
  racing, stale saved state, and seeded chaos runs. Each asserts **convergence** (all clients agree on the deck, media
  within 0.75 s, ghosts within 2 cm).
- Unity side: **Doctor** checks the built hierarchy; review renders of the keys for looks.

## Sphererebro
- **Archive ImmersiveX 2026:** the builder parents `IX_Logo`, `Talk` and the presenter browser under
  `=== EVENTS ===/ImmersiveX 2026` and leaves the group **off**. The config is `show: null` and `SB.logo: null`, and the
  world keys are removed. Nothing is deleted. One switch brings it back.
- Replace the v0.5 block with XRTM 1.0 through the package installer. The `sb_*` world keys are untouched.
- The console goes on the desk mount, the palette on the moderator's hand, and the diorama plinth beside the dais.

## Phases (in order; a phase is done when its tests pass)
1. Package skeleton + menu + installer, installed in Sphererebro, compiles (checked via automation and Editor.log).
2. Runtime core: clock, store, reducer, reconciler, roles, keys; simulator + suites green.
3. Media backends + drift + media log; suites green (youtube via index.html, video, page, fvp stub).
4. Layers, nesting, exclusion, recorder v1, player full + mini; suites green.
5. Editor hierarchy: keys, console, palette, diorama, screens; Doctor green; review renders; looks iteration.
6. Sphererebro: archive ImmersiveX 2026, install 1.0, Build World, Doctor, simulator against the exported hierarchy.
7. Bot exclusion + golden scenarios.
8. Chaos runs, fix, repeat. Docs, CHANGELOGs, morning handoff, STATUS.

Out of tonight's reach (needs Ben): uploads, a headset, live bot joins, Fire-V-Player hosting (hPanel), commits.


## Where it stands (2026-12-17, end of the evening run)

Phases 1–6 done; 7 (bot exclusion) partly done. Changes from the plan:

- **Exclusion lives in the deck**, not a separate `xrtm1.exclude` key: `deck.ex` (room-wide, `{uid: name}`) and each
  layer's `ex` (inherited by nested layers). There's one store write per change, and it can't disagree with the deck.
- **The project config shape** is `console / palette / diorama / screen` with `anchor, position, rotation, scale, width`,
  plus `media.items` and `worldKeys: [{label, call}]` (`call` is a dotted path from `window`, e.g. `SB.actions.Show`).
- Robustness found by the simulator and fixed:
  - each device's deck writes go out in order;
  - clock samples are filtered by round trip, with bounded retries;
  - media correction has two tiers (hard 0.4 s, fine 0.2 s averaged), and seek-lead learning ignores scrubs;
  - settle is 2 s.
- Results: 13 reducer tests and 21 scenarios on the real Sphererebro export and on the stand-in, plus chaos over 12 seeds
  (worst settled error 0.34 s).
- User guide: `unity/com.powersimple.xrtm/Documentation~/guide.md`.
