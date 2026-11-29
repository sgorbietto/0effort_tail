// Regressions from the review of release 1: each test reproduces a hole that was found.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

test('an environment too large to keep is dropped, and the workspace stays readable', async t => {
  const s = await startServer(t)
  const dev = client(s.url, { authorization: `Bearer ${s.addDevice(s.userSession('sam').userId, 'PC-A').token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'demo', mode: 'full' })).body
  const plugins = Array.from({ length: 200 }, (_, i) => ({ id: `p${i}@m${i}`, source: { source: 'github', repo: `owner/plugin-number-${i}-with-a-long-name` } }))
  const roots = { workspace: 'C:/w', claude: 'C:/c', mirror: true }
  assert.equal((await dev.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: 'a'.repeat(64), base_seq: 0, roots, env: { plugins, mcp: [] } })).status, 201)
  const got = await dev.get(`/api/workspaces/${ws.id}`)
  assert.equal(got.status, 200)
  assert.equal(got.body.latest.env, null)
  assert.equal((await dev.get(`/api/workspaces/${ws.id}/versions/1`)).status, 200)
})

test('a person keeps at most ten open streams; the oldest goes', async () => {
  const { createEvents } = await import('../../server/src/events.js')
  const events = createEvents()
  const ended = []
  for (let i = 0; i < 11; i++) events.subscribe({ userId: 'u', admin: false, send() {}, end: () => ended.push(i) })
  assert.deepEqual(ended, [0])
})
