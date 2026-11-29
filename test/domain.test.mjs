import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalHash, normalizeId } from '../dist/domain/types.js';

test('Notion URLs and database keys can share one normalized ID', () => {
  const compact = 'A1B2C3D41234567890ABCDEF12345678';
  const id = 'a1b2c3d4-1234-5678-90ab-cdef12345678';
  assert.equal(normalizeId(compact), id);
  assert.equal(normalizeId(id), id);
  for (const invalid of ['1234', compact + '-', id.replace('-', '/'), ' ' + id]) {
    assert.throws(() => normalizeId(invalid));
  }
});

test('hashing JSON ignores object key order and preserves array order and special keys', () => {
  const first = JSON.parse('{"items":[{"z":0,"a":1},2],"__proto__":"user data"}');
  const second = JSON.parse('{"__proto__":"user data","items":[{"a":1,"z":0},2]}');
  assert.equal(canonicalHash(first), canonicalHash(second));
  assert.notEqual(canonicalHash(first), canonicalHash({ items: first.items }));
  assert.notEqual(canonicalHash(first), canonicalHash({ ...first, items: [2, first.items[0]] }));
});
