// Builds the world runtime: Runtime~/js/*.js, in name order, into one file, Runtime~/dist/xrtm.js.
// The editor (XR Time Machine ▸ Script ▸ Write Script Block) puts that file into the world's script.js between markers.
//   node Runtime~/build.mjs          build
//   node Runtime~/build.mjs --check  build and say whether dist was out of date (exit 1 if it was)
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, 'js');
const files = readdirSync(src).filter((f) => f.endsWith('.js')).sort();
// 00-head opens the closure, 90-main closes it; the modules between are indented into it
const parts = files.map((f) => {
  const text = readFileSync(join(src, f), 'utf8').replace(/\r\n/g, '\n').trimEnd();
  const body = f.startsWith('00-') || f.startsWith('90-') ? text : text.split('\n').map((l) => (l ? '    ' + l : l)).join('\n');
  return `    // ======== ${f} ========\n${body}`;
});
const out = parts.join('\n\n') + '\n';
new vm.Script(out, { filename: 'xrtm.js' });   // a syntax error stops the build here
const dist = join(here, 'dist', 'xrtm.js');
const was = existsSync(dist) ? readFileSync(dist, 'utf8') : '';
mkdirSync(dirname(dist), { recursive: true });
writeFileSync(dist, out);
console.log(`xrtm.js: ${files.length} parts, ${out.length} bytes, ${out.split('\n').length} lines${was === out ? ' (unchanged)' : ''}`);
if (process.argv.includes('--check') && was !== out) process.exit(1);
