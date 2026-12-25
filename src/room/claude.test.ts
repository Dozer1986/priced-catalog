import { describe, expect, it } from 'vitest';
import type { RoomDoc } from '../tracker/types';
import { appendDecision, buildRoomRequest, designPlacements, svgImageSrc } from './claude';

describe('Claude room helpers', () => {
  it('turns elevation SVG into an image data URL that round-trips, including non-ASCII labels', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>12\u2032 0\u2033</text></svg>';
    const src = svgImageSrc(svg);
    expect(src.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(decodeURIComponent(escape(atob(src.split(',')[1]!)))).toBe(svg);
  });

  it('adds the SVG namespace when Claude omits it, so the <img> can render it', () => {
    const src = svgImageSrc('<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>');
    const decoded = decodeURIComponent(escape(atob(src.split(',')[1]!)));
    expect(decoded).toBe('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>');
  });

  it('appends an answered question without replacing earlier decisions', () => {
    const room = { decisions: [{ question: 'Keep the desk?', answer: 'Yes', date: '2026-12-01' }] } as RoomDoc;

    const updated = appendDecision(room, 'Which table?', 'Rectangle', '2026-12-02');

    expect(updated.decisions).toEqual([
      { question: 'Keep the desk?', answer: 'Yes', date: '2026-12-01' },
      { question: 'Which table?', answer: 'Rectangle', date: '2026-12-02' },
    ]);
    expect(room.decisions).toHaveLength(1);
  });

  it('builds a room request without attachment stubs and with base64 photo data', async () => {
    const room = {
      _id: 'room:sample',
      inspiration: [{ attachmentName: 'inspiration-1.jpg', tag: 'design', note: 'Cabinet shape', referenceOnly: true }],
      _attachments: { 'inspiration-1.jpg': { stub: true } },
    } as unknown as RoomDoc;

    const request = await buildRoomRequest(room, async () => new Blob(['photo'], { type: 'image/jpeg' }));

    expect(request.room).not.toHaveProperty('_attachments');
    expect(request.catalog).toContainEqual({ id: 'counter-table-72', name: 'Counter-height table, seats 6', category: 'furniture', w: 72, d: 36, h: 36 });
    expect(request.photos).toEqual([{ type: 'image/jpeg', data: 'cGhvdG8=', tag: 'design', note: 'Cabinet shape', referenceOnly: true }]);
  });

  it('turns Claude placements into plan items using Claude dimensions', () => {
    expect(designPlacements([{ catalogId: 'counter-table-72', x: 12, y: 24, rotation: 90, w: 36, d: 72, note: 'Work zone' }]).items)
      .toEqual([expect.objectContaining({ catalogId: 'counter-table-72', x: 12, y: 24, width: 36, depth: 72, height: 36, rotation: 90 })]);
  });

  it('drops placements whose catalog id does not exist and reports them', () => {
    const { items, unplaced } = designPlacements([
      { catalogId: 'sofa', x: 0, y: 0, rotation: 0, w: 80, d: 36, note: '' },
      { catalogId: 'side-table', x: 5, y: 5, rotation: 0, w: 20, d: 20, note: '' },
    ]);
    expect(items.map((item) => item.catalogId)).toEqual(['side-table']);
    expect(unplaced).toEqual(['sofa']);
  });

  it('reports flooring ids as unplaced instead of making them plan items', () => {
    const { items, unplaced } = designPlacements([
      { catalogId: 'carpet-area', x: 0, y: 0, rotation: 0, w: 120, d: 120, note: '' },
      { catalogId: 'side-table', x: 5, y: 5, rotation: 0, w: 20, d: 20, note: '' },
    ]);
    expect(items.map((item) => item.catalogId)).toEqual(['side-table']);
    expect(unplaced).toEqual(['carpet-area']);
  });
});
