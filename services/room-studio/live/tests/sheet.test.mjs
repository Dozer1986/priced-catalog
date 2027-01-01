import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spot } from '../requests/sheet.mjs';

test('spot formats standard back-wall and top surfaces and computes room coordinates for other bases', () => {
  assert.equal(
    spot({ label: 'Cabinet top', plane: 'top', origin: [12, 0, 30], u: [1, 0, 0], v: [0, 1, 0] }, { u: 10, v: 12, rot: 0 }),
    'Cabinet top, 10″ from left, 12″ from back',
  );
  assert.equal(
    spot({ label: 'Back wall', plane: 'wall', origin: [10, 0, 12], u: [1, 0, 0], v: [0, 0, 1] }, { u: 8, v: 20, rot: 0 }),
    'Back wall, 8″ from left, 32″ up from floor',
  );
  assert.equal(
    spot({ label: 'Left desk', plane: 'top', origin: [0, 20, 30], u: [0, 1, 0], v: [1, 0, 0] }, { u: 12, v: 10, rot: 90 }),
    'Left desk, 10″ from the left wall, 32″ from the back wall, 30″ up from floor, turned 90°',
  );
  assert.equal(
    spot({ label: 'Left wall', plane: 'wall', origin: [0, 20, 10], u: [0, 1, 0], v: [0, 0, 1] }, { u: 15, v: 24, rot: 0 }),
    'Left wall, 0″ from the left wall, 35″ from the back wall, 34″ up from floor',
  );
  assert.equal(
    spot({ label: 'Back wall', plane: 'wall', origin: [10, 0, 80], u: [1, 0, 0], v: [0, 0, -1] }, { u: 12, v: 20, rot: 0 }),
    'Back wall, 22″ from the left wall, 0″ from the back wall, 60″ up from floor',
  );
});
