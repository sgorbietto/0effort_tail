import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { purgeDeleted } from '../../server/src/admin.js'
import { hashPassword } from '../../server/src/passwords.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

async function setup(t) {
  const s = await startServer(t)
  const root = s.userSession('root', { role: 'admin' })
  return { s, root, admin: client(s.url, { cookie: root.cookie }) }
}

test('the user list shows role, status, storage, workspaces and devices', async t => {
  const { s, admin } = await setup(t)
  const { userId } = s.userSession('sam')
  s.addDevice(userId, 'PC-A')
  mkdirSync(join(s.dir, 'restic', userId, 'data'), { recursive: true })
  writeFileSync(join(s.dir, 'restic', userId, 'data', 'pack'), Buffer.alloc(2048))
  const sam = (await admin.get('/api/users')).body.find(u => u.username === 'sam')
  assert.equal(sam.role, 'user')
  assert.equal(sam.status, 'active')
  assert.equal(sam.devices, 1)
  assert.equal(sam.workspaces, 0)
  assert.equal(sam.storageBytes, 2048)
  assert.equal((await client(s.url, { cookie: s.userSession('sam').cookie }).get('/api/users')).status, 403)
})

test('the last active Global admin cannot be demoted, disabled or deleted, not even by themselves', async t => {
  const { s, root, admin } = await setup(t)
  for (const [method, body] of [['put', { role: 'user' }], ['put', { status: 'disabled' }], ['del', undefined]]) {
    const res = await admin[method](`/api/users/${root.userId}`, body)
    assert.deepEqual(res, { status: 409, body: { code: 'last_admin' } }, `${method} ${JSON.stringify(body)}`)
  }
  const second = s.userSession('second', { role: 'admin' })
  assert.equal((await admin.put(`/api/users/${second.userId}`, { role: 'user' })).status, 204)
  const third = s.userSession('third', { role: 'admin' })
  assert.equal((await admin.put(`/api/users/${third.userId}`, { status: 'disabled' })).status, 204)
  assert.equal((await admin.put(`/api/users/${root.userId}`, { role: 'user' })).status, 409, 'third is disabled, root is still the last')
})

test('a deleted user is out at once and purged with their archive after 7 days', async t => {
  const { s, admin } = await setup(t)
  const sam = s.userSession('sam')
  const dev = s.addDevice(sam.userId, 'PC-A')
  mkdirSync(join(s.dir, 'restic', sam.userId), { recursive: true })
  assert.equal((await admin.del(`/api/users/${sam.userId}`)).status, 204)
  assert.equal((await client(s.url, { cookie: sam.cookie }).get('/api/session')).status, 401)
  assert.deepEqual(await client(s.url, { authorization: `Bearer ${dev.token}` }).get('/api/me'), { status: 403, body: { code: 'account_deleted' } })

  purgeDeleted(s.db, join(s.dir, 'restic'), Date.now() + 6 * 24 * 3600_000)
  assert.ok(existsSync(join(s.dir, 'restic', sam.userId)), 'kept during the 7 days')
  purgeDeleted(s.db, join(s.dir, 'restic'), Date.now() + 7 * 24 * 3600_000 + 1000)
  assert.ok(!existsSync(join(s.dir, 'restic', sam.userId)))
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(sam.userId).n, 0)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ?').get(sam.userId).n, 0)
})

test('a person deletes their own account with the password; an admin restores it with its PCs', async t => {
  const { s, admin } = await setup(t)
  const sam = s.userSession('sam')
  const me = client(s.url, { cookie: sam.cookie })
  s.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword('long enough secret'), sam.userId)
  const dev = s.addDevice(sam.userId, 'PC-A')
  const pc = client(s.url, { authorization: `Bearer ${dev.token}` })
  assert.deepEqual(await me.del('/api/profile', { password: 'wrong' }), { status: 403, body: { code: 'bad_password' } })
  assert.equal((await me.del('/api/profile', { password: 'long enough secret' })).status, 204)
  assert.equal((await me.get('/api/session')).status, 401)
  assert.equal((await pc.get('/api/me')).status, 403)
  const [gone] = (await admin.get('/api/users/deleted')).body
  assert.equal(gone.username, 'sam')
  assert.ok(Math.abs(gone.purgeAt - Date.now() - 7 * 24 * 3600_000) < 60_000)
  assert.equal((await me.get('/api/users/deleted')).status, 401)
  assert.equal((await admin.post(`/api/users/${sam.userId}/restore`)).status, 204)
  assert.equal((await pc.get('/api/me')).status, 200, 'the PC works again without pairing')
  assert.deepEqual((await admin.get('/api/users/deleted')).body, [])
  assert.equal((await admin.post(`/api/users/${sam.userId}/restore`)).status, 404)
})

test('roles: create, edit, the fixed admin role is read-only, a role in use cannot be deleted', async t => {
  const { s, admin } = await setup(t)
  const made = await admin.post('/api/roles', {
    name: 'Guest',
    permissions: ['login.password'],
    limits: { max_workspaces: 1, max_devices: 1, max_storage_bytes: null },
  })
  assert.equal(made.status, 201)
  assert.equal((await admin.post('/api/roles', { name: 'Bad', permissions: ['root.everything'], limits: {} })).status, 422)
  assert.equal((await admin.put(`/api/roles/${made.body.id}`, { name: 'Guest', permissions: [], limits: { max_devices: 2 } })).status, 204)
  assert.equal((await admin.put('/api/roles/admin', { name: 'x', permissions: [], limits: {} })).body.code, 'fixed_role')
  assert.equal((await admin.del('/api/roles/admin')).body.code, 'fixed_role')
  const { userId } = s.userSession('sam')
  await admin.put(`/api/users/${userId}`, { role: made.body.id })
  assert.equal((await admin.del(`/api/roles/${made.body.id}`)).body.code, 'role_in_use')
  const roles = (await admin.get('/api/roles')).body
  assert.deepEqual(roles.find(r => r.id === made.body.id).limits, { max_devices: 2 })
  assert.equal(roles.find(r => r.id === made.body.id).users, 1)
})

test('resetting two-factor clears it', async t => {
  const { s, admin } = await setup(t)
  const { userId } = s.userSession('sam')
  s.db.prepare("UPDATE users SET totp_secret = 'x', backup_codes = '[]' WHERE id = ?").run(userId)
  assert.equal((await admin.post(`/api/users/${userId}/reset-2fa`)).status, 204)
  assert.equal(s.db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(userId).totp_secret, null)
})
