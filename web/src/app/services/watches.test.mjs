import assert from 'node:assert/strict'
import { test } from 'node:test'

import { afterRead, rings } from './watches.ts'

const waiting = txid => ({ txid, height: null, missing: false })
const mined = (txid, height) => ({ txid, height, missing: false })

test('a confirmation mines it, for good', () => {
  const after = afterRead(waiting('a'), { height: 7, confirmations: 1 })
  assert.deepEqual(after, mined('a', 7))
  assert.equal(afterRead(after, null), after)
})

test('a stale block does not count as mined', () => {
  assert.deepEqual(
    afterRead(waiting('a'), { height: 7, confirmations: 0 }),
    waiting('a'),
  )
})

test('one the node lost is still watched', () => {
  const lost = afterRead(waiting('a'), null)
  assert.deepEqual(lost, { txid: 'a', height: null, missing: true })
  assert.deepEqual(
    afterRead(lost, { height: null, confirmations: 0 }),
    waiting('a'),
  )
  assert.deepEqual(
    afterRead(lost, { height: 7, confirmations: 1 }),
    mined('a', 7),
  )
})

test('each block rings once', () => {
  const none = [waiting('a'), waiting('b')]
  const first = [mined('a', 7), waiting('b')]
  assert.equal(rings(none, none), false)
  assert.equal(rings(none, first), true)
  assert.equal(rings(first, first), false)
  assert.equal(rings(first, [mined('a', 7), mined('b', 7)]), false)
  assert.equal(rings(first, [mined('a', 7), mined('b', 8)]), true)
})

test('adding or removing one is silent', () => {
  assert.equal(rings([], [waiting('a')]), false)
  assert.equal(rings([], [mined('a', 7)]), false)
  assert.equal(rings([mined('a', 7)], []), false)
})
