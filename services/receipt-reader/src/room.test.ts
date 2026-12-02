import { describe, expect, it } from 'vitest';
import { DesignSchema, QuestionsSchema } from './room.js';

export const designFixture = {
  concept: 'A work-first bar office with concealed storage.',
  zones: [{ name: 'Work', purpose: 'Seats six people for meetings.' }],
  placements: [
    { catalogId: 'counter-table-72', x: 36, y: 72, rotation: 90, w: 36, d: 72, note: 'Centered in the work zone.' },
  ],
  elevations: [{ wall: 0, svg: `<svg viewBox="0 0 144 96"><text x="10" y="20">12' 0"</text></svg>` }],
  lighting: {
    fixtures: [{ name: 'Existing can light', x: 48, y: 48, note: 'Keep.' }],
    scenes: [{ name: 'work', settings: 'All cans at 100%.' }],
  },
  electrical: ['Keep the existing north-wall outlet.'],
  finishes: [{ area: 'North wall', material: 'Paint', color: 'Warm white', note: 'Match the sample.' }],
  parts: [{ item: 'Paint', qty: 2, unit: 'gal', note: 'Confirm after measuring wall area.' }],
  labor: [{ task: 'Paint walls', hours: 8 }],
  openQuestions: ['Confirm the paint sample in daylight.'],
};

describe('room Claude output schemas', () => {
  it('accepts a complete design fixture', () => {
    expect(DesignSchema.parse(designFixture)).toEqual(designFixture);
  });

  it('requires three to five questions with two to four choices each', () => {
    const question = { id: 'table-shape', question: 'Which table shape?', why: 'It controls circulation.', choices: ['Rectangle', 'Round'], allowOther: true };
    expect(QuestionsSchema.parse({ questions: [question, question, question] }).questions).toHaveLength(3);
    expect(() => QuestionsSchema.parse({ questions: [question, question] })).toThrow();
    expect(() => QuestionsSchema.parse({ questions: [{ ...question, choices: ['Rectangle'] }, question, question] })).toThrow();
  });
});
