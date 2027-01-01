// A made-up room for tests and for trying the page: a small alcove with a cabinet, a few shelves and a pipe.
import { box, prism, cyl, tube, thing, front, carcass, knob } from '../shapes.js';

const W = 96, DEPTH = 120, ceil = (x) => 84 + 0.1 * x;
const CAB = { x0: 12, d: 22, h: 30 };
const paint = (p) => (p.color === 'sage' ? 'paint:#8a9a86' : 'paint');
const top = (p) => (p.top === 'oak' ? 'oak' : paint(p));
const shelfZ = (p) => Array.from({ length: p.shelves }, (_, i) => CAB.h + 14 + i * 14);

export default {
  id: 'example',
  title: 'Example alcove',
  size: { wall: W, depth: DEPTH },
  ceil,
  views: { front: { from: [48, 150, 50], to: [48, 0, 40], fov: 55 } },
  options: [
    { id: 'cabw', section: 'Cabinet', label: 'Width', type: 'width', min: 30, max: 60, step: 6, default: 48 },
    { id: 'doors', section: 'Cabinet', label: 'Doors', type: 'count', min: 1, max: 2, step: 1, default: 2, when: (p) => p.cabw >= 42 },
    { id: 'color', section: 'Look', label: 'Color', type: 'choice', choices: [{ id: 'white', label: 'White' }, { id: 'sage', label: 'Sage' }], default: 'white' },
    { id: 'top', section: 'Look', label: 'Top', type: 'choice', choices: [{ id: 'painted', label: 'Painted' }, { id: 'oak', label: 'Oak look' }], default: 'painted' },
    { id: 'shelves', section: 'Shelves', label: 'Shelves over the cabinet', type: 'count', min: 0, max: 3, step: 1, default: 1 },
    { id: 'lights', section: 'Shelves', label: 'Lights', type: 'toggle', default: true, when: (p) => p.shelves > 0 },
    { id: 'today', section: 'Room', label: 'Show what stands there today', type: 'toggle', default: false },
  ],
  looks: [{ id: 'plain', label: 'Plain', pick: {} }, { id: 'full', label: 'Full', pick: { cabw: 60, shelves: 3, top: 'oak', color: 'sage' } }],
  fix: (pick) => {
    const p = { ...pick }, notes = [];
    if (p.shelves === 3 && p.cabw < 36) { p.shelves = 2; notes.push({ option: 'shelves', text: 'Three shelves do not fit over a cabinet this narrow. Now two.' }); }
    return { pick: p, notes };
  },
  shell: () => [
    thing('wall-back', 'Back wall', 'shell', [prism([[-4, -4], [W + 4, -4], [W + 4, ceil(W + 4) + 3], [-4, ceil(-4) + 3]], -4, 0, 'wall')]),
    thing('wall-left', 'Left wall', 'shell', [box(-4, 0, 0, DEPTH, -4, ceil(0) + 2, 'wall')]),
    thing('ceiling', 'Ceiling', 'shell', [prism([[-4, ceil(-4)], [W + 4, ceil(W + 4)], [W + 4, ceil(W + 4) + 3], [-4, ceil(-4) + 3]], 0, DEPTH, 'ceiling')]),
    thing('floor', 'Floor', 'shell', [box(-4, W + 4, 0, DEPTH, -4, 0, 'carpet')], {
      lights: [{ type: 'window', p: [48, DEPTH, 60], size: [80, 50], dir: [0, -1, 0], warm: false }],
    }),
    thing('window', 'Window', 'shell', [box(W, W + 4, 20, 90, 0, ceil(W) + 2, 'wall'), box(W - 0.5, W, 20, 90, 40, 70, 'glass')]),
  ],
  today: () => [thing('table', 'Table', 'today', [box(60, 90, 70, 100, 28, 30, 'plastic'), cyl([62, 72, 0], [62, 72, 28], 1, 'plastic'), cyl([88, 98, 0], [88, 98, 28], 1, 'plastic')])],
  things: (p) => {
    const x0 = CAB.x0, x1 = x0 + p.cabw, out = [];
    out.push(thing('pipe', 'Pipe', 'duct', [tube([[10, 0.5, 60], [10, 6, 60], [10, 6, -1]], 2, 'duct')]));
    out.push(thing('panel', 'Electrical panel', 'fixed', [box(80, 92, 0, 4, 40, 60, 'case')]));
    out.push(thing('cabinet', 'Cabinet', 'base', [...carcass(x0, x1, { d: CAB.d, z0: 4, top: CAB.h - 1, m: paint(p) }), box(x0, x1 + 0.5, 0, CAB.d + 1, CAB.h - 1, CAB.h, top(p))]));
    const n = p.cabw >= 42 ? p.doors : 1, w = (p.cabw - 0.0) / n;
    for (let i = 0; i < n; i++) {
      const a = x0 + i * w, b = a + w, right = n === 2 && i === 1;
      out.push(thing('door-' + (i + 1), 'Door ' + (i + 1), 'base', front(a, b, 4, CAB.h - 1.1, CAB.d, { m: paint(p), hw: { style: 'black-knob', x: right ? a + 1.5 : b - 1.5, z: 24 } }),
        { open: { type: 'hinge', axis: [right ? b : a, CAB.d + 0.2], deg: right ? -88 : 88 } }));
    }
    shelfZ(p).forEach((z, i) => out.push(thing('board-' + (i + 1), 'Shelf ' + (i + 1), 'upper', [box(x0, x1, 0, 10, z, z + 0.75, top(p))],
      p.lights ? { lights: [{ type: 'strip', p: [(x0 + x1) / 2, 2, z - 0.3], size: [p.cabw - 2, 0.5], dir: [0, 0, -1], warm: true }] } : {})));
    return out;
  },
  items: (p) => {
    const on = ['cab-top', 'floor', ...shelfZ(p).map((_, i) => 'shelf-' + (i + 1))];
    return [
      { id: 'printer', label: 'Printer', size: [16, 15, 10], on: ['cab-top', ...on.slice(2)], home: { on: 'cab-top', u: 10, v: 12, rot: 0 }, rots: [0, 90], needs: { power: true },
        build: () => [box(-8, 8, -7.5, 7.5, 0, 8, 'black', 0.3), box(-6, 6, -6, 6, 8, 10, 'plastic')] },
      { id: 'lamp', label: 'Lamp', size: [6, 6, 14], on: ['cab-top', ...on.slice(2)], home: { on: 'cab-top', u: p.cabw - 6, v: 8, rot: 0 },
        build: () => [cyl([0, 0, 0], [0, 0, 12], 0.4, 'brass'), cyl([0, 0, 11], [0, 0, 14], 2.8, 'plastic')], lights: [{ type: 'lamp', p: [0, 0, 13], size: [1, 1], dir: [0, 0, -1], warm: true }] },
      { id: 'chair', label: 'Chair', size: [16, 16, 32], on: ['floor'], home: { on: 'floor', u: 48, v: 50, rot: 0 }, rots: [0, 90], build: () => [box(-8, 8, -8, 8, 16, 18, 'wicker'), box(-8, 8, 6, 8, 18, 32, 'wicker')] },
    ];
  },
  surfaces: (p) => [
    { id: 'floor', label: 'Floor', plane: 'floor', origin: [0, 0, 0], u: [1, 0, 0], v: [0, 1, 0], w: W, h: DEPTH, headroom: (u) => ceil(u) - 0.5 },
    { id: 'cab-top', label: 'Cabinet top', plane: 'top', origin: [CAB.x0, 0, CAB.h], u: [1, 0, 0], v: [0, 1, 0], w: p.cabw, h: CAB.d, headroom: (u) => ceil(CAB.x0 + u) - 0.5 - CAB.h },
    ...shelfZ(p).map((z, i, a) => ({ id: 'shelf-' + (i + 1), label: 'Shelf ' + (i + 1), plane: 'top', origin: [CAB.x0, 0, z + 0.75], u: [1, 0, 0], v: [0, 1, 0], w: p.cabw, h: 10,
      headroom: (u) => Math.min(ceil(CAB.x0 + u) - 0.5 - z - 0.75, a[i + 1] ? a[i + 1] - z - 0.75 : Infinity) })),
  ],
  lines: (p, at) => {
    const out = [{ id: 'cabinet', label: 'Cabinet' }];
    if (p.shelves > 1) out.push({ id: 'shelf', label: 'Extra shelf', qty: p.shelves - 1 });
    if (p.top === 'oak') out.push({ id: 'top-oak', label: 'Oak look top' });
    if (p.color !== 'white') out.push({ id: 'paint', label: 'Color' });
    if (p.shelves > 0 && p.lights) out.push({ id: 'lights', label: 'Shelf lights' });
    if (at.printer && at.printer.on === 'floor') out.push({ id: 'move-power', label: 'Move the power' });
    return out;
  },
  checks: (p) => (80 - (CAB.x0 + p.cabw) < 10 ? [{ thing: 'cabinet', text: 'The cabinet ends less than 10 inches from the electrical panel.' }] : []),
};
