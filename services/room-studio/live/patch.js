import materials from './materials.json' with { type: 'json' };
import { bounds } from './shapes.js';

function check(ok, message = 'Invalid patch') {
  if (!ok) throw new Error(message);
}

const record = o => o && typeof o === 'object' && Object.getPrototypeOf(o) === Object.prototype;
export const safeId = s => typeof s === 'string' && /^[\w.:-]{1,64}$/.test(s) &&
  !(s in Object.prototype) && s !== 'prototype';
const vector = (a, n) => Array.isArray(a) && a.length === n && a.every(Number.isFinite);
const material = m => typeof m === 'string' && (Object.hasOwn(materials, m) || /^paint:#[\da-f]{6}$/i.test(m));

function keys(o, names) {
  check(record(o) && Object.keys(o).every(k => names.includes(k)));
}

function primitive(q) {
  check(record(q) && material(q.m), 'Invalid material');
  if (q.t === 'box' || q.t === 'cyl') {
    keys(q, ['t', 'a', 'b', 'm', q.t === 'box' ? 'bev' : 'r']);
    check(vector(q.a, 3) && vector(q.b, 3));
    if (q.t === 'box') check(q.a.every((x, i) => x < q.b[i]));
    else check(q.a.some((x, i) => x !== q.b[i]));
  } else {
    check(Array.isArray(q.p) && q.p.length <= 64);
    if (q.t === 'prism') {
      keys(q, ['t', 'ax', 'p', 'from', 'to', 'm', 'bev']);
      check(['x', 'y', 'z'].includes(q.ax) && Number.isFinite(q.from) && Number.isFinite(q.to) && q.from < q.to);
      check(q.p.length >= 3 && q.p.every(p => vector(p, 2)));
    } else {
      keys(q, ['t', 'p', 'r', 'm']);
      check(q.t === 'tube' && q.p.length >= 2 && q.p.every(p => vector(p, 3)));
    }
  }
  if (q.t === 'cyl' || q.t === 'tube') check(Number.isFinite(q.r) && q.r > 0);
  if (Object.hasOwn(q, 'bev')) check(Number.isFinite(q.bev) && q.bev >= 0 && q.bev <= 1);
}

export function validatePatch(patch, room) {
  keys(patch, ['paint', 'add', 'hide']);
  const { paint = {}, add = [], hide = [] } = patch;
  check(record(paint) && Array.isArray(add) && Array.isArray(hide) && hide.every(safeId));
  const ids = new Set(hide);
  check(ids.size === hide.length);
  for (const [id, colors] of Object.entries(paint)) {
    check(safeId(id) && !ids.has(id) && record(colors) && Object.keys(colors).length);
    for (const [name, value] of Object.entries(colors)) {
      check(safeId(name) && Object.hasOwn(materials, name) && material(value), 'Unknown material');
    }
    ids.add(id);
  }
  let count = 0;
  for (const t of add) {
    keys(t, ['id', 'label', 'prims']);
    check(safeId(t.id) && !ids.has(t.id) && typeof t.label === 'string' && t.label.trim() &&
      t.label.length <= 100 && !/[<>\x00-\x1f]/.test(t.label));
    ids.add(t.id);
    check(Array.isArray(t.prims) && t.prims.length);
    count += t.prims.length;
    check(count <= 40, 'Too many prims');
    for (const q of t.prims) {
      primitive(q);
      if (!room) continue;
      const [[x,y,z],[X,Y,Z]] = bounds([q]);
      check(x >= 0 && y >= 0 && z >= 0 && X <= room.size.wall && Y <= room.size.depth &&
        Z <= Math.min(room.ceil(x), room.ceil(X)), 'Outside room');
    }
  }
  check(ids.size <= 120);
  return patch;
}

export function applyPatch(room, scene, patch) {
  const { paint = {}, add = [], hide = [] } = validatePatch(patch, room);
  const things = new Map(scene.things.map(t => [t.id, t]));
  for (const id of hide) {
    const t = things.get(id);
    check(t && !['shell', 'fixed', 'duct'].includes(t.group), 'Cannot hide this thing');
    things.delete(id);
  }
  for (const [id, colors] of Object.entries(paint)) {
    const t = things.get(id);
    check(t, 'Unknown thing');
    const used = new Set(t.prims.map(q => q.m.split(':')[0]));
    check(Object.keys(colors).every(m => used.has(m)), 'Material missing on thing');
    things.set(id, { ...t, prims: t.prims.map(q => ({ ...q, m: colors[q.m.split(':')[0]] ?? q.m })) });
  }
  for (const t of add) {
    check(!things.has(t.id), 'Duplicate thing');
    things.set(t.id, { ...t, group: 'extra', movable: false, box: bounds(t.prims) });
  }
  scene.things = [...things.values()];
  return scene;
}
