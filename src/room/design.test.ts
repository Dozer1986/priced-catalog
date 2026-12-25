import { describe, expect, it } from 'vitest';
import { ROOM_CATALOG } from './catalog';
import {
  checkPlan,
  placeCatalogItem,
  rotatePlacement,
  snapInches,
  type DesignPlan,
} from './design';

const rectangleWalls = (width = 144, depth = 212) => [
  { id: 'north', length: width, turn: 'right' as const, kind: 'stud' as const, note: '' },
  { id: 'east', length: depth, turn: 'right' as const, kind: 'stud' as const, note: '' },
  { id: 'south', length: width, turn: 'right' as const, kind: 'stud' as const, note: '' },
  { id: 'west', length: depth, turn: 'right' as const, kind: 'stud' as const, note: '' },
];

const emptyPlan = (): DesignPlan => ({
  walls: rectangleWalls(),
  openings: [],
  ceiling: { kind: 'drywall', height: 96 },
  floorKind: 'carpet',
  points: [],
  items: [],
  flooringAreas: [],
});

describe('room item catalog', () => {
  it('has unique ids and usable positive dimensions', () => {
    expect(new Set(ROOM_CATALOG.map((item) => item.id)).size).toBe(ROOM_CATALOG.length);
    for (const item of ROOM_CATALOG) {
      expect(item.size.width).toBeGreaterThan(0);
      expect(item.size.depth).toBeGreaterThan(0);
      expect(item.size.height).toBeGreaterThan(0);
    }
  });
});

describe('proposed-plan placement geometry', () => {
  it('snaps placement coordinates to whole inches', () => {
    expect(snapInches(13.49)).toBe(13);
    expect(snapInches(13.5)).toBe(14);
    expect(placeCatalogItem('side-table', 20.6, 31.2, 'side-1')).toMatchObject({ x: 21, y: 31 });
  });

  it('swaps width and depth after a 90 degree rotation', () => {
    const table = placeCatalogItem('counter-table-72', 30, 40, 'table-1');

    expect(rotatePlacement(table)).toMatchObject({ width: 36, depth: 72, rotation: 90 });
  });

  it('warns and identifies both items when placements overlap', () => {
    const plan = emptyPlan();
    plan.items = [
      placeCatalogItem('side-table', 40, 40, 'side-1'),
      placeCatalogItem('lounge-chair', 45, 45, 'chair-1'),
    ];

    expect(checkPlan(plan)).toContainEqual(expect.objectContaining({
      kind: 'overlap',
      itemIds: ['side-1', 'chair-1'],
    }));
  });

  it('warns when a stool has 20 inches behind it and clears at 24 inches', () => {
    const plan = emptyPlan();
    plan.items = [placeCatalogItem('counter-stool', 20, 60, 'stool-1')];

    expect(checkPlan(plan)).toContainEqual(expect.objectContaining({ kind: 'clearance', itemIds: ['stool-1'] }));

    plan.items[0]!.x = 24;
    expect(checkPlan(plan)).not.toContainEqual(expect.objectContaining({ kind: 'clearance', itemIds: ['stool-1'] }));
  });

  it('does not collide with a wall marked removed', () => {
    const plan = emptyPlan();
    plan.walls.push({
      id: 'partition',
      length: 80,
      turn: 'right',
      kind: 'stud',
      note: '',
      status: 'removed',
      start: [72, 20],
      end: [72, 100],
    });
    plan.items = [placeCatalogItem('side-table', 60, 50, 'side-1')];

    expect(checkPlan(plan)).not.toContainEqual(expect.objectContaining({ kind: 'wall', itemIds: ['side-1'] }));
  });

  it('fits the basement office fixture without clearance warnings', () => {
    const plan = emptyPlan();
    plan.openings.push({ id: 'door', wallId: 'south', kind: 'door', offset: 54, width: 36, height: 80, swing: 'left-in' });
    plan.items = [
      placeCatalogItem('tv-65-wall', 43, 2, 'tv'),
      placeCatalogItem('lounge-chair', 20, 64, 'lounge-1'),
      placeCatalogItem('lounge-chair', 92, 64, 'lounge-2'),
      rotatePlacement(placeCatalogItem('counter-table-72', 54, 104, 'table')),
      placeCatalogItem('counter-stool', 24, 104, 'stool-1'),
      placeCatalogItem('counter-stool', 24, 130, 'stool-2'),
      placeCatalogItem('counter-stool', 24, 156, 'stool-3'),
      { ...placeCatalogItem('counter-stool', 102, 104, 'stool-4'), rotation: 180 },
      { ...placeCatalogItem('counter-stool', 102, 130, 'stool-5'), rotation: 180 },
      { ...placeCatalogItem('counter-stool', 102, 156, 'stool-6'), rotation: 180 },
    ];

    expect(checkPlan(plan)).toEqual([]);
  });
});
