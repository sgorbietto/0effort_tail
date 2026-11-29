import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createVault, newDeviceKeys, openSealed, openVault, sealFor } from '../../shared/crypto.js'
import { PAIR_TTL_MS } from '../../shared/protocol.js'
import { startServer } from '../helpers/server.js'

function client(base, headers = {}) {
  const csrf = /tail_csrf=([^;]+)/.exec(headers.cookie ?? '')?.[1]
  const call = async (method, path, body, extra = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(csrf ? { 'x-csrf-token': csrf } : {}), ...headers, ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : undefined }
  }
  return {
    get: (p, h) => call('GET', p, undefined, h),
    post: (p, b, h) => call('POST', p, b, h),
    put: (p, b) => call('PUT', p, b),
  }
}

test('browser-first pairing delivers the key only to the PC that presented itself', async t => {
  const s = await startServer(t)
  const { cookie } = s.userSession('sam')
  const browser = client(s.url, { cookie })
  const pc = client(s.url)

  const { vault, key } = await createVault('frase')
  assert.equal((await browser.put('/api/vault', vault)).status, 204)
  assert.equal((await browser.put('/api/vault', vault)).body.code, 'vault_exists')

  const { status, body: { code } } = await browser.post('/api/pairings')
  assert.equal(status, 201)
  assert.equal((await browser.get(`/api/pairings/${code}`)).status, 202)

  const keys = await newDeviceKeys()
  const presented = await pc.post('/api/pair', { name: 'PC-A', public_key: keys.publicKey, code: code.toLowerCase() })
  assert.equal(presented.status, 201)
  const { pair_id, poll_secret } = presented.body
  assert.equal((await pc.post('/api/pair', { name: 'X', public_key: keys.publicKey, code })).body.code, 'invalid_code')

  assert.deepEqual((await pc.get(`/api/pair/${pair_id}`, { 'x-poll-secret': poll_secret })).body, { state: 'pending' })
  assert.equal((await pc.get(`/api/pair/${pair_id}`, { 'x-poll-secret': 'wrong' })).status, 404)

  const seen = (await browser.get(`/api/pairings/${code}`)).body
  assert.deepEqual(seen, { pair_id, device_name: 'PC-A', public_key: keys.publicKey })
  const opened = await openVault((await browser.get('/api/vault')).body, 'frase', 'passphrase')
  const sealed = await sealFor(seen.public_key, opened)
  assert.equal((await browser.post(`/api/pair/${pair_id}/approve`, { sealed_key: sealed })).status, 204)

  const done = await pc.get(`/api/pair/${pair_id}`, { 'x-poll-secret': poll_secret })
  assert.equal(done.status, 200)
  assert.equal(done.body.state, 'approved')
  assert.deepEqual(await openSealed(keys.privateKey, done.body.sealed_key), key)
  const me = await client(s.url, { authorization: `Bearer ${done.body.token}` }).get('/api/me')
  assert.equal(me.body.device.name, 'PC-A')
  assert.equal((await pc.get(`/api/pair/${pair_id}`, { 'x-poll-secret': poll_secret })).status, 410)
})

test('PC-first pairing: a look claims nothing; the first approval binds it, and the other user is refused after', async t => {
  const s = await startServer(t)
  const keys = await newDeviceKeys()
  const pc = client(s.url)
  const { body } = await pc.post('/api/pair', { name: 'PC-B', public_key: keys.publicKey })
  assert.match(body.code, /^[A-HJ-NP-Z2-9]{6}$/)

  const alice = client(s.url, { cookie: s.userSession('alice').cookie })
  const bob = client(s.url, { cookie: s.userSession('bob').cookie })
  assert.equal((await alice.get(`/api/pairings/${body.code}`)).body.device_name, 'PC-B')
  assert.equal((await bob.get(`/api/pairings/${body.code}`)).status, 200, 'a look binds nothing')
  assert.equal((await alice.post(`/api/pair/${body.pair_id}/approve`, { sealed_key: { epk: 'a', iv: 'b', ct: 'c' } })).status, 204)
  assert.equal((await bob.get(`/api/pairings/${body.code}`)).status, 404)
  assert.equal((await bob.post(`/api/pair/${body.pair_id}/approve`, { sealed_key: { epk: 'a', iv: 'b', ct: 'c' } })).status, 404)
})

test('codes expire after ten minutes', async t => {
  const s = await startServer(t)
  const browser = client(s.url, { cookie: s.userSession('sam').cookie })
  const { code } = (await browser.post('/api/pairings')).body
  s.advance(PAIR_TTL_MS + 1)
  const keys = await newDeviceKeys()
  const late = await client(s.url).post('/api/pair', { name: 'PC-A', public_key: keys.publicKey, code })
  assert.deepEqual(late, { status: 404, body: { code: 'invalid_code' } })
})

test('a PC presenting itself is rate limited and validated', async t => {
  const s = await startServer(t)
  const pc = client(s.url)
  assert.equal((await pc.post('/api/pair', { name: '', public_key: 'k' })).status, 422)
  const statuses = []
  for (let i = 0; i < 11; i++) statuses.push((await pc.post('/api/pair', { name: 'PC', public_key: 'k' })).status)
  assert.ok(statuses.includes(429))
  assert.equal(statuses.at(-1), 429)
})
