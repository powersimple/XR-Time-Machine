// Reads a Unity project and writes the names of its synced objects, so a recording shows "Trophy 3" and not
// "ifaN1cMhQkmXXGVnfDUG6w". A synced object's id is the Id of its BS Object Id component; this finds every one in the
// project's scenes and prefabs and notes the object's name and where it sits in the hierarchy.
//
//   npm run names -- "<Unity project folder>" <world slug>
// Writes names/<world slug>.json here. The viewer, the capture report and the replay use it for every recording of
// that world, old ones included. Run it again after renaming or adding synced objects.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const ID = /^[A-Za-z0-9_-]{22}$/;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, out);
    else if (/\.(unity|prefab)$/i.test(name)) out.push(path);
  }
  return out;
}

// One Unity YAML file -> its documents: { id, kind, text }.
function documents(text) {
  const docs = [];
  const re = /^--- !u!(\d+) &(-?\d+).*$/gm;
  let m, prev = null;
  while ((m = re.exec(text))) {
    if (prev) prev.text = text.slice(prev.from, m.index);
    prev = { kind: Number(m[1]), id: m[2], from: m.index };
    docs.push(prev);
  }
  if (prev) prev.text = text.slice(prev.from);
  return docs;
}
const field = (text, name) => new RegExp(`^  ${name}: (.*)$`, 'm').exec(text)?.[1]?.trim();
const ref = (text, name) => new RegExp(`^  ${name}: \\{fileID: (-?\\d+)`, 'm').exec(text)?.[1];

export function namesInFile(path) {
  const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  const docs = documents(text);
  const objects = new Map(), transformOf = new Map(), transforms = new Map();
  for (const d of docs) {
    if (d.kind === 1) objects.set(d.id, { name: field(d.text, 'm_Name') ?? '' });
    if (d.kind === 4 || d.kind === 224) { // Transform, RectTransform
      const go = ref(d.text, 'm_GameObject'), father = ref(d.text, 'm_Father');
      transforms.set(d.id, { go, father });
      if (go) transformOf.set(go, d.id);
    }
  }
  const pathOf = (go) => {
    const parts = [];
    let tr = transformOf.get(go), guard = 0;
    while (tr && guard++ < 64) {
      const t = transforms.get(tr);
      if (!t) break;
      const name = objects.get(t.go)?.name;
      if (name) parts.unshift(name);
      tr = t.father && t.father !== '0' ? t.father : null;
    }
    return parts;
  };
  const found = [];
  for (const d of docs) {
    if (d.kind !== 114) continue; // MonoBehaviour
    const id = field(d.text, 'Id');
    if (!id || !ID.test(id)) continue;
    const go = ref(d.text, 'm_GameObject');
    const name = objects.get(go)?.name;
    if (!name) continue;
    const parts = pathOf(go);
    found.push({ id, name, path: parts.join(' / ') });
  }
  // Ids set on a prefab placed in a scene: the override names the Id; the instance's own name override, if any.
  for (const d of docs) {
    if (d.kind !== 1001) continue; // PrefabInstance
    const mods = [...d.text.matchAll(/- target: \{fileID: (-?\d+), guid: ([0-9a-f]+)[^}]*\}\n\s+propertyPath: ([^\n]+)\n\s+value: ([^\n]*)/g)];
    const named = mods.find((m) => m[3] === 'm_Name')?.[4]?.trim();
    for (const m of mods) if (m[3] === 'Id' && ID.test(m[4].trim())) found.push({ id: m[4].trim(), name: named || null, prefab: m[2] });
  }
  return found;
}

export function namesInProject(project) {
  const assets = join(project, 'Assets');
  if (!existsSync(assets)) throw new Error(`${project} has no Assets folder: is it a Unity project?`);
  const files = walk(assets);
  // prefab guid -> its file, to name a placed prefab that wasn't renamed
  const byGuid = new Map();
  for (const f of files) if (/\.prefab$/i.test(f) && existsSync(`${f}.meta`)) { const g = /^guid: ([0-9a-f]+)/m.exec(readFileSync(`${f}.meta`, 'utf8'))?.[1]; if (g) byGuid.set(g, f); }
  const names = {};
  // scenes last, so a name given in a scene wins over the prefab's own
  for (const f of files.sort((a, b) => Number(/\.unity$/i.test(a)) - Number(/\.unity$/i.test(b)))) {
    for (const o of namesInFile(f)) {
      const name = o.name ?? (o.prefab && byGuid.has(o.prefab) ? basename(byGuid.get(o.prefab)).replace(/\.prefab$/i, '') : null);
      if (!name) continue;
      names[o.id] = { name, ...(o.path && o.path !== name ? { path: o.path } : {}), in: basename(f) };
    }
  }
  return names;
}

// Two objects with the same name get "Trophy (2)" and so on, in a steady order.
export function distinct(names) {
  const seen = new Map();
  for (const id of Object.keys(names).sort()) {
    const n = names[id].name, k = (seen.get(n) ?? 0) + 1;
    seen.set(n, k);
    names[id].label = k === 1 ? n : `${n} (${k})`;
  }
  return names;
}

// The names for one world: { id: label }, or null when names/<slug>.json hasn't been made.
export function loadNames(slug) {
  if (!slug) return null;
  try { const f = JSON.parse(readFileSync(new URL(`./names/${slug}.json`, import.meta.url), 'utf8')); return Object.fromEntries(Object.entries(f.names).map(([id, n]) => [id, n.label ?? n.name])); }
  catch { return null; }
}
// The world a recording folder was made in.
export function worldOf(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'session.json'), 'utf8')).world?.slug ?? null; } catch { return null; }
}

if (import.meta.url.endsWith(basename(process.argv[1] ?? ''))) {
  const [project, slug] = process.argv.slice(2);
  if (!project || !slug) { console.error('Usage: npm run names -- "<Unity project folder>" <world slug>'); process.exit(1); }
  const names = distinct(namesInProject(project));
  const dir = new URL('./names/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  const out = new URL(`./names/${slug}.json`, import.meta.url);
  writeFileSync(out, JSON.stringify({ world: slug, project, madeUtc: new Date().toISOString(), names }, null, 1));
  console.log(`${Object.keys(names).length} synced objects named for ${slug}:`);
  for (const [id, n] of Object.entries(names)) console.log(`  ${n.label.padEnd(34)} ${n.path ?? ''}`);
}
