// Loads the pure parts of the built runtime (U, SkewClock, Deck, XRTMCore) into Node for unit tests.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

export const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const distPath = join(pkg, 'Runtime~', 'dist', 'xrtm.js');
export const runtimeSource = () => readFileSync(distPath, 'utf8');

export function pure() {
  const js = join(pkg, 'Runtime~', 'js');
  const text = ['10-util.js', '15-core.js', '20-clock.js', '30-deck.js'].map((f) => readFileSync(join(js, f), 'utf8')).join('\n');
  const ctx = vm.createContext({ console, Date, Math, JSON });
  vm.runInContext(text + '\n;globalThis.__out = { U, XRTMCore, SkewClock, Deck };', ctx);
  return ctx.__out;
}
