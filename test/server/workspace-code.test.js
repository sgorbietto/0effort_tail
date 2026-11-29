import assert from 'node:assert/strict'
import { test } from 'node:test'

import { openDb } from '../../server/src/db.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'

const CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/

test('a workspace has an 8-character ID that works in any case, only for its owner', async t => {
  const s = await startServer(t)
  const sam = client(s.url, { authorization: `Bearer ${s.addDevice(s.userSession('sam').userId, 'PC-A').token}` })
  const other = client(s.url, { authorization: `Bearer ${s.addDevice(s.userSession('other').userId, 'PC-B').token}` })
  const ws = (await sam.post('/api/workspaces', { name: 'demo', mode: 'full' })).body
  assert.match(ws.code, CODE)
  assert.equal((await sam.get(`/api/workspaces/${ws.code}`)).body.id, ws.id)
  assert.equal((await sam.get(`/api/workspaces/${ws.code.toLowerCase()}`)).body.code, ws.code)
  assert.equal((await other.get(`/api/workspaces/${ws.code}`)).status, 404)
  assert.equal((await sam.get('/api/workspaces')).body[0].code, ws.code)
  const browser = client(s.url, { cookie: s.userSession('sam').cookie })
  assert.equal((await browser.get('/api/me/overview')).body.workspaces[0].code, ws.code)
})

test('workspaces made before IDs existed get one when the database opens', t => {
  const path = `${tmp(t)}/tail.db`
  const db = openDb(path)
  db.prepare("INSERT INTO workspaces (id, user_id, name, mode, excludes, retention, created_at, code) VALUES ('w1', 'u', 'old', 'full', '[]', '{}', 1, NULL)").run()
  db.close()
  const again = openDb(path)
  assert.match(again.prepare("SELECT code FROM workspaces WHERE id = 'w1'").get().code, CODE)
  again.close()
})
