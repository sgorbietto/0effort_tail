import assert from 'node:assert/strict'
import { test } from 'node:test'

import { softAuthenticator } from '../helpers/authenticator.js'
import { startServer } from '../helpers/server.js'

/** A browser with a cookie jar that echoes the CSRF cookie as a header. */
function browser(base, cookie = '') {
  const jar = new Map(cookie.split('; ').filter(Boolean).map(c => c.split('=')))
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(jar.has('tail_csrf') ? { 'x-csrf-token': jar.get('tail_csrf') } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    for (const c of res.headers.getSetCookie()) {
      const [k, v] = c.split(';')[0].split('=')
      if (v) jar.set(k, v)
      else jar.delete(k)
    }
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : undefined }
  }
  return { get: p => call('GET', p), post: (p, b) => call('POST', p, b), put: (p, b) => call('PUT', p, b), del: p => call('DELETE', p) }
}

async function registered(t) {
  const s = await startServer(t)
  const { userId, cookie } = s.userSession('sam')
  const me = browser(s.url, cookie)
  const key = softAuthenticator(s.url)
  const options = (await me.post('/api/passkeys/register/options')).body
  assert.equal(options.authenticatorSelection.userVerification, 'required')
  const done = await me.post('/api/passkeys/register', { response: key.create(options), name: 'Laptop' })
  assert.equal(done.status, 201)
  return { s, userId, me, key }
}

async function signInWith(s, key, opts) {
  const b = browser(s.url)
  const options = (await b.post('/api/login/passkey/options')).body
  const res = await b.post('/api/login/passkey', { response: key.get(options, opts) })
  return { res, b }
}

test('register a passkey, see it in the list, sign in with it without a second step', async t => {
  const { s, userId, me, key } = await registered(t)
  const list = (await me.get('/api/passkeys')).body
  assert.deepEqual(list.map(p => p.name), ['Laptop'])
  const { res, b } = await signInWith(s, key)
  assert.deepEqual(res, { status: 200, body: { next: 'done' } })
  assert.equal((await b.get('/api/session')).body.user.id, userId)
  assert.equal((await me.put(`/api/passkeys/${encodeURIComponent(list[0].id)}`, { name: 'Phone' })).status, 204)
  assert.equal((await me.del(`/api/passkeys/${encodeURIComponent(list[0].id)}`)).status, 204)
  assert.equal((await signInWith(s, key)).res.status, 401, 'a deleted passkey no longer signs in')
})

test('a replayed counter, a passkey of a disabled user, or a role without passkeys cannot sign in', async t => {
  const { s, userId, key } = await registered(t)
  assert.equal((await signInWith(s, key)).res.status, 200)
  assert.equal((await signInWith(s, key, { useCounter: 1 })).res.status, 401, 'counter must grow')
  s.db.prepare("INSERT INTO roles (id, name, fixed, permissions, limits) VALUES ('pw', 'Pw', 0, ?, '{}')").run(JSON.stringify(['login.password']))
  s.db.prepare("UPDATE users SET role_id = 'pw' WHERE id = ?").run(userId)
  assert.deepEqual((await signInWith(s, key)).res.body, { code: 'method_not_allowed' })
  s.db.prepare("UPDATE users SET role_id = 'user', status = 'disabled' WHERE id = ?").run(userId)
  assert.equal((await signInWith(s, key)).res.status, 401)
})

test('a sign-in answer without the challenge cookie is refused', async t => {
  const { s, key } = await registered(t)
  const options = (await browser(s.url).post('/api/login/passkey/options')).body
  const res = await browser(s.url).post('/api/login/passkey', { response: key.get(options) })
  assert.equal(res.status, 401)
})
