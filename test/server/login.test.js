import assert from 'node:assert/strict'
import { test } from 'node:test'

import { hashPassword } from '../../server/src/passwords.js'
import { totp } from '../../server/src/totp.js'
import { startServer } from '../helpers/server.js'

const PASSWORD = 'correct horse battery'

/** A browser with a cookie jar: keeps tail_session/tail_csrf from responses and echoes the CSRF header. */
function browser(base) {
  const jar = new Map()
  const call = async (method, path, body) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', cookie, ...(jar.has('tail_csrf') ? { 'x-csrf-token': jar.get('tail_csrf') } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';')
      const [k, v] = pair.split('=')
      if (v) jar.set(k, v)
      else jar.delete(k)
    }
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : undefined }
  }
  return { get: p => call('GET', p), post: (p, b) => call('POST', p, b), put: (p, b) => call('PUT', p, b), del: (p, b) => call('DELETE', p, b), jar }
}

async function withUser(t, extra = {}) {
  const s = await startServer(t)
  const { userId } = s.userSession('sam', extra)
  s.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(PASSWORD), userId)
  return { s, userId }
}

test('password sign-in gives a session; the session shows who is signed in', async t => {
  const { s, userId } = await withUser(t)
  const b = browser(s.url)
  assert.deepEqual((await b.post('/api/login', { username: 'sam', password: PASSWORD })).body, { next: 'done' })
  const me = await b.get('/api/session')
  assert.equal(me.body.user.id, userId)
  assert.equal(me.body.user.username, 'sam')
  assert.equal(me.body.user.isAdmin, false)
  assert.ok(me.body.user.permissions.includes('history.prune'))
  assert.equal(me.body.csrf, b.jar.get('tail_csrf'))
  assert.equal((await b.post('/api/logout')).status, 204)
  assert.equal((await b.get('/api/session')).status, 401)
})

test('five wrong passwords lock the account for 15 minutes, unknown users look the same', async t => {
  const { s } = await withUser(t)
  const b = browser(s.url)
  assert.deepEqual((await b.post('/api/login', { username: 'nobody', password: PASSWORD })).body, { code: 'bad_login' })
  for (let i = 0; i < 4; i++) assert.equal((await b.post('/api/login', { username: 'sam', password: 'wrong wrong wrong' })).status, 401)
  const fifth = await b.post('/api/login', { username: 'sam', password: 'wrong wrong wrong' })
  assert.equal(fifth.status, 423)
  assert.equal(fifth.body.code, 'locked')
  assert.equal((await b.post('/api/login', { username: 'sam', password: PASSWORD })).status, 423)
  s.advance(15 * 60_000 + 1)
  assert.equal((await b.post('/api/login', { username: 'sam', password: PASSWORD })).status, 200)
})

test('two-factor: setup from the profile, then sign-in needs the code; a backup code works once', async t => {
  const { s } = await withUser(t)
  const b = browser(s.url)
  await b.post('/api/login', { username: 'sam', password: PASSWORD })
  const { secret, otpauth } = (await b.post('/api/profile/2fa/start')).body
  assert.match(otpauth, /^otpauth:\/\/totp\//)
  assert.equal((await b.post('/api/profile/2fa/confirm', { code: '000000' })).status, 422)
  const { backupCodes } = (await b.post('/api/profile/2fa/confirm', { code: totp(secret, Date.now()) })).body
  assert.equal(backupCodes.length, 10)
  await b.post('/api/logout')

  assert.deepEqual((await b.post('/api/login', { username: 'sam', password: PASSWORD })).body, { next: '2fa' })
  assert.equal((await b.get('/api/session')).status, 401, 'a pending session is not signed in')
  assert.equal((await b.put('/api/profile/language', { language: 'it' })).status, 401)
  assert.equal((await b.post('/api/login/2fa', { code: '000000' })).status, 401)
  assert.deepEqual((await b.post('/api/login/2fa', { code: totp(secret, Date.now()) })).body, { next: 'done' })
  assert.equal((await b.get('/api/session')).status, 200)
  await b.post('/api/logout')

  await b.post('/api/login', { username: 'sam', password: PASSWORD })
  assert.equal((await b.post('/api/login/2fa', { code: backupCodes[0] })).status, 200)
  await b.post('/api/logout')
  await b.post('/api/login', { username: 'sam', password: PASSWORD })
  assert.equal((await b.post('/api/login/2fa', { code: backupCodes[0] })).status, 401)
})

test('a role that requires two-factor sends a new user through its setup before signing in', async t => {
  const { s, userId } = await withUser(t)
  s.db.prepare("INSERT INTO roles (id, name, fixed, permissions, limits) VALUES ('strict', 'Strict', 0, ?, '{}')")
    .run(JSON.stringify(['login.password', 'login.require_2fa']))
  s.db.prepare("UPDATE users SET role_id = 'strict' WHERE id = ?").run(userId)
  const b = browser(s.url)
  assert.deepEqual((await b.post('/api/login', { username: 'sam', password: PASSWORD })).body, { next: 'setup_2fa' })
  const { secret } = (await b.post('/api/login/2fa/setup')).body
  const done = await b.post('/api/login/2fa/setup/confirm', { code: totp(secret, Date.now()) })
  assert.equal(done.body.backupCodes.length, 10)
  assert.equal((await b.get('/api/session')).status, 200)
  assert.equal((await b.del('/api/profile/2fa', { password: PASSWORD })).body.code, '2fa_required')
})

test('a role without the password method cannot sign in with a password; the Global admin always can', async t => {
  const { s, userId } = await withUser(t)
  s.db.prepare("INSERT INTO roles (id, name, fixed, permissions, limits) VALUES ('keys', 'Keys', 0, ?, '{}')").run(JSON.stringify(['login.passkey']))
  s.db.prepare("UPDATE users SET role_id = 'keys' WHERE id = ?").run(userId)
  assert.deepEqual((await browser(s.url).post('/api/login', { username: 'sam', password: PASSWORD })).body, { code: 'method_not_allowed' })
  s.db.prepare("UPDATE users SET role_id = 'admin' WHERE id = ?").run(userId)
  s.db.prepare("INSERT INTO settings (key, value) VALUES ('methods', ?)").run(JSON.stringify({ password: false, passkey: true }))
  assert.equal((await browser(s.url).post('/api/login', { username: 'sam', password: PASSWORD })).status, 200)
})

test('profile: change password with the current one, and the language', async t => {
  const { s } = await withUser(t)
  const b = browser(s.url)
  await b.post('/api/login', { username: 'sam', password: PASSWORD })
  assert.equal((await b.put('/api/profile/password', { current: 'nope', next: 'a brand new password' })).status, 403)
  assert.equal((await b.put('/api/profile/password', { current: PASSWORD, next: 'short' })).body.code, 'too_short')
  assert.equal((await b.put('/api/profile/password', { current: PASSWORD, next: 'a brand new password' })).status, 204)
  assert.equal((await b.put('/api/profile/language', { language: 'it' })).status, 204)
  assert.equal((await b.get('/api/session')).body.user.language, 'it')
  await b.post('/api/logout')
  assert.equal((await b.post('/api/login', { username: 'sam', password: 'a brand new password' })).status, 200)
})

test('a failed sign-in leaves a line with the address for fail2ban', async t => {
  const { s } = await withUser(t)
  const warn = t.mock.method(console, 'warn', () => {})
  const res = await browser(s.url).post('/api/login', { username: 'sam', password: 'wrong' })
  assert.equal(res.status, 401)
  const line = warn.mock.calls.map(c => String(c.arguments[0])).find(l => l.startsWith('auth-failure '))
  assert.match(line, /^auth-failure ip=\S+ POST \/api\/login 401$/)
})
