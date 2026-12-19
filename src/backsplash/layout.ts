/**
 * Backsplash tile layout: all lengths in inches. x runs left to right along the wall; y is up from the
 * countertop (y = 0), so the strip behind a range that drops below the counter has negative y.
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
  /** Edges that get Schluter trim; the other outer edges are caulked (counter, wall, cabinets). */
  trim: { left: boolean; right: boolean; top: boolean; bottom: boolean };
}

/** An outlet or switch box the tile is cut around; the cover plate hides the cut, so no joint. */
export interface BsCutout extends Rect {
  id: string;
  label: string;
}

export interface BsSpec {
  tileW: number;
  tileH: number;
  thickness: number;
  joint: number;
  pattern: 'running' | 'stacked';
  /** Left edge of a tile in the first course above the counter. */
  anchorX: number;
  wastePct: number;
}

export interface Piece extends Rect {
  course: number;
  full: boolean;
  /** Not a plain rectangle: the tile wraps an inside corner of the outline. */
  notched: boolean;
  /** Needs a hole or notch for an outlet box. */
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
  sqft: number;
  trimSegments: number[];
  trimSticks: number[][];
  caulkInches: number;
  caulkTubes: number;
  groutCubicInches: number;
  groutGallons: number;
  warnings: string[];
}

/** Schluter JOLLY/RONDEC stock length, 8' 2-1/2" (2.5 m). */
export const TRIM_STICK = 98.5;
/** Saw/tile-cutter kerf allowed between pieces taken from one tile or one trim stick. */
export const KERF = 0.125;
const CAULK_TUBE_IN3 = 10.5 * 1.8047; // 10.5 fl oz tube
const GALLON_IN3 = 231; // Flexcolor CQ: 1 gal is the smallest pail
const MIN_W = 1.5;
const MIN_H = 0.75;
const EPS = 1e-6;
const FULL_TOL = 1 / 32;

const r16 = (v: number) => Math.floor(v * 16 + 1e-6) / 16;

function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > EPS && h > EPS ? { x, y, w, h } : null;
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

export function layout(spec: BsSpec, areas: BsArea[], cutouts: BsCutout[]): Layout {
  const { tileW, tileH, joint } = spec;
  const empty: Layout = {
    pieces: [], region: [], fullTiles: 0, cutPieces: 0, groups: [], tilesUsed: 0, tilesToBuy: 0, sqft: 0,
    trimSegments: [], trimSticks: [], caulkInches: 0, caulkTubes: 0, groutCubicInches: 0, groutGallons: 0, warnings: [],
  };
  if (!areas.length || !(tileW > 0) || !(tileH > 0) || !(joint >= 0)) return empty;

  const region = tileRegion(areas, joint);
  const px = tileW + joint;
  const py = tileH + joint;
  const ymin = Math.min(...region.map((c) => c.y));
  const ymax = Math.max(...region.map((c) => c.y + c.h));
  const xmin = Math.min(...region.map((c) => c.x));
  const xmax = Math.max(...region.map((c) => c.x + c.w));

  const pieces: Piece[] = [];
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
      const notched = Math.abs(w * h - parts.reduce((s, p) => s + p.w * p.h, 0)) > 1e-4;
      const cutout = cutouts.some((c) => parts.some((p) => intersect(p, c)));
      const full = !notched && !cutout && Math.abs(w - tileW) < FULL_TOL && Math.abs(h - tileH) < FULL_TOL;
      pieces.push({ x, y, w, h, course: k, full, notched, cutout, parts });
    }
  }

  const cuts = pieces.filter((p) => !p.full);
  const byKey = new Map<string, CutGroup>();
  for (const p of cuts) {
    const w = r16(p.w);
    const h = r16(p.h);
    const note = [p.notched && 'notch at corner', p.cutout && 'cut around outlet box'].filter(Boolean).join(', ');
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

  const regionArea = region.reduce((s, c) => s + c.w * c.h, 0);
  const tileArea = pieces.reduce((s, p) => s + p.parts.reduce((t, q) => t + q.w * q.h, 0), 0);
  const groutCubicInches = Math.max(0, regionArea - tileArea) * spec.thickness * 1.2;

  const trimSegments = areas.flatMap((a) =>
    [a.trim.left && a.h, a.trim.right && a.h, a.trim.top && a.w, a.trim.bottom && a.w].filter((v): v is number => !!v),
  );
  const trimSticks = pack(trimSegments.flatMap((len) => splitToStock(len)), TRIM_STICK, KERF);

  // Outline length less the trimmed edges is the caulk joint (counter, walls, cabinets).
  const outline = outlineLength(areas);
  const caulkInches = Math.max(0, outline - trimSegments.reduce((s, v) => s + v, 0));
  const caulkTubes = caulkInches ? Math.ceil((caulkInches * joint * joint * 1.25) / CAULK_TUBE_IN3) : 0;

  const warnings = cuts
    .filter((p) => !p.notched && (p.w < MIN_W || p.h < MIN_H))
    .map((p) => `Sliver ${fmtIn(r16(p.w))} × ${fmtIn(r16(p.h))} at x ${fmtIn(p.x)}, course ${p.course + 1}: shift the anchor or resize so cuts stay over ${fmtIn(MIN_W)} wide and ${fmtIn(MIN_H)} tall.`);

  return {
    pieces,
    region,
    fullTiles,
    cutPieces: cuts.length,
    groups,
    tilesUsed,
    tilesToBuy: Math.ceil(tilesUsed * (1 + spec.wastePct / 100)),
    sqft: regionArea / 144,
    trimSegments,
    trimSticks,
    caulkInches,
    caulkTubes,
    groutCubicInches,
    groutGallons: groutCubicInches ? Math.ceil(groutCubicInches / GALLON_IN3) : 0,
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
