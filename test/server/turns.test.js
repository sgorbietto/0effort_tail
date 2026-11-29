import assert from 'node:assert/strict'
import { test } from 'node:test'

import { costOf, priceOf } from '../../server/src/prices.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

test('a turn costs its tokens at the model’s list price; ids with a suffix or a date match their model', () => {
  assert.deepEqual(priceOf('claude-opus-5-5[1m]'), { input: 4, output: 20, write: 5, read: 0.2 })
  assert.equal(priceOf('claude-opus-5').input, 5, 'not mistaken for Opus 5.5')
  assert.equal(priceOf('claude-sonnet-4-6-20260101').read, 0.3)
  assert.equal(priceOf('gpt-4'), null)
  const usage = { models: { 'claude-opus-5-5': { input: 1e6, output: 1e6, cache_write: 1e6, cache_read: 1e6 }, unknown: { input: 1e9 } } }
  assert.equal(costOf(usage), 4 + 20 + 5 + 0.2)
})

test('the board gets each saved turn at its own time, remote sessions under their runner', async t => {
  const s = await startServer(t)
  const me = s.userSession('sam')
  const pc = s.addDevice(me.userId, 'PC-A')
  const dev = client(s.url, { authorization: `Bearer ${pc.token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'w', mode: 'full' })).body
  const roots = { workspace: '/w', claude: '/c', mirror: true }
  const usage = { turns: 2, active_ms: 120_000, models: { 'claude-opus-5-5': { input: 1000, output: 500, cache_write: 0, cache_read: 0 } } }
  await dev.post(`/api/workspaces/${ws.id}/lock`, {})
  await dev.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: 's1', size: 1, files_changed: 1, roots, base_seq: 0, usage })
  const remote = s.addDevice(me.userId, 'server · remote')
  s.db.prepare("UPDATE devices SET kind = 'remote' WHERE id = ?").run(remote.id)
  const r = client(s.url, { authorization: `Bearer ${remote.token}` })
  await r.post(`/api/workspaces/${ws.id}/lock`, { force: true })
  await r.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: 's2', size: 1, files_changed: 1, roots, base_seq: 1, usage })
  const turns = (await client(s.url, { cookie: me.cookie }).get('/api/me/turns')).body
  assert.deepEqual(turns.map(x => x.deviceName).sort(), ['PC-A', 'server · remote'])
  const one = turns[0]
  assert.equal(one.agentMinutes, 2)
  assert.equal(one.tokens, 1500)
  assert.ok(Math.abs(one.cost - (1000 * 4 + 500 * 20) / 1e6) < 1e-12)
  assert.equal(typeof one.at, 'number')
})

test('prices refresh by themselves: a good list replaces and is saved, a broken or unreachable one keeps the last good', async t => {
  const { parsePrices, refreshPrices, priceOf: price } = await import('../../server/src/prices.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'tail-prices-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const row = (i, o) => ({ litellm_provider: 'anthropic', input_cost_per_token: i / 1e6, output_cost_per_token: o / 1e6 })
  const list = { 'claude-opus-5-5': { ...row(3, 15), cache_read_input_token_cost: 0.15 / 1e6 }, 'claude-a': row(1, 1), 'claude-b': row(1, 1), 'claude-c': row(1, 1), 'claude-d': row(1, 1),
    'gpt-x': row(1, 1), 'claude-bad': { litellm_provider: 'anthropic', input_cost_per_token: 'free' }, 'claude-vertex': { ...row(1, 1), litellm_provider: 'vertex_ai' } }
  assert.deepEqual(Object.keys(parsePrices(list)).sort(), ['claude-a', 'claude-b', 'claude-c', 'claude-d', 'claude-opus-5-5'])
  const reply = body => async () => ({ ok: true, json: async () => body })
  await refreshPrices(dir, { url: 'x', fetch: reply(list), log: () => {} })
  assert.deepEqual(price('claude-opus-5-5[1m]'), { input: 3, output: 15, write: 3.75, read: 0.15 }, 'the fresh list wins')
  await refreshPrices(dir, { url: 'x', fetch: reply({ 'claude-a': row(9, 9) }), log: () => {} })
  assert.equal(price('claude-opus-5-5').input, 3, 'a list with too few models never replaces a good one')
  await refreshPrices(dir, { url: 'x', fetch: async () => { throw new Error('offline') }, log: () => {} })
  assert.equal(price('claude-opus-5-5').input, 3, 'unreachable: the last good one stays')
  assert.equal(price('claude-sonnet-4-6').input, 3, 'a model the list lacks: the built-in table')
  await refreshPrices(dir, { url: '' }) // a restart with the fetching off: the saved list is loaded
  assert.equal(price('claude-opus-5-5').output, 15)
})
