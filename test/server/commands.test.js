import assert from 'node:assert/strict'
import { test } from 'node:test'

import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

async function setup(t) {
  const s = await startServer(t)
  const sam = s.userSession('sam')
  const pc = s.addDevice(sam.userId, 'PC-A')
  const dev = client(s.url, { authorization: `Bearer ${pc.token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'demo', mode: 'full' })).body
  s.db.prepare("INSERT INTO settings (key, value) VALUES ('actions', '\"remote\"')").run()
  return { s, sam, pc, dev, ws, web: client(s.url, { cookie: sam.cookie }) }
}

const box = { iv: 'aaaa', ct: 'bbbb' }

test('a command goes only to a PC listening on that workspace, once, and its result comes back', async t => {
  const { pc, dev, ws, web } = await setup(t)
  assert.equal((await web.post(`/api/workspaces/${ws.id}/commands`, { device_id: pc.id, box })).body.code, 'pc_not_listening')
  assert.deepEqual((await dev.get(`/api/devices/me/commands?workspace=${ws.id}&wait=0`)).body, [])
  assert.deepEqual((await web.get(`/api/me/workspaces/${ws.code}`)).body.reachable, [{ deviceId: pc.id, name: 'PC-A' }])
  const waiting = dev.get(`/api/devices/me/commands?workspace=${ws.id}`) // held open until a command comes
  await new Promise(r => setTimeout(r, 200))
  const { id } = (await web.post(`/api/workspaces/${ws.id}/commands`, { device_id: pc.id, box })).body
  const got = await waiting
  assert.deepEqual(got.body, [{ id, box }])
  assert.equal((await web.get(`/api/commands/${id}`)).body.state, 'running')
  assert.deepEqual((await dev.get(`/api/devices/me/commands?workspace=${ws.id}&wait=0`)).body, [], 'delivered once')
  assert.equal((await dev.post(`/api/commands/${id}/result`, { ok: true, message: 'tail: restore point v2 "x"' })).status, 204)
  assert.deepEqual((await web.get(`/api/commands/${id}`)).body, { id, state: 'done', result: 'tail: restore point v2 "x"' })
})

test('nobody else can send to my PCs, read my commands or listen on my workspace', async t => {
  const { s, pc, dev, ws } = await setup(t)
  await dev.get(`/api/devices/me/commands?workspace=${ws.id}&wait=0`)
  const other = s.userSession('other')
  const web = client(s.url, { cookie: other.cookie })
  assert.equal((await web.post(`/api/workspaces/${ws.id}/commands`, { device_id: pc.id, box })).status, 404)
  const theirs = client(s.url, { authorization: `Bearer ${s.addDevice(other.userId, 'PC-X').token}` })
  assert.equal((await theirs.get(`/api/devices/me/commands?workspace=${ws.id}&wait=0`)).status, 404)
})

test('in copy mode the server takes no command at all', async t => {
  const { s, pc, dev, ws, web } = await setup(t)
  await dev.get(`/api/devices/me/commands?workspace=${ws.id}&wait=0`)
  s.db.prepare("UPDATE settings SET value = '\"copy\"' WHERE key = 'actions'").run()
  assert.equal((await web.post(`/api/workspaces/${ws.id}/commands`, { device_id: pc.id, box })).body.code, 'remote_off')
})
