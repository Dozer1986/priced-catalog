import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPatch, validatePatch } from '../patch.js';
import { build, normalize, encode, decode } from '../model.js';
import room from '../example/room.mjs';
import { box, prism, cyl, tube } from '../shapes.js';

const paint = { floor: { carpet: 'paint:#228844' } };
const small = box(1,2,1,2,0,1);
const addition = (...prims) => ({ add: [{ id:'sample', label:'Sample', prims }] });

test('links keep the patch and the original room stays reusable', () => {
  const extra = { paint, hide:['chair'], ...addition(small, prism([[1,1],[2,1],[1,2]],1,2),
    cyl([1,1,0],[1,1,1],0.5), tube([[2,2,2],[3,3,3]],0.5)) };
  const state = normalize(room, {extra});
  assert.deepEqual(decode(encode(state)).extra, extra);
  const s = build(room, state);
  assert.equal(s.things.find(t => t.id === 'floor').prims[0].m, 'paint:#228844');
  assert.equal(s.things.at(-1).prims.length, 4);
  assert(!s.things.some(t => t.id === 'chair'));
  assert.equal(build(room, {}).things.find(t => t.id === 'floor').prims[0].m, 'carpet');
});

test('reject unsafe and oversized geometry, unknown keys and materials', () => {
  for (const q of [null, { run:'bad' }, JSON.parse('{"paint":{"__proto__":{}}}'), { hide:['constructor'] },
    { paint: { door: { paint: 'bad' } } }, addition({ ...small, a:[1,NaN,1] }),
    addition({ ...small, t:'mesh' }), addition({ ...small, b:[2,2,Infinity] }),
    addition(...Array(41).fill(small)), addition({ ...small, b:[2,2,room.ceil(1)+1] }),
    addition(cyl([0,0,1],[0,0,2],1)), addition({ ...small, command:'bad' })]) {
    assert.throws(() => validatePatch(q,room));
    assert.equal(normalize(room, { extra:q }).extra, undefined);
  }
});

test('no hiding protected things or moving them through other keys', () => {
  for (const id of ['wall-back','pipe','panel','missing']) {
    assert.throws(() => applyPatch(room,build(room,{}),{hide:[id]}));
  }
  assert.throws(() => validatePatch({move:{panel:[0,0,0]}}));
  assert.throws(() => applyPatch(room,build(room,{}),addition(small, ...Array(40).fill(small))));
  assert.throws(() => applyPatch(room,build(room,{}),{paint:{floor:{glass:'green'}}}));
});
