// Regressions from the final review: each test reproduces a hole that was found.

import assert from 'node:assert/strict'
import { request } from 'node:http'
import { test } from 'node:test'

import { hashPassword } from '../../server/src/passwords.js'
import { totp } from '../../server/src/totp.js'
import { fakeIdp } from '../helpers/fake-idp.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

const PASSWORD = 'correct horse battery'

function browser(base) {
  const jar = new Map()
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
  return { get: p => call('GET', p), post: (p, b) => call('POST', p, b) }
}

async function userWithTotp(t) {
  const s = await startServer(t)
  const { userId } = s.userSession('sam')
  s.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(PASSWORD), userId)
  const b = browser(s.url)
  await b.post('/api/login', { username: 'sam', password: PASSWORD })
  const { secret } = (await b.post('/api/profile/2fa/start')).body
  await b.post('/api/profile/2fa/confirm', { code: totp(secret, Date.now()) })
  return { s, userId, secret }
}

test('the password alone cannot replace an existing two-factor secret', async t => {
  const { s, userId } = await userWithTotp(t)
  const before = s.db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(userId).totp_secret
  const attacker = browser(s.url)
  assert.deepEqual((await attacker.post('/api/login', { username: 'sam', password: PASSWORD })).body, { next: '2fa' })
  const setup = await attacker.post('/api/login/2fa/setup')
  assert.equal(setup.status, 409)
  assert.equal((await attacker.post('/api/login/2fa/setup/confirm', { code: '000000' })).status, 409)
  assert.equal((await attacker.get('/api/session')).status, 401)
  assert.equal(s.db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(userId).totp_secret, before)
})

test('after five wrong second-step codes even the right code is refused, across new sign-ins', async t => {
  const { s, secret } = await userWithTotp(t)
  const b = browser(s.url)
  await b.post('/api/login', { username: 'sam', password: PASSWORD })
  for (let i = 0; i < 4; i++) assert.equal((await b.post('/api/login/2fa', { code: '000000' })).status, 401)
  assert.equal((await b.post('/api/login/2fa', { code: '000000' })).status, 423, 'the fifth locks, as with passwords')
  assert.notEqual((await b.post('/api/login/2fa', { code: totp(secret, Date.now()) })).status, 200)
  const again = browser(s.url)
  const relogin = await again.post('/api/login', { username: 'sam', password: PASSWORD })
  assert.equal(relogin.status, 423, 'the account is locked like five wrong passwords')
})

test('a disabled user’s PCs lose access too', async t => {
  const s = await startServer(t)
  const { userId } = s.userSession('sam')
  const dev = client(s.url, { authorization: `Bearer ${s.addDevice(userId, 'PC-A').token}` })
  assert.equal((await dev.get('/api/workspaces')).status, 200)
  s.db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(userId)
  assert.equal((await dev.get('/api/workspaces')).status, 401)
})

test('wrong passwords sent in parallel all count toward the lockout', async t => {
  const s = await startServer(t)
  const { userId } = s.userSession('sam')
  s.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(PASSWORD), userId)
  await Promise.all(Array.from({ length: 6 }, () => browser(s.url).post('/api/login', { username: 'sam', password: 'wrong wrong wrong' })))
  assert.equal((await browser(s.url).post('/api/login', { username: 'sam', password: PASSWORD })).status, 423)
})

test('a percent-encoded path does not slip past the storage limit', async t => {
  const s = await startServer(t, { withRestic: true })
  s.db.prepare("INSERT INTO roles (id, name, fixed, permissions, limits) VALUES ('tiny', 'Tiny', 0, '[]', ?)").run(JSON.stringify({ max_storage_bytes: 0 }))
  const { token } = s.addDevice(s.userSession('sam', { role: 'tiny' }).userId, 'PC-A')
  const post = path =>
    new Promise((resolve, reject) => {
      const req = request(s.url, { method: 'POST', path, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' } }, res => resolve(res.resume().statusCode))
      req.on('error', reject).end('blob')
    })
  assert.equal(await post('/restic/data/' + 'a'.repeat(64)), 507)
  assert.equal(await post('/restic/%64ata/' + 'b'.repeat(64)), 507)
})

test('a rotated OpenID client secret is used at once', async t => {
  const idp = await fakeIdp(t)
  idp.state.clientSecret = 'cs1'
  const s = await startServer(t, { providers: { insecure: true } })
  const root = client(s.url, { cookie: s.userSession('root', { role: 'admin' }).cookie })
  const sam = s.userSession('sam')
  s.db.prepare("INSERT INTO identities (provider, subject, user_id) VALUES ('oidc', ?, ?)").run(`${idp.url} sub-1`, sam.userId)
  const signIn = async () => {
    const start = await fetch(`${s.url}/auth/oidc/start`, { redirect: 'manual' })
    const oauth = start.headers.getSetCookie().find(c => c.startsWith('tail_oauth=')).split(';')[0]
    const atProvider = await fetch(start.headers.get('location'), { redirect: 'manual' })
    return (await fetch(atProvider.headers.get('location'), { redirect: 'manual', headers: { cookie: oauth } })).headers.get('location')
  }
  await root.put('/api/settings', { methods: { oidc: { clientId: 'cid', clientSecret: 'cs1', issuer: idp.url } } })
  assert.equal(await signIn(), '/')
  idp.state.clientSecret = 'cs2'
  await root.put('/api/settings', { methods: { oidc: { clientId: 'cid', clientSecret: 'cs2', issuer: idp.url } } })
  assert.equal(await signIn(), '/')
})
