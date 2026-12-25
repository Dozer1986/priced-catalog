import { describe, expect, it } from 'vitest';
import { addDays, nextQuoteNumber, quoteTotals } from '../tracker/billing';
import type { JobDoc, RoomDesignResult, RoomDoc, SettingsDoc } from '../tracker/types';
import { designToQuote } from './quote';

const settings: SettingsDoc = {
  _id: 'settings',
  type: 'settings',
  businessName: 'KAMOTec',
  defaultRate: 100,
  taxRate: 0.07,
  taxLabel: 'Indiana sales tax',
  paymentTerms: 'Payment due on receipt. Cash, check, Venmo or Zelle.',
};

const sampleJob: JobDoc = {
  _id: 'job:basement-office',
  type: 'job',
  customer: 'Sam Sample',
  address: '12 Sample St\nWestfield, IN 46074',
  name: 'Basement office remodel',
  rate: 110,
  status: 'open',
  createdAt: '2026-12-01T10:00:00.000Z',
};

const sampleRoom: RoomDoc = {
  _id: 'room:basement-office',
  type: 'room',
  jobId: sampleJob._id,
  name: 'Basement office',
  site: 'Sample home',
  date: '2026-12-02',
  existing: {
    walls: [],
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
  createdAt: '2026-12-02T09:00:00.000Z',
};

const sampleDesign: RoomDesignResult = {
  concept: 'Split the basement room into a six-seat counter work zone and a lounge with a wall-mounted TV.',
  zones: [{ name: 'Work', purpose: 'Conference and bar seating' }],
  placements: [],
  elevations: [],
  lighting: { fixtures: [], scenes: [] },
  electrical: [],
  finishes: [],
  parts: [
    { item: 'counter-stool', qty: 4, unit: 'each', note: 'Walnut seat, matte black frame' },
    { item: 'Recessed can light', qty: 6, unit: 'each', note: '4-inch warm dim' },
    { item: 'Pocket-door cabinet hardware', qty: 1, unit: 'set', note: 'Heavy duty 72-inch span' },
  ],
  labor: [
    { task: 'Rough electrical & recessed cans', hours: 5.5 },
    { task: 'Cabinet and pocket-door framing', hours: 8 },
  ],
  openQuestions: [
    'Confirm ceiling joist direction before cutting can lights.',
    'Verify plumbing drain access behind the wet wall.',
  ],
};

describe('designToQuote', () => {
  it('computes totals from labor hours * rate, with every part left at $0 until priced', () => {
    const today = '2026-12-02';
    const quoteNumber = nextQuoteNumber(['Q-2026-001', 'Q-2026-003'], today);
    const quote = designToQuote(sampleRoom, sampleDesign, sampleJob, settings, quoteNumber, today);

    expect(quote).toMatchObject({
      type: 'quote',
      jobId: sampleJob._id,
      number: 'Q-2026-004',
      date: '2026-12-02',
      validUntil: addDays(today, 30),
      status: 'draft',
      businessName: settings.businessName,
      customer: sampleJob.customer,
      address: sampleJob.address,
      jobName: sampleJob.name,
      rateCents: 11000,
      taxRate: 0.07,
      taxLabel: settings.taxLabel,
    });
    expect(quote).not.toHaveProperty('totals');

    const totals = quoteTotals(quote);
    // Labor: (5.5 + 8) = 13.5 hrs * $110/hr = $1,485.00 (148500 cents)
    // Items: every part is $0 until priced on the quote
    // Due: 148500 cents
    expect(totals).toEqual({
      equipmentCents: 0,
      materialsCents: 0,
      laborHours: 13.5,
      laborCents: 148500,
      subtotalCents: 148500,
      taxCents: 0,
      dueCents: 148500,
    });
  });

  it('emits every part as $0 with "price needed", even one named like a catalog id', () => {
    const design: RoomDesignResult = {
      ...sampleDesign,
      parts: [
        { item: 'counter-stool', qty: 2, unit: 'roll', note: 'Under-cabinet 2700K' },
        { item: 'Custom walnut countertop', qty: 18, unit: 'sq ft', note: '1.5 in thick' },
      ],
    };

    const quote = designToQuote(sampleRoom, design, sampleJob, settings, 'Q-2026-001', '2026-12-02');

    expect(quote.items).toEqual([
      {
        kind: 'materials',
        description: 'counter-stool (roll) — Under-cabinet 2700K — price needed',
        qty: 2,
        unitPriceCents: 0,
      },
      {
        kind: 'materials',
        description: 'Custom walnut countertop (sq ft) — 1.5 in thick — price needed',
        qty: 18,
        unitPriceCents: 0,
      },
    ]);
  });

  it('rounds the estimated hours like the quote form does', () => {
    const design: RoomDesignResult = { ...sampleDesign, labor: [{ task: 'Wiring', hours: 4 / 3 }] };
    expect(designToQuote(sampleRoom, design, sampleJob, settings, 'Q-2026-001', '2026-12-02').labor).toEqual([{ task: 'Wiring', hours: 1.33 }]);
  });

  it('continues the quote number sequence and makes distinct drafts without overwriting', () => {
    const today = '2026-12-02';
    const firstNumber = nextQuoteNumber(['Q-2026-002', 'Q-2026-009'], today);
    const first = designToQuote(sampleRoom, sampleDesign, sampleJob, settings, firstNumber, today);

    const secondNumber = nextQuoteNumber(['Q-2026-002', 'Q-2026-009', first.number], today);
    const second = designToQuote(sampleRoom, sampleDesign, sampleJob, settings, secondNumber, today);

    expect(first.number).toBe('Q-2026-010');
    expect(second.number).toBe('Q-2026-011');
    expect(second._id).not.toBe(first._id);
    expect(first.status).toBe('draft');
    expect(second.status).toBe('draft');
  });

  it('trims long concepts and formats open questions into notes', () => {
    const longConcept = 'word '.repeat(80);
    const quote = designToQuote(
      sampleRoom,
      { ...sampleDesign, concept: longConcept },
      sampleJob,
      settings,
      'Q-2026-001',
      '2026-12-02',
    );

    expect(quote.summary.length).toBeLessThanOrEqual(280);
    expect(quote.summary.endsWith('…')).toBe(true);
    expect(quote.notes).toBe(
      'Open questions:\n- Confirm ceiling joist direction before cutting can lights.\n- Verify plumbing drain access behind the wet wall.',
    );

    const noQuestions = designToQuote(
      sampleRoom,
      { ...sampleDesign, openQuestions: [] },
      sampleJob,
      settings,
      'Q-2026-002',
      '2026-12-02',
    );
    expect(noQuestions.notes).toBe('');
  });

  it('throws a clear error when the room has no linked job', () => {
    expect(() =>
      designToQuote({ ...sampleRoom, jobId: '' }, sampleDesign, sampleJob, settings, 'Q-2026-001', '2026-12-02'),
    ).toThrow(/link a kamo services job/i);

    expect(() =>
      designToQuote(sampleRoom, sampleDesign, undefined, settings, 'Q-2026-001', '2026-12-02'),
    ).toThrow(/link a kamo services job/i);

    expect(() =>
      designToQuote(sampleRoom, sampleDesign, { ...sampleJob, _id: 'job:other' }, settings, 'Q-2026-001', '2026-12-02'),
    ).toThrow(/link a kamo services job/i);
  });
});
