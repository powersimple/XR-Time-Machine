# Hooks XR Time Machine needs from Altspace

A list of specific additions, each with what it unblocks. Written 2026-11-19 against the Creator SDK docs (feature/greenfield) and altspace.js 0.1.3. Names and signatures are proposals.

Today the recording works like this: a **bot** on a PC records everyone's bodies and voices, because a world script can see only its own player; the **world script** provides the moderator's controls and the notice. Hooks 1 to 4 would let a moderator's own device do the whole recording, with no bot.

## A. Creator SDK (the world's script)

| # | Hook | Proposed shape | Unblocks |
|---|---|---|---|
| 1 | **Everyone's poses, not just mine** | `scene.On("poses", e => …)` at the network rate, `e.detail = [{ id, uid, root: { position, rotation }, head, leftHand, rightHand, bones: Uint8Array }]` in world space, the same bone-pose bytes the bot SDK receives. Or `user.GetPose()` to poll. | Recording all avatars on the moderator's device. Today `pose-update` is the local player only. |
| 2 | **Each voice, separately** | `BS.Voice.On("frame", ({ id, uid, opus: Uint8Array, captureMs }) => …)`: the original Opus packets per speaker, with the sender's capture time. Or, if audio must not reach the page: `BS.SpatialRecording.start({ folder })` / `.stop()`, with the app writing one `.opus` per speaker to the device. | Individual voice tracks without a bot, bit-identical to what the room heard. |
| 3 | **Files on the device** | `BS.Files.append(path, data)`, `.read(path, range)`, `.list(folder)`, `.remove(path)`, scoped to the app's documents folder on Windows and Quest. | Recordings as real files on a headset (today: IndexedDB only; on Windows a PowerShell helper). Also needed to load a recording for playback. |
| 4 | **My own pose when I'm still** | `scene.GetLocalPose()` returning head, hands and root now. | `pose-update` only fires while moving. A still desktop player has no pose: a panel opened at the world origin (2026-10-30). |
| 5 | **Desktop head pose** | Fix: on the Windows desktop app `pose-update` reports the head about 0.8 m below the hands, with identity rotation. | Correct playback of anything recorded on a desktop. |
| 6 | **The forearm's own frame** | `AttachedObject` on `LEFTARM_LOWER` / `RIGHTARM_LOWER` following the forearm bone itself, with its axes documented (which axis runs to the wrist, which faces the back of the hand). Today a forearm attachment follows the hand. | A sleeve that lies on the arm. Today the sleeve floats by the hand and uses a Billboard to face the wearer. |
| 7 | **Am I a moderator?** | `scene.localUser.role`: `"owner" \| "moderator" \| "member" \| "guest"`, set before `unity-loaded`, updated by an event when it changes. | Showing moderator tools only to moderators. Today the world tries a protected write and waits to see if it's refused. |
| 8 | **A place for moderator tools** | `BS.Menu.AddSpoke({ id, icon, label, onOpen })` on the A Menu, per player. | The recorder as a menu item, as in the spec, instead of a world-built sleeve. |
| 9 | **The room's clock** | `scene.roomTimeMs` (the bot SDK already has `client.roomTimeMs`). | Lining up two recorders, and a recorder with the bot, exactly. |
| 10 | **A message to one client** | `scene.SendTo(sessionId, data)` and `scene.On("message", …)`, also delivered to altspace.js clients (`client.on("message")`). | The sleeve talking to the bot (start, stop, chapter, tracked-object moves) with no room state at all. Today it writes one small protected key. |
| 11 | **Many transforms in one call** | `BS.SetTransforms([{ object, position, rotation }, …])`: one bridge message. | Playing back a crowd. Today each stand-in part is two awaited calls. |
| 12 | **A puppet with a real persona** | `new BS.AvatarPuppet({ avatar, avatarCfg, avatarBake, name })` with `.SetPose({ root, bones })`, local to the player or synced. | Playback as the real people, not stand-ins (the spec's "recreate the personas"). |
| 13 | **Audio that seeks** | `AudioSource.PlayFromUrl(url, { startSeconds })`, `.time` settable, `.Pause()`, and Ogg Opus accepted. | Played-back voices in the world, in sync after a scrub. Today a sound is downloaded whole and plays from the start. |
| 14 | **`scene.Off` in the app** | Confirm it exists and removes the listener. | Clean shutdown of a plugin. |
| 15 | **Presses delivered once** | Fix: a UI button press arrived twice (Sphererebro, 2026-11-10). | Buttons without debouncing. |
| 16 | **UIPanel on a player** | Fix: a `UIPanel` attached to the local player took no presses on Quest (2026-10-30); and a `UIPanel` switched off and on with `SetActive` is never drawn again. | Normal UI for wrist tools. |

## B. Bot SDK (altspace.js)

| # | Hook | Proposed shape | Unblocks |
|---|---|---|---|
| 17 | **Original voice packets** | `client.voice.onRemoteOpusPacket(({ peerId, producerId, packet: Uint8Array, rtpTimestamp, arrivalMs }) => …)` | No re-encode: smaller, and exactly what was heard. Today the bot gets decoded audio and re-encodes it. |
| 18 | **A time on each audio frame** | `captureMs` (sender) or `rtpTimestamp` on `RemotePcmFrame`. | Placing audio exactly. Today frames are placed by arrival, with a 300 ms look-ahead to tell a gap from a burst. |
| 19 | **A recorder role** | `createRoomClient({ role: "recorder" })`: not counted in occupancy, not thinned by distance (all poses at full rate, all voices), shown in the people list with a recording badge. | An invisible, complete recorder, as the spec asks. |
| 20 | **Names for scene objects** | `SyncedObjectRecord.metadata.name` set to the Unity object's name (or its BS Object Id), for scene objects. | Knowing which synced object is which trophy. |
| 21 | **Reactions and emojis** | `client.on("reaction", ({ peerId, kind, atMs }) => …)` | Recording them. They aren't in the SDK. |
| 22 | **World one-shots** | `client.on("oneShot", ({ fromSessionId, data }) => …)`: the Creator SDK's `scene.OneShot` messages. | Recording world events, and hook 10. |
| 23 | **A world's own bot key** | A per-world token an owner creates, passed as `createRoomClient({ worldKey })`, that admits one bot to a private world. | No account sign-in, and no making a show world Public, to record it. |

## C. Platform

| # | Hook | Unblocks |
|---|---|---|
| 24 | **Screen media as room state.** The app publishes each BS Browser / video player's URL, playing or paused, and position as room state it owns. | Recording what's on a screen in any world. Today it works only where the world's own script writes it (The Polys' console does). |
| 25 | **A recording notice from the app.** A standard "This session is being recorded by …" shown by the client when a recorder is present, to arrivals too. | The notice not depending on each world's script. |
