// Helpers that return primitives of the scene list (plain JSON). Inches: x along the wall, y out from it, z up.
export const box = (x0, x1, y0, y1, z0, z1, m = 'paint', bev = 0) => ({ t: 'box', a: [x0, y0, z0], b: [x1, y1, z1], m, bev });
export const prism = (p, from, to, m = 'paint', ax = 'y', bev = 0) => ({ t: 'prism', ax, p, from, to, m, bev });
export const cyl = (a, b, r, m = 'black') => ({ t: 'cyl', a, b, r, m });
export const tube = (p, r, m = 'duct') => ({ t: 'tube', p, r, m });
export const mesh = (v, f, m = 'paint', bev = 0) => ({ t: 'mesh', v, f, m, bev });

const lohi = (pts, grow = 0) => {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], p[i]); hi[i] = Math.max(hi[i], p[i]); }
  return [lo.map((n) => n - grow), hi.map((n) => n + grow)];
};

/** Exact bounding box of a prim: [[x0,y0,z0],[x1,y1,z1]]. */
export function aabb(p) {
  switch (p.t) {
    case 'box': return lohi([p.a, p.b]);
    case 'cyl': {
      const d = p.a.map((n, i) => p.b[i] - n), len = Math.hypot(...d) || 1;
      const [lo, hi] = lohi([p.a, p.b]);
      return [lo.map((n, i) => n - p.r * Math.sqrt(Math.max(0, 1 - (d[i] / len) ** 2))),
        hi.map((n, i) => n + p.r * Math.sqrt(Math.max(0, 1 - (d[i] / len) ** 2)))];
    }
    case 'tube': return lohi(p.p, p.r);
    case 'mesh': return lohi(p.v);
    case 'prism': {
      const f = { y: (q, t) => [q[0], t, q[1]], x: (q, t) => [t, q[0], q[1]], z: (q, t) => [q[0], q[1], t] }[p.ax];
      return lohi(p.p.flatMap((q) => [f(q, p.from), f(q, p.to)]));
    }
    default: return [[0, 0, 0], [0, 0, 0]];
  }
}

export const bounds = (prims) => lohi(prims.flatMap(aabb));

const cut = (pts, edge, ge) => {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length], pin = ge ? p[0] >= edge : p[0] <= edge, qin = ge ? q[0] >= edge : q[0] <= edge;
    if (pin) out.push(p);
    if (pin !== qin) out.push([edge, p[1] + ((edge - p[0]) / (q[0] - p[0])) * (q[1] - p[1])]);
  }
  return out;
};

/** Tight boxes of a prim for collisions: a tube gives one box per segment, a sloped prism one per 3 inch strip. */
export function boxes(p, step = 3) {
  if (p.t === 'tube') return p.p.slice(1).map((q, i) => aabb({ ...p, p: [p.p[i], q] }));
  const slanted = p.t === 'prism' && p.p.some((q, i) => { const r = p.p[(i + 1) % p.p.length]; return q[0] !== r[0] && q[1] !== r[1]; });
  if (!slanted) return [aabb(p)];
  const xs = p.p.map((q) => q[0]), a = Math.min(...xs), b = Math.max(...xs), n = Math.max(1, Math.ceil((b - a) / step)), out = [];
  const to = { y: (u, v, t) => [u, t, v], x: (u, v, t) => [t, u, v], z: (u, v, t) => [u, v, t] }[p.ax];
  for (let i = 0; i < n; i++) {
    const pts = cut(cut(p.p, a + ((b - a) * i) / n, true), a + ((b - a) * (i + 1)) / n, false);
    if (pts.length) out.push(lohi(pts.flatMap((q) => [to(q[0], q[1], p.from), to(q[0], q[1], p.to)])));
  }
  return out;
}

/** A thing of the scene list; `box` is computed from its prims. */
export const thing = (id, label, group, prims, extra = {}) => ({ id, label, group, movable: false, box: bounds(prims), prims, ...extra });

/** Knobs and pulls at a door or drawer face (y = the face). vert: the pull stands up. */
export function knob(style, x, y, z, vert = false) {
  if (!style || style === 'none') return [];
  const m = { 'black-knob': 'black', 'black-pull': 'black', 'steel-pull': 'steel', 'brass-knob': 'brass' }[style] || 'black';
  if (style.endsWith('knob')) return [cyl([x, y, z], [x, y + 0.8, z], 0.25, m), cyl([x, y + 0.7, z], [x, y + 1.15, z], 0.58, m)];
  const h = 2.5, a = vert ? [x, y + 1.1, z - h] : [x - h, y + 1.1, z], b = vert ? [x, y + 1.1, z + h] : [x + h, y + 1.1, z];
  return [cyl(a, b, 0.22, m), cyl([a[0], y, a[2]], a, 0.15, m), cyl([b[0], y, b[2]], b, 0.15, m)];
}

/**
 * Shaker front from x0 to x1, z0 to top (a number, or a function of x for a sloped top), standing on y (its back).
 * o: {m, hw:{style,x,z,vert}, flat}
 */
export function front(x0, x1, z0, top, y, o = {}) {
  const m = o.m || 'paint', T = 0.75, s = 2.1, a = x0 + 0.06, b = x1 - 0.06, zb = z0 + 0.06;
  const f = typeof top === 'function' ? top : () => top, ft = (x) => f(x) - 0.06;
  const tilt = typeof top === 'function' ? Math.hypot(1, (f(b) - f(a)) / (b - a)) : 1;
  const out = [];
  if (o.flat) out.push(prism([[a, zb], [b, zb], [b, ft(b)], [a, ft(a)]], y, y + T, m, 'y', 0.06));
  else {
    const P = (p, to = y + T) => out.push(prism(p, y, to, m, 'y', 0.05));
    P([[a, zb], [a + s, zb], [a + s, ft(a + s)], [a, ft(a)]]);
    P([[b - s, zb], [b, zb], [b, ft(b)], [b - s, ft(b - s)]]);
    P([[a + s, zb], [b - s, zb], [b - s, zb + s], [a + s, zb + s]]);
    P([[a + s, ft(a + s) - s * tilt], [b - s, ft(b - s) - s * tilt], [b - s, ft(b - s)], [a + s, ft(a + s)]]);
    P([[a + s, zb + s], [b - s, zb + s], [b - s, ft(b - s) - s * tilt], [a + s, ft(a + s) - s * tilt]], y + T - 0.4);
  }
  if (o.hw) out.push(...knob(o.hw.style, o.hw.x, y + T, o.hw.z, o.hw.vert));
  return out;
}

/** Drawer: front, pull and the box behind it (it slides with the front). y = back of the front. */
export function drawer(x0, x1, z0, z1, y, o = {}) {
  const depth = o.depth || 20, m = o.m || 'paint', zt = z1 - 1.2;
  const out = front(x0, x1, z0, z1, y, { m, flat: z1 - z0 < 7, hw: o.style && { style: o.style, x: (x0 + x1) / 2, z: (z0 + z1) / 2 } });
  const xa = x0 + 1.5, xb = x1 - 1.5, yb = y - depth;
  out.push(box(xa, xa + 0.5, yb, y, z0 + 1, zt, 'inside'), box(xb - 0.5, xb, yb, y, z0 + 1, zt, 'inside'),
    box(xa + 0.5, xb - 0.5, yb, yb + 0.5, z0 + 1, zt, 'inside'), box(xa + 0.5, xb - 0.5, yb, y, z0 + 1, z0 + 1.5, 'inside'));
  return out;
}

/** Carcass between x0 and x1: two sides, a top that may follow the slope, a bottom. o: {d, z0, top, m, back, bottom}. */
export function carcass(x0, x1, o) {
  const T = 0.75, d = o.d, z0 = o.z0, m = o.m || 'paint', f = typeof o.top === 'function' ? o.top : () => o.top;
  const side = (a) => prism([[a, z0], [a + T, z0], [a + T, f(a + T)], [a, f(a)]], 0, d, m, 'y', 0.03);
  const out = [side(x0), side(x1 - T),
    prism([[x0 + T, f(x0 + T) - T], [x1 - T, f(x1 - T) - T], [x1 - T, f(x1 - T)], [x0 + T, f(x0 + T)]], 0, d, m, 'y', 0.03)];
  if (o.bottom !== false) out.push(box(x0 + T, x1 - T, 0, d, z0, z0 + T, m, 0.03));
  if (o.back) out.push(prism([[x0 + T, z0 + T], [x1 - T, z0 + T], [x1 - T, f(x1 - T) - T], [x0 + T, f(x0 + T) - T]], 0, 0.25, 'inside'));
  return out;
}

/** Louvered grille. face 'y': on a face that looks along +y, a0..a1 is x; face 'x': looks along +x, a0..a1 is y. `at` = the face. */
export function grille(a0, a1, at, z0, z1, face = 'y') {
  const out = [face === 'y' ? box(a0, a1, at, at + 0.3, z0, z1, 'plastic', 0.05) : box(at, at + 0.3, a0, a1, z0, z1, 'plastic', 0.05)];
  for (let i = 0; i < Math.floor((z1 - z0 - 0.7) / 0.5); i++) {
    const za = z0 + 0.42 + i * 0.5, zb = za + 0.26;
    out.push(face === 'y' ? box(a0 + 0.5, a1 - 0.5, at + 0.28, at + 0.34, za, zb, 'black') : box(at + 0.28, at + 0.34, a0 + 0.5, a1 - 0.5, za, zb, 'black'));
  }
  return out;
}

/** Wall outlet plate, n receptacles, back on y, centered on x and z. */
export function outlet(x, y, z, n = 2) {
  const w = n === 1 ? 2.75 : 4.56, out = [box(x - w / 2, x + w / 2, y, y + 0.22, z - 2.25, z + 2.25, 'plastic', 0.06)];
  for (let k = 0; k < n; k++) {
    const c = x + (k - (n - 1) / 2) * 1.81;
    out.push(box(c - 0.66, c + 0.66, y + 0.2, y + 0.3, z - 1.31, z + 1.31, 'trim', 0.03));
    for (const v of [z - 0.68, z + 0.62]) for (const q of [-0.25, 0.25]) out.push(box(c + q - 0.04, c + q + 0.04, y + 0.29, y + 0.32, v - 0.02, v + 0.32, 'black'));
  }
  return out;
}
