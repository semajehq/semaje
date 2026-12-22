import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cer, norm } from '../cer.ts'

test('normalization ignores case, punctuation and spaces, keeps diacritics', () => {
  assert.equal(norm('Habari, ya Asubuhi!'), 'habariyaasubuhi')
  assert.equal(norm('Gĩkũyũ'), 'gĩkũyũ')
})

test('cer counts edits per reference character', () => {
  assert.equal(cer('habari', 'habari'), 0)
  assert.equal(cer('Habari.', 'habari'), 0)
  assert.equal(cer('abcd', 'abxd'), 0.25)
  assert.equal(cer('abcd', ''), 1)
  assert.equal(cer('ab', 'abcd'), 1)        // insertions can push CER past 100%; nothing caps it
  assert.equal(cer('', 'anything'), 0)      // empty reference: defined as 0, the caller must not score it
})
