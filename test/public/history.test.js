import assert from 'node:assert/strict'
import { test } from 'node:test'

import { groups, vname } from '../../server/public/js/history.js'

const v = (seq, min, dev = 'A', extra = {}) => ({ seq, createdAt: min * 60_000, deviceName: dev, ...extra })

test('turns of one work session make one group; points, conflicts, another PC or a long pause start a new one', () => {
  const list = [v(10, 101, 'A', { conflict: true }), v(9, 100), v(8, 95), v(7, 90, 'A', { label: 'point' }), v(6, 80), v(5, 75, 'B'), v(4, 10), v(3, 5)]
  assert.deepEqual(groups(list).map(g => g.items.map(i => i.seq)), [[10], [9, 8], [7], [6], [5], [4, 3]])
})

test('a version reads with the hundreds before the dot', () => {
  assert.deepEqual([1, 7, 99, 100, 114, 1054].map(vname), ['v0.01', 'v0.07', 'v0.99', 'v1.00', 'v1.14', 'v10.54'])
})
