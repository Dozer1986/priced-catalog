/**
 * Tile layout (walls and floors): all lengths in inches. x runs left to right; y is up from the
 * countertop on a wall (so a strip behind a range has negative y) or from the bottom wall on a floor.
 */

import { parseLen } from '../tracker/measure';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface BsArea extends Rect {
  id: string;
  label: string;
  /** Edges that get Schluter trim; on a wall, the other outer edges are caulked (counter, wall, cabinets). */
  trim: { left: boolean; right: boolean; top: boolean; bottom: boolean };
}

/** An outlet/switch box on a wall, or a fixture/curb/flange cutout on a floor. */
export interface BsCutout extends Rect {
  id: string;
  label: string;
  /** Ellipse inscribed in the rect. */
  round?: boolean;
  /** 45-degree chamfer on one corner, measured `size` inches along each side (clamped to min(w, h)). */
  corner?: { at: 'tl' | 'tr' | 'bl' | 'br'; size: number };
  /** Caulk joint around the cutout edges inside the tileable area (e.g. a shower curb). */
  caulk?: boolean;
}

export interface BsSpec {
  tileW: number;
  tileH: number;
  thickness: number;
  joint: number;
  pattern: 'running' | 'stacked' | 'penny';
  /** Left edge of a tile in the first course (from the counter on a wall, or bottom wall on a floor). */
  anchorX: number;
  wastePct: number;
  /** Area one penny-round mesh sheet covers in sq ft (default 1). */
  sheetSqft?: number;
}

export interface Piece extends Rect {
  course: number;
  full: boolean;
  /** Not a plain rectangle: the tile wraps an inside corner of the outline. */
  notched: boolean;
  /** Needs a hole or notch for an outlet box or floor cutout. */
  cutout: boolean;
  parts: Rect[];
}

export interface CutGroup {
  w: number;
  h: number;
  count: number;
  note: string;
}

export interface Layout {
  pieces: Piece[];
  region: Rect[];
  fullTiles: number;
  cutPieces: number;
  groups: CutGroup[];
  tilesUsed: number;
  tilesToBuy: number;
  sheetsUsed: number;
  sheetsToBuy: number;
  sqft: number;
  trimSegments: number[];
  trimSticks: number[][];
  caulkInches: number;
  caulkTubes: number;
  groutCubicInches: number;
  groutGallons: number;
  backerSheets: number;
  thinsetBags: number;
  warnings: string[];
}

/** Schluter JOLLY/RONDEC stock length, 8' 2-1/2" (2.5 m). */
export const TRIM_STICK = 98.5;
/** Saw/tile-cutter kerf allowed between pieces taken from one tile or one trim stick. */
export const KERF = 0.125;
const CAULK_TUBE_IN3 = 10.5 * 1.8047; // 10.5 fl oz tube
const GALLON_IN3 = 231; // Flexcolor CQ: 1 gal is the smallest pail
const BACKER_SHEET_SQFT = 15; // 3x5 ft cement board
const BACKER_WASTE = 1.1; // 10% waste
const THINSET_BOARD_SQFT = 50; // 50 lb bag under cement board (1/4" notch)
const THINSET_TILE_SQFT = 80; // 50 lb bag under tile
const ROUND_SIDES = 48;
const CAULK_SAMPLE_STEP = 0.125;
const MIN_W = 1.5;
const MIN_H = 0.75;
const EPS = 1e-6;
const FULL_TOL = 1 / 32;

const r16 = (v: number) => Math.floor(v * 16 + 1e-6) / 16;
const ceilClean = (v: number) => (v <= EPS ? 0 : Math.ceil(v - 1e-9));

/** Sorted, and two lines a hair apart (decimals: 12.7 + 23.4 is not quite 36.1) count as one. */
const lines = (at: number[]) => [...at].sort((p, q) => p - q).filter((v, i, all) => !i || v - all[i - 1]! > EPS);
const sidesX = (areas: Rect[]) => lines(areas.flatMap((a) => [a.x, a.x + a.w]));
const sidesY = (areas: Rect[]) => lines(areas.flatMap((a) => [a.y, a.y + a.h]));
const covers = (areas: Rect[], x: number, y: number) => areas.some((a) => x >= a.x && x <= a.x + a.w && y >= a.y && y <= a.y + a.h);

/** The stretches between neighbouring lines whose middle passes `keep`, joined where they touch: [from, to]. */
function stretches(at: number[], keep: (middle: number) => boolean): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 1; i < at.length; i++) {
    const from = at[i - 1]!;
    const to = at[i]!;
    if (!keep((from + to) / 2)) continue;
    const last = out[out.length - 1];
    if (last?.[1] === from) last[1] = to;
    else out.push([from, to]);
  }
  return out;
}

function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > EPS && h > EPS ? { x, y, w, h } : null;
}

/** Convex CCW outline of a cutout (rectangle, chamfered rectangle, or 48-gon when round). */
export function cutoutPoly(c: Rect & Pick<BsCutout, 'round' | 'corner'>): [number, number][] {
  const { x, y, w, h } = c;
  if (!(w > 0) || !(h > 0)) return [];
  if (c.round) {
    const cx = x + w / 2;
    const cy = y + h / 2;
    const rx = w / 2;
    const ry = h / 2;
    return Array.from({ length: ROUND_SIDES }, (_, i) => {
      const a = (2 * Math.PI * i) / ROUND_SIDES;
      return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)] as [number, number];
    });
  }
  const s = c.corner ? Math.max(0, Math.min(c.corner.size, w, h)) : 0;
  const raw: [number, number][] =
    s <= EPS || !c.corner
      ? [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
      : c.corner.at === 'bl'
        ? [[x, y + s], [x + s, y], [x + w, y], [x + w, y + h], [x, y + h]]
        : c.corner.at === 'br'
          ? [[x, y], [x + w - s, y], [x + w, y + s], [x + w, y + h], [x, y + h]]
          : c.corner.at === 'tr'
            ? [[x, y], [x + w, y], [x + w, y + h - s], [x + w - s, y + h], [x, y + h]]
            : [[x, y], [x + w, y], [x + w, y + h], [x + s, y + h], [x, y + h - s]];
  // Drop consecutive duplicates when a chamfer reaches the full side length.
  return raw.filter((p, i) => {
    const prev = raw[(i + raw.length - 1) % raw.length]!;
    return Math.hypot(p[0] - prev[0], p[1] - prev[1]) > EPS;
  });
}

function clipHalfPlane(
  pts: [number, number][],
  inside: (p: [number, number]) => boolean,
  cross: (a: [number, number], b: [number, number]) => [number, number],
): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[(i + pts.length - 1) % pts.length]!;
    const curr = pts[i]!;
    if (inside(curr)) {
      if (!inside(prev)) out.push(cross(prev, curr));
      out.push(curr);
    } else if (inside(prev)) {
      out.push(cross(prev, curr));
    }
  }
  return out;
}

/** What is left of a convex CCW polygon outside another one, as convex pieces. */
function outsideOf(poly: [number, number][], other: [number, number][]): [number, number][][] {
  const out: [number, number][][] = [];
  let rest = poly;
  other.forEach((a, i) => {
    const b = other[(i + 1) % other.length]!;
    const side = (p: [number, number]) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]); // > 0 inside
    const cross = (p: [number, number], q: [number, number]): [number, number] => {
      const t = side(p) / (side(p) - side(q));
      return [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])];
    };
    out.push(clipHalfPlane(rest, (p) => side(p) < 0, cross));
    rest = clipHalfPlane(rest, (p) => side(p) >= 0, cross);
  });
  return polyArea(rest) > EPS ? out.filter((p) => p.length >= 3) : [poly];
}

function polyArea(pts: [number, number][]): number {
  let twice = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    twice += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(twice) / 2;
}

/** Area of a convex polygon clipped to `r` (Sutherland-Hodgman + shoelace). */
export function clippedPolyArea(poly: [number, number][], r: Rect): number {
  if (poly.length < 3 || r.w <= EPS || r.h <= EPS) return 0;
  const x0 = r.x;
  const x1 = r.x + r.w;
  const y0 = r.y;
  const y1 = r.y + r.h;
  const hitX = (x: number) => (a: [number, number], b: [number, number]): [number, number] => [
    x,
    a[1] + ((x - a[0]) / (b[0] - a[0])) * (b[1] - a[1]),
  ];
  const hitY = (y: number) => (a: [number, number], b: [number, number]): [number, number] => [
    a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]),
    y,
  ];
  let pts = clipHalfPlane(poly, (p) => p[0] >= x0, hitX(x0));
  if (pts.length < 3) return 0;
  pts = clipHalfPlane(pts, (p) => p[0] <= x1, hitX(x1));
  if (pts.length < 3) return 0;
  pts = clipHalfPlane(pts, (p) => p[1] >= y0, hitY(y0));
  if (pts.length < 3) return 0;
  return polyArea(clipHalfPlane(pts, (p) => p[1] <= y1, hitY(y1)));
}

function pointInConvexPoly(px: number, py: number, poly: [number, number][]): boolean {
  if (poly.length < 3) return false;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    if ((b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]) < -EPS) return false;
  }
  return true;
}

/** Length of a cutout's edge with tile along it: not at a wall, and not where another cutout carries on. */
function cutoutInteriorOutline(
  poly: [number, number][],
  areas: Rect[],
  others: [number, number][][],
  earlierCaulked: [number, number][][],
): number {
  let total = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len <= EPS) continue;
    const steps = Math.max(1, Math.ceil(len / CAULK_SAMPLE_STEP));
    const nx = ((b[1] - a[1]) / len) * 1e-4; // a hair outside this edge
    const ny = ((a[0] - b[0]) / len) * 1e-4;
    for (let s = 0; s < steps; s++) {
      const t = (s + 0.5) / steps;
      const x = a[0] + (b[0] - a[0]) * t;
      const y = a[1] + (b[1] - a[1]) * t;
      if (
        covers(areas, x - nx, y - ny) &&
        covers(areas, x + nx, y + ny) &&
        !others.some((o) => pointInConvexPoly(x + nx, y + ny, o)) &&
        !earlierCaulked.some((o) => pointInConvexPoly(x - nx, y - ny, o))
      ) {
        total += len / steps;
      }
    }
  }
  return total;
}

/** Formats inches as tape text to the 1/16, e.g. 5-3/8". */
export function fmtIn(v: number): string {
  const sixteenths = Math.round(Math.abs(v) * 16);
  const whole = Math.floor(sixteenths / 16);
  let num = sixteenths % 16;
  let den = 16;
  while (num && num % 2 === 0) {
    num /= 2;
    den /= 2;
  }
  const sign = v < 0 && sixteenths ? '-' : '';
  if (!num) return `${sign}${whole}"`;
  return whole ? `${sign}${whole}-${num}/${den}"` : `${sign}${num}/${den}"`;
}

/** Tape text to inches as on the other pages, and with a minus for below the counter. NaN when blank or unreadable. */
export function parseIn(text: string): number {
  const t = text.trim();
  return t.startsWith('-') ? -(parseLen(t.slice(1)) ?? NaN) : parseLen(t) ?? NaN;
}

/**
 * The tileable region: the union of the areas, pulled in by one joint width on every outer edge
 * (the gap that gets caulk, or the joint against the trim). Returns rects that do not overlap.
 */
export function tileRegion(areas: Rect[], joint: number): Rect[] {
  const xs = sidesX(areas);
  const ys = sidesY(areas);
  // Everything that is not tiled, grown by one joint: no tile there, inside corners included.
  const X = [-Infinity, ...xs, Infinity];
  const Y = [-Infinity, ...ys, Infinity];
  const off: [number, number, number, number][] = [];
  for (let i = 1; i < X.length; i++) {
    for (let j = 1; j < Y.length; j++) {
      if (covers(areas, (X[i - 1]! + X[i]!) / 2, (Y[j - 1]! + Y[j]!) / 2)) continue;
      off.push([X[i - 1]! - joint, X[i]! + joint, Y[j - 1]! - joint, Y[j]! + joint]);
    }
  }
  const around = (at: number[]) => lines(at.flatMap((v) => [v - joint, v, v + joint]));
  const cols = around(xs);
  const rows = around(ys);
  const cells: Rect[] = [];
  for (let i = 1; i < cols.length; i++) {
    const x = cols[i - 1]!;
    const end = cols[i]!;
    const mid = (x + end) / 2;
    for (const [y, top] of stretches(rows, (v) => !off.some(([l, r, b, t]) => mid > l && mid < r && v > b && v < t))) {
      const left = cells.find((c) => c.y === y && c.h === top - y && Math.abs(c.x + c.w - x) <= EPS);
      if (left) left.w = end - left.x; // same height as its neighbour: one rect, no seam in the picture
      else cells.push({ x, y, w: end - x, h: top - y });
    }
  }
  return cells;
}

/** The ticked sides, without the part where a neighbour's tile meets them: there is no edge to trim there. */
export function trimRuns(areas: BsArea[]): Rect[] {
  const xs = sidesX(areas);
  const ys = sidesY(areas);
  const d = 1e-3;
  return areas.flatMap((a, i) => {
    const earlier = areas.slice(0, i);
    const up = (side: 'left' | 'right', x: number, beside: number, inside: number) => {
      const done = earlier.filter((e) => e.trim[side]);
      return stretches(ys, (y) => y > a.y && y < a.y + a.h && !covers(areas, beside, y) && !covers(done, inside, y)).map(([y, top]) => ({
        x,
        y,
        w: 0,
        h: top - y,
      }));
    };
    const across = (side: 'top' | 'bottom', y: number, beside: number, inside: number) => {
      const done = earlier.filter((e) => e.trim[side]);
      return stretches(xs, (x) => x > a.x && x < a.x + a.w && !covers(areas, x, beside) && !covers(done, x, inside)).map(([x, end]) => ({
        x,
        y,
        w: end - x,
        h: 0,
      }));
    };
    return [
      ...(a.trim.left ? up('left', a.x, a.x - d, a.x + d) : []),
      ...(a.trim.right ? up('right', a.x + a.w, a.x + a.w + d, a.x + a.w - d) : []),
      ...(a.trim.top ? across('top', a.y + a.h, a.y + a.h + d, a.y + a.h - d) : []),
      ...(a.trim.bottom ? across('bottom', a.y, a.y - d, a.y + d) : []),
    ];
  });
}

/**
 * Neighbours that almost touch, or that stick a bit into each other: usually one size was changed and the next area
 * was not moved. Boxes that cross or lie inside each other are on purpose (an L shape, trim on part of an edge).
 */
function seamWarnings(areas: BsArea[]): string[] {
  return areas.flatMap((a, i) =>
    areas.slice(i + 1).flatMap((b) => {
      const dx = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x); // > 0 shared width, < 0 gap
      const dy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      const offX = dx < Math.min(a.w, b.w) - EPS; // neither lies within the other's width
      const offY = dy < Math.min(a.h, b.h) - EPS;
      const by = offX && (dx < dy || !offY) ? dx : dy;
      if (!(offX || offY) || Math.max(dx, dy) <= EPS || Math.abs(by) <= EPS || by <= -1) return [];
      const size = fmtIn(Math.max(1 / 16, Math.abs(by)));
      return `${a.label} and ${b.label} ${by > 0 ? `overlap by ${size}` : `are ${size} apart`}. If they should just touch, change ${by === dx ? 'Left (x) or Width' : 'Bottom (y) or Height'} of one: every cut past that spot is off by as much.`;
    }),
  );
}

/** First-fit decreasing: packs lengths into stock of `size`, `kerf` lost per cut. Returns the bins. */
export function pack(lengths: number[], size: number, kerf: number): number[][] {
  const bins: { left: number; items: number[] }[] = [];
  for (const len of [...lengths].sort((p, q) => q - p)) {
    const bin = bins.find((b) => b.left >= len - EPS);
    if (bin) {
      bin.items.push(len);
      bin.left -= len + kerf;
    } else bins.push({ left: size - len - kerf, items: [len] });
  }
  return bins.map((b) => b.items);
}

export function layout(spec: BsSpec, areas: BsArea[], cutouts: BsCutout[], surface: 'wall' | 'floor' = 'wall'): Layout {
  const { tileW, tileH, joint } = spec;
  const isPenny = spec.pattern === 'penny';
  const sheetSqft = spec.sheetSqft ?? 1;
  const empty: Layout = {
    pieces: [], region: [], fullTiles: 0, cutPieces: 0, groups: [], tilesUsed: 0, tilesToBuy: 0,
    sheetsUsed: 0, sheetsToBuy: 0, sqft: 0,
    trimSegments: [], trimSticks: [], caulkInches: 0, caulkTubes: 0,
    groutCubicInches: 0, groutGallons: 0, backerSheets: 0, thinsetBags: 0, warnings: [],
  };
  if (!areas.length || !(tileW > 0) || !(joint >= 0) || (isPenny ? !(sheetSqft > 0) : !(tileH > 0))) return empty;

  const region = tileRegion(areas, joint);
  const regionArea = region.reduce((s, c) => s + c.w * c.h, 0);
  const cutoutPolys = cutouts.map((c) => cutoutPoly(c));
  // Cut up so that no two overlap: the corner of an L-shaped vanity drawn as two boxes comes off once.
  const holes = cutoutPolys.reduce<[number, number][][]>(
    (done, poly) => [...done, ...done.reduce((left, d) => left.flatMap((p) => outsideOf(p, d)), [poly])],
    [],
  );
  const cutOut = (r: Rect) => holes.reduce((s, h) => s + clippedPolyArea(h, r), 0);
  const netRegionArea = () => Math.max(0, regionArea - region.reduce((s, c) => s + cutOut(c), 0));

  const trimSegments = trimRuns(areas).map((r) => r.w + r.h);
  const trimSticks = pack(trimSegments.flatMap((len) => splitToStock(len)), TRIM_STICK, KERF);

  // Wall edges not covered by trim are caulked; on a floor, wall edges stay open under the baseboard.
  const wallCaulk = surface === 'wall' ? Math.max(0, outlineLength(areas) - trimSegments.reduce((s, v) => s + v, 0)) : 0;
  const cutoutCaulk = cutouts.reduce(
    (sum, c, i) =>
      c.caulk
        ? sum +
          cutoutInteriorOutline(
            cutoutPolys[i]!,
            areas,
            cutoutPolys.filter((_, j) => j !== i),
            cutoutPolys.filter((_, j) => j < i && cutouts[j]!.caulk),
          )
        : sum,
    0,
  );
  const caulkInches = wallCaulk + cutoutCaulk;
  const caulkTubes = caulkInches ? Math.ceil((caulkInches * joint * joint * 1.25) / CAULK_TUBE_IN3) : 0;

  const floorMaterials = (sqft: number) =>
    surface === 'floor' && sqft > EPS
      ? {
          backerSheets: ceilClean((sqft * BACKER_WASTE) / BACKER_SHEET_SQFT),
          thinsetBags: ceilClean(sqft / THINSET_BOARD_SQFT + sqft / THINSET_TILE_SQFT),
        }
      : { backerSheets: 0, thinsetBags: 0 };

  if (isPenny) {
    const net = netRegionArea();
    const sheetIn2 = sheetSqft * 144;
    const sheetsUsed = ceilClean(net / sheetIn2);
    const sheetsToBuy = ceilClean((net * (1 + spec.wastePct / 100)) / sheetIn2);
    const sqft = net / 144;
    const p = tileW + joint;
    const tileFrac = (Math.PI * tileW * tileW) / (2 * Math.sqrt(3) * p * p);
    const groutCubicInches = Math.max(0, net * (1 - tileFrac) * spec.thickness * 1.2);
    return {
      ...empty,
      region,
      sheetsUsed,
      sheetsToBuy,
      sqft,
      trimSegments,
      trimSticks,
      caulkInches,
      caulkTubes,
      groutCubicInches,
      groutGallons: groutCubicInches > EPS ? Math.ceil(groutCubicInches / GALLON_IN3) : 0,
      ...floorMaterials(sqft),
      warnings: seamWarnings(areas),
    };
  }

  const px = tileW + joint;
  const py = tileH + joint;
  const ymin = Math.min(...region.map((c) => c.y));
  const ymax = Math.max(...region.map((c) => c.y + c.h));
  const xmin = Math.min(...region.map((c) => c.x));
  const xmax = Math.max(...region.map((c) => c.x + c.w));

  const pieces: Piece[] = [];
  let dropped = false;
  let tiled = 0;
  let hidden = 0; // the part of `tiled` under cutouts
  for (let k = Math.floor((ymin - joint) / py) - 1; k <= Math.ceil((ymax - joint) / py); k++) {
    const offset = spec.pattern === 'running' && ((k % 2) + 2) % 2 === 1 ? px / 2 : 0;
    const start = spec.anchorX + offset;
    for (let n = Math.floor((xmin - start) / px) - 1; n <= Math.ceil((xmax - start) / px); n++) {
      const tile = { x: start + n * px, y: joint + k * py, w: tileW, h: tileH };
      const parts = region.map((c) => intersect(tile, c)).filter((p): p is Rect => p !== null);
      if (!parts.length) continue;
      const x = Math.min(...parts.map((p) => p.x));
      const y = Math.min(...parts.map((p) => p.y));
      const w = Math.max(...parts.map((p) => p.x + p.w)) - x;
      const h = Math.max(...parts.map((p) => p.y + p.h)) - y;
      if (w < 1 / 16 || h < 1 / 16) continue;
      const size = parts.reduce((s, p) => s + p.w * p.h, 0);
      const under = parts.reduce((s, p) => s + cutOut(p), 0);
      if (size - under <= EPS) {
        dropped = true;
        continue;
      }
      tiled += size;
      hidden += under;
      const notched = Math.abs(w * h - size) > 1e-4;
      const cutout = under > EPS;
      const full = !notched && !cutout && Math.abs(w - tileW) < FULL_TOL && Math.abs(h - tileH) < FULL_TOL;
      pieces.push({ x, y, w, h, course: k, full, notched, cutout, parts });
    }
  }

  const cuts = pieces.filter((p) => !p.full);
  const byKey = new Map<string, CutGroup>();
  for (const p of cuts) {
    const w = r16(p.w);
    const h = r16(p.h);
    const note = [p.notched && 'notch at corner', p.cutout && (surface === 'floor' ? 'cut around fixture' : 'cut around outlet box')].filter(Boolean).join(', ');
    const key = `${w}|${h}|${note}`;
    const g = byKey.get(key) ?? { w, h, count: 0, note };
    g.count++;
    byKey.set(key, g);
  }
  const groups = [...byKey.values()].sort((a, b) => b.h - a.h || b.w - a.w || a.note.localeCompare(b.note));

  // Plain cuts that are full height (or full width) can share one tile: pack them along the cut direction.
  const plain = cuts.filter((p) => !p.notched && !p.cutout);
  const fullH = plain.filter((p) => Math.abs(p.h - tileH) < FULL_TOL);
  const fullW = plain.filter((p) => !fullH.includes(p) && Math.abs(p.w - tileW) < FULL_TOL);
  const tilesForCuts =
    pack(fullH.map((p) => r16(p.w)), tileW, KERF).length +
    pack(fullW.map((p) => r16(p.h)), tileH, KERF).length +
    (cuts.length - fullH.length - fullW.length);
  const fullTiles = pieces.length - cuts.length;
  const tilesUsed = fullTiles + tilesForCuts;

  const subtractCutouts = surface === 'floor' || dropped;
  const area = subtractCutouts ? netRegionArea() : regionArea;
  const tileArea = tiled - (subtractCutouts ? hidden : 0);
  const groutCubicInches = Math.max(0, area - tileArea) * spec.thickness * 1.2;
  const sqft = area / 144;

  // Mosaic tile is narrower than MIN_W before any cut, so there a sliver is less than half a tile.
  const minW = Math.min(MIN_W, spec.tileW / 2);
  const minH = Math.min(MIN_H, spec.tileH / 2);
  const slivers = new Map<string, { first: Piece; more: number }>();
  for (const p of cuts) {
    if (p.notched || (p.w >= minW - EPS && p.h >= minH - EPS)) continue;
    const size = `${fmtIn(r16(p.w))} × ${fmtIn(r16(p.h))}`;
    const seen = slivers.get(size);
    if (seen) seen.more++;
    else slivers.set(size, { first: p, more: 0 });
  }
  const warnings = seamWarnings(areas).concat([...slivers].map(([size, { first, more }]) =>
    `Sliver ${size} at x ${fmtIn(first.x)}, course ${first.course + 1}${more ? ` and ${more} more` : ''}: shift the anchor or resize so cuts stay over ${fmtIn(minW)} wide and ${fmtIn(minH)} tall.`,
  ));

  return {
    pieces,
    region,
    fullTiles,
    cutPieces: cuts.length,
    groups,
    tilesUsed,
    tilesToBuy: ceilClean(tilesUsed * (1 + spec.wastePct / 100)),
    sheetsUsed: 0,
    sheetsToBuy: 0,
    sqft,
    trimSegments,
    trimSticks,
    caulkInches,
    caulkTubes,
    groutCubicInches,
    groutGallons: groutCubicInches > EPS ? Math.ceil(groutCubicInches / GALLON_IN3) : 0,
    ...floorMaterials(sqft),
    warnings,
  };
}

function splitToStock(len: number): number[] {
  const out: number[] = [];
  for (let left = len; left > EPS; left -= TRIM_STICK) out.push(Math.min(left, TRIM_STICK));
  return out;
}

/** Perimeter of the union of the areas: every line with tile on one side only. */
export function outlineLength(areas: Rect[]): number {
  const xs = sidesX(areas);
  const ys = sidesY(areas);
  const d = 1e-3;
  const sum = (runs: [number, number][]) => runs.reduce((s, [from, to]) => s + to - from, 0);
  return (
    sum(xs.flatMap((x) => stretches(ys, (y) => covers(areas, x - d, y) !== covers(areas, x + d, y)))) +
    sum(ys.flatMap((y) => stretches(xs, (x) => covers(areas, x, y - d) !== covers(areas, x, y + d))))
  );
}

/** Smallest Schluter JOLLY/RONDEC height that covers the tile plus a thin-set bed. */
export function trimHeight(thickness: number): string {
  const sizes: [number, string][] = [
    [4.5, '3/16" (4.5 mm)'], [6, '1/4" (6 mm)'], [8, '5/16" (8 mm)'], [10, '3/8" (10 mm)'], [12.5, '1/2" (12.5 mm)'],
  ];
  const mm = thickness * 25.4 + 1; // ~1 mm of thin-set behind the tile for a backsplash
  return (sizes.find(([s]) => s >= mm - 0.05) ?? sizes[sizes.length - 1]!)[1];
}
