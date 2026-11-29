import assert from 'node:assert/strict'
import { test } from 'node:test'

import { can, limitOf } from '../../server/src/roles.js'
import { startServer } from '../helpers/server.js'

const call = (url, method, headers) =>
  fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'GET' ? undefined : '{}' })

test('every browser route that changes something needs the CSRF token', async t => {
  const s = await startServer(t)
  const { cookie, csrf } = s.userSession('sam', { role: 'admin' })
  const mutating = s.browserRoutes.filter(r => !r.startsWith('GET '))
  assert.ok(mutating.length >= 4, mutating.join(', '))
  assert.ok(mutating.includes('POST /api/pair/:id/approve') && mutating.includes('PUT /api/vault'))
  for (const route of mutating) {
    const [method, pattern] = route.split(' ')
    const url = s.url + pattern.replace(/:\w+/g, 'x')
    const none = await call(url, method, { cookie: cookie.replace(/; tail_csrf=[^;]+/, '') })
    assert.equal(none.status, 403, `${route} without token`)
    assert.deepEqual(await none.json(), { code: 'csrf' })
    const wrong = await call(url, method, { cookie, 'x-csrf-token': csrf.slice(0, -1) + (csrf.endsWith('a') ? 'b' : 'a') })
    assert.equal(wrong.status, 403, `${route} with a wrong token`)
  }
})

test('a session stops working when its user is disabled', async t => {
  const s = await startServer(t)
  const { userId, cookie } = s.userSession('sam')
  assert.equal((await call(`${s.url}/api/session`, 'GET', { cookie })).status, 200)
  s.db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(userId)
  assert.equal((await call(`${s.url}/api/session`, 'GET', { cookie })).status, 401)
})

test('roles: the Global admin can do everything with no limits, a User has the default limits', async t => {
  const s = await startServer(t)
  const admin = s.userSession('root', { role: 'admin' }).userId
  const user = s.userSession('sam').userId
  assert.equal(can(s.db, admin, 'history.prune'), true)
  assert.equal(can(s.db, user, 'history.prune'), true)
  assert.equal(can(s.db, user, 'login.require_2fa'), false)
  assert.equal(limitOf(s.db, user, 'max_devices'), 3)
  assert.equal(limitOf(s.db, user, 'max_workspaces'), 5)
  assert.equal(limitOf(s.db, user, 'max_storage_bytes'), 10 * 1024 ** 3)
  assert.equal(limitOf(s.db, admin, 'max_devices'), null)
})
