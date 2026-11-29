import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { readDevice, readKey, readWorkspaces, writeWorkspaces } from '../../client/config.js'
import { takeNotices } from '../../client/notices.js'
import { createRestic, resticBin } from '../../client/restic.js'
import { purgeTrash } from '../../server/src/trash.js'
import { browserFor } from '../helpers/browser.js'
import { client } from '../helpers/http.js'
import { pairedDevice, workspaceFiles } from '../helpers/device.js'
import { run } from '../helpers/run.js'
import { BIN, startServer } from '../helpers/server.js'

async function setup(t) {
  const s = await startServer(t, { withRestic: true })
  const browser = await browserFor(s)
  const a = await pairedDevice(t, s, browser, 'PC-A')
  const files = workspaceFiles(t)
  const env = { TAIL_CONFIG_DIR: a.configDir, TAIL_BIN_DIR: BIN }
  const cli = (...args) => run('cli.js', { cwd: files.root, env, args })
  await cli('add', '--mode', 'full')
  const [ws] = await a.api.workspaces()
  return { s, a, browser, files, env, cli, ws }
}

test('a workspace deleted in the dashboard: its PC forgets the folder once, every file stays', async t => {
  const { a, browser, files, cli, ws } = await setup(t)
  assert.equal((await browser.web.del(`/api/workspaces/${ws.id}`)).status, 204)
  a.use()
  const status = await cli('status')
  assert.equal(status.out, `tail: ws dir è was removed from the Tail Server; ${files.root} stays as it is — if it comes back from the trash, "/tail take --id ${ws.code}" there takes it up again; "/tail add" makes it a new workspace`)
  assert.deepEqual(readWorkspaces(), {})
  assert.equal(readFileSync(join(files.root, 'notes.md'), 'utf8'), 'hello')
  assert.deepEqual(takeNotices(), [], 'said once')
  assert.match((await cli('status')).out, /not a workspace/)
})

test('deleted for good: the owner\'s next device removes every snapshot, then the server forgets the workspace', async t => {
  const { s, a, browser, ws } = await setup(t)
  const restic = createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() })
  assert.ok((await restic.snapshots()).length > 0)
  await browser.web.del(`/api/workspaces/${ws.id}`)
  purgeTrash(s.db, Date.now() + 8 * 24 * 3600_000)
  const r = await run('run-purge.js', { cwd: a.configDir, env: { TAIL_CONFIG_DIR: a.configDir, TAIL_BIN_DIR: BIN } })
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(await restic.snapshots(), [])
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n, 0)
  assert.ok(existsSync(a.configDir))
})

test('restored from the trash, the workspace is taken up again in its old folder, local work kept', async t => {
  const { s, a, browser, files, cli, ws } = await setup(t)
  const code = (await a.api.workspace(ws.id)).code
  await browser.web.del(`/api/workspaces/${ws.id}`)
  a.use()
  assert.ok((await cli('status')).out.includes(`"/tail take --id ${code}" there takes it up again`))
  writeFileSync(join(files.root, 'while-deleted.md'), 'written meanwhile')
  const admin = client(s.url, { cookie: s.userSession('root', { role: 'admin' }).cookie })
  assert.equal((await admin.post(`/api/trash/${ws.id}/restore`)).status, 200)
  assert.match((await cli('take', '--id', code)).out, /^tail: you have the lock/)
  assert.equal(readFileSync(join(files.root, 'while-deleted.md'), 'utf8'), 'written meanwhile')
  assert.match((await cli('status')).out, /^tail: ws dir è · v1 /)
})

test('a turn queued for a workspace deleted for good is dropped, and every folder mapped to it forgotten', async t => {
  const { a, files, env } = await setup(t)
  a.use()
  const map = readWorkspaces()
  map[files.root] = { ...map[files.root], id: 'gone-for-good' }
  map[join(files.root, 'other')] = { id: 'gone-for-good', restoring: 7 }
  writeWorkspaces(map)
  const queue = join(a.configDir, 'queue')
  mkdirSync(queue, { recursive: true })
  writeFileSync(join(queue, '1-aaaaaaaa.json'), JSON.stringify({ localDir: files.root, workspaceId: 'gone-for-good', claudeDir: files.root, release: true }))
  const r = await run('drain.js', { cwd: files.root, env })
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(readdirSync(queue), [])
  assert.deepEqual(readWorkspaces(), {})
})
