import assert from 'node:assert/strict'
import { test } from 'node:test'

import { afterRead, rings } from './watches.ts'

const waiting = since => ({ txid: 'a', since, block: null, missing: false })
const mined = (since, hash) => ({
  ...waiting(since),
  block: { height: 7, hash },
})
const read = (blockHash, confirmations) => ({
  height: 7,
  blockHash,
  confirmations,
})

test('a confirmation mines it, for good', () => {
  const after = afterRead(waiting(1), read('x', 1))
  assert.deepEqual(after, mined(1, 'x'))
  assert.equal(afterRead(after, null), after)
})

test('a stale block does not count as mined', () => {
  assert.deepEqual(afterRead(waiting(1), read('x', 0)), waiting(1))
})

test('one the node lost is still watched', () => {
  const lost = afterRead(waiting(1), null)
  assert.deepEqual(lost, { ...waiting(1), missing: true })
  assert.deepEqual(
    afterRead(lost, { height: null, blockHash: null, confirmations: 0 }),
    waiting(1),
  )
  assert.deepEqual(afterRead(lost, read('x', 1)), mined(1, 'x'))
})

test('each block rings once, even after its row is removed', () => {
  const rung = new Set()
  assert.equal(rings([waiting(1)], [waiting(1)], rung), false)
  assert.equal(
    rings([waiting(1), waiting(2)], [mined(1, 'x'), waiting(2)], rung),
    true,
  )
  assert.equal(rings([waiting(2)], [mined(2, 'x')], rung), false)
})

test('another block at the same height rings', () => {
  const rung = new Set()
  assert.equal(rings([], [mined(1, 'x'), waiting(2)], rung), false)
  assert.equal(
    rings([mined(1, 'x'), waiting(2)], [mined(1, 'x'), mined(2, 'y')], rung),
    true,
  )
})

test('adding or removing one is silent', () => {
  assert.equal(rings([], [waiting(1)], new Set()), false)
  assert.equal(rings([], [mined(1, 'x')], new Set()), false)
  assert.equal(rings([mined(1, 'x')], [], new Set()), false)
})
