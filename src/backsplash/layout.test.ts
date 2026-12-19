import { fmtIn, layout, outlineLength, pack, parseIn, tileRegion, trimHeight } from './layout';
import type { BsArea, BsSpec } from './layout';

const noTrim = { left: false, right: false, top: false, bottom: false };
const spec: BsSpec = { tileW: 6, tileH: 2.5, thickness: 0.3125, joint: 0.1875, pattern: 'running', anchorX: 0.1875, wastePct: 10 };
const area = (x: number, y: number, w: number, h: number, trim = noTrim): BsArea => ({ id: `${x}`, label: '', x, y, w, h, trim });

describe('parseIn / fmtIn', () => {
  it('reads tape text', () => {
    expect(parseIn('36-1/2')).toBe(36.5);
    expect(parseIn('36 1/2"')).toBe(36.5);
    expect(parseIn('3/16')).toBe(0.1875);
    expect(parseIn('-2.5')).toBe(-2.5);
    expect(parseIn('abc')).toBeNaN();
  });
  it('writes sixteenths', () => {
    expect(fmtIn(5.375)).toBe('5-3/8"');
    expect(fmtIn(0.1875)).toBe('3/16"');
    expect(fmtIn(6)).toBe('6"');
  });
});

describe('tileRegion', () => {
  it('pulls outer edges in one joint, not the seam between areas', () => {
    const cells = tileRegion([area(0, 0, 10, 10), area(10, 0, 10, 10)], 0.25);
    expect(cells).toEqual([
      { x: 0.25, y: 0.25, w: 9.75, h: 9.5 },
      { x: 10, y: 0.25, w: 9.75, h: 9.5 },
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
