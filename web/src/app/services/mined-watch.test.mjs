import assert from 'node:assert/strict'
import { test } from 'node:test'

import { MinedWatch } from './mined-watch.ts'

const waiting = { height: null, confirmations: 0, blockHash: null }
const mined = (blockHash, confirmations = 1) => ({
  height: 1,
  confirmations,
  blockHash,
})

test('a block calls for one sound, however late the rest of it is read', () => {
  const watch = new MinedWatch()
  const [a, b, c] = [1, 2, 3].map(
    () => watch.observe(undefined, waiting, 'tip').state,
  )
  assert.equal(watch.observe(a, mined('first'), 'first').sound, true)
  assert.equal(watch.observe(c, mined('second'), 'second').sound, true)
  assert.deepEqual(watch.observe(b, mined('first', 2), 'second'), {
    state: { readAt: 'second', mined: true },
    sound: false,
  })
})

test('a stale block does not count as mined', () => {
  const watch = new MinedWatch()
  const { state } = watch.observe(undefined, waiting, 'tip')
  const stale = watch.observe(state, mined('stale', 0), 'active')
  assert.deepEqual(stale, {
    state: { readAt: 'active', mined: false },
    sound: false,
  })
  assert.equal(watch.observe(stale.state, mined('active'), 'next').sound, true)
})

test('a transaction first seen confirmed is not followed', () => {
  assert.equal(new MinedWatch().observe(undefined, mined('a'), 'a'), null)
})

test('a read that finds nothing keeps following', () => {
  const watch = new MinedWatch()
  const { state } = watch.observe(undefined, waiting, 'tip')
  assert.deepEqual(watch.observe(state, null, 'next'), {
    state: { readAt: 'next', mined: false },
    sound: false,
  })
})
