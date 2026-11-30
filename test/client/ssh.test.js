import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { dropSshKeys, problemOf, sshDir, sshRun } from '../../client/ssh.js'
import { seal } from '../../server/src/secret.js'
import { totp } from '../../server/src/totp.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'

const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl tail'
const makeKey = file => {
  writeFileSync(file, 'PRIVATE')
  writeFileSync(`${file}.pub`, PUB + '\n')
}

async function setup(t, unix = 'deploy') {
  process.env.TAIL_CONFIG_DIR = tmp(t)
  const s = await startServer(t)
  const admin = client(s.url, { cookie: s.userSession('boss', { role: 'admin' }).cookie })
  const role = (await admin.post('/api/roles', { name: 'Ops', permissions: ['ssh.access'], limits: {} })).body
  const sam = s.userSession('sam')
  s.db.prepare('UPDATE users SET role_id = ? WHERE id = ?').run(role.id, sam.userId)
  const web = client(s.url, { cookie: sam.cookie })
  const pc = s.addDevice(sam.userId, 'PC-A')
  const ws = (await client(s.url, { authorization: `Bearer ${pc.token}` }).post('/api/workspaces', { name: 'demo', mode: 'full' })).body
  const server = (await admin.post('/api/ssh/servers', { name: 'web1', host: '127.0.0.1', port: 2222, host_key: PUB })).body
  const grant = (await admin.post('/api/ssh/grants', { server_id: server.id, user_id: sam.userId, unix_user: unix, approval: 'auto' })).body
  await web.put(`/api/me/ssh/${grant.id}`, { workspace: ws.code, on: true })
  const device = { server: s.url, token: pc.token }
  const requests = () => s.db.prepare('SELECT COUNT(*) AS n FROM ssh_requests').get().n
  return { s, web, ws, sam, device, requests, admin }
}

test('ssh with a new certificate, then the same one again; known_hosts holds the confirmed host key', async t => {
  const { device, ws, requests, admin } = await setup(t)
  const calls = []
  const run = args => (calls.push(args), { code: 3, stderr: '' })
  const first = await sshRun({ device, workspaceId: ws.id, server: 'web1', command: 'uname -a', run, makeKey })
  assert.deepEqual(first, { code: 3 }, "the remote command's exit code, no line of ours")
  assert.ok(calls[0].includes('deploy@127.0.0.1'))
  assert.equal(calls[0][calls[0].indexOf('-p') + 1], '2222')
  assert.equal(calls[0].at(-1), 'uname -a')
  assert.equal(readFileSync(join(sshDir('web1'), 'known_hosts'), 'utf8'), `[127.0.0.1]:2222 ${PUB.replace(/ tail$/, '')}\n`, 'the confirmed key, without its comment')
  assert.match(readFileSync(join(sshDir('web1'), 'key-cert.pub'), 'utf8'), /^ssh-ed25519-cert-v01@openssh\.com /)
  await sshRun({ device, workspaceId: ws.id, server: 'web1', command: 'true', run, makeKey })
  assert.equal(requests(), 1, 'the certificate is used again within its hour')
  assert.equal((await admin.get('/api/ssh')).body.servers[0].grants[0].lastResult, 'ok')
  dropSshKeys()
  assert.ok(existsSync(join(sshDir('web1'), 'key-cert.pub')), 'a session ending keeps a certificate still in its hour')
  dropSshKeys(Date.now() + 2 * 3600_000)
  assert.equal(existsSync(sshDir('web1')), false, 'once its hour is over, it goes')
})

test('a certificate kept from before the exec host existed: the server is asked, says no, the old way runs and is remembered', async t => {
  const { device, ws } = await setup(t)
  const calls = []
  const run = args => (calls.push(args), { code: 0, stderr: '' })
  await sshRun({ device, workspaceId: ws.id, server: 'web1', command: 'true', run, makeKey })
  const state = join(sshDir('web1'), 'cert.json')
  const { exec, ...old } = JSON.parse(readFileSync(state, 'utf8'))
  assert.equal(exec, false, 'a new certificate says it')
  writeFileSync(state, JSON.stringify(old)) // as written by a client before exec hosts
  assert.deepEqual(await sshRun({ device, workspaceId: ws.id, server: 'web1', command: 'id', run, makeKey }), { code: 0 })
  assert.equal(calls.length, 2, 'ssh ran from here, the old way')
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).exec, false, 'and the answer is kept')
})

test('refused: one new certificate, then the reason', async t => {
  const { device, ws, requests } = await setup(t)
  const run = () => ({ code: 255, stderr: 'deploy@127.0.0.1: Permission denied (publickey).\n' })
  const out = await sshRun({ device, workspaceId: ws.id, server: 'web1', command: 'true', run, makeKey })
  assert.equal(out.code, 255)
  assert.match(out.line, /refused the certificate/)
  assert.equal(requests(), 2)
})

test('2fa: the approve link, then the certificate once the person approved', async t => {
  const { s, device, ws, web, sam } = await setup(t, 'root')
  const secret = 'JBSWY3DPEHPK3PXP'
  s.db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?').run(seal(readFileSync(join(s.dir, 'server.key')), secret), sam.userId)
  const run = () => ({ code: 0, stderr: '' })
  const asked = await sshRun({ device, workspaceId: ws.id, server: 'web1', command: 'id', run, makeKey })
  assert.match(asked.line, /^tail: approve SSH as root on web1 for 1 hour → http.*\/ssh\/approve\/\S+ — once approved/)
  const id = /approve\/(\S+)/.exec(asked.line)[1]
  assert.equal((await web.post(`/api/ssh/requests/${id}/approve`, { code: totp(secret, Date.now()) })).status, 204)
  assert.deepEqual(await sshRun({ device, workspaceId: ws.id, server: 'web1', command: 'id', run, makeKey, sleep: async () => {} }), { code: 0 })
})

test('an access not switched on for this workspace says where to switch it on', async t => {
  const { device, ws, web } = await setup(t)
  const grant = (await web.get('/api/me/ssh')).body.grants[0]
  await web.put(`/api/me/ssh/${grant.id}`, { workspace: ws.code, on: false })
  await assert.rejects(sshRun({ device, workspaceId: ws.id, server: 'web1', command: 'id', run: () => ({ code: 0, stderr: '' }), makeKey }), /switch it on in the workspace page/)
})

test('what ssh said, as the log keeps it', () => {
  assert.equal(problemOf(0, ''), null)
  assert.equal(problemOf(1, 'Permission denied'), null, 'the remote command failed, not ssh')
  assert.equal(problemOf(255, 'Host key verification failed.'), 'host_key')
  assert.equal(problemOf(255, 'x: Permission denied (publickey).'), 'refused')
  assert.equal(problemOf(255, 'connect to host x port 22: Connection timed out'), 'unreachable')
})
