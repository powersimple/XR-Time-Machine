# Recording a show: the runbook

What gets recorded, as data: every avatar's position and full-body pose, every voice on its own Opus track, the room's state (which carries what's on the screen), user state (mutes, raised hands, avatar changes), synced objects and chapter marks. **No video is recorded, ever.** Pictures are made afterwards, from the data.

Two pieces work together:

| Piece | Runs on | Does |
|---|---|---|
| **The recorder bot** (this repo, `Altspace/`) | a PC, in a terminal | Joins the world, invisible, and writes the recording to that PC's disk. It writes nothing to the room. |
| **The sleeve** (the world plugin, v0.6.0) | the moderator's headset or desktop app | Record / Stop, each behind a question. It tells everyone the session is being recorded, and the bot follows it. |

## Once, before the show

All commands run in `B:\VRWorlds\XRTimeMachine\Altspace`.

1. **Let the bot into the world.** A bot that isn't signed in only enters **Public** worlds. On 2026-11-19 The Polys refused it (`world_access_denied`). Pick one:
   - **Sign the bot in** (recommended). Run the command below. It prints a link. Open the link in a browser where you're signed in to Altspace as the account the bot should be, and approve. It stays signed in after that.
     ```powershell
     npm run signin -- thepolys
     ```
     The account must be allowed into the world. If the world blocks AI agents, add that account to the world's bot allowlist. Use a separate account for the bot if you can: approving as your own account makes the bot a second copy of you.
   - **Or set the world to Public** for the show, with "block AI agents" off.
2. **Upload the world's script** (the sleeve is in it): Builder, **Upload HTML + JS**. No scene rebuild.
3. **Check everything:**
   ```powershell
   npm run preflight -- thepolys --sign-in
   ```
   It ends with **GO** or a list of what to fix. Leave off `--sign-in` if the world is Public.

## On the day

1. **Start the bot** and leave the window open:
   ```powershell
   npm run show -- thepolys --sign-in
   ```
   It says "Waiting for a moderator to press Record".
2. **Optional, for the desktop app only:** start the Windows helper in its own PowerShell window. It puts the desktop app's own recording (tracked objects, chapters) on this PC beside the bot's.
   ```powershell
   powershell -ExecutionPolicy Bypass -File B:\ThePolysWorld\AltspaceVR\ThePolysTheatreAltspaceVR\XRTimeMachine\helper\xrtm-helper.ps1
   ```
3. **In the world, press REC on the sleeve**, then **START**. The sleeve should read `BOT REC` with the number of people and voices. The bot's window prints a line every 30 seconds.
4. **MARK** on the sleeve drops a chapter marker on the timeline.
5. **STOP**, then **STOP** again to confirm. The bot finishes the files and waits for the next Record.
6. **Ctrl-C** in the bot's window when the show is over.

**If the moderator's device drops mid-show,** the bot keeps recording for 5 minutes (`--linger 300`). Press Record again from any moderator's device and it carries on in the same recording.

**If the bot's window is closed or the PC restarts,** what was written is kept: run `npm run recover -- "<folder>"`.

## Afterwards

Recordings are in `Documents\AltspaceVR\XRTimeMachine\<recording id>.bot\`.

```powershell
npm run report -- "<folder>"
```
A capture report: per person, how long they were there, pose count, whether full-body data arrived, their voice track; what was on screen; what was moved; and any problems.

```powershell
npm run view -- "<folder>"
```
Playback in the browser: everyone as a skeleton in 3D, each voice its own track (M mutes, S solos), moved objects, the screen's state, and every event on one timeline. `npm run view` alone opens the newest recording.

```powershell
npm run studio -- "<folder>"
```
Cameras, an auto-directed cut, mixes and Premiere/OTIO timelines. Opus tracks are decoded to WAV stems here, for the editor.

## Rehearse without anyone

```powershell
npm run sim
npm run view -- recordings/sim-show
```
A simulated show night: 24 people arrive over 75 seconds, a host on stage, a video on the screen, trophies carried to winners, raised hands, mutes, a reconnect.

```powershell
npm run test:capture
```
36 checks: Opus tracks, screen media, user state, moved objects, following Record and Stop, a dropped device, de-duplication, a crash, and the report. `npm test` is the exact-match harness for poses, events and voices.

## What a recording holds

| File | Contents |
|---|---|
| `session.json` | Who was there and when, the world, timing, what each file is. `video: false`. |
| `poses.jsonl` | Each person's position, rotation and 52-bone pose, up to 30 a second. A pose that hasn't changed isn't repeated. |
| `voice-<person>.opus` | One Ogg Opus track per voice, 40 kbps, lined up with the start of the recording. |
| `state.jsonl` | The room's state at the start, then every change; and every user-state change. |
| `objects.jsonl` | Synced objects: what they are, who holds them, where they are whenever they move. |
| `events.jsonl` | Joins, leaves, speech turns, take and chapter markers, connection trouble. |

Rough size: 18 MB per voice per hour, and up to about 45 MB per person per hour of poses for someone who never stops moving.

## Not verified yet (as of 2026-11-19)

- **A live recording with people in it.** The bot recorded a live, empty world (room state, clean stop). Poses and voices from real people are proven only against the simulator. A two-person rehearsal settles this.
- **Whether the bot sees The Polys' trophies as synced objects.** `npm run preflight` prints the count once the bot can get in. If it's 0, moved objects come only from the device that presses Record.
- **The sleeve in a headset and in the desktop app.** It's tested against a stand-in for the app only.

## Playing a recording back in the world
This brings each recorded person back as a bot in their own avatar, with their own voice, where they stood. Everyone in the world sees and hears it, and can walk among them.

1. The world has to let bots in: **Who can join** Public, and the boxes that keep out **Bots**, **AI agents** and **people who aren't signed in** unticked (or sign the bots in).
2. On this PC, in `Altspace`:
   ```
   npm run replay -- "<recording folder>" --world thepolys
   ```
   Add `--loop` to start again at the end, `--play` to start at once, `--max 12` for how many people to bring back (the ones who spoke most come first), `--no-open` to leave the browser alone.
3. Control it from the page it opens (Play, the timeline, space, the arrow keys), or from a moderator's sleeve: its playback page comes up by itself.
4. Ctrl-C in the window sends the cast home.

- **Each replayed person is one more person in the world.** A world with room for 20 can't hold a 24-person replay as well as an audience.
- **Don't record while replaying,** unless you want the replay in the recording.
- **Close old control pages.** A page left open from an earlier run can't steer a new one, but it shows stale times.
- **Not brought back yet:** moved objects and what was on the screen. Both are in the recording and show on the page.

## Object names
A recording stores a synced object's id. Names come from the world's Unity project:
```
npm run names -- "B:\ThePolysWorld\AltspaceVR\ThePolysTheatreAltspaceVR" thepolys
```
Run it again after renaming or adding synced objects. It covers old recordings too.
