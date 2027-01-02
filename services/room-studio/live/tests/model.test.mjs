// node --test tests/model.test.mjs
// ROOM_FILE=/path/room.mjs runs it against another room (its prices.json beside it); the default is example/room.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { build, price, normalize, encode, decode, settle, place, nextPin } from '../model.js';
import { aabb, boxes } from '../shapes.js';

const file = process.env.ROOM_FILE || new URL('../example/room.mjs', import.meta.url).pathname;
const room = (await import(pathToFileURL(file))).default;
const prices = JSON.parse(readFileSync(file.replace(/room\.mjs$/, 'prices.json'), 'utf8'));

const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const values = (o) => (o.type === 'choice' ? o.choices.map((c) => c.id) : o.type === 'toggle' ? [true, false]
  : Array.from({ length: Math.floor((o.max - o.min) / (o.step || 1)) + 1 }, (_, i) => o.min + i * (o.step || 1)));

function randomState(r) {
  const pick = {};
  for (const o of room.options) if (r() < 0.55) { const v = values(o); pick[o.id] = v[Math.floor(r() * v.length)]; }
  const p = settle(room, pick), at = {}, S = new Map(room.surfaces(p).map((s) => [s.id, s]));
  for (const it of room.items(p)) {
    if (!it.on.length || r() > 0.45) continue;
    const on = it.on[Math.floor(r() * it.on.length)], s = S.get(on), rots = it.rots || [0];
    at[it.id] = { on, u: r() * (s ? s.w : 100) * 1.1 - 3, v: r() * (s ? s.h : 100) * 1.1 - 3, rot: rots[Math.floor(r() * rots.length)] };
  }
  const pins = Array.from({ length: Math.floor(r() * 3) }, (_, i) => ({ n: i + 1, thing: 'base', p: [r() * 100, r() * 30, r() * 40], text: 'look here' }));
  return { v: 1, pick, at, pins };
}

const ceilAt = (x) => room.ceil(x);
const worldBox = (t, p) => {            // box of a prim in the room (items: prims sit around their own origin)
  const [lo, hi] = aabb(p);
  if (!t.at) return { lo, hi };
  const a = (t.at.rot * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), pts = [];
  for (const x of [lo[0], hi[0]]) for (const y of [lo[1], hi[1]]) for (const z of [lo[2], hi[2]]) pts.push([x * c - y * s + t.at.pos[0], x * s + y * c + t.at.pos[1], z + t.at.pos[2]]);
  return { lo: [0, 1, 2].map((i) => Math.min(...pts.map((q) => q[i]))), hi: [0, 1, 2].map((i) => Math.max(...pts.map((q) => q[i]))) };
};
const points = (t, p) => {             // the points of a prim that must stay under the ceiling
  const W = worldBox(t, p);
  if (t.at || !['prism', 'mesh', 'tube'].includes(p.t)) return [[W.lo[0], W.hi[2]]];
  if (p.t === 'mesh') return p.v.map((q) => [q[0], q[2]]);
  if (p.t === 'tube') return p.p.map((q) => [q[0], q[2]]);
  return p.p.map((q) => (p.ax === 'y' ? [q[0], q[1]] : p.ax === 'x' ? [Math.min(p.from, p.to), q[1]] : [q[0], Math.max(p.from, p.to)]));
};
const nums = (o, path = '') => {
  if (typeof o === 'number') assert.ok(Number.isFinite(o), `not a number at ${path}`);
  else if (Array.isArray(o)) o.forEach((v, i) => nums(v, `${path}[${i}]`));
  else if (o && typeof o === 'object') for (const k of Object.keys(o)) nums(o[k], `${path}.${k}`);
};
const fixedJson = (scene) => JSON.stringify(scene.things.filter((t) => t.group === 'fixed' || t.group === 'duct').map((t) => [t.id, t.prims]).sort());
const EXEMPT = new Set(['shell', 'today', 'duct']);
// the boxes of everything that stands in the room (items are placed by their prims, the rest by tight boxes)
const solidsOf = (t) => (t.solid ? t.solid.map(([lo, hi]) => ({ lo, hi })) : t.prims.flatMap((p) => (t.at ? [worldBox(t, p)] : p.t === 'mesh' ? [{ lo: aabb(p)[0], hi: aabb(p)[1] }] : boxes(p).map(([lo, hi]) => ({ lo, hi })))));

function overlaps(scene, tol = 0.1) {
  const list = [];
  for (const t of scene.things) if (!EXEMPT.has(t.group)) for (const b of solidsOf(t)) list.push({ id: t.id, ...b });
  const out = new Set();
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = list[i], b = list[j];
    if (a.id !== b.id && [0, 1, 2].every((k) => a.lo[k] < b.hi[k] - tol && a.hi[k] > b.lo[k] + tol)) out.add([a.id, b.id].sort().join(' x '));
  }
  return [...out];
}

function checkScene(scene, label) {
  nums(scene, label);
  const ids = scene.things.map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length, `${label}: thing ids are not unique`);
  for (const t of scene.things) {
    if (t.group === 'shell') continue;
    for (const p of t.prims) {
      const { lo } = worldBox(t, p);
      if (t.group !== 'duct') {
        assert.ok(lo[0] >= -0.01 && lo[1] >= -0.01, `${label}: ${t.id} goes through the left or back wall`);
        assert.ok(lo[2] >= -0.01, `${label}: ${t.id} goes through the floor`);
        for (const [x, z] of points(t, p)) assert.ok(z <= ceilAt(x) + 0.01, `${label}: ${t.id} is above the ceiling (${z} at x ${x})`);
      }
    }
  }
  for (const pr of scene.problems) assert.ok(pr && typeof pr.text === 'string' && typeof pr.thing === 'string', `${label}: bad problem`);
  // items that found a place do not overlap each other or anything fixed
  const items = scene.things.filter((t) => t.movable), none = new Set(scene.problems.filter((q) => /no place/.test(q.text)).map((q) => q.thing));
  for (const it of items) if (!none.has(it.id)) {
    for (const o of items) if (o.id < it.id && !none.has(o.id)) assert.ok(![0, 1, 2].every((k) => it.box[0][k] < o.box[1][k] - 0.1 && it.box[1][k] > o.box[0][k] + 0.1), `${label}: ${it.id} overlaps ${o.id}`);
    for (const t of scene.things) if (!t.movable && !EXEMPT.has(t.group)) for (const { lo, hi } of solidsOf(t)) {
      assert.ok(![0, 1, 2].every((k) => it.box[0][k] < hi[k] - 0.1 && it.box[1][k] > lo[k] + 0.1), `${label}: ${it.id} overlaps ${t.id}`);
    }
  }
}

const baseline = fixedJson(build(room, {}));

test('every option, every value, one at a time', () => {
  let n = 0;
  for (const o of room.options) for (const v of values(o)) {
    const s = build(room, { v: 1, pick: { [o.id]: v } });
    checkScene(s, `${o.id}=${v}`);
    assert.equal(fixedJson(s), baseline, `${o.id}=${v}: fixed things changed`);
    n++;
  }
  console.log(`  ${n} single picks built`);
});

test('the looks', () => {
  for (const l of room.looks) {
    const s = build(room, { v: 1, pick: l.pick });
    checkScene(s, `look ${l.id}`);
    assert.equal(fixedJson(s), baseline, `look ${l.id}: fixed things changed`);
    assert.deepEqual(overlaps(s), [], `look ${l.id}: things overlap`);
  }
});

test('2000 random states', () => {
  const r = rng(7), times = [];
  const priceIds = new Set();
  for (let i = 0; i < 2000; i++) {
    const st = randomState(r), t0 = performance.now(), s = build(room, st);
    times.push(performance.now() - t0);
    checkScene(s, `random #${i} ${JSON.stringify({ pick: st.pick, at: st.at })}`);
    assert.equal(fixedJson(s), baseline, `random #${i}: fixed things changed`);
    const settled = settle(room, s.pick);
    assert.deepEqual(room.fix(settled).pick, settled, `random #${i}: fix is not stable`);
    for (const l of s.lines) {
      priceIds.add(l.id);
      assert.ok(areaIds.has(l.area), `random #${i}: line ${l.id} has unknown area ${l.area}`);
    }
    const pr = price(room, prices, st);
    assert.ok(Number.isFinite(pr.total));
    assert.deepEqual(pr.lines.map((l) => l.area), s.lines.map((l) => l.area), `random #${i}: price did not pass area through`);
  }
  for (const id of priceIds) assert.ok(id in prices, `prices.json has no entry for "${id}"`);
  times.sort((a, b) => a - b);
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  console.log(`  build ms over 2000 random states (cold): mean ${mean.toFixed(2)}, p95 ${times[1899].toFixed(2)}, max ${times[1999].toFixed(2)}`);
  assert.ok(mean < 15, 'build is slower than 15 ms on average');
});

test('normalize, encode and decode', () => {
  const r = rng(11);
  for (let i = 0; i < 300; i++) {
    const st = randomState(r), n = normalize(room, st);
    assert.deepEqual(normalize(room, n), n, 'normalize is not idempotent');
    assert.deepEqual(decode(encode(n)), n, 'round trip failed');
    assert.ok(/^[A-Za-z0-9_-]*$/.test(encode(n)));
  }
  const junk = normalize(room, { v: 9, pick: { nonsense: 1, [room.options[0].id]: { x: 1 } }, at: { nothing: { on: 'x', u: 1, v: 1 }, __proto__: 5 }, pins: Array(50).fill({ n: 1, p: [1, 2, 3], text: 'x'.repeat(900) }) });
  assert.deepEqual(junk.pick, {});
  assert.equal(junk.pins.length, 20);
  assert.equal(new Set(junk.pins.map((p) => p.n)).size, 20);
  assert.ok(junk.pins.every((p) => p.text.length === 500));
  const gapPins = normalize(room, { pins: [{ n: 2, p: [1, 2, 3], text: 'a' }, { n: 2, p: [4, 5, 6], text: 'b' }] }).pins;
  assert.deepEqual(gapPins.map((p) => p.n), [2, 1]);
  assert.equal(nextPin([{ n: 2 }], 2), 1);
  assert.equal(nextPin([{ n: 999 }], 1000), 1);
  const nasty = [null, undefined, 5, [], {}, 'x', '', '%%%', '====', 'AAAA', 'a'.repeat(100000), '#d=', '#d=!!', 'eyJwaWNrIjoxfQ', 'W10', 'bnVsbA', 'e30',
    'eyJfX3Byb3RvX18iOnsieCI6MX19', '/w', 'eyJ2IjoxLCJwaWNrIjp7ImJhc2UiOiIkeyJ9', encode({ pick: { base: 'x'.repeat(5000) } }), btoa('{"pins":"no"}'), '\u0000\ud800'];
  for (const t of nasty) {
    const d = decode(t);
    assert.equal(d.v, 1);
    assert.doesNotThrow(() => normalize(room, d));
    assert.doesNotThrow(() => build(room, d));
  }
  assert.equal({}.x, undefined, 'prototype was touched');
});

test('place keeps an item on a legal spot', () => {
  const p = settle(room, {}), r = rng(3), S = room.surfaces(p), items = room.items(p).filter((i) => i.on.length);
  for (let i = 0; i < 200; i++) {
    const it = items[Math.floor(r() * items.length)], on = it.on.find((id) => S.some((s) => s.id === id)) || it.on[0], s = S.find((q) => q.id === on);
    const res = place(room, p, {}, it.id, { on, u: r() * (s ? s.w : 50), v: r() * (s ? s.h : 50), rot: 0 });
    assert.ok(res && Number.isFinite(res.u) && Number.isFinite(res.v));
    if (!res.none) assert.equal(place(room, p, {}, it.id, res).ok, true, `${it.id}: the answer of place is not a legal spot`);
  }
  assert.equal(place(room, p, {}, 'no-such-item', { on: 'floor', u: 1, v: 1, rot: 0 }), null);
});

test('prices.json has an entry for every price id', () => {
  for (const [id, v] of Object.entries(prices)) assert.ok(v && (v.amount === null || Number.isFinite(v.amount)), `bad amount for ${id}`);
  const empty = Object.fromEntries(Object.keys(prices).map((k) => [k, { amount: null }]));
  const pr = price(room, empty, {});
  assert.equal(pr.total, 0);
  assert.equal(pr.open.length, pr.lines.length);
});

const areaIds = new Set((room.areas || []).map((a) => a.id));

test('walk, areas, and area fields match the contract', () => {
  assert.ok(room.walk && Number.isFinite(room.walk.eye) && room.walk.eye > 0, 'walk.eye');
  assert.ok(Array.isArray(room.walk.floor) && room.walk.floor.length > 0, 'walk.floor');
  for (const r of room.walk.floor) {
    assert.equal(r.length, 4);
    assert.ok(r.every(Number.isFinite) && r[0] < r[2] && r[1] < r[3], `bad floor rect ${r}`);
    assert.ok(r[0] >= 0 && r[1] >= 0 && r[2] <= room.size.wall && r[3] <= room.size.depth, `floor rect outside room ${r}`);
  }
  const onFloor = ([x, y]) => room.walk.floor.some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1);
  assert.ok(Array.isArray(room.areas) && room.areas.length > 0, 'areas');
  assert.equal(areaIds.size, room.areas.length, 'area ids are unique');
  assert.ok(areaIds.has(room.walk.start), `walk.start ${room.walk.start} is not in areas`);
  const pick0 = settle(room, {});
  const items0 = room.items(pick0);
  for (const a of room.areas) {
    assert.ok(a.id && a.label && a.blurb, `area ${a.id} needs id, label, blurb`);
    assert.ok(Array.isArray(a.at) && a.at.length === 2 && a.at.every(Number.isFinite) && onFloor(a.at), `area ${a.id} at is not on walkable floor`);
    assert.ok(Array.isArray(a.look) && a.look.length === 3 && a.look.every(Number.isFinite), `area ${a.id} look`);
    const mk = typeof a.mark === 'function' ? a.mark(pick0) : a.mark;
    assert.ok(Array.isArray(mk) && mk.length === 3 && mk.every(Number.isFinite), `area ${a.id} mark`);
    assert.equal(typeof a.things, 'function', `area ${a.id} things`);
    assert.ok(room.options.some((o) => o.area === a.id) || items0.some((it) => it.area === a.id), `area ${a.id} has no options or items`);
  }
  for (const o of room.options) {
    assert.equal(o.section, undefined, `option ${o.id} still has section`);
    assert.ok(areaIds.has(o.area), `option ${o.id} has unknown area ${o.area}`);
  }
  for (const it of items0) assert.ok(areaIds.has(it.area), `item ${it.id} has unknown area ${it.area}`);
});

test('a thing with its own solid boxes only blocks there', () => {
  const mk = (solid, group = 'duct') => build({ id: 't', size: { wall: 100, depth: 100 }, ceil: () => 96, options: [], looks: [], lines: () => [],
    surfaces: () => [{ id: 'floor', label: 'Floor', plane: 'floor', origin: [0, 0, 0], u: [1, 0, 0], v: [0, 1, 0], w: 100, h: 100 }],
    things: () => [{ id: 'bend', label: 'Bend', group, movable: false, box: [[0, 0, 0], [50, 50, 50]], prims: [{ t: 'box', a: [0, 0, 0], b: [50, 50, 50], m: 'foil' }], ...(solid ? { solid } : {}) }],
    items: () => [{ id: 'rack', label: 'Rack', size: [10, 10, 10], on: ['floor'], home: { on: 'floor', u: 40, v: 40, rot: 0 }, build: () => [{ t: 'box', a: [-5, -5, 0], b: [5, 5, 10], m: 'black' }] }] }, { v: 1 });
  assert.equal(mk().problems.length, 1);
  assert.equal(mk([[[0, 0, 0], [20, 50, 50]]]).problems.length, 0);
  assert.equal(mk([[[30, 30, 0], [50, 50, 50]]]).problems.length, 1);
  assert.deepEqual(overlaps(mk([[[0, 0, 0], [20, 50, 50]]], 'fixed')), []);
});
