// Synthetic test room for live room checks (no client data).
const WALL_W = 120;
const DEPTH = 96;
const CEIL_LOW = 78;
const CEIL_HIGH = 104;

function ceilAt(x) {
  const t = Math.max(0, Math.min(1, x / WALL_W));
  return CEIL_LOW + (CEIL_HIGH - CEIL_LOW) * t;
}

export default {
  id: 'stub-study',
  title: 'Study Alcove',
  size: { wall: WALL_W, depth: DEPTH },
  ceil: ceilAt,
  walk: { eye: 56, start: 'cabinets', floor: [[0, 0, WALL_W, DEPTH]] },
  areas: [
    { id: 'cabinets', label: 'Cabinets', blurb: 'Pick the finish and the width.', at: [46, 70], look: [34, 10, 24], mark: [34, 18, 30], things: (t) => t.id === 'base_cab' || t.id === 'cab_door_left' },
    { id: 'shelves', label: 'Shelves and light', blurb: 'Shelves over the cabinet, with or without a light.', at: [46, 72], look: [34, 6, 52], mark: [34, 8, 50], also: ['photo'], things: (t) => t.id.startsWith('shelf_') },
    { id: 'desk', label: 'Desk', blurb: 'Power at the desk.', at: [80, 70], look: [80, 10, 26], mark: [80, 14, 32], things: (t) => t.id === 'desk' || t.id === 'power_box' || t.id === 'cab_drawer' },
  ],
  views: {
    front: { from: [60, 118, 54], to: [60, 8, 38], fov: 56 },
    corner: { from: [104, 86, 62], to: [46, 12, 36], fov: 48 },
    desk: { from: [36, 56, 48], to: [56, 12, 32], fov: 44 },
  },
  options: [
    {
      id: 'finish',
      area: 'cabinets',
      group: 'Look',
      label: 'Cabinet finish',
      type: 'choice',
      default: 'white',
      choices: [
        { id: 'white', label: 'Warm White' },
        { id: 'sage', label: 'Soft Sage' },
        { id: 'oak', label: 'Natural Oak' },
      ],
    },
    {
      id: 'cab_w',
      area: 'cabinets',
      group: 'Size',
      label: 'Cabinet width',
      help: 'Width along the back wall in inches.',
      type: 'width',
      min: 24,
      max: 48,
      step: 6,
      default: 36,
    },
    {
      id: 'shelves',
      area: 'shelves',
      label: 'Upper shelves',
      type: 'count',
      min: 1,
      max: 4,
      step: 1,
      default: 2,
    },
    {
      id: 'handle',
      area: 'cabinets',
      group: 'Look',
      label: 'Pull finish',
      type: 'choice',
      default: 'brass',
      when: (pick) => pick.finish !== 'oak',
      choices: [
        { id: 'brass', label: 'Brushed Brass' },
        { id: 'black', label: 'Matte Black' },
      ],
    },
    {
      id: 'strip_light',
      area: 'shelves',
      label: 'Under-shelf warm strip light',
      type: 'toggle',
      default: true,
    },
    {
      id: 'outlet_box',
      area: 'desk',
      label: 'Recessed desk power box',
      help: 'Hidden cord pass-through at desk height.',
      type: 'toggle',
      default: false,
    },
    // Hangs behind whoever looks at the back wall.
    { id: 'photo', area: 'desk', label: 'Show the photo on the far wall', type: 'toggle', default: false, viewOnly: true },
  ],
  looks: [
    {
      id: 'clean_white',
      label: 'Clean White',
      pick: { finish: 'white', cab_w: 36, shelves: 2, handle: 'brass', strip_light: true, outlet_box: false },
    },
    {
      id: 'sage_brass',
      label: 'Sage & Brass',
      pick: { finish: 'sage', cab_w: 42, shelves: 3, handle: 'brass', strip_light: true, outlet_box: true },
    },
    {
      id: 'warm_oak',
      label: 'Natural Oak',
      pick: { finish: 'oak', cab_w: 30, shelves: 2, strip_light: false, outlet_box: true },
    },
  ],
  fix(pick) {
    const next = { ...pick };
    const notes = [];
    if (next.finish === 'oak' && next.cab_w > 36) {
      next.cab_w = 36;
      notes.push({
        option: 'cab_w',
        text: 'Oak cabinets cap at 36" wide here, so width moved to 36".',
      });
    }
    return { pick: next, notes };
  },
  shell() {
    return [
      {
        id: 'floor',
        label: 'Floor',
        group: 'shell',
        movable: false,
        box: [[0, 0, -2], [WALL_W, DEPTH, 0]],
        prims: [{ t: 'box', a: [0, 0, -2], b: [WALL_W, DEPTH, 0], m: 'carpet' }],
      },
      {
        id: 'back_wall',
        label: 'Back wall',
        group: 'shell',
        movable: false,
        box: [[0, -4, 0], [WALL_W, 0, CEIL_HIGH]],
        prims: [{
          t: 'prism',
          ax: 'y',
          p: [[0, 0], [WALL_W, 0], [WALL_W, CEIL_HIGH], [0, CEIL_LOW]],
          from: -4,
          to: 0,
          m: 'wall',
        }],
      },
      {
        id: 'left_wall',
        label: 'Left wall',
        group: 'shell',
        movable: false,
        box: [[-4, 0, 0], [0, DEPTH, CEIL_LOW]],
        prims: [{ t: 'box', a: [-4, 0, 0], b: [0, DEPTH, CEIL_LOW], m: 'wall' }],
      },
      {
        id: 'right_wall',
        label: 'Window wall',
        group: 'shell',
        movable: false,
        box: [[WALL_W, 0, 0], [WALL_W + 4, DEPTH, CEIL_HIGH]],
        prims: [
          { t: 'box', a: [WALL_W, 0, 0], b: [WALL_W + 4, 24, CEIL_HIGH], m: 'wall' },
          { t: 'box', a: [WALL_W, 64, 0], b: [WALL_W + 4, DEPTH, CEIL_HIGH], m: 'wall' },
          { t: 'box', a: [WALL_W, 24, 0], b: [WALL_W + 4, 64, 32], m: 'wall' },
          { t: 'box', a: [WALL_W, 24, 76], b: [WALL_W + 4, 64, CEIL_HIGH], m: 'wall' },
          { t: 'box', a: [WALL_W + 0.5, 24, 32], b: [WALL_W + 1.5, 64, 76], m: 'daylight' },
          { t: 'box', a: [WALL_W - 0.5, 23, 31], b: [WALL_W + 0.5, 65, 32.5], m: 'trim' },
        ],
      },
      {
        id: 'ceiling',
        label: 'Ceiling',
        group: 'shell',
        movable: false,
        box: [[0, 0, CEIL_LOW], [WALL_W, DEPTH, CEIL_HIGH + 3]],
        prims: [{
          t: 'prism',
          ax: 'y',
          p: [[0, CEIL_LOW], [WALL_W, CEIL_HIGH], [WALL_W, CEIL_HIGH + 3], [0, CEIL_LOW + 3]],
          from: 0,
          to: DEPTH,
          m: 'ceiling',
        }],
      },
    ];
  },
  today() {
    return [
      {
        id: 'old_bookcase',
        label: 'Old wire shelf',
        group: 'today',
        movable: false,
        box: [[24, 0, 0], [60, 14, 58]],
        prims: [
          { t: 'box', a: [24, 1, 0], b: [25.5, 14, 58], m: 'case' },
          { t: 'box', a: [58.5, 1, 0], b: [60, 14, 58], m: 'case' },
          { t: 'box', a: [24, 1, 16], b: [60, 14, 17], m: 'case' },
          { t: 'box', a: [24, 1, 36], b: [60, 14, 37], m: 'case' },
          { t: 'box', a: [24, 1, 56], b: [60, 14, 57], m: 'case' },
        ],
      },
    ];
  },
  things(pick) {
    const matMap = { white: 'paint:#f1efe9', sage: 'paint:#8a9a86', oak: 'oak' };
    const mat = matMap[pick.finish] || 'paint:#f1efe9';
    const hw = pick.handle === 'black' ? 'black' : 'brass';
    const w = pick.cab_w || 36;
    const x0 = 16;
    const x1 = x0 + w;
    const d = 18;
    const h = 30;
    const deskX0 = x1;
    const deskX1 = Math.min(WALL_W - 8, deskX0 + 54);

    const out = [
      {
        id: 'base_cab',
        label: 'Base cabinet',
        group: 'work',
        movable: false,
        box: [[x0, 0, 0], [x1, d, h]],
        prims: [
          { t: 'box', a: [x0, 0, 4], b: [x1, d - 1.5, h - 1.2], m: 'inside', bev: 0.02 },
          { t: 'box', a: [x0 + w / 2, 0, 4], b: [x1, d - 1, h - 1.2], m: mat, bev: 0.05 },
          { t: 'box', a: [x0, 0, 0], b: [x1, d - 3, 4], m: mat },
          { t: 'box', a: [x0 - 0.5, 0, h - 1.2], b: [x1 + 0.5, d + 0.5, h], m: 'oak', bev: 0.08 },
        ],
      },
      {
        id: 'cab_door_left',
        label: 'Left cabinet door',
        group: 'work',
        movable: false,
        box: [[x0 + 0.5, d - 1, 4.5], [x0 + w / 2 - 0.2, d, h - 1.5]],
        open: { type: 'hinge', axis: [x0 + 0.5, d - 0.5], deg: 92 },
        prims: [
          { t: 'box', a: [x0 + 0.5, d - 1, 4.5], b: [x0 + w / 2 - 0.2, d, h - 1.5], m: mat, bev: 0.06 },
          { t: 'cyl', a: [x0 + w / 2 - 2, d + 0.4, 21], b: [x0 + w / 2 - 2, d + 0.4, 25], r: 0.35, m: hw },
        ],
      },
      {
        id: 'cab_drawer',
        label: 'Desk drawer',
        group: 'work',
        movable: false,
        box: [[deskX0 + 2, 12, 23], [deskX0 + 24, 24, 28]],
        open: { type: 'slide', by: [0, 12, 0] },
        prims: [
          { t: 'box', a: [deskX0 + 2, 10, 23.5], b: [deskX0 + 24, 24, 28], m: mat, bev: 0.05 },
          { t: 'cyl', a: [deskX0 + 10, 24.5, 25.8], b: [deskX0 + 16, 24.5, 25.8], r: 0.3, m: hw },
        ],
      },
      {
        id: 'desk',
        label: 'Work desk',
        group: 'work',
        movable: false,
        box: [[deskX0, 0, 0], [deskX1, 24, 30]],
        prims: [
          { t: 'box', a: [deskX0, 0, 28.5], b: [deskX1, 24, 30], m: 'oak', bev: 0.08 },
          { t: 'box', a: [deskX1 - 2, 1, 0], b: [deskX1, 23, 28.5], m: mat, bev: 0.04 },
        ],
      },
    ];

    const shelfCount = pick.shelves || 2;
    for (let i = 0; i < shelfCount; i++) {
      const sz = 44 + i * 11;
      if (sz + 2 > ceilAt(x0) - 4) continue;
      out.push({
        id: `shelf_${i + 1}`,
        label: `Shelf ${i + 1}`,
        group: 'work',
        movable: false,
        box: [[x0, 0, sz], [x1, 11, sz + 1.25]],
        prims: [
          { t: 'box', a: [x0, 0, sz], b: [x1, 11, sz + 1.25], m: 'oak', bev: 0.06 },
          ...(pick.strip_light && i === 0
            ? [{ t: 'box', a: [x0 + 2, 2, sz - 0.35], b: [x1 - 2, 3, sz], m: 'led' }]
            : []),
        ],
      });
    }

    if (pick.photo) out.push({ id: 'photo', label: 'Photo', group: 'work', movable: false, box: [[50, 95, 50], [70, 96, 64]], prims: [{ t: 'box', a: [50, 95, 50], b: [70, 96, 64], m: 'oak' }] });

    if (pick.outlet_box) {
      out.push({
        id: 'power_box',
        label: 'Desk power box',
        group: 'work',
        movable: false,
        box: [[deskX0 + 8, 2, 30], [deskX0 + 15, 6, 30.5]],
        prims: [{ t: 'box', a: [deskX0 + 8, 2, 30], b: [deskX0 + 15, 6, 30.5], m: 'black', bev: 0.03 }],
      });
    }

    return out;
  },
  surfaces(pick) {
    const w = pick.cab_w || 36;
    const x1 = 16 + w;
    const deskX1 = Math.min(WALL_W - 8, x1 + 54);
    return [
      {
        id: 'desk_top',
        label: 'Desk surface',
        plane: 'top',
        origin: [x1, 0, 30],
        u: [1, 0, 0],
        v: [0, 1, 0],
        w: deskX1 - x1,
        h: 24,
        headroom: (u) => ceilAt(x1 + u) - 30,
      },
      {
        id: 'floor',
        label: 'Floor',
        plane: 'floor',
        origin: [8, 28, 0],
        u: [1, 0, 0],
        v: [0, 1, 0],
        w: WALL_W - 16,
        h: 56,
        headroom: (u) => ceilAt(8 + u),
      },
    ];
  },
  items() {
    return [
      {
        id: 'lamp',
        area: 'desk',
        label: 'Desk lamp',
        size: [7, 7, 15],
        on: ['desk_top'],
        home: { on: 'desk_top', u: 42, v: 9, rot: 0 },
        rots: [0, 90, 180, 270],
        build: () => [
          { t: 'cyl', a: [0, 0, 0], b: [0, 0, 1], r: 3.4, m: 'brass' },
          { t: 'cyl', a: [0, 0, 1], b: [0, 0, 11], r: 0.4, m: 'brass' },
          { t: 'cyl', a: [0, 0, 10], b: [0, 0, 15], r: 3.2, m: 'cloth' },
        ],
      },
      {
        id: 'basket',
        area: 'desk',
        label: 'Storage basket',
        size: [14, 12, 11],
        on: ['floor', 'desk_top'],
        home: { on: 'floor', u: 20, v: 18, rot: 0 },
        rots: [0, 90, 180, 270],
        build: () => [
          { t: 'box', a: [-7, -6, 0], b: [7, 6, 11], m: 'wicker', bev: 0.25 },
        ],
      },
    ];
  },
  lines(pick) {
    const out = [
      { id: 'base_cab', area: 'cabinets', label: `Base cabinet (${pick.cab_w || 36}" wide, ${pick.finish || 'white'})` },
      { id: 'desk', area: 'desk', label: 'Built-in work desk' },
      { id: 'shelf', area: 'shelves', label: 'Upper floating shelf', qty: pick.shelves || 2 },
    ];
    if (pick.strip_light) out.push({ id: 'strip_light', area: 'shelves', label: 'Under-shelf warm strip light' });
    if (pick.outlet_box) out.push({ id: 'outlet_box', area: 'desk', label: 'Recessed desk power box' });
    return out;
  },
  checks(pick) {
    const out = [];
    if ((pick.cab_w || 36) >= 42 && (pick.shelves || 2) >= 4) {
      out.push({ thing: 'shelf_4', text: 'Four wide shelves reach close to the sloped ceiling.' });
    }
    return out;
  },
};
