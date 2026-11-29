import assert from 'node:assert/strict'
import { test } from 'node:test'

import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

const PASSWORD = 'correct horse battery'
const tokenOf = url => url.split('/').pop()

async function setup(t) {
  const s = await startServer(t)
  const admin = client(s.url, { cookie: s.userSession('root', { role: 'admin' }).cookie })
  const anon = client(s.url)
  return { s, admin, anon }
}

test('an invite link signs up one person with the chosen role, once, within 7 days', async t => {
  const { s, admin, anon } = await setup(t)
  const created = await admin.post('/api/invites', { role: 'user' })
  assert.equal(created.status, 201)
  assert.match(created.body.url, /\/invite\/[\w-]{43}$/)
  const token = tokenOf(created.body.url)
  assert.deepEqual((await anon.get(`/api/invites/${token}`)).body, { role: 'User', valid: true })
  assert.equal((await admin.get('/api/invites')).body.length, 1)

  const taken = await anon.post(`/api/invites/${token}`, { username: 'root', password: PASSWORD })
  assert.equal(taken.body.code, 'username_taken')
  const joined = await anon.post(`/api/invites/${token}`, { username: 'amy', password: PASSWORD, language: 'it' })
  assert.equal(joined.status, 201)
  assert.equal(s.db.prepare("SELECT role_id FROM users WHERE name = 'amy'").get().role_id, 'user')
  assert.equal((await anon.post(`/api/invites/${token}`, { username: 'ben', password: PASSWORD })).body.code, 'invite_gone')

  const late = tokenOf((await admin.post('/api/invites', { role: 'user' })).body.url)
  s.advance(7 * 24 * 3600_000 + 1)
  assert.deepEqual((await anon.get(`/api/invites/${late}`)).body, { role: 'User', valid: false })
  assert.equal((await anon.post(`/api/invites/${late}`, { username: 'cara', password: PASSWORD })).body.code, 'invite_gone')
  assert.equal((await client(s.url, { cookie: s.userSession('amy').cookie }).post('/api/invites', { role: 'user' })).status, 403)
})

test('registration exists only when opened; a registered person waits for approval', async t => {
  const { s, admin, anon } = await setup(t)
  assert.equal((await anon.post('/api/register', { username: 'dan', password: PASSWORD })).status, 404)
  await admin.put('/api/settings', { entry: 'invite+register' })
  const asked = await anon.post('/api/register', { username: 'dan', password: PASSWORD, message: 'from the office' })
  assert.deepEqual(asked, { status: 202, body: { status: 'pending' } })
  assert.deepEqual((await anon.post('/api/login', { username: 'dan', password: PASSWORD })).body, { code: 'pending' })
  const [pending] = (await admin.get('/api/registrations')).body
  assert.equal(pending.message, 'from the office')
  assert.equal((await admin.post(`/api/registrations/${pending.id}/approve`, { role: 'user' })).status, 204)
  assert.equal((await anon.post('/api/login', { username: 'dan', password: PASSWORD })).status, 200)

  await anon.post('/api/register', { username: 'eli', password: PASSWORD })
  const eli = (await admin.get('/api/registrations')).body.find(r => r.username === 'eli')
  assert.equal((await admin.del(`/api/registrations/${eli.id}`)).status, 204)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM users WHERE name = 'eli'").get().n, 0)
})

test('a password reset link works once within 24 hours and clears a lockout', async t => {
  const { s, admin, anon } = await setup(t)
  const { userId } = s.userSession('sam')
  s.db.prepare('UPDATE users SET locked_until = ? WHERE id = ?').run(Date.now() + 3600_000, userId)
  const { url } = (await admin.post(`/api/users/${userId}/password-reset`)).body
  const token = tokenOf(url)
  assert.equal((await anon.post(`/api/password-reset/${token}`, { password: 'short' })).body.code, 'too_short')
  assert.equal((await anon.post(`/api/password-reset/${token}`, { password: PASSWORD })).status, 204)
  assert.equal((await anon.post('/api/login', { username: 'sam', password: PASSWORD })).status, 200)
  assert.equal((await anon.post(`/api/password-reset/${token}`, { password: 'another password!' })).status, 410)
})
