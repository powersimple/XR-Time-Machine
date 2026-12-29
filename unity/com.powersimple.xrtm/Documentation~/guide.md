# XR Time Machine 1.0: guide

Record, replay, layer and present in AltspaceVR worlds. One package, one menu (**XR Time Machine** on Unity's top bar), one
runtime in the world script. Source of truth: `B:\VRWorlds\XRTimeMachine\unity\com.powersimple.xrtm` (the XR-Time-Machine
repo). Each world has a copy in `Packages/com.powersimple.xrtm`, refreshed by `unity/tools/sync-compile.sh <project>`.

## What it is, in a published world

No custom C# runs in a published AltspaceVR world. So the package is:

1. **Editor tooling** (`Editor/`, C#): the menu, installer, hierarchy builder, content, archive, Doctor, review shots.
2. **Scene objects** it builds, made of Creator SDK components (BSObjectId, BSText, BSBrowser, BSVideoPlayer) and
   meshes: the console, the hand palette, the diorama and the media screens. All of them are named `XRTM_*`.
3. **One JavaScript runtime** (`Runtime~/js/*.js`, built to `Runtime~/dist/xrtm.js`), written into
   `Assets/WebRoot/script.js` between markers, in three blocks:
   - **config**: generated from `Assets/XRTM/xrtm.project.json`. Edit the json, not the block.
   - **hooks**: yours. Install keeps this block.
   - **recorder v1.0.0**: the runtime. Edit the package, not the block.

## The menu

| Item | What it does |
|---|---|
| Install or Repair in This Project | Folders, project config, script blocks and hierarchy. Safe to run any number of times. |
| Update from Source | Copies the package from the source folder and rewrites the script block. |
| Uninstall… | Takes the script blocks out (backed up first), removes the XRTM objects and, optionally, the content and the package. |
| Hierarchy / Build All, Add Console, Add Hand Palette, Add Diorama, Add Media Screen | Builds the parts where `xrtm.project.json` places them. |
| Hierarchy / Remove XRTM Objects | Moves them to an attic, switched off. |
| Content / New Show…, Validate, Open Folder | Bespoke content lives in `Assets/XRTM/Content/<show>/`, the same layout in every project. |
| Content / Archive Event… | Groups the selected objects under `=== EVENTS ===/<Event>`, switched off, and records it in `Assets/XRTM/archive.json`. |
| Script / Write Script Block, Turn On or Off in World, Show Status | |
| Test / Doctor | Checks unique names, ids active at load, colliders on layer 5 or 22, required parts, the script block and archived events. Writes `Logs/xrtm.doctor.txt`. |
| Test / Export Hierarchy for the Simulator | Writes `Logs/xrtm.hierarchy.json`. |
| Test / Review Shots | Renders the controls to `Logs/xrtm-shots/`. |

Automation (from a world's `tools/unity_run.ps1 "exec ..."`): `XRTM.Editor.XrtmAutomation.Install`, `UpdateFromSource`,
`BuildAll`, `Doctor`, `Export`, `Shots`, `WriteScript`, `SaveScene`, `SelfTest` (all of them in order), and
`AfterWorldBuild`. A world builder that rebuilds its scene from scratch calls `AfterWorldBuild` (Sphererebro's builder
does, by reflection), which builds the parts again and re-applies the archives.

## The project config: `Assets/XRTM/xrtm.project.json`

```json
{
  "console": { "anchor": "Desk_XRTM_Mount", "position": [0,0,0], "rotation": [-60,0,0], "scale": 0.85 },
  "palette": { "enabled": true, "bone": "LEFTARM_LOWER" },
  "diorama": { "anchor": "Dais_Floor_Rotating", "position": [0.85,0,-0.45], "scale": 0.06 },
  "screen":  { "anchor": "", "position": [0,6.4,-97.8], "rotation": [0,180,0], "width": 8 },
  "media":   { "items": [ { "title": "…", "src": "https://…mp4", "dur": 120, "loop": true } ] },
  "worldKeys": [ { "label": "IPN LOGO", "call": "SB.actions.Show" } ]
}
```

`anchor` is a scene object's name. The part is parented to it, and `position` and `rotation` are local to it. The rest
of the file goes into the world as `window.XRTM_CONFIG`, over the runtime's defaults (`Runtime~/js/00-head.js`).

## The controls

**Console** (on the desk; anyone can see it, only the owner and moderators can drive it):

- Transport: to start, back 10 s, play/pause, stop, forward 10 s, to end.
- REC (red; asks you to confirm), MARK, ✓ confirm, ✕ cancel, PALETTE (puts the palette on your arm or takes it off),
  PAGE.
- The rail: 48 segments. Press one to jump there. The bead and the fill show where the selected layer is.
- Layer row: L1–L4 (select), MUTE, SOLO, MINI (to the diorama or back), OUT (takes the layer out; asks first), LOCK (locks
  the selected layer into the one before it, or unlocks it).
- Slots: ◀, six slots, ▶. Pages: **MEDIA** (the project's clips), **RECORDINGS** (this device's library), **PEOPLE**
  (leave someone out of recordings and playback), **WORLD** (the world's own keys).

**Hand palette** (on a moderator's or the owner's left forearm, only on their own device): back, play/pause, forward, stop,
REC, L1 (the next layer), MINI, hide, a 24-segment rail, and the miniature stage on top.

**Diorama:** a pedestal on the dais. Any layer set to MINI plays there, scaled down around the recording's own first
head position.

A press that arrives twice within 350 ms counts once. Keys squash when pressed, and their ring lights when on.

## How it stays in sync

- **One deck** in protected space state (`xrtm1.deck`). It is a pure reducer: each layer has an anchor
  `{at, t, rate, paused}`, a parent, a lock and an offset. Everyone computes "where is it now" from the anchors; nothing
  streams the time.
- **One clock:** the deck names a clock device (`clk`, the moderator who started it). Everyone else measures their offset
  to it with ping one-shots (NTP style). Only samples near the best round trip count, and a device keeps measuring while
  its round trips are all slow (8 retries at most). When the clock device leaves, the next moderator's write re-bases
  the deck onto theirs.
- **Writes:** a press shows at once on your own console (optimistic). Each device's writes go out one at a time, in
  order. The store is the truth: a refused write puts your console back to the room's deck.
- **Screens:** CDN video in a BS VideoPlayer, and YouTube in the world's player page (`index.html?v=…`) in a BS Browser.
  Each is kept to the deck: a hard seek when more than 0.4 s off; a fine seek when the averaged error stays above 0.2 s
  (3 per 30 s at most); a learned seek lead; 2 s settle. A clip that doesn't load in 20 s or stops moving for 8 s fails.
  After 3 failures it is **unavailable** on that device only, and the console says so.
- **Web pages and Fire-V-Player** are shown but not timed. Fire-V-Player keeps its own sync between its viewers.

## Layers, nesting, exclusion

- Load a clip or a recording on top of what's playing and it's a new layer. The top layer on a surface has the screen.
  When it ends, the one under it comes back at its own time.
- **LOCK** makes a layer follow its parent's timeline: it waits, plays at its moment and follows a scrub.
- **Nesting:** a recording that played media plays that media again, at the same moment, inside its layer. Its layer ids
  are like `L3/L1`. Nesting goes 3 deep at most, with 8 layers.
- **Exclusion** (PEOPLE page): room-wide (`deck.ex`), per layer (`layer.ex`), and inherited from parent layers. While you're
  excluded, your device doesn't record your poses. In playback, an excluded person's stand-in is hidden for everyone.
  The bot bridge writes `xrtm.replay` v2 with exclude lists for isolated audio. **The bot side doesn't act on it yet.**

## Recordings

The device recorder writes `.xrtm` v1 lines:

- a header with `room0` and `byUid`;
- a roster;
- deck changes (`{room, deck}`), so the recording knows what played when;
- media lines;
- exclude lines;
- marks;
- self poses at 20 Hz;
- an end line.

Recordings are stored in IndexedDB on that device. In playback, the device holding a recording streams it to the room
in one-shots (`rl`) and answers `rlneed`. Device recordings have no voice: audio comes from the bot recorder.

## Tests

```
cd unity/com.powersimple.xrtm
node Runtime~/build.mjs                 # build xrtm.js (checks syntax)
node Tests~/sim/deck.test.mjs           # 13 reducer tests
node Tests~/sim/scenarios.mjs           # 21 scenarios in the simulator
XRTM_SEEDS=12 node Tests~/sim/scenarios.mjs chaos   # chaos over 12 seeds
XRTM_HIERARCHY=none node Tests~/sim/scenarios.mjs   # against the stand-in hierarchy instead of the world's export
```

The simulator (`Tests~/sim/world.mjs`) runs the real runtime in virtual time for several players with skewed clocks:

- a server that enforces protected writes, with in-order uplink per client;
- lost one-shots, lag spikes and latency jitter;
- objects arriving gradually;
- clicks only on layer 5/22 colliders;
- video that prepares late, seeks imprecisely and fails by URL (`fail-load`, `flaky`, `stall@N`, `drift`);
- a YouTube page that reports once a second.

By default it uses the world's exported hierarchy (`Logs/xrtm.hierarchy.json`).

## Known limits

- One layer per surface: the top layer wins, the others are held.
- Device recordings have no voice. Isolated-audio exclusion needs the bot side.
- Every device holding a recording conducts it; duplicate lines are de-duplicated.
- Not yet seen in a headset or a live room: everything above is from the simulator and the editor.
