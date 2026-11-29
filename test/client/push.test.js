import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { configDir, readKey } from '../../client/config.js'
import { takeNotices } from '../../client/notices.js'
import { drainQueue, enqueue, lockTaken, pushNow } from '../../client/push.js'
import { runMaintenance } from '../../client/maintenance.js'
import { restoreVersion } from '../../client/pull.js'
import { expireSafetyCopies } from '../../server/src/trash.js'
import { createRestic, resticBin } from '../../client/restic.js'
import { readDevice } from '../../client/config.js'
import { browserFor } from '../helpers/browser.js'
import { pairedDevice, workspaceFiles } from '../helpers/device.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

async function setup(t) {
  const s = await startServer(t, { withRestic: true })
  const browser = await browserFor(s)
  const a = await pairedDevice(t, s, browser, 'PC-A')
  const ws = await a.api.createWorkspace({ name: 'vps', mode: 'full' })
  const files = workspaceFiles(t)
  const job = { localDir: files.root, workspaceId: ws.id, claudeDir: files.claudeDir }
  return { s, browser, a, ws, files, job }
}

const queued = () => readdirSync(join(configDir(), 'queue')).filter(f => f.endsWith('.json'))

test('a drained job becomes a version holding the workspace and Claude files, without secrets', async t => {
  const { a, ws, files, job } = await setup(t)
  enqueue(job)
  await drainQueue()
  assert.deepEqual(queued(), [])
  const state = await a.api.workspace(ws.id)
  assert.equal(state.latest.seq, 1)
  assert.deepEqual(state.latest.roots, { workspace: files.root, claude: files.claudeDir, mirror: true })

  const restic = createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() })
  const names = await restic.ls(state.latest.snapshot_id)
  assert.ok(names.some(n => n.endsWith('/notes.md')))
  assert.ok(names.some(n => n.endsWith('/memory/MEMORY.md')))
  assert.ok(!names.some(n => n.endsWith('/.env') || n.includes('node_modules')))
  assert.deepEqual(await restic.tagsOf(state.latest.snapshot_id), ['dev:' + a.device.device_id, 'mode:full', 'ws:' + ws.id].sort())
})

test('with the server down the job stays queued and the notice comes once', async t => {
  const { s, job } = await setup(t)
  await s.stop()
  enqueue(job)
  await drainQueue()
  await drainQueue()
  assert.equal(queued().length, 1)
  assert.deepEqual(takeNotices(), ['tail: server unreachable, changes are queued'])
  enqueue({ ...job, release: true })
  assert.equal(queued().length, 1, 'one pending job per workspace is enough')
  assert.equal(JSON.parse(readFileSync(join(configDir(), 'queue', queued()[0]), 'utf8')).release, true)
})

test('two drains at once upload each job once', async t => {
  const { a, ws, job } = await setup(t)
  enqueue(job)
  await Promise.all([drainQueue(), drainQueue()])
  assert.equal((await a.api.workspace(ws.id)).latest.seq, 1)
  assert.equal((await a.api.workspaces())[0].latest_seq, 1)
})

test('the job of a session end releases the lock after pushing', async t => {
  const { a, ws, job } = await setup(t)
  enqueue({ ...job, release: true })
  await drainQueue()
  const state = await a.api.workspace(ws.id)
  assert.equal(state.latest.seq, 1)
  assert.equal(state.lock, null)
})

test('after another device takes over, the next turn here is kept as a conflict copy', async t => {
  const { s, a, ws, job } = await setup(t)
  enqueue(job)
  await drainQueue()
  const b = s.addDevice(a.device.user_id, 'PC-B')
  await client(s.url, { authorization: `Bearer ${b.token}` }).post(`/api/workspaces/${ws.id}/lock`, { force: true })
  enqueue(job)
  await drainQueue()
  const state = await a.api.workspace(ws.id)
  assert.equal(state.latest.seq, 1)
  assert.deepEqual(takeNotices(), ['tail: PC-B took over this workspace; your last turn was saved as a safety copy, kept 24 hours'])
  const restic = createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() })
  const snapshots = await restic.snapshots()
  assert.equal(snapshots.length, 2)
  assert.ok(snapshots.some(sn => sn.tags.includes('conflict')))
})

test("a window left open on an old version: its turn is a conflict copy, not the latest", async t => {
  const { s, a, ws, job } = await setup(t)
  enqueue({ ...job, release: true })
  await drainQueue()
  const b = s.addDevice(a.device.user_id, 'PC-B')
  const B = client(s.url, { authorization: `Bearer ${b.token}` })
  const roots = { workspace: '/b', claude: '/b/c', mirror: true }
  await B.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: 'b2', size: 1, files_changed: 1, roots, base_seq: 1 })
  await B.del(`/api/workspaces/${ws.id}/lock`)
  enqueue(job)
  await drainQueue()
  assert.equal((await a.api.workspace(ws.id)).latest.snapshot_id, 'b2')
  assert.deepEqual(takeNotices(), [
    'tail: a newer version from PC-B is on the server; your last turn was saved as a safety copy, kept 24 hours — it is taken when Claude opens again here (or now with "/tail restore")',
  ])
})

test('secrets are left out whatever their letter case', async t => {
  const { a, ws, files, job } = await setup(t)
  writeFileSync(join(files.root, '.ENV'), 'S=1')
  writeFileSync(join(files.root, 'Server.PEM'), 'k')
  enqueue(job)
  await drainQueue()
  const restic = createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() })
  const names = await restic.ls((await a.api.workspace(ws.id)).latest.snapshot_id)
  assert.ok(!names.some(n => /\/(\.env|server\.pem)$/i.test(n)), names.join(' '))
})

test('a job queued while the drain is pushing is not swallowed by it', async t => {
  const { a, ws, job } = await setup(t)
  await a.api.lock(ws.id)
  enqueue(job)
  let once = false
  await drainQueue({ afterEach: () => once || ((once = true), enqueue({ ...job, release: true })) })
  const state = await a.api.workspace(ws.id)
  assert.equal(state.latest.seq, 1, 'nothing new for a second version')
  assert.equal(state.lock, null, 'the job queued mid-drain ran in the same drain: its release applied')
  assert.deepEqual(queued(), [])
})

test('a version carries the usage written since the last one', async t => {
  const { s, ws, files, job } = await setup(t)
  enqueue(job)
  await drainQueue()
  const at = ms => new Date(Date.parse('2026-11-08T10:00:00Z') + ms).toISOString()
  writeFileSync(
    join(files.claudeDir, 'session.jsonl'),
    '{}\n' +
      JSON.stringify({ type: 'user', timestamp: at(0), uuid: 'u1', message: { content: 'go' } }) +
      '\n' +
      JSON.stringify({ type: 'assistant', timestamp: at(3000), message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 7, output_tokens: 3 } } }) +
      '\n',
  )
  enqueue(job)
  await drainQueue()
  const usageOf = seq => s.db.prepare('SELECT usage FROM versions WHERE workspace_id = ? AND seq = ?').get(ws.id, seq).usage
  assert.equal(usageOf(1), null, 'the first push only sets the starting point')
  assert.deepEqual(JSON.parse(usageOf(2)), {
    models: { 'claude-opus-5-5': { input: 7, output: 3, cache_write: 0, cache_read: 0 } },
    turns: 1,
    active_ms: 3000,
  })
})

test('a session end with nothing new gives the lock back without an empty version', async t => {
  const { a, ws, job } = await setup(t)
  await a.api.lock(ws.id)
  enqueue(job)
  await drainQueue()
  enqueue({ ...job, release: true })
  await drainQueue()
  const state = await a.api.workspace(ws.id)
  assert.equal(state.latest.seq, 1)
  assert.equal(state.lock, null)
})

test('a push during an unfinished restore sends no usage: those transcripts may be another device’s', async t => {
  const { s, ws, files, job } = await setup(t)
  enqueue(job)
  await drainQueue()
  const map = JSON.parse(readFileSync(join(configDir(), 'workspaces.json'), 'utf8'))
  map[files.root].restoring = 2
  writeFileSync(join(configDir(), 'workspaces.json'), JSON.stringify(map))
  writeFileSync(
    join(files.claudeDir, 'from-pc-b.jsonl'),
    JSON.stringify({ type: 'user', timestamp: '2026-11-08T10:00:00Z', uuid: 'u1', message: { content: 'go' } }) +
      '\n' +
      JSON.stringify({ type: 'assistant', timestamp: '2026-11-08T10:00:03Z', message: { id: 'm1', model: 'x', usage: { input_tokens: 7 } } }) +
      '\n',
  )
  enqueue(job)
  await drainQueue()
  assert.equal(s.db.prepare('SELECT usage FROM versions WHERE workspace_id = ? AND seq = 2').get(ws.id).usage, null)
})

test('each version carries the Claude environment it was made with', async t => {
  const { a, ws, job } = await setup(t)
  enqueue(job)
  await drainQueue()
  const { env } = (await a.api.workspace(ws.id)).latest
  assert.ok(Array.isArray(env.plugins) && Array.isArray(env.mcp))
})

test('an expired safety copy: the next PC removes exactly its snapshot, the others stay', async t => {
  const { s, a, ws, files, job } = await setup(t)
  enqueue(job)
  await drainQueue()
  writeFileSync(join(files.root, 'notes.md'), 'local work')
  const safe = await pushNow(job, { asConflict: true })
  assert.equal(safe.conflict, true)
  const restic = createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() })
  const before = (await restic.snapshots()).map(sn => sn.id)
  assert.equal(before.length, 2)
  expireSafetyCopies(s.db, Date.now() + 25 * 3600_000)
  const state = await a.api.workspace(ws.id)
  assert.equal(await runMaintenance({ ...a, device: readDevice(), key: readKey() }, state), true)
  const after = (await restic.snapshots()).map(sn => sn.id)
  assert.deepEqual(after, [state.latest.snapshot_id])
  assert.equal((await a.api.workspace(ws.id)).maintenance, null) // done: never asked again
})

test('an upload and a restore show on the dashboard as progress that ends at 100', async t => {
  const { browser, a, ws, files, job } = await setup(t)
  enqueue(job)
  await drainQueue()
  const shown = (await browser.web.get('/api/activity')).body[ws.id]
  assert.deepEqual([shown.kind, shown.state, shown.percent, shown.deviceName], ['upload', 'done', 100, 'PC-A'])
  const state = await a.api.workspace(ws.id)
  await restoreVersion({ localDir: files.root, ws: state, claudeDir: files.claudeDir, deps: { ...a, restic: createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() }) } })
  const restored = (await browser.web.get('/api/activity')).body[ws.id]
  assert.deepEqual([restored.kind, restored.state, restored.percent], ['restore', 'done', 100])
})

test('the end of a session another one here replaced keeps the lock; the end of the one that took it gives it back', async t => {
  const { a, ws, job } = await setup(t)
  await a.api.lock(ws.id)
  lockTaken(ws.id, 'old')
  await a.api.lock(ws.id)
  lockTaken(ws.id, 'new') // a chat opened in the panel: the new session takes the lock, then the old one ends
  enqueue({ ...job, release: true, session: 'old', endedAt: Date.now() })
  await drainQueue()
  assert.equal((await a.api.workspace(ws.id)).lock?.device_name, 'PC-A', 'the old end left the lock to the new session')
  enqueue({ ...job, release: true, session: 'new', endedAt: Date.now() })
  await drainQueue()
  assert.equal((await a.api.workspace(ws.id)).lock, null)
})
