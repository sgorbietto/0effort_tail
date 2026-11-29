import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_EXCLUDED, GRANT_TTL_MS, LOCK_TTL_MS } from '../../shared/protocol.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

async function setup(t) {
  const s = await startServer(t)
  const { userId, cookie } = s.userSession('sam')
  const a = s.addDevice(userId, 'PC-A')
  const b = s.addDevice(userId, 'PC-B')
  const A = client(s.url, { authorization: `Bearer ${a.token}` })
  const B = client(s.url, { authorization: `Bearer ${b.token}` })
  const browser = client(s.url, { cookie })
  const ws = (await A.post('/api/workspaces', { name: 'vps', mode: 'full' })).body
  return { s, a, b, A, B, browser, ws }
}

const version = (snapshot, extra = {}) => ({
  snapshot_id: snapshot,
  size: 10,
  files_changed: 1,
  roots: { workspace: 'C:\\Users\\F\\ws dir è', claude: 'C:\\Users\\F\\.claude\\projects\\x', mirror: true },
  ...extra,
})

test('a new workspace has the default settings, and a bad mode is refused', async t => {
  const { A, B, ws } = await setup(t)
  assert.deepEqual(
    { ...ws, id: undefined, code: undefined },
    { id: undefined, code: undefined, name: 'vps', mode: 'full', excludes: DEFAULT_EXCLUDED, retention: { keep: 'all' } },
  )
  assert.equal((await A.post('/api/workspaces', { name: 'x', mode: 'everything' })).body.code, 'bad_mode')
  assert.deepEqual((await B.get('/api/workspaces')).body, [{ id: ws.id, code: ws.code, name: 'vps', mode: 'full', latest_seq: 0, lock: null }])
})

test('the lock: taken, refused to another device, forced, and the loser becomes a conflict copy', async t => {
  const { A, B, ws, s } = await setup(t)
  assert.equal((await A.post(`/api/workspaces/${ws.id}/lock`, {})).status, 200)
  const refused = await B.post(`/api/workspaces/${ws.id}/lock`, {})
  assert.equal(refused.status, 409)
  assert.equal(refused.body.lock.device_name, 'PC-A')

  assert.deepEqual((await A.post(`/api/workspaces/${ws.id}/versions`, version('s1', { base_seq: 0 }))).body, { seq: 1, conflict: false })
  assert.equal((await B.post(`/api/workspaces/${ws.id}/lock`, { force: true })).status, 200)
  assert.deepEqual((await B.post(`/api/workspaces/${ws.id}/versions`, version('s2', { base_seq: 1 }))).body, { seq: 2, conflict: false })
  assert.deepEqual((await A.post(`/api/workspaces/${ws.id}/versions`, version('s3', { base_seq: 2 }))).body, { seq: 3, conflict: true })

  const one = (await A.get(`/api/workspaces/${ws.id}/versions/1`)).body
  assert.deepEqual([one.seq, one.snapshot_id, one.device_name, one.conflict], [1, 's1', 'PC-A', false])
  assert.equal((await A.get(`/api/workspaces/${ws.id}/versions/3`)).body.conflict, true)
  assert.equal((await A.get(`/api/workspaces/${ws.id}/versions/9`)).status, 404)
  const state = (await A.get(`/api/workspaces/${ws.id}`)).body
  assert.equal(state.latest.snapshot_id, 's2')
  assert.equal(state.latest.device_name, 'PC-B')
  assert.deepEqual(state.latest.roots, version('x').roots)
  assert.equal(state.lock.device_name, 'PC-B')

  await A.del(`/api/workspaces/${ws.id}/lock`)
  assert.equal((await A.get(`/api/workspaces/${ws.id}`)).body.lock.device_name, 'PC-B')
  s.advance(LOCK_TTL_MS + 1)
  assert.equal((await A.get(`/api/workspaces/${ws.id}`)).body.lock, null)
  assert.equal((await A.post(`/api/workspaces/${ws.id}/lock`, {})).status, 200)
})

test("another user's workspace does not exist for you", async t => {
  const { s, ws } = await setup(t)
  const other = s.addDevice(s.userSession('alice').userId, 'PC-X')
  const X = client(s.url, { authorization: `Bearer ${other.token}` })
  assert.equal((await X.get(`/api/workspaces/${ws.id}`)).status, 404)
  assert.equal((await X.post(`/api/workspaces/${ws.id}/versions`, version('s', { base_seq: 0 }))).status, 404)
  assert.deepEqual((await X.get('/api/workspaces')).body, [])
})

test('a maintenance grant is handed to devices until it expires, and can be marked done', async t => {
  const { A, browser, ws, s } = await setup(t)
  const { status, body } = await browser.post(`/api/workspaces/${ws.id}/maintenance`, { policy: { keep_last: 3 } })
  assert.equal(status, 201)
  const m = (await A.get(`/api/workspaces/${ws.id}`)).body.maintenance
  assert.equal(m.id, body.id)
  assert.deepEqual(m.policy, { keep_last: 3 })
  assert.match(m.grant, /^[\w-]{43}$/)
  assert.equal((await A.post(`/api/workspaces/${ws.id}/maintenance/${m.id}/done`)).status, 204)
  assert.equal((await A.get(`/api/workspaces/${ws.id}`)).body.maintenance, null)

  await browser.post(`/api/workspaces/${ws.id}/maintenance`, { policy: { keep_within: '30d' } })
  s.advance(GRANT_TTL_MS + 1)
  assert.equal((await A.get(`/api/workspaces/${ws.id}`)).body.maintenance, null)
  assert.equal((await browser.post(`/api/workspaces/${ws.id}/maintenance`, { policy: {} })).status, 422)
})

test('a version built on an older one is a conflict copy, even when nobody holds the lock', async t => {
  const { A, B, ws, s } = await setup(t)
  const post = (dev, snap, extra) => dev.post(`/api/workspaces/${ws.id}/versions`, version(snap, extra)).then(r => r.body)
  assert.deepEqual(await post(A, 's1', { base_seq: 0 }), { seq: 1, conflict: false })
  s.advance(LOCK_TTL_MS + 1) // A's window stays open overnight: its lock lapses
  assert.deepEqual(await post(B, 's2', { base_seq: 1 }), { seq: 2, conflict: false })
  await B.del(`/api/workspaces/${ws.id}/lock`)
  assert.deepEqual(await post(A, 's3', { base_seq: 1 }), { seq: 3, conflict: true })
  assert.equal((await A.get(`/api/workspaces/${ws.id}`)).body.latest.snapshot_id, 's2')
  assert.equal((await A.get(`/api/workspaces/${ws.id}`)).body.lock, null, 'a stale push does not take the lock')
  assert.deepEqual(await post(B, 's4', { base_seq: 2, conflict: true }), { seq: 4, conflict: true }, 'asked as a copy')
  assert.equal((await A.post(`/api/workspaces/${ws.id}/versions`, version('s5'))).status, 422, 'base_seq is required')
})
