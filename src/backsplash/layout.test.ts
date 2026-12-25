import { clippedPolyArea, cutoutPoly, fmtIn, layout, outlineLength, pack, parseIn, tileRegion, trimHeight } from './layout';
import type { BsArea, BsCutout, BsSpec } from './layout';

const noTrim = { left: false, right: false, top: false, bottom: false };
const spec: BsSpec = { tileW: 6, tileH: 2.5, thickness: 0.3125, joint: 0.1875, pattern: 'running', anchorX: 0.1875, wastePct: 10 };
const area = (x: number, y: number, w: number, h: number, trim = noTrim): BsArea => ({ id: `${x}`, label: '', x, y, w, h, trim });

describe('parseIn / fmtIn', () => {
  it('reads tape text', () => {
    expect(parseIn('36-1/2')).toBe(36.5);
    expect(parseIn('36 1/2"')).toBe(36.5);
    expect(parseIn('3/16')).toBe(0.1875);
    expect(parseIn('-2.5')).toBe(-2.5);
    expect(parseIn('-2-11/16')).toBe(-2.6875);
    expect(parseIn(`3' 1/2"`)).toBe(36.5);
    expect(parseIn('abc')).toBeNaN();
    expect(parseIn('')).toBeNaN();
    expect(parseIn('361/2')).toBeNaN(); // 36 1/2 with the space missing, not 180-1/2
    expect(parseIn(`--2' 6"`)).toBeNaN();
  });
  it('writes sixteenths', () => {
    expect(fmtIn(5.375)).toBe('5-3/8"');
    expect(fmtIn(0.1875)).toBe('3/16"');
    expect(fmtIn(6)).toBe('6"');
  });
});

describe('tileRegion', () => {
  it('pulls outer edges in one joint, not the seam between areas', () => {
    expect(tileRegion([area(0, 0, 10, 10), area(10, 0, 10, 10)], 0.25)).toEqual([{ x: 0.25, y: 0.25, w: 19.5, h: 9.5 }]);
    // 12.7 + 23.4 is a hair less than 36.1 in the computer; that hair is no seam
    expect(tileRegion([area(12.7, 0, 23.4, 10), area(36.1, 0, 10, 10)], 0.25)).toHaveLength(1);
  });
  it('keeps the joint around an inside corner', () => {
    expect(tileRegion([area(0, 0, 10, 10), area(10, 0, 10, 5)], 0.25)).toEqual([
      { x: 0.25, y: 0.25, w: 9.5, h: 9.5 },
      { x: 9.75, y: 0.25, w: 10, h: 4.5 },
    ]);
  });
});

describe('layout', () => {
  it('lays a single 2.5x6 course with end cuts', () => {
    // 1 course tall exactly: joint + tile + joint
    const l = layout({ ...spec, pattern: 'stacked' }, [area(0, 0, 20, 2.875)], []);
    // tiles at 0.1875, 6.375, 12.5625 (full); last from 18.75 to 19.8125 = 1-1/16 wide
    expect(l.fullTiles).toBe(3);
    expect(l.groups).toEqual([{ w: 1.0625, h: 2.5, count: 1, note: '' }]);
    expect(l.warnings).toHaveLength(1); // 1-1/16 is a sliver
  });

  it('lists slivers once per size, and never flags a whole small tile', () => {
    const mosaic: BsSpec = { ...spec, tileW: 0.75, tileH: 0.75, joint: 0.125, pattern: 'stacked', anchorX: 0.125 };
    const l = layout(mosaic, [area(0, 0, 80, 80)], [], 'floor');
    expect(l.cutPieces).toBeGreaterThan(100);
    expect(l.warnings.length).toBeLessThanOrEqual(3);
    expect(l.warnings.some((w) => / and \d+ more:/.test(w))).toBe(true);

    const halfCut = layout(mosaic, [area(0, 0, 2.5, 2.5)], [], 'floor');
    expect(halfCut.cutPieces).toBe(5);
    expect(halfCut.warnings).toEqual([]);
  });

  it('does not flag decimal cuts right at the half-tile sliver threshold', () => {
    const decimal: BsSpec = { ...spec, tileW: 1, tileH: 1, joint: 0.1, pattern: 'stacked', anchorX: 0.1 };
    const l = layout(decimal, [area(0, 0, 6.2, 6.2)], [], 'floor');
    expect(l.cutPieces).toBe(11);
    expect(l.warnings).toEqual([]);
  });

  it('drops one full course below the counter behind the range', () => {
    const drop = -(spec.tileH + spec.joint);
    const l = layout(spec, [area(0, 0, 36, 18), area(36, drop, 30, 18 - drop, { ...noTrim, bottom: true }), area(66, 0, 36, 18)], []);
    const below = l.pieces.filter((p) => p.y < 0);
    expect(below.length).toBeGreaterThan(0);
    expect(below.every((p) => Math.abs(p.h - 2.5) < 1e-9)).toBe(true);
    expect(below.every((p) => p.x >= 36 + spec.joint - 1e-9 && p.x + p.w <= 66 - spec.joint + 1e-9)).toBe(true);
    expect(l.trimSegments).toEqual([30]);
    expect(l.tilesToBuy).toBe(Math.ceil(l.tilesUsed * 1.1));
  });

  it('cuts the tile beside a window sill one joint short, without a false notch', () => {
    const wall = [area(0, 0, 34.75, 6.375), area(0, 6.375, 34.75, 9.125), area(34.75, 0, 41.0625, 6.375)];
    const l = layout({ ...spec, tileW: 5.875, tileH: 2.875 }, wall, []);
    const beside = l.pieces.filter((p) => p.y > 6.1875 && p.x < 34.75);
    expect(Math.max(...beside.map((p) => p.x + p.w))).toBeCloseTo(34.75 - 0.1875, 9);
    expect(l.pieces.some((p) => p.notched)).toBe(false);
  });

  it('trims only the part of a side that no neighbour covers', () => {
    const l = layout(spec, [area(0, 0, 16, 15), area(16, -3, 33, 21, { ...noTrim, left: true })], []);
    expect(l.trimSegments).toEqual([3, 3]);
    expect(l.caulkInches).toBeCloseTo(outlineLength([area(0, 0, 16, 15), area(16, -3, 33, 21)]) - 6, 6);
    const lbTrim = { ...noTrim, left: true, bottom: true };
    const sharedTrim = layout(spec, [area(0, 0, 90, 40, lbTrim), area(0, 0, 40, 90, lbTrim)], []);
    expect(sharedTrim.trimSegments.reduce((s, v) => s + v, 0)).toBe(180);
  });

  it('warns when a size was changed and the next area was not moved, tiles or sheets', () => {
    for (const s of [spec, { ...spec, pattern: 'penny' as const }]) {
      expect(layout(s, [area(0, 0, 20.75, 10), area(20, 0, 20, 10)], []).warnings[0]).toContain('overlap by 3/4". If they should just touch, change Left (x) or Width');
      expect(layout(s, [area(0, 0, 20, 5.5), area(0, 6, 20, 9)], []).warnings[0]).toContain('are 1/2" apart. If they should just touch, change Bottom (y) or Height');
    }
    // on purpose: touching, an L of crossing boxes, a strip inside another area
    for (const areas of [[area(0, 0, 20, 10), area(20, 0, 20, 10)], [area(0, 0, 90, 40), area(0, 0, 40, 90)], [area(0, 0, 33, 21), area(31, 20, 2, 1)]]) {
      expect(layout(spec, areas, []).warnings.filter((w) => !w.startsWith('Sliver'))).toEqual([]);
    }
  });

  it('buys 110 tiles for 100 plus 10%', () => {
    const l = layout({ ...spec, tileW: 1, tileH: 1, joint: 0, anchorX: 0, pattern: 'stacked' }, [area(0, 0, 10, 10)], []);
    expect([l.tilesUsed, l.tilesToBuy]).toEqual([100, 110]);
  });

  it('flags pieces cut around an outlet', () => {
    const l = layout(spec, [area(0, 0, 36, 18)], [{ id: 'o', label: '', x: 10, y: 8, w: 2.25, h: 3.75 }]);
    expect(l.groups.some((g) => g.note.includes('outlet'))).toBe(true);
  });

  it('pairs end cuts from one tile', () => {
    expect(pack([3, 2.5, 2], 6, 0.125)).toEqual([[3, 2.5], [2]]);
  });
});

it('measures the outline of joined areas', () => {
  expect(outlineLength([area(0, 0, 10, 10), area(10, -2, 5, 12)])).toBe(10 + 10 + 10 + 5 + 12 + 5 + 2 + 0);
});

it('picks the trim height that covers tile plus thin-set', () => {
  expect(trimHeight(0.3125)).toBe('3/8" (10 mm)');
  expect(trimHeight(0.25)).toBe('5/16" (8 mm)');
});

describe('floor & penny', () => {
  const shower: BsCutout = {
    id: 'shower',
    label: 'Shower',
    x: 0,
    y: 0,
    w: 41.92,
    h: 41.92,
    corner: { at: 'tr', size: 21.92 },
    caulk: true,
  };
  const flange: BsCutout = { id: 'flange', label: 'Flange', x: 50, y: 60, w: 5, h: 5, round: true };

  it('computes net area, penny sheets, shower caulk, backer, and thin-set on a floor', () => {
    const pennySpec: BsSpec = {
      tileW: 0.75,
      tileH: 0.75,
      thickness: 0.25,
      joint: 0.125,
      pattern: 'penny',
      anchorX: 0,
      wastePct: 15,
      sheetSqft: 1,
    };
    const l = layout(pennySpec, [area(0, 0, 80, 80)], [shower, flange], 'floor');

    // Region is pulled in 1/8" on every outer wall: (80 - 2 * 0.125)^2 = 79.75^2 = 6360.0625 in^2.
    // Shower spans [0.125, 41.92] x [0.125, 41.92] inside region (41.795^2), minus the 21.92x21.92/2 tr corner triangle.
    // Round 5" flange is a 48-gon with r = 2.5: 48 * 0.5 * 2.5^2 * sin(2*pi/48) = 150 * sin(pi/24).
    const regionIn2 = 79.75 * 79.75;
    const showerIn2 = 41.795 * 41.795 - (21.92 * 21.92) / 2;
    const flangeIn2 = 150 * Math.sin(Math.PI / 24);
    const expectedNet = regionIn2 - showerIn2 - flangeIn2;

    expect(l.pieces).toEqual([]);
    expect(l.groups).toEqual([]);
    expect(l.tilesUsed).toBe(0);
    expect(l.tilesToBuy).toBe(0);
    expect(l.sqft).toBeCloseTo(expectedNet / 144, 6);
    expect(l.sheetsUsed).toBe(Math.ceil(expectedNet / 144));
    expect(l.sheetsToBuy).toBe(Math.ceil((expectedNet * 1.15) / 144));
    expect(Math.abs(l.caulkInches - 71)).toBeLessThan(0.5);
    expect(l.backerSheets).toBe(Math.ceil(((expectedNet / 144) * 1.1) / 15));
    expect(l.thinsetBags).toBe(Math.ceil(expectedNet / 144 / 50 + expectedNet / 144 / 80));
    expect(cutoutPoly(flange)).toHaveLength(48);
    expect(clippedPolyArea(cutoutPoly(shower), l.region[0]!)).toBeCloseTo(showerIn2, 6);
  });

  it('drops stacked 12x12 tiles inside the shower cutout and uses net area', () => {
    const stackedSpec: BsSpec = {
      tileW: 12,
      tileH: 12,
      thickness: 0.25,
      joint: 0.125,
      pattern: 'stacked',
      anchorX: 0.125,
      wastePct: 15,
    };
    const withoutShower = layout(stackedSpec, [area(0, 0, 80, 80)], [], 'floor');
    const withShower = layout(stackedSpec, [area(0, 0, 80, 80)], [shower], 'floor');
    expect(withShower.pieces.length).toBeLessThan(withoutShower.pieces.length);
    expect(withShower.sqft).toBeLessThan(withoutShower.sqft);
    expect(withShower.groutCubicInches).toBeGreaterThan(20);
    expect(withShower.groutGallons).toBe(1);
    // the tile at 36.5 .. 48.5 both ways sits in the shower's cut-off corner, clear of the 45 degree front
    expect(withShower.pieces.find((p) => Math.abs(p.x - 36.5) < 1e-6 && Math.abs(p.y - 36.5) < 1e-6)?.full).toBe(true);
    expect(withShower.groups.some((g) => g.note === 'cut around fixture')).toBe(true);
  });

  it('subtracts floor cutouts from sqft, materials, and tileArea even when no whole tile is dropped', () => {
    const stackedSpec: BsSpec = {
      tileW: 12,
      tileH: 12,
      thickness: 0.25,
      joint: 0.125,
      pattern: 'stacked',
      anchorX: 0.125,
      wastePct: 15,
    };
    const innerFlange: BsCutout = { id: 'flange', label: 'Flange', x: 50, y: 50, w: 5, h: 5, round: true };
    const withFlange = layout(stackedSpec, [area(0, 0, 80, 80)], [innerFlange], 'floor');
    const regionIn2 = 79.75 * 79.75;
    const flangeIn2 = 150 * Math.sin(Math.PI / 24);
    const expectedNet = regionIn2 - flangeIn2;
    const expectedGroutIn2 = regionIn2 - 79 * 79;

    expect(withFlange.sqft).toBeCloseTo(expectedNet / 144, 6);
    expect(withFlange.groutCubicInches).toBeCloseTo(expectedGroutIn2 * 0.25 * 1.2, 6);

    const bigTileSpec: BsSpec = { ...stackedSpec, tileW: 24, tileH: 24 };
    const vanity: BsCutout = { id: 'vanity', label: 'Vanity', x: 0, y: 0, w: 22, h: 48 };
    const bath = layout(bigTileSpec, [area(0, 0, 60, 76)], [vanity], 'floor');
    const bathRegionIn2 = (60 - 0.25) * (76 - 0.25);
    const vanityIn2 = (22 - 0.125) * (48 - 0.125);
    const bathNetSqft = (bathRegionIn2 - vanityIn2) / 144;

    expect(bath.sqft).toBeCloseTo(bathNetSqft, 6);
    expect(bath.backerSheets).toBe(Math.ceil((bathNetSqft * 1.1) / 15));
    expect(bath.thinsetBags).toBe(Math.ceil(bathNetSqft / 50 + bathNetSqft / 80));
  });

  it('takes the shared part of overlapping cutouts off once', () => {
    const box = (x: number, y: number): BsCutout => ({ id: `${x}`, label: 'Vanity', x, y, w: 20, h: 20, caulk: true });
    const l = layout({ ...spec, pattern: 'penny' }, [area(0, 0, 60, 60)], [box(10, 10), box(20, 20)], 'floor');
    expect(l.sqft * 144).toBeCloseTo((60 - 2 * spec.joint) ** 2 - (400 + 400 - 100), 6);
    expect(Math.abs(l.caulkInches - 120)).toBeLessThan(0.5); // around both, not along the shared part
    const sharedEdge = layout({ ...spec, pattern: 'penny' }, [area(0, 0, 60, 60)], [{ ...box(10, 10), h: 40 }, { ...box(10, 10), w: 40 }], 'floor');
    expect(sharedEdge.caulkInches).toBeCloseTo(160, 6);
    // a tile half under one cutout and half under the next is not cut, it is gone
    const tiles = { ...spec, tileW: 12, tileH: 12, pattern: 'stacked' as const };
    expect(layout(tiles, [area(0, 0, 60, 13)], [{ ...box(0, 0), w: 18 }, { ...box(18, 0), w: 18 }], 'floor').pieces.some((p) => p.x + p.w < 36)).toBe(false);
  });

  it('keeps wall layout results unchanged', () => {
    const wall = layout(spec, [area(0, 0, 36, 18)], [{ id: 'o', label: '', x: 10, y: 8, w: 2.25, h: 3.75 }]);
    expect(wall.sheetsUsed).toBe(0);
    expect(wall.sheetsToBuy).toBe(0);
    expect(wall.backerSheets).toBe(0);
    expect(wall.thinsetBags).toBe(0);
    expect(wall.sqft).toBeCloseTo(((36 - 2 * spec.joint) * (18 - 2 * spec.joint)) / 144, 6);
    expect(wall.caulkInches).toBeCloseTo(2 * (36 + 18), 6);
  });
});
