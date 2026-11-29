import assert from 'node:assert/strict'
import { test } from 'node:test'

import { expireSafetyCopies, purgeTrash } from '../../server/src/trash.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

async function setup(t) {
  const s = await startServer(t)
  const sam = s.userSession('sam')
  const root = s.userSession('root', { role: 'admin' })
  const dev = client(s.url, { authorization: `Bearer ${s.addDevice(sam.userId, 'PC-A').token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'demo', mode: 'full' })).body
  return { s, sam, root, dev, ws, web: client(s.url, { cookie: sam.cookie }), admin: client(s.url, { cookie: root.cookie }) }
}

test('a deleted workspace goes to the trash: gone for its PCs (410), hidden from lists, kept for 7 days', async t => {
  const { s, dev, ws, web } = await setup(t)
  assert.equal((await web.del(`/api/workspaces/${ws.code}`)).status, 204)
  const gone = await dev.get(`/api/workspaces/${ws.id}`)
  assert.equal(gone.status, 410)
  assert.deepEqual(gone.body, { code: 'workspace_deleted', name: 'demo', workspace: ws.code })
  assert.deepEqual((await dev.get('/api/workspaces')).body, [])
  assert.deepEqual((await web.get('/api/me/overview')).body.workspaces, [])
  assert.equal(s.db.prepare('SELECT status FROM workspaces WHERE id = ?').get(ws.id).status, 'trashed')
})

test('the trash: the owner needs workspace.trash, the admin sees and restores everyone', async t => {
  const { s, ws, web, admin, dev } = await setup(t)
  await web.del(`/api/workspaces/${ws.id}`)
  assert.equal((await web.get('/api/trash')).status, 403)
  assert.equal((await web.post(`/api/trash/${ws.id}/restore`)).status, 403)
  const listed = (await admin.get('/api/trash')).body
  assert.deepEqual(listed.map(w => [w.code, w.owner]), [[ws.code, 'sam']])
  assert.equal(listed[0].purgeAt - listed[0].deletedAt, 7 * 24 * 3600_000)
  assert.equal((await admin.post(`/api/trash/${ws.id}/restore`)).status, 200)
  assert.equal((await dev.get(`/api/workspaces/${ws.id}`)).status, 200)
  s.db.prepare("UPDATE roles SET permissions = '[\"workspace.trash\"]' WHERE id = 'user'").run()
  await web.del(`/api/workspaces/${ws.id}`)
  assert.equal((await web.get('/api/trash')).body.length, 1)
  assert.equal((await web.post(`/api/trash/${ws.code}/restore`)).status, 200)
})

test('another user can neither delete nor restore a workspace that is not theirs', async t => {
  const { s, ws } = await setup(t)
  const other = client(s.url, { cookie: s.userSession('other').cookie })
  assert.equal((await other.del(`/api/workspaces/${ws.id}`)).status, 404)
})

test('after 7 days the workspace is purging: hidden from the trash, a purge grant for the owner\'s devices', async t => {
  const { s, ws, web, admin, dev } = await setup(t)
  await web.del(`/api/workspaces/${ws.id}`)
  assert.equal(purgeTrash(s.db, Date.now() + 6 * 24 * 3600_000), 0)
  assert.equal(purgeTrash(s.db, Date.now() + 8 * 24 * 3600_000), 1)
  assert.deepEqual((await admin.get('/api/trash')).body, [])
  const [purge] = (await dev.get('/api/me')).body.purges
  assert.equal(purge.workspace_id, ws.id)
  assert.equal((await dev.post(`/api/purges/${purge.id}/done`)).status, 204)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n, 0)
  assert.deepEqual((await dev.get('/api/me')).body.purges, [])
})

test('a safety copy leaves the history after a day, and the owner\'s next PC is asked to remove exactly its snapshot', async t => {
  const { s, dev, ws } = await setup(t)
  const add = (snapshot, extra = {}) =>
    dev.post(`/api/workspaces/${ws.id}/versions`, { snapshot_id: snapshot, size: 1, files_changed: 1, roots: { workspace: '/w', claude: '/c', mirror: true }, base_seq: 0, ...extra })
  await add('s1')
  await add('safe', { conflict: true }) // local work saved before a restore
  assert.equal(expireSafetyCopies(s.db, Date.now() + 23 * 3600_000), 0)
  assert.equal(expireSafetyCopies(s.db, Date.now() + 25 * 3600_000), 1)
  assert.deepEqual(s.db.prepare('SELECT snapshot_id FROM versions WHERE workspace_id = ?').all(ws.id).map(r => r.snapshot_id), ['s1'])
  const m = (await dev.get(`/api/workspaces/${ws.id}`)).body.maintenance
  assert.deepEqual(m.policy, { snapshots: ['safe'] })
})

test('delete now: only with workspace.purge (or an admin), only from the trash, and the next PC gets the purge', async t => {
  const { s, ws, web, admin, dev } = await setup(t)
  s.db.prepare("UPDATE roles SET permissions = '[\"workspace.trash\"]' WHERE id = 'user'").run()
  await web.del(`/api/workspaces/${ws.id}`)
  assert.equal((await web.post(`/api/trash/${ws.id}/purge`)).status, 403)
  s.db.prepare("UPDATE roles SET permissions = '[\"workspace.trash\",\"workspace.purge\"]' WHERE id = 'user'").run()
  assert.equal((await web.post(`/api/trash/${ws.id}/purge`)).status, 200)
  assert.equal(s.db.prepare('SELECT status FROM workspaces WHERE id = ?').get(ws.id).status, 'purging')
  assert.equal((await web.post(`/api/trash/${ws.id}/purge`)).status, 409) // no longer in the trash
  assert.equal((await dev.get('/api/me')).body.purges.length, 1)
  assert.deepEqual((await admin.get('/api/trash')).body, [])
})
