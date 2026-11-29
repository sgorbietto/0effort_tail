import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ALWAYS_EXCLUDED, LOCK_TTL_MS, MODES, newCode, normalizeCode, safeBranch, safeRemote } from '../../shared/protocol.js'

test('codes', () => {
  assert.match(newCode(), /^[A-HJ-NP-Z2-9]{6}$/)
  assert.equal(normalizeCode(' ab-12 cd '), 'AB12CD')
})

test('constants from the spec', () => {
  assert.equal(LOCK_TTL_MS, 15 * 60_000)
  assert.deepEqual(MODES, ['full', 'claude-untracked', 'claude'])
  assert.ok(ALWAYS_EXCLUDED.includes('.env*') && ALWAYS_EXCLUDED.includes('.ssh/'))
})

test('a git remote from version metadata is an ordinary one, never an option or a local or exotic transport', () => {
  for (const ok of ['https://github.com/a/b.git', 'git@github.com:a/b.git', 'ssh://git@host/repo.git']) assert.ok(safeRemote(ok), ok)
  for (const bad of ['--upload-pack=touch x', '-x', 'file:///tmp/repo', String.raw`C:\repo`, '/tmp/repo', 'ext::sh -c x', 'http://a/b', '']) assert.ok(!safeRemote(bad), bad)
  assert.ok(safeBranch('feature/x-1') && !safeBranch('--orphan') && !safeBranch('a b'))
})
