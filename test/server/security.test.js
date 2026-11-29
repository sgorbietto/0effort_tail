// Regressions from the security audit of 2026-11-10: each test pins a fixed boundary.
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { test } from 'node:test'

import { createRestic } from '../../client/restic.js'
import { purgePairings } from '../../server/src/pairing.js'
import { expireSafetyCopies } from '../../server/src/trash.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

const raw = (url, line) =>
  new Promise(resolve => {
    const { port } = new URL(url)
    const socket = connect(port, '127.0.0.1', () => socket.write(`${line}\r\nHost: local\r\nConnection: close\r\n\r\n`))
    let out = ''
    socket.on('data', d => (out += d))
    socket.on('close', () => resolve(out))
    socket.on('error', () => resolve(out))
  })

test('a request-target the URL parser refuses is a 400, and the server keeps answering', async t => {
  const s = await startServer(t)
  assert.match(await raw(s.url, 'GET //x:99999 HTTP/1.1'), /^HTTP\/1\.1 400/)
  assert.equal((await fetch(s.url + '/healthz')).status, 200)
})

test('a write sent by a page of another site is refused before any route; same-site and devices pass', async t => {
  const s = await startServer(t)
  const post = origin =>
    fetch(`${s.url}/api/login`, { method: 'POST', headers: { 'content-type': 'text/plain', ...(origin ? { origin } : {}) }, body: '{"username":"x","password":"y"}' })
  assert.equal((await post('https://evil.example')).status, 403)
  assert.equal((await post(s.url)).status, 401, 'same origin reaches the route')
  assert.equal((await post(null)).status, 401, 'no Origin (a device, a script) reaches the route')
})

test('a safety-copy grant may delete only its snapshots; a device cannot name a kept snapshot as one', async t => {
  const s = await startServer(t)
  const me = s.userSession('sam')
  const pc = s.addDevice(me.userId, 'PC-A')
  const dev = client(s.url, { authorization: `Bearer ${pc.token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'vps', mode: 'full' })).body
  const roots = { workspace: '/w', claude: '/c', mirror: true }
  await dev.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: 'kept1', size: 1, files_changed: 1, roots, base_seq: 0 })
  await dev.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: 'kept1', size: 1, files_changed: 1, roots, base_seq: 1, conflict: true })
  await dev.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: 'safe1', size: 1, files_changed: 1, roots, base_seq: 1, conflict: true })
  expireSafetyCopies(s.db, Date.now() + 25 * 3600_000)
  const grant = (await dev.get(`/api/workspaces/${ws.id}`)).body.maintenance
  assert.deepEqual(grant.policy, { snapshots: ['safe1'] }, 'the kept snapshot is never offered')
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM versions WHERE conflict = 1').get().n, 0, 'expired rows go anyway')
  const call = (method, path) =>
    fetch(`${s.url}/restic-maint/${grant.grant}/${path}`, { method, headers: { authorization: `Bearer ${pc.token}` } }).then(r => r.status)
  assert.equal(await call('DELETE', 'snapshots/kept1'), 403, 'not a snapshot the grant names')
  assert.equal(await call('DELETE', 'keys/abc'), 403)
  assert.equal(await call('POST', 'data/abc'), 403)
  assert.notEqual(await call('DELETE', 'snapshots/safe1'), 403, 'the named snapshot reaches rest-server')
})

test('restic paths: only the repository root and typed files; anything nested is refused', async t => {
  const s = await startServer(t)
  const me = s.userSession('sam')
  const pc = s.addDevice(me.userId, 'PC-A')
  const go = (method, path) => fetch(`${s.url}${path}`, { method, headers: { authorization: `Bearer ${pc.token}` } }).then(r => r.status)
  assert.equal(await go('POST', '/restic/sub/data/abcd'), 400)
  assert.equal(await go('GET', '/restic/data/abcd/extra'), 400)
  assert.equal(await go('POST', '/restic/nested/'), 400)
})

test('expired pairings are deleted by the hourly cleanup', async t => {
  const s = await startServer(t)
  await client(s.url).post('/api/pair', { name: 'PC', public_key: 'k' })
  assert.equal(purgePairings(s.db, Date.now()), 0, 'a live pairing stays')
  assert.equal(purgePairings(s.db, Date.now() + 2 * 3600_000), 1)
})

test('a snapshot id from server metadata reaches restic only as a restic id', async t => {
  const s = await startServer(t)
  const dev = client(s.url, { authorization: `Bearer ${s.addDevice(s.userSession('sam').userId, 'PC-A').token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'vps', mode: 'full' })).body
  const bad = await dev.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: '--password-command=x', size: 1, files_changed: 1, roots: { workspace: '/w', claude: '/c' }, base_seq: 0 })
  assert.equal(bad.status, 422)
  const restic = createRestic({ bin: 'never-run', device: { server: 'http://127.0.0.1:1', token: 't' }, key: new Uint8Array(32) })
  await assert.rejects(async () => restic.restore('--password-command=x', '/w', '/tmp'), /not a restic snapshot id/)
  await assert.rejects(async () => restic.ls('abc'), /not a restic snapshot id/)
})
