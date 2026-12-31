import { describe, expect, it, vi } from 'vitest';

vi.mock('../tracker/db', () => ({ getStoredSyncCredentials: vi.fn() }));

import {
  buildConfirmPayload,
  buildDesignUpdate,
  buildStepProgress,
  defaultAreaForRoom,
  extractConfirmNumbers,
  nextPhotoSlot,
  partitionConfirmNumbers,
  plainError,
  studioScreenState,
  type StudioDesignJson,
  type StudioJobDetail,
  type StudioRoomJson,
} from './studio';

function makeDetail(step: string, state: string, extra: Partial<StudioJobDetail> = {}): StudioJobDetail {
  return {
    id: 'room-job-1',
    job: {
      title: 'Laundry room',
      wishes: 'Add a shelf',
      area: 'Carmel',
      taped_lengths: [{ what: 'ceiling', inches: 96 }],
      pays_travel: true,
    },
    status: {
      step,
      state,
      message: 'Status message.',
      updated: '2026-12-30T12:00:00Z',
    },
    photos: ['photo_01.jpg', 'photo_02.jpg', 'photo_03.jpg', 'photo_04.jpg'],
    ...extra,
  };
}

describe('studioScreenState', () => {
  it('maps null and worker statuses to the five screens', () => {
    expect(studioScreenState(null)).toBe('intake');
    expect(studioScreenState(makeDetail('intake', 'waiting'))).toBe('intake');
    expect(studioScreenState(makeDetail('observe', 'queued'))).toBe('working');
    expect(studioScreenState(makeDetail('solve', 'running'))).toBe('working');
    expect(studioScreenState(makeDetail('render', 'queued'))).toBe('working');
    expect(studioScreenState(makeDetail('confirm', 'waiting'))).toBe('confirm');
    expect(studioScreenState(makeDetail('design', 'failed'))).toBe('failed');
    expect(studioScreenState(makeDetail('ready', 'ready'))).toBe('ready');
  });
});

describe('buildStepProgress', () => {
  it('marks steps before current as done, current as now, and later as to come', () => {
    const progress = buildStepProgress({ step: 'render', state: 'running', message: 'Rendering.' });
    expect(progress.find((s) => s.step === 'observe')?.phase).toBe('done');
    expect(progress.find((s) => s.step === 'confirm')?.phase).toBe('done');
    expect(progress.find((s) => s.step === 'render')?.phase).toBe('now');
    expect(progress.find((s) => s.step === 'layers')?.phase).toBe('todo');
    expect(progress.find((s) => s.step === 'check')?.phase).toBe('todo');
  });
});

describe('confirm number extraction, ordering, and payload', () => {
  const sampleRoom: StudioRoomJson = {
    ceiling: { value: 96, source: 'fitted', pm: 0.6 },
    walls: [
      { id: 'back', name: 'Sink Wall', length: { value: 96, source: 'taped' } },
      { id: 'right', name: 'Window Wall', length: { value: 84, source: 'fitted', pm: 1.8 } },
    ],
    openings: [
      {
        id: 'door',
        kind: 'door',
        wall: 'back',
        at: 10,
        width: 32,
        height: 80,
        z: 0,
        source: 'fitted',
        guessed: ['z'],
        pm: { at: 0.4, width: 1.4, height: 0.5 },
      },
    ],
    things: [
      {
        id: 'sink',
        part: 'laundry_sink',
        wall: 'back',
        at: 2,
        z: 0,
        size: [24, 24, 34],
        source: 'fitted',
        guessed: ['d'],
        pm: { at: 0.3, z: 0.2, size: [0.5, 0, 2.2] },
      },
    ],
  };

  it('extracts ceiling, walls, openings, and things with exact worker keys', () => {
    const items = extractConfirmNumbers(sampleRoom);
    expect(items.map((i) => i.key)).toEqual([
      'ceiling',
      'wall.back',
      'wall.right',
      'opening.door.width',
      'opening.door.height',
      'opening.door.at',
      'opening.door.z',
      'thing.sink.at',
      'thing.sink.z',
      'thing.sink.w',
      'thing.sink.d',
      'thing.sink.h',
    ]);
    expect(items.find((i) => i.key === 'wall.back')?.source).toBe('taped');
    expect(items.find((i) => i.key === 'opening.door.z')?.source).toBe('guessed');
    expect(items.find((i) => i.key === 'thing.sink.d')?.source).toBe('guessed');
    expect(items.find((i) => i.key === 'thing.sink.h')?.pm).toBe(2.2);
  });

  it('puts guessed numbers and pm > 1" first under Please tape these', () => {
    const items = extractConfirmNumbers(sampleRoom);
    const { tapeFirst, rest } = partitionConfirmNumbers(items);

    // the door stands on the floor and nobody tapes a sink's depth: neither asks for a tape
    expect(tapeFirst.map((i) => i.key)).toEqual(['wall.right', 'opening.door.width']);
    expect(rest.map((i) => i.key).slice(0, 2)).toEqual(['thing.sink.d', 'thing.sink.h']);
    expect(rest.map((i) => i.key)).toContain('ceiling');
    expect(rest.map((i) => i.key)).toContain('wall.back');
    expect(rest.map((i) => i.key)).not.toContain('wall.right');
  });

  it('sends only the numbers the user typed, parsed from feet/inches or inches', () => {
    const items = extractConfirmNumbers(sampleRoom);
    const result = buildConfirmPayload(items, {
      'wall.right': `7' 2"`,
      'opening.door.z': '0',
      'ceiling': '   ',
    });

    expect(result.errors).toEqual({});
    expect(result.numbers).toEqual({
      'wall.right': 86,
      'opening.door.z': 0,
    });
  });

  it('rejects invalid or negative numbers without dropping valid keys', () => {
    const items = extractConfirmNumbers(sampleRoom);
    const result = buildConfirmPayload(items, {
      'wall.right': '55/8',
      'ceiling': '0',
    });

    expect(Object.keys(result.errors)).toEqual(['ceiling', 'wall.right']);
    expect(result.numbers).toEqual({});
  });

  it('shows from the wall (off) only when off > 0 and allows 0 or more', () => {
    const roomWithIsland: StudioRoomJson = {
      ...sampleRoom,
      things: [
        ...sampleRoom.things!,
        {
          id: 'island',
          part: 'island',
          wall: 'back',
          at: 30,
          z: 0,
          off: 36,
          size: [48, 24, 36],
          source: 'fitted',
        },
      ],
    };
    const items = extractConfirmNumbers(roomWithIsland);
    expect(items.find((i) => i.key === 'thing.sink.off')).toBeUndefined();
    const offItem = items.find((i) => i.key === 'thing.island.off');
    expect(offItem).toMatchObject({ label: 'island (island) — from the wall', value: 36, source: 'fitted', allowZero: true });

    const ok = buildConfirmPayload(items, { 'thing.island.off': '0' });
    expect(ok.errors).toEqual({});
    expect(ok.numbers['thing.island.off']).toBe(0);

    const bad = buildConfirmPayload(items, { 'thing.island.off': '-2' });
    expect(bad.errors['thing.island.off']).toBeDefined();
  });
});

describe('buildDesignUpdate', () => {
  const original: StudioDesignJson = {
    version: 1,
    title: 'Sample room',
    options: [
      {
        id: 'shelf',
        group: 'wall',
        name: 'Open shelf',
        text: 'Wood shelf.',
        hours: 2,
        materials: 100,
        work: 'skilled',
        drying_days: 0,
        parts: [{ part: 'shelf', wall: 'back', at: 4, z: 50, size: [24, 10, 1.5] }],
      },
    ],
    looks: [{ name: 'Base', options: ['shelf'] }],
  };

  it('updates editable fields while preserving parts, group, and looks', () => {
    const updated = buildDesignUpdate(original, [
      { id: 'shelf', name: 'Oak shelf', text: 'Two coats of finish.', hours: '3.5', materials: '140', work: 'specialty', drying_days: '1' },
    ]);

    expect(updated.error).toBeUndefined();
    expect(updated.design?.options[0]).toMatchObject({
      id: 'shelf',
      group: 'wall',
      name: 'Oak shelf',
      text: 'Two coats of finish.',
      hours: 3.5,
      materials: 140,
      work: 'specialty',
      drying_days: 1,
    });
    expect(updated.design?.options[0]?.parts).toEqual(original.options[0]?.parts);
    expect(updated.design?.looks).toEqual(original.looks);
  });

  it('rejects negative hours or fractional drying days', () => {
    expect(
      buildDesignUpdate(original, [
        { id: 'shelf', name: 'Oak shelf', text: '', hours: '-1', materials: '100', work: 'skilled', drying_days: '0' },
      ]).error,
    ).toMatch(/Hours/);
    expect(
      buildDesignUpdate(original, [
        { id: 'shelf', name: 'Oak shelf', text: '', hours: '2', materials: '100', work: 'skilled', drying_days: '1.5' },
      ]).error,
    ).toMatch(/Drying days/);
  });
});

describe('helpers', () => {
  it('formats plain error sentences without stacks or bare codes', () => {
    expect(plainError(new Error('Upload must be a JPEG or PNG image'))).toBe('Upload must be a JPEG or PNG image.');
    expect(plainError('500')).toBe('Room Studio could not complete that request.');
    expect(plainError(new Error('TypeError: Failed to fetch\n  at foo (bar.ts:1)'))).toBe('Failed to fetch.');
  });

  it('picks non-colliding photo slots and room default area', () => {
    expect(nextPhotoSlot(['photo_01.jpg', 'photo_04.jpg'], [2])).toBe(5);
    const jobs = [{ _id: 'job:1' as const, area: 'Monticello' }];
    expect(defaultAreaForRoom({ jobId: 'job:1' }, jobs)).toBe('Monticello');
    expect(defaultAreaForRoom({ jobId: '' }, jobs)).toBe('Carmel');
  });
});
