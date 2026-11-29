import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ensureSetupCode } from '../../server/src/setup.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

const admin = { username: 'sam', password: 'correct horse battery', language: 'it' }

async function post(url, body) {
  const res = await fetch(`${url}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const cookies = res.headers.getSetCookie()
  return { status: res.status, body: await res.json().catch(() => undefined), cookies }
}

test('setup: only with the first-run code, only once, and the result is a signed-in Global admin', async t => {
  const s = await startServer(t)
  assert.deepEqual((await client(s.url).get('/api/setup')).body, { needed: true })
  const code = ensureSetupCode(s.db)
  assert.match(code, /^[A-HJ-NP-Z2-9]{12}$/)

  assert.deepEqual((await post(s.url, { code: 'AAAAAAAAAAAA', admin })).body, { code: 'bad_code' })
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0)
  assert.equal((await post(s.url, { code, admin: { ...admin, password: 'short' } })).body.code, 'too_short')
  assert.equal((await post(s.url, { code, admin: { ...admin, username: 'Bad Name' } })).body.code, 'bad_username')

  const done = await post(s.url, { code, admin, settings: { siteName: 'My tail', entry: 'invite' } })
  assert.equal(done.status, 201)
  const cookie = done.cookies.map(c => c.split(';')[0]).join('; ')
  assert.ok(done.cookies.some(c => c.startsWith('tail_session=') && /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)))
  const me = await client(s.url, { cookie }).get('/api/session')
  assert.equal(me.status, 200)
  assert.equal(s.db.prepare('SELECT role_id FROM users WHERE name = ?').get('sam').role_id, 'admin')

  assert.deepEqual((await post(s.url, { code, admin: { ...admin, username: 'other' } })).body, { code: 'already_set_up' })
  assert.deepEqual((await client(s.url).get('/api/setup')).body, { needed: false })
  assert.equal(ensureSetupCode(s.db), null)
  assert.equal((await client(s.url).get('/api/public')).body.siteName, 'My tail')
})

test('public settings never carry a provider secret; full settings are for the Global admin only', async t => {
  const s = await startServer(t)
  const root = client(s.url, { cookie: s.userSession('root', { role: 'admin' }).cookie })
  const put = await root.put('/api/settings', { methods: { github: { clientId: 'id1', clientSecret: 'very-secret' } } })
  assert.equal(put.status, 200)
  assert.equal(put.body.methods.github.clientSecret, '••••')
  const pub = await client(s.url).get('/api/public')
  assert.ok(!JSON.stringify(pub.body).includes('very-secret'))
  assert.equal(pub.body.methods.github, true)
  assert.deepEqual(pub.body.languages, ['en', 'it'])
  // A masked value sent back keeps the stored secret.
  await root.put('/api/settings', { methods: { github: { clientId: 'id2', clientSecret: '••••' } } })
  assert.ok(!JSON.stringify((await root.get('/api/settings')).body).includes('very-secret'))
  assert.equal(s.db.prepare("SELECT value FROM settings WHERE key = 'methods'").get().value.includes('very-secret'), false, 'stored sealed')

  const user = client(s.url, { cookie: s.userSession('sam').cookie })
  assert.equal((await user.get('/api/settings')).status, 403)
  assert.equal((await user.put('/api/settings', { siteName: 'x' })).status, 403)
  assert.equal((await root.put('/api/settings', { publicUrl: 'javascript:alert(1)' })).status, 422)
})
