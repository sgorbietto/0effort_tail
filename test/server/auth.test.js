import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'

import { rateLimit } from '../../server/src/auth.js'
import { HttpError, readJson, router } from '../../server/src/http.js'
import { startServer } from '../helpers/server.js'

const get = (url, headers = {}) => fetch(url, { headers }).then(async r => ({ status: r.status, body: await r.json() }))

test('a device token is required, and a revoked one no longer works', async t => {
  const s = await startServer(t)
  assert.deepEqual(await get(`${s.url}/api/me`), { status: 401, body: { code: 'device_unknown' } })
  const { userId } = s.userSession('sam')
  const dev = s.addDevice(userId, 'PC-A')
  const me = await get(`${s.url}/api/me`, { authorization: `Bearer ${dev.token}` })
  assert.deepEqual(me, { status: 200, body: { user_id: userId, device: { id: dev.id, name: 'PC-A' }, repo_ready: false, purges: [], actions: 'copy' } })
  s.db.prepare('UPDATE devices SET revoked_at = 1 WHERE id = ?').run(dev.id)
  assert.equal((await get(`${s.url}/api/me`, { authorization: `Bearer ${dev.token}` })).status, 401)
})

test('restic sends the token as the Basic password', async t => {
  const s = await startServer(t)
  const dev = s.addDevice(s.userSession('sam').userId, 'PC-A')
  const basic = Buffer.from(`tail:${dev.token}`).toString('base64')
  assert.equal((await get(`${s.url}/api/me`, { authorization: `Basic ${basic}` })).status, 200)
})

test('browser routes need the session cookie', async t => {
  const s = await startServer(t)
  assert.deepEqual(await get(`${s.url}/api/session`), { status: 401, body: { code: 'login_required' } })
  const { userId, cookie } = s.userSession('sam')
  const me = await get(`${s.url}/api/session`, { cookie })
  assert.equal(me.status, 200)
  assert.equal(me.body.user.id, userId)
})

test('bodies over 64 KiB are refused, unknown routes are 404', async t => {
  const r = router()
  r.add('POST', '/echo', async ({ req }) => readJson(req))
  const server = createServer((req, res) => r.handle(req, res, {}))
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => (server.closeAllConnections(), server.close()))
  const url = `http://127.0.0.1:${server.address().port}/echo`
  const big = await fetch(url, { method: 'POST', body: JSON.stringify({ x: 'a'.repeat(70_000) }) })
  assert.equal(big.status, 413)
  assert.deepEqual(await big.json(), { code: 'too_large' })
  assert.deepEqual(await (await fetch(url, { method: 'POST', body: '{"x":1}' })).json(), { x: 1 })
  assert.equal((await fetch(`${url}/nope`)).status, 404)
})

test('the eleventh call in a minute is slowed down', () => {
  for (let i = 0; i < 10; i++) rateLimit('k', 10, 60_000, 1000)
  assert.throws(() => rateLimit('k', 10, 60_000, 1000), e => e instanceof HttpError && e.status === 429)
  rateLimit('k', 10, 60_000, 62_000)
})
