import { describe, expect, it } from 'vitest';
import { mergeEdits } from '../tracker/merge';
import type { RoomDoc } from '../tracker/types';
import { formatRoomLength, parseRoomLength, placeOpening, roomAreaSqFt, wallPath } from './geometry';

const smithWalls = [
  { id: 'north', length: 144, turn: 'right' as const, kind: 'stud' as const, note: '' },
  { id: 'right', length: 212, turn: 'right' as const, kind: 'stud' as const, note: '' },
  { id: 'south', length: 144, turn: 'right' as const, kind: 'stud' as const, note: '' },
  { id: 'left', length: 212, turn: 'right' as const, kind: 'stud' as const, note: '' },
];

describe('room measurements', () => {
  it('parses feet-inches into inches and formats inches as feet-inches', () => {
    expect(parseRoomLength(`17' 8"`)).toBe(212);
    expect(parseRoomLength(`12'0"`)).toBe(144);
    expect(parseRoomLength(`2' 3-1/2"`)).toBe(27.5);
    expect(parseRoomLength('')).toBeNull();
    expect(parseRoomLength(`12' nope`)).toBeNaN();

    expect(formatRoomLength(212)).toBe(`17' 8"`);
    expect(formatRoomLength(144)).toBe(`12' 0"`);
    expect(formatRoomLength(27.5)).toBe(`2' 3-1/2"`);
  });
});

describe('room floor-plan geometry', () => {
  it("closes the Smith room's 12'0\" by 17'8\" rectangle at 212 square feet", () => {
    const points = wallPath(smithWalls);

    expect(points.at(-1)).toEqual(points[0]);
    expect(roomAreaSqFt(smithWalls)).toBeCloseTo(212, 1);
  });

  it('places the Smith closet along the right wall segment', () => {
    const closet = placeOpening(smithWalls, { wallId: 'right', offset: 24, width: 36 });

    expect(closet).toEqual({ start: [144, 24], end: [144, 60] });
  });

  it('collapses an opening on a zero-length wall to a point instead of NaN', () => {
    const walls = [{ ...smithWalls[0]!, length: 0 }, ...smithWalls.slice(1)];
    const placed = placeOpening(walls, { wallId: walls[0]!.id, offset: 12, width: 36 });

    expect(placed.start).toEqual(placed.end);
    expect([...placed.start, ...placed.end].every(Number.isFinite)).toBe(true);
  });
});

describe('room conflict merge', () => {
  const base: RoomDoc = {
    _id: 'room:smith',
    type: 'room',
    name: 'Smith room',
    site: 'Smith home',
    jobId: '',
    date: '2026-12-02',
    existing: {
      walls: smithWalls,
      openings: [],
      ceiling: { kind: 'drywall', height: 96 },
      floorKind: 'concrete',
      points: [],
    },
    proposed: null,
    inspiration: [],
    requirements: [],
    decisions: [],
    design: null,
    createdAt: '2026-12-02T12:00:00Z',
    updatedAt: '2026-12-02T12:00:00Z',
  };

  it('keeps offline edits to different room fields', () => {
    const phone: RoomDoc = {
      ...base,
      requirements: ['Conference table for 4-6'],
      updatedAt: '2026-12-02T13:00:00Z',
    };
    const laptop: RoomDoc = {
      ...base,
      site: 'Smith home — basement',
      updatedAt: '2026-12-02T13:01:00Z',
    };

    expect(mergeEdits(base, phone, laptop)).toMatchObject({
      site: 'Smith home — basement',
      requirements: ['Conference table for 4-6'],
    });
  });

  it('keeps a photo added offline while another device edits requirements', () => {
    const photo = {
      id: 'photo-1',
      attachmentName: 'inspiration-photo-1.jpg',
      tag: 'design' as const,
      note: 'Keep the cabinet shape',
      referenceOnly: false,
      addedAt: '2026-12-02T13:00:00Z',
    };
    const phone: RoomDoc = {
      ...base,
      inspiration: [photo],
      _attachments: {
        [photo.attachmentName]: { content_type: 'image/jpeg', data: 'photo-bytes' },
      },
      updatedAt: '2026-12-02T13:00:00Z',
    };
    const laptop: RoomDoc = {
      ...base,
      requirements: ['Hide the bar during work'],
      updatedAt: '2026-12-02T13:01:00Z',
    };

    expect(mergeEdits(base, phone, laptop)).toMatchObject({
      inspiration: [photo],
      requirements: ['Hide the bar during work'],
      _attachments: phone._attachments,
    });
  });
});
