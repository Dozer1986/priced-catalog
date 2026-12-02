import type { RoomWall } from '../tracker/types';
import { parseLen } from '../tracker/measure';

export type Point = [number, number];

/** Feet-inch tape text to inches. Blank is null and invalid text is NaN. */
export function parseRoomLength(text: string | null | undefined): number | null {
  return parseLen(text);
}

/** Inches to feet-inches, rounded to the nearest 1/16 inch. */
export function formatRoomLength(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return '?';
  const negative = value < 0;
  let sixteenths = Math.round(Math.abs(value) * 16);
  const feet = Math.floor(sixteenths / 192);
  sixteenths -= feet * 192;
  const inches = Math.floor(sixteenths / 16);
  let numerator = sixteenths % 16;
  let denominator = 16;
  while (numerator && numerator % 2 === 0) {
    numerator /= 2;
    denominator /= 2;
  }
  const inchText = numerator ? `${inches}-${numerator}/${denominator}` : String(inches);
  return `${negative ? '-' : ''}${feet}' ${inchText}"`;
}

/** Wall endpoints, starting at 0,0 and facing right. Screen coordinates make a right turn point down. */
export function wallPath(walls: readonly RoomWall[]): Point[] {
  const points: Point[] = [[0, 0]];
  let direction: Point = [1, 0];
  for (const wall of walls) {
    const start = points.at(-1)!;
    points.push([start[0] + direction[0] * wall.length, start[1] + direction[1] * wall.length]);
    direction = wall.turn === 'right' ? [-direction[1], direction[0]] : [direction[1], -direction[0]];
  }
  return points;
}

export function roomAreaSqFt(walls: readonly RoomWall[]): number {
  const points = wallPath(walls);
  let twiceArea = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    twiceArea += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(twiceArea) / 2 / 144;
}

export function placeOpening(
  walls: readonly RoomWall[],
  opening: Pick<{ wallId: string; offset: number; width: number }, 'wallId' | 'offset' | 'width'>,
): { start: Point; end: Point } {
  const index = walls.findIndex((wall) => wall.id === opening.wallId);
  if (index < 0) throw new Error(`Wall not found: ${opening.wallId}`);
  const points = wallPath(walls);
  const a = points[index]!;
  const b = points[index + 1]!;
  const wall = walls[index]!;
  const length = wall.length || 1;
  const dx = (b[0] - a[0]) / length;
  const dy = (b[1] - a[1]) / length;
  return {
    start: [a[0] + dx * opening.offset, a[1] + dy * opening.offset],
    end: [a[0] + dx * (opening.offset + opening.width), a[1] + dy * (opening.offset + opening.width)],
  };
}
