import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

import { ensureBinary } from '../../client/binaries.js'
import { newDeviceKeys, sealFor, randomKey } from '../../shared/crypto.js'
import { client } from '../helpers/http.js'
import { BIN, startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'

function tightRole(s, limits, permissions = ['login.password']) {
  s.db.prepare("INSERT INTO roles (id, name, fixed, permissions, limits) VALUES ('tight', 'Tight', 0, ?, ?)")
    .run(JSON.stringify(permissions), JSON.stringify(limits))
}

async function approveNewDevice(s, web) {
  const { code } = (await web.post('/api/pairings')).body
  const keys = await newDeviceKeys()
  const { pair_id } = (await client(s.url).post('/api/pair', { name: 'PC', public_key: keys.publicKey, code })).body
  await web.get(`/api/pairings/${code}`)
  return web.post(`/api/pair/${pair_id}/approve`, { sealed_key: await sealFor(keys.publicKey, randomKey()) })
}

test('device limit: the device past the limit is not approved; the Global admin has none', async t => {
  const s = await startServer(t)
  tightRole(s, { max_devices: 1 })
  const web = client(s.url, { cookie: s.userSession('sam', { role: 'tight' }).cookie })
  assert.equal((await approveNewDevice(s, web)).status, 204)
  assert.deepEqual(await approveNewDevice(s, web), { status: 409, body: { code: 'device_limit' } })
  const root = client(s.url, { cookie: s.userSession('root', { role: 'admin' }).cookie })
  for (let i = 0; i < 4; i++) assert.equal((await approveNewDevice(s, root)).status, 204)
})

test('workspace limit, and old versions and pruning need their permission', async t => {
  const s = await startServer(t)
  tightRole(s, { max_workspaces: 1 })
  const { userId, cookie } = s.userSession('sam', { role: 'tight' })
  const dev = client(s.url, { authorization: `Bearer ${s.addDevice(userId, 'PC-A').token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'a', mode: 'full' })).body
  assert.deepEqual(await dev.post('/api/workspaces', { name: 'b', mode: 'full' }), { status: 409, body: { code: 'workspace_limit' } })
  const roots = { workspace: '/w', claude: '/c', mirror: true }
  for (const snap of ['s1', 's2'])
    await dev.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: snap, size: 1, files_changed: 1, roots, base_seq: snap === 's1' ? 0 : 1 })
  assert.equal((await dev.get(`/api/workspaces/${ws.id}/versions/2`)).status, 200, 'the latest is always readable')
  assert.deepEqual(await dev.get(`/api/workspaces/${ws.id}/versions/1`), { status: 403, body: { code: 'permission_denied' } })
  const web = client(s.url, { cookie })
  assert.equal((await web.post(`/api/workspaces/${ws.id}/maintenance`, { policy: { keep_last: 1 } })).status, 403)
})

test('storage limit: uploads stop once the repository reaches it', async t => {
  const s = await startServer(t, { withRestic: true })
  tightRole(s, { max_storage_bytes: 1 })
  const { userId } = s.userSession('sam', { role: 'tight' })
  const { token } = s.addDevice(userId, 'PC-A')
  const dir = tmp(t)
  writeFileSync(join(dir, 'note.md'), 'hello')
  const bin = await ensureBinary('restic', { dir: BIN })
  const env = {
    ...process.env,
    RESTIC_REPOSITORY: s.url.replace('http://', `rest:http://tail:${token}@`) + '/restic/',
    RESTIC_PASSWORD: 'pw',
    RESTIC_CACHE_DIR: join(dir, 'cache'),
  }
  const run = (...args) => promisify(execFile)(bin, args, { env }).then(() => 'ok', e => e.stderr)
  assert.equal(await run('init'), 'ok', 'an empty repository is below the limit')
  s.advance(61_000) // the size is cached for a minute
  assert.match(await run('backup', join(dir, 'note.md')), /507|Insufficient Storage|storage/i)
})
