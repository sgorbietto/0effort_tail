import assert from 'node:assert/strict'
import { test } from 'node:test'

import { fakeIdp } from '../helpers/fake-idp.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

/** Follows the redirect dance by hand: our start → the provider → our callback, carrying our cookies. */
async function dance(s, startUrl, jar = '') {
  const start = await fetch(startUrl, { redirect: 'manual', headers: { cookie: jar } })
  const oauth = start.headers.getSetCookie().find(c => c.startsWith('tail_oauth=')).split(';')[0]
  const atProvider = await fetch(start.headers.get('location'), { redirect: 'manual' })
  const back = await fetch(atProvider.headers.get('location'), { redirect: 'manual', headers: { cookie: [jar, oauth].filter(Boolean).join('; ') } })
  const session = back.headers.getSetCookie().filter(c => /^tail_(session|csrf)=./.test(c)).map(c => c.split(';')[0]).join('; ')
  return { status: back.status, location: back.headers.get('location'), session }
}

async function setup(t) {
  const idp = await fakeIdp(t)
  const s = await startServer(t, { providers: { github: idp.github, googleIssuer: idp.url, insecure: true } })
  const root = client(s.url, { cookie: s.userSession('root', { role: 'admin' }).cookie })
  await root.put('/api/settings', {
    methods: { oidc: { clientId: 'cid', clientSecret: 'cs', issuer: idp.url }, github: { clientId: 'gh', clientSecret: 'ghs' } },
  })
  return { s, idp }
}

async function startLink(s, cookie, provider) {
  const web = client(s.url, { cookie })
  const res = await fetch(`${s.url}/api/identities/${provider}/link`, {
    method: 'POST',
    headers: { cookie, 'x-csrf-token': /tail_csrf=([^;]+)/.exec(cookie)[1] },
  })
  const oauth = res.headers.getSetCookie().find(c => c.startsWith('tail_oauth=')).split(';')[0]
  const { url } = await res.json()
  const atProvider = await fetch(url, { redirect: 'manual' })
  const back = await fetch(atProvider.headers.get('location'), { redirect: 'manual', headers: { cookie: `${cookie}; ${oauth}` } })
  return { location: back.headers.get('location'), web }
}

test('an unknown identity never creates nor links an account', async t => {
  const { s } = await setup(t)
  const users = s.db.prepare('SELECT COUNT(*) AS n FROM users').get().n
  for (const provider of ['oidc', 'github']) {
    const r = await dance(s, `${s.url}/auth/${provider}/start`)
    assert.equal(r.location, '/login?error=account_not_found', provider)
    assert.equal(r.session, '')
  }
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM users').get().n, users)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM identities').get().n, 0)
})

test('link from the profile, then sign in with it; an identity of someone else is refused', async t => {
  const { s, idp } = await setup(t)
  const sam = s.userSession('sam')
  s.db.prepare("UPDATE users SET totp_secret = 'x' WHERE id = ?").run(sam.userId) // with 2FA on: no code asked after the provider
  for (const provider of ['oidc', 'github']) {
    const { location } = await startLink(s, sam.cookie, provider)
    assert.equal(location, `/profile?linked=${provider}`)
    const r = await dance(s, `${s.url}/auth/${provider}/start`)
    assert.equal(r.location, '/')
    const me = await client(s.url, { cookie: r.session }).get('/api/session')
    assert.equal(me.body.user.id, sam.userId, provider)
  }
  const amy = s.userSession('amy')
  assert.equal((await startLink(s, amy.cookie, 'github')).location, '/profile?error=identity_taken')
  idp.state.subject = 'sub-2'
  assert.equal((await startLink(s, amy.cookie, 'oidc')).location, '/profile?linked=oidc')
  const list = (await client(s.url, { cookie: amy.cookie }).get('/api/identities')).body
  assert.deepEqual(list.map(i => i.provider), ['oidc'])
  assert.equal((await client(s.url, { cookie: amy.cookie }).del('/api/identities/oidc')).status, 204)
})

test('a callback without our state cookie, or with a forged state, is refused', async t => {
  const { s } = await setup(t)
  const start = await fetch(`${s.url}/auth/oidc/start`, { redirect: 'manual' })
  const atProvider = await fetch(start.headers.get('location'), { redirect: 'manual' })
  assert.equal((await fetch(atProvider.headers.get('location'), { redirect: 'manual' })).status, 400, 'no cookie')
  const oauth = start.headers.getSetCookie().find(c => c.startsWith('tail_oauth=')).split(';')[0]
  const forged = new URL(atProvider.headers.get('location'))
  forged.searchParams.set('state', 'forged')
  const res = await fetch(forged, { redirect: 'manual', headers: { cookie: oauth } })
  assert.ok([400, 302].includes(res.status))
  if (res.status === 302) assert.match(res.headers.get('location'), /^\/login\?error=/)
})

test('a role without the GitHub method is sent back with a message', async t => {
  const { s } = await setup(t)
  const sam = s.userSession('sam')
  await startLink(s, sam.cookie, 'github')
  s.db.prepare("INSERT INTO roles (id, name, fixed, permissions, limits) VALUES ('pw', 'Pw', 0, ?, '{}')").run(JSON.stringify(['login.password']))
  s.db.prepare("UPDATE users SET role_id = 'pw' WHERE id = ?").run(sam.userId)
  assert.equal((await dance(s, `${s.url}/auth/github/start`)).location, '/login?error=method_not_allowed')
})
