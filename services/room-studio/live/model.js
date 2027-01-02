// The engine: choices -> scene list. Pure functions, no DOM, no three.js. See docs/live-room.md.
// How it reads the room beyond the contract text:
// - the option with id `today` switches `room.today()` on; things in the groups `shell` and `today` never block items;
// - a thing or an item may carry `lights:[...]` (an item's are in its own coordinates); `fix` runs on the settled pick;
// - an item with `on: []` is not there for this pick (its spot in the state is kept); `item.build` gets {on, plane, surface};
// - `lines(pick, at)` and `checks(pick, at, scene)` get the settled pick and where every item stands;
// - `build` also returns `pick`, `at` and `lines`; a state's spot for an item that does not fit becomes the nearest one that does.
// The context of the last pick is cached per room object: do not change a room after its first build.
import { aabb, bounds, boxes } from './shapes.js';
import { applyPatch, validatePatch } from './patch.js';

function extra(room, state) {
  if (state.extra !== undefined) {
    try {
      return { extra: validatePatch(state.extra, room) };
    } catch {
      // A broken link must still open the room.
    }
  }
  return {};
}

const EPS = 0.1;
const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const fin = (n) => typeof n === 'number' && Number.isFinite(n);
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const r2 = (n) => Math.round(n * 100) / 100 + 0;   // + 0: no -0

// ---------------------------------------------------------------- options and state

export const defaults = (room) => Object.fromEntries(room.options.map((o) => [o.id, o.default]));

function coerce(o, v) {
  if (o.type === 'choice') return o.choices.some((c) => c.id === v) ? v : o.default;
  if (o.type === 'toggle') return typeof v === 'boolean' ? v : o.default;
  if (!fin(v)) return o.default;
  const n = clamp(o.min + Math.round((v - o.min) / (o.step || 1)) * (o.step || 1), o.min, o.max);
  return Math.round(n * 1e6) / 1e6;
}

/** Every option with a value; an option whose `when` is false is put back to its default. */
export function settle(room, raw) {
  const cur = defaults(room);
  if (isObj(raw)) for (const o of room.options) if (Object.hasOwn(raw, o.id)) cur[o.id] = coerce(o, raw[o.id]);
  for (const o of room.options) if (o.when && !o.when(cur)) cur[o.id] = o.default;
  return cur;
}

const sameSpot = (a, b) => a.on === b.on && a.u === b.u && a.v === b.v && a.rot === b.rot;

export function nextPin(pins, want = 1) {
  const used = pins instanceof Set ? pins : new Set((pins || []).map((p) => p.n));
  let n = Math.round(clamp(fin(want) ? want : 1, 1, 999));
  if (!used.has(n)) return n;
  n = 1;
  while (used.has(n)) n++;
  return n;
}

/** The canonical small form of a state. Unknown keys go, numbers are clamped, values equal to the default go. */
export function normalize(room, state) {
  const s = isObj(state) ? state : {}, raw = isObj(s.pick) ? s.pick : {}, pick = {};
  for (const o of room.options) {
    if (!Object.hasOwn(raw, o.id)) continue;
    const v = coerce(o, raw[o.id]);
    if (v !== o.default) pick[o.id] = v;
  }
  const at = {}, rawAt = isObj(s.at) ? s.at : {};
  for (const it of room.items(settle(room, pick))) {
    const a = rawAt[it.id];
    if (!Object.hasOwn(rawAt, it.id) || !isObj(a) || typeof a.on !== 'string' || !fin(a.u) || !fin(a.v)) continue;
    if (it.on.length ? !it.on.includes(a.on) : a.on.length > 40) continue;
    const rots = it.rots || [0], e = { on: a.on, u: r2(clamp(a.u, -1e4, 1e4)), v: r2(clamp(a.v, -1e4, 1e4)), rot: rots.includes(a.rot) ? a.rot : rots[0] };
    if (!sameSpot(e, it.home)) at[it.id] = e;
  }
  const pins = [], usedPins = new Set();
  if (Array.isArray(s.pins)) {
    for (const q of s.pins) {
      if (pins.length >= 20) break;
      if (!isObj(q) || !Array.isArray(q.p) || q.p.length !== 3 || !q.p.every(fin)) continue;
      const n = nextPin(usedPins, fin(q.n) ? q.n : pins.length + 1);
      usedPins.add(n);
      pins.push({
        n,
        thing: typeof q.thing === 'string' ? q.thing.replace(/[^\w.:-]/g, '').slice(0, 64) : '',
        p: q.p.map((n) => r2(clamp(n, -2000, 2000))),
        text: typeof q.text === 'string' ? q.text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 500) : '',
      });
    }
  }
  return { v: 1, pick, at, pins, ...extra(room, s) };
}

const toB64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** The pick after someone chooses `value`. An option's `with(value)` names what has to change along with it, so the newest choice wins. */
export function choose(room, pick, id, value) {
  const o = room.options.find((q) => q.id === id);
  return { ...pick, ...o.with?.(value), [id]: value };
}

/** True when the room's rules undo that choice at once. */
export function refused(room, pick, id, value) {
  const p = settle(room, choose(room, pick, id, value));
  return Boolean(room.fix) && settle(room, room.fix({ ...p }).pick)[id] !== value;
}

/** URL-safe text of a state, for `#d=...`. */
export const encode = (state) => toB64(new TextEncoder().encode(JSON.stringify(state)));

/** Text -> a plain state shape. Never throws; anything unreadable gives an empty state. Run `normalize` on the result. */
export function decode(text) {
  const empty = { v: 1, pick: {}, at: {}, pins: [] };
  try {
    if (typeof text !== 'string' || text.length > 60000) return empty;
    let t = text.replace(/^#?d=/, '');
    if (!/^[A-Za-z0-9_-]*$/.test(t)) return empty;
    t = t.replace(/-/g, '+').replace(/_/g, '/');
    while (t.length % 4) t += '=';
    const j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(t), (c) => c.charCodeAt(0))));
    if (!isObj(j)) return empty;
    return { v: 1, pick: isObj(j.pick) ? j.pick : {}, at: isObj(j.at) ? j.at : {}, pins: Array.isArray(j.pins) ? j.pins.slice(0, 40) : [], ...extra(null, j) };
  } catch {
    return empty;
  }
}

// ---------------------------------------------------------------- the room for one pick

const shellCache = new WeakMap(), ctxCache = new WeakMap();

function context(room, pick) {
  const key = JSON.stringify(pick), hit = ctxCache.get(room);
  if (hit && hit.key === key) return hit;
  if (!shellCache.has(room)) shellCache.set(room, room.shell ? room.shell() : []);
  const things = [...shellCache.get(room), ...(pick.today && room.today ? room.today() : []), ...room.things(pick)];
  const solids = [];
  for (const t of things) {
    if (t.group === 'shell' || t.group === 'today') continue;
    // `solid`: boxes a thing brings itself, where the box around a prim is much too big (a pipe with a bend).
    for (const p of t.solid ? [t.solid] : t.prims) {
      for (const [lo, hi] of t.solid ? p : boxes(p)) solids.push({ id: t.id, x0: lo[0], y0: lo[1], z0: lo[2], x1: hi[0], y1: hi[1], z1: hi[2] });
    }
  }
  const surf = new Map(room.surfaces(pick).map((s) => [s.id, s]));
  const items = room.items(pick).filter((i) => i.on && i.on.length);
  const c = { key, room, pick, things, solids, surf, items, byId: new Map(items.map((i) => [i.id, i])), near: new Map() };
  ctxCache.set(room, c);
  return c;
}

const worldOf = (S, u, v) => [0, 1, 2].map((i) => S.origin[i] + u * S.u[i] + v * S.v[i]);

function limits(S, it, rot) {
  const wall = S.plane === 'wall', [w, d, h] = it.size, sw = wall ? w : rot % 180 ? d : w, sd = wall ? h : rot % 180 ? w : d;
  return { u0: sw / 2, u1: S.w - sw / 2, v0: sd / 2, v1: S.h - sd / 2, sw, sd };
}

function itemBox(S, it, a) {
  const [w, d, h] = it.size, p = worldOf(S, a.u, a.v);
  if (S.plane === 'wall') return { x0: p[0] - w / 2, x1: p[0] + w / 2, y0: p[1], y1: p[1] + d, z0: p[2] - h / 2, z1: p[2] + h / 2, pos: p };
  const sw = a.rot % 180 ? d : w, sd = a.rot % 180 ? w : d;
  return { x0: p[0] - sw / 2, x1: p[0] + sw / 2, y0: p[1] - sd / 2, y1: p[1] + sd / 2, z0: p[2], z1: p[2] + h, pos: p };
}

const hit = (a, b) => a.x0 < b.x1 - EPS && a.x1 > b.x0 + EPS && a.y0 < b.y1 - EPS && a.y1 > b.y0 + EPS && a.z0 < b.z1 - EPS && a.z1 > b.z0 + EPS;

/** null when the item fits there, else why not: surface, outside, headroom, overlap. */
function probe(c, it, sid, u, v, rot, others) {
  const S = c.surf.get(sid);
  if (!S || !it.on.includes(sid)) return 'surface';
  const L = limits(S, it, rot), e = 1e-6, wall = S.plane === 'wall';
  if (u < L.u0 - e || u > L.u1 + e || v < L.v0 - e || v > L.v1 + e) return 'outside';
  if (S.headroom) {
    const need = wall ? it.size[2] / 2 : it.size[2];
    for (const a of [-1, 0, 1]) for (const b of wall ? [0] : [-1, 0, 1]) if (S.headroom(u + (a * L.sw) / 2, v + (b * L.sd) / 2) < need - e) return 'headroom';
  }
  const bx = itemBox(S, it, { u, v, rot });
  let list = c.solids;
  if (!wall) {
    const k = bx.z0 + '|' + bx.z1;
    if (!c.near.has(k)) c.near.set(k, c.solids.filter((s) => s.z1 > bx.z0 + EPS && s.z0 < bx.z1 - EPS));
    list = c.near.get(k);
  }
  for (const s of list) if (hit(bx, s)) return 'overlap';
  for (const o of others) if (hit(bx, o)) return 'overlap';
  return null;
}

const OFFSETS = (() => {
  const a = [];
  for (let dx = -30; dx <= 30; dx++) for (let dy = -30; dy <= 30; dy++) if (Math.hypot(dx, dy) <= 30) a.push([dx, dy, Math.hypot(dx, dy)]);
  return a.sort((p, q) => p[2] - q[2]);
})();

/** Where an item goes when it is wanted at `want`: there if it fits, else the nearest spot that does. */
function fit(c, it, want, others) {
  const rots = it.rots || [0], rot0 = rots.includes(want?.rot) ? want.rot : rots[0], home = it.home;
  let on = want && typeof want.on === 'string' && it.on.includes(want.on) && c.surf.has(want.on) ? want.on : null;
  let u = fin(want?.u) ? want.u : home.u, v = fin(want?.v) ? want.v : home.v, reason = null;
  if (!on) {
    reason = 'surface';
    on = it.on.includes(home.on) && c.surf.has(home.on) ? home.on : it.on.find((s) => c.surf.has(s));
    if (!on) return { on: it.on[0], u, v, rot: rot0, ok: false, none: true, reason };
    if (on === home.on) ({ u, v } = home);
  }
  const first = probe(c, it, on, u, v, rot0, others);
  if (first === null && !reason) return { on, u: r2(u), v: r2(v), rot: rot0, ok: true };
  reason = reason || first;
  const order = [rot0, ...rots.filter((r) => r !== rot0)], S = c.surf.get(on);
  if (first === null) return { on, u: r2(u), v: r2(v), rot: rot0, ok: false, reason };
  for (const [dx, dy] of OFFSETS) {
    for (const rr of order) {
      const L = limits(S, it, rr), uu = clamp(u + dx, L.u0, L.u1), vv = clamp(v + dy, L.v0, L.v1);
      if (probe(c, it, on, uu, vv, rr, others) === null) return { on, u: r2(uu), v: r2(vv), rot: rr, ok: false, reason };
    }
  }
  const from = worldOf(S, u, v);
  let best = null;
  for (const sid of it.on) {
    const T = c.surf.get(sid);
    if (!T) continue;
    const step = Math.max(2, Math.ceil(Math.sqrt((T.w * T.h) / 3000)));
    for (const rr of order) {
      const L = limits(T, it, rr);
      for (let uu = L.u0; uu <= L.u1 + 1e-6; uu += step) {
        for (let vv = L.v0; vv <= L.v1 + 1e-6; vv += step) {
          const d = Math.hypot(...worldOf(T, uu, vv).map((n, i) => n - from[i]));
          if ((!best || d < best.d) && probe(c, it, sid, uu, vv, rr, others) === null) best = { d, on: sid, u: r2(uu), v: r2(vv), rot: rr };
        }
      }
    }
  }
  if (best) return { on: best.on, u: best.u, v: best.v, rot: best.rot, ok: false, reason };
  const L = limits(S, it, rot0);
  return { on, u: r2(clamp(u, L.u0, L.u1)), v: r2(clamp(v, L.v0, L.v1)), rot: rot0, ok: false, none: true, reason };
}

/**
 * Where should item `itemId` go if it is wanted at `want` ({on,u,v,rot})? `at` holds the other items' spots
 * (missing ones stand at home). Returns {on,u,v,rot,ok} (ok false: it was moved to the nearest spot that fits; `none`: no spot fits).
 */
export function place(room, pick, at, itemId, want) {
  const c = context(room, settle(room, pick)), it = c.byId.get(itemId);
  if (!it) return null;
  const others = [];
  for (const o of c.items) {
    if (o === it) continue;
    const a = at?.[o.id] || o.home, S = c.surf.get(a.on);
    if (S) others.push(itemBox(S, o, a));
  }
  return fit(c, it, want, others);
}

const WHY = {
  surface: 'that place is not there any more',
  outside: 'it does not fit on that surface',
  headroom: 'it is too tall for the room there',
  overlap: 'something is in the way',
};

function solve(room, state) {
  const s = normalize(room, state);
  let pick = settle(room, s.pick);
  const notes = [];
  if (room.fix) {
    const r = room.fix({ ...pick });
    pick = settle(room, r.pick);
    notes.push(...(r.notes || []));
  }
  const c = context(room, pick), at = {}, problems = [], boxes = [];
  for (const it of [...c.items.filter((i) => s.at[i.id]), ...c.items.filter((i) => !s.at[i.id])]) {
    const r = fit(c, it, s.at[it.id] || it.home, boxes);
    at[it.id] = { on: r.on, u: r.u, v: r.v, rot: r.rot };
    const S = c.surf.get(r.on);
    if (S) boxes.push(itemBox(S, it, r));
    if (r.none) problems.push({ thing: it.id, text: `${it.label}: there is no place for it.` });
    else if (!r.ok) problems.push({ thing: it.id, text: `${it.label}: ${WHY[r.reason]}, so it went to the nearest place that fits.` });
  }
  return { c, s, pick, notes, at, problems, lines: room.lines ? room.lines(pick, at) : [] };
}

const turn = (p, deg) => {
  const a = (deg * Math.PI) / 180, co = Math.cos(a), si = Math.sin(a);
  return [p[0] * co - p[1] * si, p[0] * si + p[1] * co, p[2]];
};

/** The scene list for a state (plus `pick`, `at` and `lines`: the settled picks, where each item stands, the price lines). */
export function build(room, state) {
  const r = solve(room, state), c = r.c, things = [], lights = [];
  for (const t of c.things) {
    const { lights: l, ...rest } = t;
    things.push({ ...rest, group: t.group || 'other', movable: false });
    if (l) lights.push(...l);
  }
  for (const it of c.items) {
    const a = r.at[it.id], S = c.surf.get(a.on);
    if (!S) continue;
    const bx = itemBox(S, it, a), prims = it.build({ on: a.on, plane: S.plane, surface: S });
    things.push({ id: it.id, label: it.label, group: 'items', ...(it.area !== undefined ? { area: it.area } : {}), movable: true, box: [[bx.x0, bx.y0, bx.z0], [bx.x1, bx.y1, bx.z1]], at: { pos: bx.pos, rot: a.rot }, prims });
    for (const l of it.lights || []) lights.push({ ...l, p: turn(l.p, a.rot).map((n, i) => n + bx.pos[i]), dir: l.dir && turn(l.dir, a.rot) });
  }
  const scene = { things, lights, notes: r.notes, problems: r.problems, pick: r.pick, at: r.at, lines: r.lines };
  if (r.s.extra) {
    try {
      applyPatch(room, scene, r.s.extra);
    } catch (error) {
      scene.problems.push({ thing: '', text: error.message });
    }
  }
  if (room.checks) scene.problems.push(...room.checks(r.pick, r.at, scene));
  return scene;
}

/** Price lines for a state: {lines:[{id,label,qty,amount,sum}], total, open:[ids without an amount]}. */
export function price(room, prices, state) {
  const lines = solve(room, state).lines.map((l) => {
    const a = prices?.[l.id]?.amount, amount = fin(a) ? a : null;
    return { id: l.id, ...(l.area !== undefined ? { area: l.area } : {}), label: l.label, qty: l.qty ?? 1, amount, sum: amount === null ? null : amount * (l.qty ?? 1) };
  });
  return { lines, total: lines.reduce((t, l) => t + (l.sum || 0), 0), open: lines.filter((l) => l.sum === null).map((l) => l.id) };
}

export { aabb, bounds };
