import assert from 'node:assert/strict'
import { test } from 'node:test'

import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

test('a PC reports its progress on a workspace; its owner sees it, nobody else does, and a silent one is interrupted', async t => {
  const s = await startServer(t)
  const sam = s.userSession('sam')
  const amy = s.userSession('amy')
  const dev = client(s.url, { authorization: `Bearer ${s.addDevice(sam.userId, 'PC-A').token}` })
  const other = client(s.url, { authorization: `Bearer ${s.addDevice(amy.userId, 'PC-X').token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'vps', mode: 'full' })).body
  assert.equal((await other.post(`/api/activity/${ws.id}`, { kind: 'upload', state: 'running', percent: 10 })).status, 404)
  assert.equal((await dev.post(`/api/activity/${ws.id}`, { kind: 'nope', state: 'running' })).status, 422)
  assert.ok((await dev.post(`/api/activity/${ws.id}`, { kind: 'upload', state: 'running', percent: 42.4 })).status < 300)
  const mine = (await client(s.url, { cookie: sam.cookie }).get('/api/activity')).body
  assert.deepEqual([mine[ws.id].deviceName, mine[ws.id].kind, mine[ws.id].percent, mine[ws.id].state], ['PC-A', 'upload', 42, 'running'])
  assert.deepEqual((await client(s.url, { cookie: amy.cookie }).get('/api/activity')).body, {})
  s.advance(61_000)
  assert.equal((await client(s.url, { cookie: sam.cookie }).get('/api/activity')).body[ws.id].state, 'stalled')
})

test('a finished bar says when it goes, and goes after a few seconds; a failure stays longer', async t => {
  const s = await startServer(t)
  const sam = s.userSession('sam')
  const web = client(s.url, { cookie: sam.cookie })
  const dev = client(s.url, { authorization: `Bearer ${s.addDevice(sam.userId, 'PC-A').token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'vps', mode: 'full' })).body
  await dev.post(`/api/activity/${ws.id}`, { kind: 'upload', state: 'done', percent: 100 })
  const done = (await web.get('/api/activity')).body[ws.id]
  assert.equal(done.state, 'done')
  assert.ok(done.hideIn > 0 && done.hideIn <= 5_000, 'the page knows when to look again')
  s.advance(6_000)
  assert.deepEqual((await web.get('/api/activity')).body, {}, 'gone, so the page drops the bar at 100%')
  await dev.post(`/api/activity/${ws.id}`, { kind: 'upload', state: 'failed', message: 'disk full' })
  s.advance(6_000)
  assert.equal((await web.get('/api/activity')).body[ws.id].state, 'failed')
  s.advance(30_000)
  assert.deepEqual((await web.get('/api/activity')).body, {})
})
