import assert from 'node:assert/strict'
import { readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { localizeChats } from '../../client/pull.js'
import { tmp } from '../helpers/tmp.js'

const line = cwd => JSON.stringify({ type: 'user', cwd, message: { content: 'x' } })
const old = file => utimesSync(file, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000))

test("a remote session's chat gets this PC's folder; a PC's own chat, or one being written, is left alone", t => {
  const dir = tmp(t, 'tail-chats-')
  const here = String.raw`C:\Users\me\my ws`
  const fork = join(dir, 'fork.jsonl')
  writeFileSync(fork, [line(here), line('/home/node/work'), line('/home/node/work/apps/x')].join('\n') + '\n')
  const mine = join(dir, 'mine.jsonl') // a PC chat with a few container lines in the middle: it ends here
  writeFileSync(mine, [line('/home/node/work'), line(here)].join('\n') + '\n')
  const fresh = join(dir, 'fresh.jsonl')
  writeFileSync(fresh, line('/home/node/work') + '\n')
  old(fork)
  old(mine)
  assert.equal(localizeChats(dir, '/home/node/work', here), 1)
  const cwds = readFileSync(fork, 'utf8').trim().split('\n').map(l => JSON.parse(l).cwd)
  assert.deepEqual(cwds, [here, here, String.raw`C:\Users\me\my ws\apps\x`])
  assert.ok(readFileSync(mine, 'utf8').includes('/home/node/work'), 'left alone')
  assert.ok(readFileSync(fresh, 'utf8').includes('/home/node/work'), 'written a moment ago: left alone')
  // On a Linux or macOS PC the separators stay slashes.
  writeFileSync(fork, line('/home/node/work/apps/x') + '\n')
  old(fork)
  localizeChats(dir, '/home/node/work', '/home/me/ws')
  assert.equal(JSON.parse(readFileSync(fork, 'utf8')).cwd, '/home/me/ws/apps/x')
})
