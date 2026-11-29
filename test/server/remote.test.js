import assert from 'node:assert/strict'
import { test } from 'node:test'

import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

const sealed = { epk: 'eeee', iv: 'aaaa', ct: 'bbbb' }
const box = { iv: 'cccc', ct: 'dddd' }

/** An instance with remote sessions on, one approved runner (4 vCPU, 4 GB, 3 sessions) and a user allowed to use it. */
async function setup(t, limits = {}) {
  const s = await startServer(t)
  const admin = client(s.url, { cookie: s.userSession('boss', { role: 'admin' }).cookie })
  assert.equal((await admin.put('/api/settings', { remote: { enabled: true } })).status, 200)
  const { code } = (await admin.post('/api/runners', { name: 'VPS', vcpu: 4, ram_mb: 4096, max_sessions: 3 })).body
  const reg = await client(s.url).post('/api/runner/register', { code, public_key: 'PUBKEY', host: { cpus: 4, ram_mb: 8000, docker: '29.9.3' } })
  assert.equal(reg.status, 201)
  const runner = client(s.url, { authorization: `Bearer ${reg.body.token}` })
  const role = (await admin.post('/api/roles', { name: 'Remote', permissions: ['remote.sessions'], limits })).body
  const sam = s.userSession('sam')
  s.db.prepare('UPDATE users SET role_id = ? WHERE id = ?').run(role.id, sam.userId)
  const pc = s.addDevice(sam.userId, 'PC-A')
  const dev = client(s.url, { authorization: `Bearer ${pc.token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'demo', mode: 'full' })).body
  return { s, admin, runner, runnerId: reg.body.runner_id, code, sam, pc, dev, ws, web: client(s.url, { cookie: sam.cookie }) }
}

const approve = async ({ admin, runner, runnerId }) => {
  assert.equal((await admin.post(`/api/runners/${runnerId}/approve`)).status, 204)
  await runner.get('/api/runner/jobs?wait=0') // seen: online
}
const start = (web, ws, runnerId, extra = {}) => web.post(`/api/workspaces/${ws.id}/remote`, { runner_id: runnerId, vcpu: 1, ram_mb: 1024, sealed, ...extra })

test('a runner works only once approved, and its code is good for one registration', async t => {
  const env = await setup(t)
  const { s, admin, runner, runnerId, code, web, ws } = env
  assert.equal((await client(s.url).post('/api/runner/register', { code, public_key: 'OTHER' })).body.code, 'invalid_code')
  assert.deepEqual((await runner.get('/api/runner/jobs?wait=0')).body, { status: 'registered', jobs: [], kill: [] })
  const listed = (await admin.get('/api/runners')).body[0]
  assert.equal(listed.status, 'registered')
  assert.equal(listed.publicKey, 'PUBKEY')
  assert.equal((await start(web, ws, runnerId)).body.code, 'runner_offline')
  await approve(env)
  assert.equal((await start(web, ws, runnerId)).status, 201)
  assert.equal((await client(s.url, { authorization: 'Bearer nope' }).get('/api/runner/jobs?wait=0')).status, 401)
})

test('a session from start to end: sealed blob to the runner, a device for it, the chat both ways, then the token dies', async t => {
  const env = await setup(t)
  const { s, runner, runnerId, web, ws, pc } = env
  await approve(env)
  const polling = runner.get('/api/runner/jobs') // held until a session comes
  await new Promise(r => setTimeout(r, 150))
  const { id } = (await start(web, ws, runnerId)).body
  const { jobs } = (await polling).body
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].session_id, id)
  assert.deepEqual(jobs[0].sealed, sealed)
  assert.equal(jobs[0].workspace.code, ws.code)
  assert.equal(s.db.prepare('SELECT sealed FROM remote_sessions WHERE id = ?').get(id).sealed, null, 'the blob is not kept once delivered')
  assert.deepEqual((await runner.get('/api/runner/jobs?wait=0')).body.jobs, [], 'delivered once')

  const box2 = client(s.url, { authorization: `Bearer ${jobs[0].device.token}` })
  assert.equal((await box2.get(`/api/workspaces/${ws.id}`)).status, 200, 'the container is a device of the owner')
  const overview = (await web.get('/api/me/overview')).body
  assert.deepEqual(overview.devices.map(d => d.name), ['PC-A'], 'not listed among the PCs')
  assert.equal((await client(s.url, { authorization: `Bearer ${pc.token}` }).get(`/api/remote-relay/${id}/inbox?wait=0`)).status, 404)

  assert.equal((await box2.post(`/api/remote-relay/${id}/ready`)).status, 204)
  assert.equal((await web.get(`/api/remote/${id}`)).body.status, 'running')
  const inbox = box2.get(`/api/remote-relay/${id}/inbox?after=0`)
  await new Promise(r => setTimeout(r, 150))
  assert.equal((await web.post(`/api/remote/${id}/input`, { box })).body.seq, 1)
  assert.deepEqual((await inbox).body, { messages: [{ seq: 1, box }], stop: false })

  const events = web.get(`/api/remote/${id}/events?after=0`)
  await new Promise(r => setTimeout(r, 150))
  await box2.post(`/api/remote-relay/${id}/outbox`, { boxes: [box, box] })
  const got = (await events).body
  assert.deepEqual(got.messages.map(m => m.seq), [1, 2])
  assert.equal(got.status, 'running')

  await web.post(`/api/remote/${id}/stop`)
  assert.equal((await box2.get(`/api/remote-relay/${id}/inbox?after=1&wait=0`)).body.stop, true)
  assert.equal((await runner.post(`/api/runner/sessions/${id}`, { ok: true })).status, 204)
  assert.equal((await web.get(`/api/remote/${id}`)).body.status, 'ended')
  assert.equal((await box2.get(`/api/workspaces/${ws.id}`)).status, 401, 'its token died with it')
  assert.equal((await web.post(`/api/remote/${id}/input`, { box })).body.code, 'session_over')
})

test('limits: the role, the runner, one session per workspace, and a workspace in use on a PC', async t => {
  const env = await setup(t, { remote_max_sessions: 2, remote_max_vcpu: 3, remote_max_ram_mb: 3072 })
  const { s, runnerId, web, ws, dev, sam } = env
  await approve(env)
  assert.equal((await start(web, ws, runnerId, { vcpu: 4 })).body.code, 'limit_vcpu')
  assert.equal((await start(web, ws, runnerId, { ram_mb: 4096 })).body.code, 'limit_ram')
  await dev.post(`/api/workspaces/${ws.id}/lock`, {})
  const locked = (await start(web, ws, runnerId)).body
  assert.equal(locked.code, 'locked')
  assert.equal(locked.device, 'PC-A')
  assert.equal((await start(web, ws, runnerId, { force: true })).status, 201)
  assert.equal((await start(web, ws, runnerId, { force: true })).body.code, 'remote_busy')
  const ws2 = (await dev.post('/api/workspaces', { name: 'two', mode: 'full' })).body
  const ws3 = (await dev.post('/api/workspaces', { name: 'three', mode: 'full' })).body
  assert.equal((await start(web, ws2, runnerId)).status, 201)
  assert.equal((await start(web, ws3, runnerId)).body.code, 'limit_sessions')
  // The admin has no limit, but the runner has: 3 sessions, 4 vCPU.
  const boss = client(s.url, { cookie: s.userSession('boss').cookie })
  const own = (await client(s.url, { authorization: `Bearer ${s.addDevice(s.db.prepare("SELECT id FROM users WHERE name = 'boss'").get().id, 'PC-B').token}` }).post('/api/workspaces', { name: 'mine', mode: 'full' })).body
  assert.equal((await start(boss, own, runnerId, { vcpu: 3 })).body.code, 'runner_full')
  assert.equal((await start(boss, own, runnerId, { vcpu: 2 })).status, 201)
  const me = (await web.get('/api/me/remote')).body
  assert.equal(me.used.sessions, 2)
  assert.deepEqual(me.runners[0].free, { sessions: 0, vcpu: 0, ram_mb: 1024 })
  void sam
})

test('without the permission, with the feature off, or on someone else’s workspace: no session', async t => {
  const env = await setup(t)
  const { s, admin, runnerId, ws } = env
  await approve(env)
  const plain = s.userSession('plain')
  const web = client(s.url, { cookie: plain.cookie })
  const theirs = (await client(s.url, { authorization: `Bearer ${s.addDevice(plain.userId, 'PC-P').token}` }).post('/api/workspaces', { name: 'p', mode: 'full' })).body
  assert.equal((await start(web, theirs, runnerId)).status, 403)
  assert.equal((await web.get('/api/me/remote')).body.allowed, false)
  const boss = client(s.url, { cookie: s.userSession('boss').cookie })
  assert.equal((await start(boss, ws, runnerId)).status, 404, 'not even the admin: the key is the owner’s')
  await admin.put('/api/settings', { remote: { enabled: false } })
  assert.equal((await start(env.web, ws, runnerId)).body.code, 'remote_sessions_off')
})

test('a session whose container is gone ends, and its lock goes with it', async t => {
  const env = await setup(t)
  const { s, runner, runnerId, web, ws } = env
  await approve(env)
  const { id } = (await start(web, ws, runnerId)).body
  const { jobs } = (await runner.get('/api/runner/jobs?wait=0')).body
  const box2 = client(s.url, { authorization: `Bearer ${jobs[0].device.token}` })
  await box2.post(`/api/workspaces/${ws.id}/lock`, { force: true })
  await runner.get(`/api/runner/jobs?wait=0&running=${id}`)
  assert.equal((await web.get(`/api/remote/${id}`)).body.status, 'starting')
  s.advance(2 * 60_000)
  await runner.get('/api/runner/jobs?wait=0')
  const after = (await web.get(`/api/remote/${id}`)).body
  assert.equal(after.status, 'failed')
  assert.equal(after.message, 'container_gone')
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM locks').get().n, 0)
})

test('the Claude token is stored only as the sealed box the browser made', async t => {
  const env = await setup(t)
  assert.equal((await env.web.put('/api/profile/remote-secrets', { box })).status, 204)
  assert.deepEqual((await env.web.get('/api/me/remote')).body.secrets, box)
  assert.equal((await env.web.put('/api/profile/remote-secrets', { box: { token: 'clear' } })).status, 422)
  await env.web.del('/api/profile/remote-secrets')
  assert.equal((await env.web.get('/api/me/remote')).body.secrets, null)
})

test('the setup of a runner on this machine: the server’s own checkout, for the admin only', async t => {
  const env = await setup(t)
  const got = (await env.admin.get('/api/runners/setup')).body
  assert.ok(got.local.repo.length > 0 && !got.local.repo.endsWith('/'), 'the repo folder, no trailing slash')
  assert.equal((await env.web.get('/api/runners/setup')).status, 403)
})
