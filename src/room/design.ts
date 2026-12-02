import type {
  RoomFlooringArea,
  RoomOpening,
  RoomPlacedItem,
  RoomPlan,
  RoomWall,
} from '../tracker/types';
import { catalogItem } from './catalog';
import { placeOpening, wallPath, type Point } from './geometry';

export interface DesignPlan extends RoomPlan {
  items: RoomPlacedItem[];
  flooringAreas: RoomFlooringArea[];
}

export interface PlanWarning {
  kind: 'overlap' | 'wall' | 'clearance' | 'walkway' | 'tv-distance';
  message: string;
  itemIds: string[];
  wallIds?: string[];
}

interface WallSegment {
  wall: RoomWall;
  start: Point;
  end: Point;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  depth: number;
}

const EPSILON = 0.001;
const SEATING_IDS = new Set(['counter-stool', 'lounge-chair']);

export function normalizeDesignPlan(plan: RoomPlan): DesignPlan {
  return {
    ...structuredClone(plan),
    items: structuredClone(plan.items ?? []),
    flooringAreas: structuredClone(plan.flooringAreas ?? []),
  };
}

export function snapInches(value: number): number {
  return Math.round(value);
}

export function placeCatalogItem(catalogId: string, x: number, y: number, id: string = crypto.randomUUID()): RoomPlacedItem {
  const item = catalogItem(catalogId);
  return {
    id,
    catalogId,
    name: item.name,
    category: item.category,
    x: snapInches(x),
    y: snapInches(y),
    width: item.size.width,
    depth: item.size.depth,
    height: item.size.height,
    rotation: 0,
  };
}

export function rotatePlacement(item: RoomPlacedItem): RoomPlacedItem {
  return {
    ...item,
    width: item.depth,
    depth: item.width,
    rotation: ((item.rotation + 90) % 360) as RoomPlacedItem['rotation'],
  };
}

export function planWallSegments(walls: readonly RoomWall[]): WallSegment[] {
  const pathWalls = walls.filter((wall) => !wall.start || !wall.end);
  const points = wallPath(pathWalls);
  let pathIndex = 0;
  return walls.map((wall) => {
    if (wall.start && wall.end) return { wall, start: wall.start, end: wall.end };
    const segment = { wall, start: points[pathIndex]!, end: points[pathIndex + 1]! };
    pathIndex += 1;
    return segment;
  });
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width - EPSILON
    && a.x + a.width > b.x + EPSILON
    && a.y < b.y + b.depth - EPSILON
    && a.y + a.depth > b.y + EPSILON;
}

function segmentIntersectsRect(start: Point, end: Point, rect: Rect): boolean {
  const left = rect.x + EPSILON;
  const right = rect.x + rect.width - EPSILON;
  const top = rect.y + EPSILON;
  const bottom = rect.y + rect.depth - EPSILON;
  if (left >= right || top >= bottom) return false;
  let near = 0;
  let far = 1;
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  for (const [origin, delta, min, max] of [[start[0], dx, left, right], [start[1], dy, top, bottom]] as const) {
    if (Math.abs(delta) < EPSILON) {
      if (origin <= min || origin >= max) return false;
      continue;
    }
    const a = (min - origin) / delta;
    const b = (max - origin) / delta;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (near > far) return false;
  }
  return far >= 0 && near <= 1;
}

function obstacleInRect(rect: Rect, plan: DesignPlan, ignoredItemId: string): boolean {
  if (plan.items.some((item) => item.id !== ignoredItemId && rectsOverlap(rect, item))) return true;
  return planWallSegments(plan.walls)
    .filter(({ wall }) => wall.status !== 'removed')
    .some(({ start, end }) => segmentIntersectsRect(start, end, rect));
}

function clearanceRects(item: RoomPlacedItem): Rect[] {
  const clearance = catalogItem(item.catalogId).clearance;
  const result: Rect[] = [];
  if (clearance.front > 0) {
    if (item.rotation === 0) result.push({ x: item.x - clearance.front, y: item.y, width: clearance.front, depth: item.depth });
    if (item.rotation === 90) result.push({ x: item.x, y: item.y - clearance.front, width: item.width, depth: clearance.front });
    if (item.rotation === 180) result.push({ x: item.x + item.width, y: item.y, width: clearance.front, depth: item.depth });
    if (item.rotation === 270) result.push({ x: item.x, y: item.y + item.depth, width: item.width, depth: clearance.front });
  }
  if (clearance.sides > 0) {
    if (item.rotation === 0 || item.rotation === 180) {
      result.push({ x: item.x, y: item.y - clearance.sides, width: item.width, depth: clearance.sides });
      result.push({ x: item.x, y: item.y + item.depth, width: item.width, depth: clearance.sides });
    } else {
      result.push({ x: item.x - clearance.sides, y: item.y, width: clearance.sides, depth: item.depth });
      result.push({ x: item.x + item.width, y: item.y, width: clearance.sides, depth: item.depth });
    }
  }
  return result;
}

function polygonAxes(polygon: Point[]): Point[] {
  return polygon.map((point, index) => {
    const next = polygon[(index + 1) % polygon.length]!;
    return [-(next[1] - point[1]), next[0] - point[0]];
  });
}

function polygonsOverlap(a: Point[], b: Point[]): boolean {
  for (const axis of [...polygonAxes(a), ...polygonAxes(b)]) {
    const aDots = a.map((point) => point[0] * axis[0] + point[1] * axis[1]);
    const bDots = b.map((point) => point[0] * axis[0] + point[1] * axis[1]);
    if (Math.max(...aDots) <= Math.min(...bDots) + EPSILON || Math.max(...bDots) <= Math.min(...aDots) + EPSILON) return false;
  }
  return true;
}

function rectPolygon(rect: Rect): Point[] {
  return [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x + rect.width, rect.y + rect.depth],
    [rect.x, rect.y + rect.depth],
  ];
}

function walkwayWarning(plan: DesignPlan): PlanWarning | null {
  const door = plan.openings.find((opening) => opening.kind === 'door');
  if (!door) return null;
  if (door.width < 36) {
    return { kind: 'walkway', message: 'The door opening is under the 36-inch walkway target.', itemIds: [] };
  }
  let opening: ReturnType<typeof placeOpening>;
  try {
    opening = placeOpening(plan.walls.filter((wall) => !wall.start || !wall.end), door);
  } catch {
    return null;
  }
  const perimeter = wallPath(plan.walls.filter((wall) => !wall.start || !wall.end));
  const xs = perimeter.map((point) => point[0]);
  const ys = perimeter.map((point) => point[1]);
  const center: Point = [
    (Math.min(...xs) + Math.max(...xs)) / 2,
    (Math.min(...ys) + Math.max(...ys)) / 2,
  ];
  const midpoint: Point = [(opening.start[0] + opening.end[0]) / 2, (opening.start[1] + opening.end[1]) / 2];
  const towardCenter: Point = [center[0] - midpoint[0], center[1] - midpoint[1]];
  const magnitude = Math.hypot(...towardCenter);
  if (magnitude < EPSILON) return null;
  const inward: Point = [towardCenter[0] / magnitude, towardCenter[1] / magnitude];
  const side: Point = [-inward[1] * 18, inward[0] * 18];
  const far: Point = [midpoint[0] + inward[0] * 36, midpoint[1] + inward[1] * 36];
  const corridor: Point[] = [
    [midpoint[0] + side[0], midpoint[1] + side[1]],
    [midpoint[0] - side[0], midpoint[1] - side[1]],
    [far[0] - side[0], far[1] - side[1]],
    [far[0] + side[0], far[1] + side[1]],
  ];
  const blockingItems = plan.items.filter((item) => polygonsOverlap(corridor, rectPolygon(item)));
  const blockingWalls = planWallSegments(plan.walls).filter(({ wall, start, end }) => {
    if (wall.status === 'removed' || wall.id === door.wallId) return false;
    return corridor.some((point, index) => {
      const next = corridor[(index + 1) % corridor.length]!;
      return segmentsCross(start, end, point, next);
    });
  });
  if (!blockingItems.length && !blockingWalls.length) return null;
  return {
    kind: 'walkway',
    message: 'The path from the door is under the 36-inch walkway target.',
    itemIds: blockingItems.map((item) => item.id),
    wallIds: blockingWalls.map(({ wall }) => wall.id),
  };
}

function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const cross = (p: Point, q: Point, r: Point) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const abC = cross(a, b, c);
  const abD = cross(a, b, d);
  const cdA = cross(c, d, a);
  const cdB = cross(c, d, b);
  return abC * abD < 0 && cdA * cdB < 0;
}

function tvDistanceWarning(plan: DesignPlan): PlanWarning | null {
  const tv = plan.items.find((item) => item.catalogId === 'tv-65-wall');
  const seats = plan.items.filter((item) => SEATING_IDS.has(item.catalogId));
  if (!tv || !seats.length) return null;
  const tvCenter: Point = [tv.x + tv.width / 2, tv.y + tv.depth / 2];
  const nearest = seats.reduce((best, seat) => {
    const distance = Math.hypot(seat.x + seat.width / 2 - tvCenter[0], seat.y + seat.depth / 2 - tvCenter[1]);
    return distance < best.distance ? { seat, distance } : best;
  }, { seat: seats[0]!, distance: Number.POSITIVE_INFINITY });
  if (nearest.distance >= 65 * 1.2 && nearest.distance <= 65 * 2) return null;
  return {
    kind: 'tv-distance',
    message: 'The nearest seat should be 6\' 6" to 10\' 10" from the 65-inch TV.',
    itemIds: [tv.id, nearest.seat.id],
  };
}

export function checkPlan(planInput: RoomPlan): PlanWarning[] {
  const plan = normalizeDesignPlan(planInput);
  const warnings: PlanWarning[] = [];
  for (let index = 0; index < plan.items.length; index += 1) {
    const item = plan.items[index]!;
    for (const other of plan.items.slice(index + 1)) {
      if (rectsOverlap(item, other)) {
        warnings.push({ kind: 'overlap', message: `${item.name} overlaps ${other.name}.`, itemIds: [item.id, other.id] });
      }
    }
    const walls = planWallSegments(plan.walls)
      .filter(({ wall }) => wall.status !== 'removed')
      .filter(({ start, end }) => segmentIntersectsRect(start, end, item));
    if (walls.length) {
      warnings.push({ kind: 'wall', message: `${item.name} overlaps a wall.`, itemIds: [item.id], wallIds: walls.map(({ wall }) => wall.id) });
    }
    if (clearanceRects(item).some((rect) => obstacleInRect(rect, plan, item.id))) {
      warnings.push({ kind: 'clearance', message: `${item.name} needs ${catalogItem(item.catalogId).clearance.front} inches behind it.`, itemIds: [item.id] });
    }
  }
  const walkway = walkwayWarning(plan);
  if (walkway) warnings.push(walkway);
  const tvDistance = tvDistanceWarning(plan);
  if (tvDistance) warnings.push(tvDistance);
  return warnings;
}

export function openingAtOffset(opening: RoomOpening, offset: number): RoomOpening {
  return { ...opening, offset: snapInches(offset) };
}
