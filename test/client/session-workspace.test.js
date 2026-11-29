import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'

import { writeWorkspaces } from '../../client/config.js'
import { sessionWorkspace } from '../../client/context.js'
import { tmp } from '../helpers/tmp.js'

test('a session that moved into a subfolder still belongs to its workspace (by its transcript)', t => {
  process.env.TAIL_CONFIG_DIR = tmp(t, 'tail-cfg-')
  const dir = tmp(t, 'tail-ws-')
  const claudeDir = join(tmp(t, 'tail-claude-'), 'projects', 'ws')
  writeWorkspaces({ [dir]: { id: 'w1', lastSeq: 0, claudeDir } })
  assert.equal(sessionWorkspace({}, dir).id, 'w1')
  assert.equal(sessionWorkspace({ transcript_path: join(claudeDir, 's.jsonl') }, join(dir, 'apps', 'x')).id, 'w1')
  assert.equal(sessionWorkspace({ transcript_path: join(claudeDir, '..', 'other', 's.jsonl') }, join(dir, 'apps')), null)
  assert.equal(sessionWorkspace({}, join(dir, 'apps')), null)
})
