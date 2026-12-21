/**
 * Tile layout (walls and floors): all lengths in inches. x runs left to right; y is up from the
 * countertop on a wall (so a strip behind a range has negative y) or from the bottom wall on a floor.
 */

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
  pts = clipHalfPlane(pts, (p) => p[1] <= y1, hitY(y1));
  if (pts.length < 3) return 0;

  let twice = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    twice += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(twice) / 2;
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

function rectInConvexPoly(r: Rect, poly: [number, number][]): boolean {
  return (
    pointInConvexPoly(r.x, r.y, poly) &&
    pointInConvexPoly(r.x + r.w, r.y, poly) &&
    pointInConvexPoly(r.x + r.w, r.y + r.h, poly) &&
    pointInConvexPoly(r.x, r.y + r.h, poly)
  );
}

function cutoutInteriorOutline(poly: [number, number][], areas: Rect[]): number {
  if (poly.length < 2 || !areas.length) return 0;
  const e = 1e-4;
  const covered = (x: number, y: number) => areas.some((a) => x >= a.x && x <= a.x + a.w && y >= a.y && y <= a.y + a.h);
  const strictlyInside = (x: number, y: number) =>
    covered(x - e, y - e) && covered(x + e, y - e) && covered(x - e, y + e) && covered(x + e, y + e);
  let total = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len <= EPS) continue;
    const steps = Math.max(1, Math.ceil(len / CAULK_SAMPLE_STEP));
    const stepLen = len / steps;
    for (let s = 0; s < steps; s++) {
      const t = (s + 0.5) / steps;
      if (strictlyInside(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) total += stepLen;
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

/** Parses tape text: 36, 36.5, 36-1/2, 36 1/2, 3/16, with or without a trailing ". NaN when unreadable. */
export function parseIn(text: string): number {
  const t = text.trim().replace(/"$/, '').trim();
  const m = /^(-?)(?:(\d+(?:\.\d+)?)(?:[\s-]+(\d+)\/(\d+))?|(\d+)\/(\d+))$/.exec(t);
  if (!m) return NaN;
  const sign = m[1] ? -1 : 1;
  if (m[5]) return (sign * Number(m[5])) / Number(m[6]);
  const frac = m[3] ? Number(m[3]) / Number(m[4]) : 0;
  return sign * (Number(m[2]) + frac);
}

/**
 * The tileable region: the union of the areas, pulled in by one joint width on every outer edge
 * (the gap that gets caulk, or the joint against the trim). Returns one rect per grid cell.
 * shortcut: an inside corner of the outline keeps a joint-sized square that should be gap; it lands
 * in a grout joint in normal layouts, revisit if notched pieces ever show a 3/16" error there.
 */
export function tileRegion(areas: Rect[], joint: number): Rect[] {
  const xs = [...new Set(areas.flatMap((a) => [a.x, a.x + a.w]))].sort((p, q) => p - q);
  const ys = [...new Set(areas.flatMap((a) => [a.y, a.y + a.h]))].sort((p, q) => p - q);
  const filled = (i: number, j: number) => {
    if (i < 0 || j < 0 || i >= xs.length - 1 || j >= ys.length - 1) return false;
    const cx = (xs[i]! + xs[i + 1]!) / 2;
    const cy = (ys[j]! + ys[j + 1]!) / 2;
    return areas.some((a) => cx > a.x && cx < a.x + a.w && cy > a.y && cy < a.y + a.h);
  };
  const cells: Rect[] = [];
  for (let i = 0; i < xs.length - 1; i++) {
    for (let j = 0; j < ys.length - 1; j++) {
      if (!filled(i, j)) continue;
      const l = filled(i - 1, j) ? 0 : joint;
      const r = filled(i + 1, j) ? 0 : joint;
      const b = filled(i, j - 1) ? 0 : joint;
      const t = filled(i, j + 1) ? 0 : joint;
      const cell = { x: xs[i]! + l, y: ys[j]! + b, w: xs[i + 1]! - xs[i]! - l - r, h: ys[j + 1]! - ys[j]! - b - t };
      if (cell.w > EPS && cell.h > EPS) cells.push(cell);
    }
  }
  return cells;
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
  const netRegionArea = () => {
    // shortcut: assumes cutouts do not overlap; overlapping cutouts double-subtract their shared area.
    const cutoutArea = region.reduce(
      (sum, cell) => sum + cutoutPolys.reduce((cs, poly) => cs + clippedPolyArea(poly, cell), 0),
      0,
    );
    return Math.max(0, regionArea - cutoutArea);
  };

  const trimSegments = areas.flatMap((a) =>
    [a.trim.left && a.h, a.trim.right && a.h, a.trim.top && a.w, a.trim.bottom && a.w].filter((v): v is number => !!v),
  );
  const trimSticks = pack(trimSegments.flatMap((len) => splitToStock(len)), TRIM_STICK, KERF);

  // Wall edges not covered by trim are caulked; on a floor, wall edges stay open under the baseboard.
  const wallCaulk = surface === 'wall' ? Math.max(0, outlineLength(areas) - trimSegments.reduce((s, v) => s + v, 0)) : 0;
  const cutoutCaulk = cutouts.reduce(
    (sum, c, i) => (c.caulk ? sum + cutoutInteriorOutline(cutoutPolys[i]!, areas) : sum),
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
      if (cutoutPolys.some((poly) => poly.length >= 3 && parts.every((p) => rectInConvexPoly(p, poly)))) {
        dropped = true;
        continue;
      }
      const notched = Math.abs(w * h - parts.reduce((s, p) => s + p.w * p.h, 0)) > 1e-4;
      const cutout = cutoutPolys.some((poly) => parts.some((p) => clippedPolyArea(poly, p) > EPS));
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
  const tileArea = pieces.reduce(
    (s, p) =>
      s +
      p.parts.reduce(
        (t, q) =>
          t +
          Math.max(
            0,
            q.w * q.h - (subtractCutouts ? cutoutPolys.reduce((cs, poly) => cs + clippedPolyArea(poly, q), 0) : 0),
          ),
        0,
      ),
    0,
  );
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
  const warnings = [...slivers].map(([size, { first, more }]) =>
    `Sliver ${size} at x ${fmtIn(first.x)}, course ${first.course + 1}${more ? ` and ${more} more` : ''}: shift the anchor or resize so cuts stay over ${fmtIn(minW)} wide and ${fmtIn(minH)} tall.`,
  );

  return {
    pieces,
    region,
    fullTiles,
    cutPieces: cuts.length,
    groups,
    tilesUsed,
    tilesToBuy: Math.ceil(tilesUsed * (1 + spec.wastePct / 100)),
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

/** Perimeter of the union of the areas. */
export function outlineLength(areas: Rect[]): number {
  const cells = tileRegion(areas, 0);
  const inside = (x: number, y: number) => cells.some((c) => x > c.x && x < c.x + c.w && y > c.y && y < c.y + c.h);
  const d = 1e-3;
  let total = 0;
  for (const c of cells) {
    if (!inside(c.x - d, c.y + c.h / 2)) total += c.h;
    if (!inside(c.x + c.w + d, c.y + c.h / 2)) total += c.h;
    if (!inside(c.x + c.w / 2, c.y - d)) total += c.w;
    if (!inside(c.x + c.w / 2, c.y + c.h + d)) total += c.w;
  }
  return total;
}

/** Smallest Schluter JOLLY/RONDEC height that covers the tile plus a thin-set bed. */
export function trimHeight(thickness: number): string {
  const sizes: [number, string][] = [
    [4.5, '3/16" (4.5 mm)'], [6, '1/4" (6 mm)'], [8, '5/16" (8 mm)'], [10, '3/8" (10 mm)'], [12.5, '1/2" (12.5 mm)'],
  ];
  const mm = thickness * 25.4 + 1; // ~1 mm of thin-set behind the tile for a backsplash
  return (sizes.find(([s]) => s >= mm - 0.05) ?? sizes[sizes.length - 1]!)[1];
}
