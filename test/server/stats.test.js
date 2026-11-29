import assert from 'node:assert/strict'
import { test } from 'node:test'

import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

const row = (key, turns, device, extra = {}) => ({ key, started: '2026-11-10 13:56', name: 'a task', cost_usd: '0.5', turns: String(turns), agent_minutes: '5', tokens_total: '1000', tests: 'not run', level: 'full', model: 'claude-opus-5-5', tail_device: device, ...extra })

test('ponytail rows: one per session and PC that did the work; more turns update it; only the owner sees them', async t => {
  const s = await startServer(t)
  const me = s.userSession('sam')
  const [a, b] = [s.addDevice(me.userId, 'PC-A'), s.addDevice(me.userId, 'PC-B')]
  const x = s.addDevice(s.userSession('amy').userId, 'PC-X')
  const [pcA, pcB, other] = [a, b, x].map(d => client(s.url, { authorization: `Bearer ${d.token}` }))
  const ws = (await pcA.post('/api/workspaces', { name: 'vps', mode: 'full' })).body

  assert.equal((await other.post(`/api/workspaces/${ws.id}/ponytail`, { rows: [row('k1-1', 3, x.id)] })).status, 404)
  assert.equal((await pcA.post(`/api/workspaces/${ws.id}/ponytail`, { rows: 'x' })).status, 422)
  // Bad keys, unsigned rows and rows signed by someone else's PC are skipped.
  const first = [row('k1-1', 3, a.id), row('../bad', 1, a.id), row('k9-1', 1, ''), row('k8-1', 1, x.id)]
  assert.deepEqual((await pcA.post(`/api/workspaces/${ws.id}/ponytail`, { rows: first })).body, { stored: 1 })
  // PC-B sends the shared ledger: A's row with more turns, plus its own work on the same session and a new one.
  await pcB.post(`/api/workspaces/${ws.id}/ponytail`, { rows: [row('k1-1', 9, a.id, { cost_usd: '2' }), row('k1-1', 2, b.id), row('k2-1', 1, b.id)] })
  await pcA.post(`/api/workspaces/${ws.id}/ponytail`, { rows: [row('k1-1', 4, a.id)] }) // an older copy changes nothing

  const mine = (await client(s.url, { cookie: me.cookie }).get('/api/me/stats')).body
  const of = (key, pc) => mine.find(r => r.key === key && r.deviceName === pc)
  assert.equal(mine.length, 3)
  assert.deepEqual([of('k1-1', 'PC-A').turns, of('k1-1', 'PC-A').cost, of('k1-1', 'PC-A').workspaceName], [9, 2, 'vps'])
  assert.equal(of('k1-1', 'PC-B').turns, 2)
  assert.ok(of('k2-1', 'PC-B'))
  assert.deepEqual((await client(s.url, { cookie: s.userSession('amy').cookie }).get('/api/me/stats')).body, [])
})
