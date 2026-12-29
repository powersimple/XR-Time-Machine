// A stand-in for the editor's hierarchy export (Logs/xrtm.hierarchy.json), mirroring XrtmHierarchy.cs, for running the
// simulator before the objects are built in a scene. The real export is preferred whenever it has the XRTM objects.
const consoleKeys = [
  ['toStart'], ['back'], ['toggle'], ['stop'], ['fwd'], ['toEnd'], ['rec'], ['mark'], ['confirm'], ['cancel'], ['palette'], ['page'],
  ['layer1', 'L1'], ['layer2', 'L2'], ['layer3', 'L3'], ['layer4', 'L4'], ['mute', 'MUTE'], ['solo', 'SOLO'], ['mini', 'MINI'], ['drop', 'OUT'], ['sync', 'LOCK'],
  ['prev'], ['slot1', '—'], ['slot2', '—'], ['slot3', '—'], ['slot4', '—'], ['slot5', '—'], ['slot6', '—'], ['next'],
];
const paletteKeys = [['back'], ['toggle'], ['fwd'], ['stop'], ['rec'], ['layer', 'L1'], ['mini', 'MINI'], ['hide']];

export function standInHierarchy() {
  const out = [];
  const add = (name, path, o = {}) => out.push({ name, path: path + name, active: true, layer: 0, collider: false, components: [], ...o });
  const key = (prefix, base, [id, text]) => {
    add(prefix + id, base, { layer: 5, collider: true });
    add(prefix + id + '_Lit', base + prefix + id + '/', { ls: [0.0001, 0.0001, 0.0001] });
    if (text) add(prefix + id + '_Label', base + prefix + id + '/', { components: ['BSText'], text });
  };
  const rail = (prefix, base, n) => {
    const rb = base + prefix + 'Rail/';
    add(prefix + 'Rail', base);
    add(prefix + 'Rail_Fill', rb, { ls: [0.0001, 1, 1] });
    add(prefix + 'Rail_Bead', rb);
    for (let i = 0; i < n; i++) add(prefix + 'Seg_' + String(i).padStart(2, '0'), rb, { layer: 5, collider: true });
  };
  const C = 'Desk_XRTM_Mount/XRTM_Console/';
  add('XRTM_Console', 'Desk_XRTM_Mount/');
  for (const k of consoleKeys) key('XRTM_C_', C, k);
  rail('XRTM_C_', C, 48);
  for (const t of ['Time', 'Title', 'Status', 'PageName']) add('XRTM_C_' + t, C, { components: ['BSText'] });
  add('XRTM', '');
  const P = 'XRTM/XRTM_Palette/';
  add('XRTM_Palette', 'XRTM/', { pos: [0, -1000, 0] });
  for (const k of paletteKeys) key('XRTM_P_', P, k);
  rail('XRTM_P_', P, 24);
  add('XRTM_P_Time', P, { components: ['BSText'] });
  add('XRTM_P_Mini', P);
  add('XRTM_Diorama', 'XRTM/', { pos: [3, -2.65, -84] });
  add('XRTM_D_Mount', 'XRTM/XRTM_Diorama/', { pos: [3, -2.59, -84] });
  add('XRTM_D_Caption', 'XRTM/XRTM_Diorama/', { components: ['BSText'] });
  const S = 'XRTM/XRTM_Screens/';
  add('XRTM_Screen_Browser_Show', S, { ls: [0.0001, 0.0001, 0.0001] });
  add('XRTM_Screen_Video_Show', S, { ls: [0.0001, 0.0001, 0.0001] });
  add('XRTM_Screen_Browser', S + 'XRTM_Screen_Browser_Show/', { components: ['BSBrowser'] });
  add('XRTM_Screen_Video', S + 'XRTM_Screen_Video_Show/', { components: ['BSVideoPlayer'] });
  return out;
}
