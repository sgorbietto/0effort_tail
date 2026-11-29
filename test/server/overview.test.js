import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createVault } from '../../shared/crypto.js'
import { hashPassword } from '../../server/src/passwords.js'
import { PLUGIN_VERSION } from '../../shared/protocol.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

test('the overview lists only my workspaces and my active devices', async t => {
  const s = await startServer(t)
  const me = s.userSession('sam')
  const other = s.userSession('amy')
  const pcA = s.addDevice(me.userId, 'PC-A')
  s.addDevice(other.userId, 'PC-X')
  const dev = client(s.url, { authorization: `Bearer ${pcA.token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'vps', mode: 'full' })).body
  await dev.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: 's1', size: 1, files_changed: 1, roots: { workspace: '/w', claude: '/c', mirror: true }, base_seq: 0 })
  await client(s.url, { authorization: `Bearer ${s.addDevice(other.userId, 'PC-Y').token}` }).post('/api/workspaces', { name: 'theirs', mode: 'full' })

  const overview = (await client(s.url, { cookie: me.cookie }).get('/api/me/overview')).body
  assert.deepEqual(overview.workspaces.map(w => [w.name, w.mode, w.latest.seq, w.latest.deviceName, w.lock?.deviceName]), [['vps', 'full', 1, 'PC-A', 'PC-A']])
  assert.deepEqual(overview.devices.map(d => d.name), ['PC-A'])
})

test('each PC shows the plugin version it last called with, next to the current one', async t => {
  const s = await startServer(t)
  const me = s.userSession('sam')
  const pc = s.addDevice(me.userId, 'PC-A')
  const web = client(s.url, { cookie: me.cookie })
  assert.equal((await web.get('/api/me/overview')).body.devices[0].clientVersion, null) // never called: unknown
  await client(s.url, { authorization: `Bearer ${pc.token}`, 'x-tail-client': '0.1.0' }).get('/api/me')
  await client(s.url, { authorization: `Bearer ${pc.token}`, 'x-tail-client': 'not a version' }).get('/api/me')
  const overview = (await web.get('/api/me/overview')).body
  assert.equal(overview.devices[0].clientVersion, '0.1.0')
  assert.equal(overview.pluginVersion, PLUGIN_VERSION)
})

test('I rename and revoke my own devices, never someone else’s', async t => {
  const s = await startServer(t)
  const me = s.userSession('sam')
  const mine = s.addDevice(me.userId, 'PC-A')
  const theirs = s.addDevice(s.userSession('amy').userId, 'PC-X')
  const web = client(s.url, { cookie: me.cookie })
  assert.equal((await web.put(`/api/devices/${mine.id}`, { name: 'Office' })).status, 204)
  assert.equal((await web.put(`/api/devices/${theirs.id}`, { name: 'Mine now' })).status, 404)
  assert.equal((await web.del(`/api/devices/${theirs.id}`)).status, 404)
  assert.equal((await web.del(`/api/devices/${mine.id}`)).status, 204)
  assert.equal((await client(s.url, { authorization: `Bearer ${mine.token}` }).get('/api/me')).status, 401)
  assert.deepEqual((await web.get('/api/me/overview')).body.devices, [])
})

test('the vault is replaced only with the version it was read at', async t => {
  const s = await startServer(t)
  const { cookie, csrf } = s.userSession('sam')
  const web = client(s.url, { cookie })
  await web.put('/api/vault', (await createVault('first passphrase')).vault)
  const stored = (await web.get('/api/vault')).body
  assert.equal(stored.version, 1)
  // A re-wrap keeps the recovery wrap as stored: replacing it is refused.
  const next = { ...(await createVault('second passphrase')).vault, recoverySalt: stored.recoverySalt, byRecovery: stored.byRecovery }
  const replace = (version, body) =>
    fetch(`${s.url}/api/vault`, { method: 'PUT', headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json', 'if-match': String(version) }, body: JSON.stringify(body) })
  assert.equal((await replace(1, next)).status, 204)
  assert.equal((await replace(1, next)).status, 412, 'a stale version is refused')
  assert.equal((await web.get('/api/vault')).body.version, 2)
  assert.equal((await web.put('/api/vault', next)).body.code, 'vault_exists', 'without If-Match it never overwrites')
  const other = (await createVault('third passphrase')).vault
  assert.equal((await (await replace(2, other)).json()).code, 'recovery_locked', 'the recovery code always still opens the key')
  // With a password on the account, a re-wrap needs it: a stolen session alone cannot replace the vault.
  s.db.prepare('UPDATE users SET password_hash = ? WHERE name = ?').run(await hashPassword('right password'), 'sam')
  assert.equal((await replace(2, { ...next, password: 'wrong' })).status, 403)
  assert.equal((await replace(2, { ...next, password: 'right password' })).status, 204)
})

test('in a workspace’s PCs, the remote sessions of one runner are one row, however many sessions ran', async t => {
  const s = await startServer(t)
  const me = s.userSession('sam')
  const pc = s.addDevice(me.userId, 'PC-A')
  const dev = client(s.url, { authorization: `Bearer ${pc.token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'w', mode: 'full' })).body
  const roots = { workspace: '/w', claude: '/c', mirror: true }
  let seq = 0
  const version = async token => {
    const c = client(s.url, { authorization: `Bearer ${token}` })
    await c.post(`/api/workspaces/${ws.id}/lock`, { force: true })
    await c.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: `s${seq}`, size: 1, files_changed: 1, roots, base_seq: seq++ })
  }
  await version(pc.token)
  for (let i = 0; i < 3; i++) {
    const session = s.addDevice(me.userId, 'server · remote') // a new device for every session
    s.db.prepare("UPDATE devices SET kind = 'remote' WHERE id = ?").run(session.id)
    await version(session.token)
  }
  const got = (await client(s.url, { cookie: me.cookie }).get(`/api/me/workspaces/${ws.code}`)).body.devices
  assert.deepEqual(got.map(d => [d.name, d.versions]).sort(), [['PC-A', 1], ['server · remote', 3]])
})
