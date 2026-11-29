// The two guards against losing a workspace: a restore whose staging copy came back short changes nothing, and a
// folder that lost most of its files never becomes the latest version unless a restore point says so.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { readWorkspaces } from '../../client/config.js'
import { takeNotices } from '../../client/notices.js'
import { restoreVersion } from '../../client/pull.js'
import { pushNow } from '../../client/push.js'
import { resticPath } from '../../client/paths.js'
import { browserFor } from '../helpers/browser.js'
import { pairedDevice } from '../helpers/device.js'
import { run } from '../helpers/run.js'
import { BIN, startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'

test('a restore whose staging copy is short of what the version lists deletes nothing here', async t => {
  const dir = tmp(t, 'tail-noloss-')
  const local = join(dir, 'ws')
  const claude = join(dir, 'claude')
  mkdirSync(local, { recursive: true })
  for (const f of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(local, f), f)
  process.env.TAIL_CONFIG_DIR = tmp(t, 'tail-noloss-cfg-')
  const prefix = `${resticPath(local)}/`
  const restic = {
    // Only one of the three files makes it to the staging folder.
    restore: async (snapshot, from, temp) => from === local && writeFileSync(join(temp, 'a.txt'), 'a'),
    ls: async () => [`${prefix}a.txt`, `${prefix}b.txt`, `${prefix}c.txt`],
  }
  const ws = { id: 'W', excludes: [], latest: null }
  const version = { seq: 2, snapshot_id: 's', roots: { workspace: local, claude, mirror: true } }
  await assert.rejects(restoreVersion({ localDir: local, ws, claudeDir: claude, version, deps: { restic } }), /incomplete \(1 of 3 items\)/)
  assert.deepEqual(['a.txt', 'b.txt', 'c.txt'].map(f => existsSync(join(local, f))), [true, true, true], 'nothing deleted')
})

test('a folder that lost most of its files is saved as a safety copy; a restore point saves it on purpose', async t => {
  const s = await startServer(t, { withRestic: true })
  const browser = await browserFor(s)
  const A = await pairedDevice(t, s, browser, 'PC-A')
  const root = join(tmp(t, 'tail-gone-'), 'ws')
  mkdirSync(root, { recursive: true })
  for (let i = 0; i < 60; i++) writeFileSync(join(root, `f${i}.txt`), String(i))
  const env = { TAIL_CONFIG_DIR: A.configDir, TAIL_BIN_DIR: BIN }
  await run('cli.js', { cwd: root, env, args: ['add', '--mode', 'full'] })
  const ws = (await A.api.workspaces())[0]
  const full = (await A.api.workspace(ws.id)).latest.seq
  for (let i = 0; i < 50; i++) rmSync(join(root, `f${i}.txt`))
  A.use()
  const entry = Object.values(readWorkspaces()).find(e => e.id === ws.id)
  const turn = await pushNow({ localDir: root, workspaceId: ws.id, claudeDir: entry.claudeDir })
  assert.equal(turn.conflict, true, 'an ordinary turn is kept as a safety copy')
  assert.equal((await A.api.workspace(ws.id)).latest.seq, full, 'the latest version is still the full one')
  const notes = takeNotices()
  assert.ok(notes.some(n => /50 of the \d+ files synced from here are gone/.test(n)), JSON.stringify(notes))
  const point = await pushNow({ localDir: root, workspaceId: ws.id, claudeDir: entry.claudeDir }, { label: 'cleanup' })
  assert.equal(point.conflict, false, 'a restore point saves it as the latest')
})

test('a second restore of the same workspace waits for the first instead of failing; a stale lock never blocks', async t => {
  process.env.TAIL_CONFIG_DIR = tmp(t, 'tail-lock-')
  const { restoreLock } = await import('../../client/pull.js')
  const file = join(process.env.TAIL_CONFIG_DIR, 'restoring-W.pid')
  writeFileSync(file, String(process.ppid)) // another process restoring, alive and touching its lock
  let second = null
  const waiting = restoreLock('W', { sleep: () => new Promise(r => setTimeout(r, 20)) }).then(l => (second = l))
  await new Promise(r => setTimeout(r, 100))
  assert.equal(second, null, 'it waits while the other one runs')
  rmSync(file) // the other one is done
  await waiting
  assert.equal(second.waited, true)
  second.release()
  // A lock whose holder stopped touching it (a dead restore, its pid now reused by another process) is taken over.
  writeFileSync(file, String(process.ppid)) // a live process, but not one that restores
  const old = new Date(Date.now() - 10 * 60_000)
  utimesSync(file, old, old)
  const third = await restoreLock('W', { waitMs: 0 })
  assert.equal(third.waited, false)
  third.release()
})
