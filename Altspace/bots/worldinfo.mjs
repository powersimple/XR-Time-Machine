// Prints what a world's settings say about who may enter (no join).   node --env-file-if-exists=.env bots/worldinfo.mjs <slug> [...]
import { createRoomClient, WorldAccessLevel } from 'altspace.js';
const { altspace } = await createRoomClient({ clientId: process.env.ALTSPACE_CLIENT_ID, displayName: 'XR Time Machine (recorder)', voice: { receiveRemoteAudio: false } });
const names = Object.fromEntries(Object.entries(WorldAccessLevel).map(([k, v]) => [v, k]));
for (const slug of process.argv.slice(2)) {
  try {
    const w = await altspace.worlds.getBySlug(slug);
    if (!w) { console.log(`${slug}: not found`); continue; }
    console.log(`${slug}: status ${w.status} (${names[w.status] ?? '?'}), block_bots ${w.block_bots}, block_guests ${w.block_guests}, fields: ${Object.keys(w).join(', ')}`.slice(0, 600));
  } catch (e) { console.log(`${slug}: ${e.message}`); }
}
altspace.dispose();
process.exit(0);
