import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { applyTree } from '../../client/apply.js'
import { tmp } from '../helpers/tmp.js'

test('restore replaces read-only files and leaves git objects that are already there alone', async t => {
  const src = tmp(t, 'tail-src-')
  const dest = tmp(t, 'tail-dest-')
  const pack = join('.git', 'objects', 'pack', 'pack-1.pack')
  for (const root of [src, dest]) mkdirSync(join(root, '.git', 'objects', 'pack'), { recursive: true })
  writeFileSync(join(src, 'a.txt'), 'new')
  writeFileSync(join(dest, 'a.txt'), 'old')
  utimesSync(join(dest, 'a.txt'), new Date(2021, 0, 1), new Date(2021, 0, 1)) // same size: only the date tells them apart
  chmodSync(join(dest, 'a.txt'), 0o444)
  writeFileSync(join(src, pack), 'same')
  writeFileSync(join(dest, pack), 'same')
  chmodSync(join(dest, pack), 0o444)
  utimesSync(join(src, pack), new Date(2020, 0, 1), new Date(2020, 0, 1))

  await applyTree(src, dest, { protect: [], deletions: false, copy: (from, to) => writeFileSync(to, readFileSync(from)) })
  assert.equal(readFileSync(join(dest, 'a.txt'), 'utf8'), 'new')
  assert.notEqual(statSync(join(dest, pack)).mtime.getFullYear(), 2020) // untouched
})
