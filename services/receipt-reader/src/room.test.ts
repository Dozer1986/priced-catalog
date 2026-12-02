import { describe, expect, it } from 'vitest';
import { DesignSchema, QuestionsSchema } from './room.js';
import { designFixture } from './room.fixture.js';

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
