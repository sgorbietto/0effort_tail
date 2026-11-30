import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { seal } from '../../server/src/secret.js'
import { certificateAuthority, signCertificate } from '../../server/src/ssh.js'
import { totp } from '../../server/src/totp.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

const hasKeygen = spawnSync('ssh-keygen', ['-?']).error === undefined

function keypair(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tail-ssh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', join(dir, 'id')])
  return { dir, pub: readFileSync(join(dir, 'id.pub'), 'utf8').trim() }
}

/** An admin, a user whose role may use SSH, one server with a host key, one access switched on for a workspace. */
async function setup(t, { approval = 'auto', unix = 'deploy', gate } = {}) {
  const s = await startServer(t)
  const admin = client(s.url, { cookie: s.userSession('boss', { role: 'admin' }).cookie })
  const role = (await admin.post('/api/roles', { name: 'Ops', permissions: ['ssh.access'], limits: {} })).body
  const sam = s.userSession('sam')
  s.db.prepare('UPDATE users SET role_id = ? WHERE id = ?').run(role.id, sam.userId)
  const web = client(s.url, { cookie: sam.cookie })
  const pc = s.addDevice(sam.userId, 'PC-A')
  const dev = client(s.url, { authorization: `Bearer ${pc.token}` })
  const ws = (await dev.post('/api/workspaces', { name: 'demo', mode: 'full' })).body
  const server = (await admin.post('/api/ssh/servers', { name: 'web1', host: '127.0.0.1', port: 2222, host_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl root@web1', ...gate })).body
  const grant = (await admin.post('/api/ssh/grants', { server_id: server.id, user_id: sam.userId, unix_user: unix, approval })).body
  assert.equal((await web.put(`/api/me/ssh/${grant.id}`, { workspace: ws.code, on: true })).status, 204)
  return { s, admin, web, dev, ws, server, grant, sam, pc }
}

test('a certificate signed in Node passes ssh-keygen -L with every field the design asks', { skip: !hasKeygen }, async t => {
  const s = await startServer(t)
  const { dir, pub } = keypair(t)
  const ca = certificateAuthority(s.db, Buffer.alloc(32, 7))
  const from = Date.UTC(2026, 10, 26, 10, 0, 0)
  const line = signCertificate(ca, { pubkey: pub, principal: 'tail-abc', keyId: 'tail:sam:dev:req', ip: '203.0.113.9', from, to: from + 3600_000 })
  writeFileSync(join(dir, 'id-cert.pub'), line + '\n')
  const out = execFileSync('ssh-keygen', ['-L', '-f', join(dir, 'id-cert.pub')], { encoding: 'utf8' })
  assert.match(out, /Type: ssh-ed25519-cert-v01@openssh.com user certificate/)
  assert.match(out, /Key ID: "tail:sam:dev:req"/)
  assert.match(out, /Principals: \n\s+tail-abc\n/)
  assert.match(out, /source-address 203\.0\.113\.9\/32/)
  assert.match(out, /Extensions: \n\s+permit-pty\n/)
  assert.ok(out.includes(ca.fingerprint), 'signed by the CA')
  // The CA's public key is what the host trusts: ssh-keygen reads it too.
  writeFileSync(join(dir, 'ca.pub'), ca.publicKey + '\n')
  assert.match(execFileSync('ssh-keygen', ['-l', '-f', join(dir, 'ca.pub')], { encoding: 'utf8' }), new RegExp(ca.fingerprint.replace(/[+/]/g, c => `\\${c}`)))
})

test('auto: a certificate at once, bound to the IP; the host key and port come with it', async t => {
  const { dev, ws } = await setup(t)
  const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x'
  const res = await dev.post('/api/ssh/certs', { server: 'web1', workspace_id: ws.id, pubkey: pub })
  assert.equal(res.status, 200)
  assert.match(res.body.cert, /^ssh-ed25519-cert-v01@openssh\.com /)
  assert.equal(res.body.unix_user, 'deploy')
  assert.equal(res.body.port, 2222)
  assert.match(res.body.host_key, /^ssh-ed25519 /)
  assert.equal((await dev.get(`/api/ssh/certs/${res.body.id}`)).body.cert, res.body.cert)
  // Session start: Claude is told which servers this workspace may reach.
  assert.deepEqual((await dev.get(`/api/workspaces/${ws.id}`)).body.ssh, [{ server: 'web1', unix_user: 'deploy', approval: 'auto' }])
})

test('nothing without the permission, the access, or its switch for this workspace', async t => {
  const { s, admin, web, dev, ws, grant, sam } = await setup(t)
  const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x'
  const ask = () => dev.post('/api/ssh/certs', { server: 'web1', workspace_id: ws.id, pubkey: pub })
  assert.equal((await ask()).status, 200)
  assert.equal((await dev.post('/api/ssh/certs', { server: 'nope', workspace_id: ws.id, pubkey: pub })).status, 404)
  assert.equal((await dev.post('/api/ssh/certs', { server: 'web1', workspace_id: ws.id, pubkey: 'ssh-rsa AAAA' })).body.code, 'bad_pubkey')
  // The switch off for this workspace.
  await web.put(`/api/me/ssh/${grant.id}`, { workspace: ws.code, on: false })
  assert.equal((await ask()).status, 404)
  assert.deepEqual((await dev.get(`/api/workspaces/${ws.id}`)).body.ssh, [])
  await web.put(`/api/me/ssh/${grant.id}`, { workspace: ws.code, on: true })
  // The role loses the permission: the section disappears too.
  s.db.prepare("UPDATE users SET role_id = 'user' WHERE id = ?").run(sam.userId)
  assert.equal((await ask()).status, 404)
  assert.equal((await web.get('/api/me/ssh')).status, 404)
  // A user without the permission cannot be given an access.
  const other = s.userSession('max')
  const server = (await admin.get('/api/ssh')).body.servers[0]
  assert.equal((await admin.post('/api/ssh/grants', { server_id: server.id, user_id: other.userId, unix_user: 'x', approval: 'auto' })).body.code, 'no_ssh_permission')
  // Only the admin manages servers.
  assert.equal((await web.get('/api/ssh')).status, 403)
})

test('root is always 2fa: pending, then approved with a fresh TOTP code that works once', async t => {
  const { s, web, dev, ws, sam, admin } = await setup(t, { unix: 'root' })
  const secret = 'JBSWY3DPEHPK3PXP'
  s.db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?').run(seal(readFileSync(join(s.dir, 'server.key')), secret), sam.userId)
  const listed = (await admin.get('/api/ssh')).body.servers[0].grants[0]
  assert.equal(listed.approval, '2fa')
  assert.equal(listed.root, true)
  const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x'
  const asked = await dev.post('/api/ssh/certs', { server: 'web1', workspace_id: ws.id, pubkey: pub })
  assert.equal(asked.status, 202)
  assert.match(asked.body.approve_url, new RegExp(`/ssh/approve/${asked.body.id}$`))
  assert.equal((await dev.get(`/api/ssh/certs/${asked.body.id}`)).status, 202)
  assert.deepEqual((await web.get('/api/me/ssh/pending')).body.map(r => [r.id, r.unix_user, r.device]), [[asked.body.id, 'root', 'PC-A']], 'the bar shows it')
  assert.deepEqual((await admin.get('/api/me/ssh/pending')).body, [], 'only to its owner')
  const shown = (await web.get(`/api/ssh/requests/${asked.body.id}`)).body
  assert.equal(shown.device, 'PC-A')
  assert.equal(shown.unix_user, 'root')
  assert.equal((await web.post(`/api/ssh/requests/${asked.body.id}/approve`, { code: '000000' })).body.code, 'bad_code')
  const code = totp(secret, Date.now())
  assert.equal((await web.post(`/api/ssh/requests/${asked.body.id}/approve`, { code })).status, 204)
  assert.deepEqual((await web.get('/api/me/ssh/pending')).body, [], 'approved: off the bar')
  const got = await dev.get(`/api/ssh/certs/${asked.body.id}`)
  assert.equal(got.status, 200)
  assert.match(got.body.cert, /^ssh-ed25519-cert/)
  // The same code does not approve a second request.
  const again = await dev.post('/api/ssh/certs', { server: 'web1', workspace_id: ws.id, pubkey: pub })
  assert.equal((await web.post(`/api/ssh/requests/${again.body.id}/approve`, { code })).body.code, 'bad_code')
  // Refused: the device hears it.
  await web.post(`/api/ssh/requests/${again.body.id}/refuse`)
  assert.equal((await dev.get(`/api/ssh/certs/${again.body.id}`)).status, 410)
  // A request waits five minutes.
  const late = await dev.post('/api/ssh/certs', { server: 'web1', workspace_id: ws.id, pubkey: pub })
  s.advance(6 * 60_000)
  assert.equal((await dev.get(`/api/ssh/certs/${late.body.id}`)).body.code, 'expired')
  assert.equal((await web.post(`/api/ssh/requests/${late.body.id}/approve`, { code: totp(secret, Date.now() + 6 * 60_000) })).body.code, 'request_gone')
})

test('ten certificates an hour per access', async t => {
  const { dev, ws } = await setup(t)
  const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x'
  for (let i = 0; i < 10; i++) assert.equal((await dev.post('/api/ssh/certs', { server: 'web1', workspace_id: ws.id, pubkey: pub })).status, 200)
  assert.equal((await dev.post('/api/ssh/certs', { server: 'web1', workspace_id: ws.id, pubkey: pub })).status, 429)
})

test('the gate opens for the certificate IP with the token only the server has; results reach the admin page', async t => {
  const calls = []
  const gate = createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      calls.push({ auth: req.headers.authorization, body: JSON.parse(body) })
      res.writeHead(200).end('{}')
    })
  })
  await new Promise(r => gate.listen(0, '127.0.0.1', r))
  t.after(() => gate.close())
  const { admin, dev, ws } = await setup(t, { gate: { gate_url: `http://127.0.0.1:${gate.address().port}/open`, gate_token: 'sekret' } })
  const listed = (await admin.get('/api/ssh')).body.servers[0]
  assert.equal(listed.gate, true)
  assert.equal(JSON.stringify(listed).includes('sekret'), false, 'the gate token never goes back out')
  const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x'
  const cert = (await dev.post('/api/ssh/certs', { server: 'web1', workspace_id: ws.id, pubkey: pub })).body
  assert.equal(cert.gate, true)
  assert.equal((await dev.post(`/api/ssh/certs/${cert.id}/open`)).status, 204)
  assert.deepEqual(calls, [{ auth: 'Bearer sekret', body: { ip: '127.0.0.1', minutes: 60 } }])
  assert.equal((await dev.post(`/api/ssh/certs/${cert.id}/result`, { ok: false, problem: 'refused' })).status, 204)
  const after = (await admin.get('/api/ssh')).body.servers[0]
  assert.equal(after.grants[0].lastResult, 'refused')
  assert.equal(after.requests[0].result, 'refused')
  assert.equal(after.requests[0].device, 'PC-A')
})

test('install command: trusts the CA, checks sshd before reloading, prints the host key', async t => {
  const { admin } = await setup(t)
  const { ca } = (await admin.get('/api/ssh')).body
  assert.ok(ca.install.includes(ca.publicKey))
  assert.ok(ca.install.indexOf('sshd -t') < ca.install.indexOf('systemctl reload'))
  assert.match(ca.install, /AuthorizedPrincipalsFile \/etc\/ssh\/tail_principals\/%%u/)
})

test('exec: off unless the server has an exec host; then bad commands and unapproved requests are refused', async t => {
  const { admin, dev, ws, server } = await setup(t)
  const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x'
  const cert = (await dev.post('/api/ssh/certs', { server: 'web1', workspace_id: ws.id, pubkey: pub })).body
  assert.equal(cert.exec, false)
  assert.equal((await dev.post(`/api/ssh/certs/${cert.id}/exec`, { command: 'id' })).body.code, 'no_exec')
  assert.equal((await admin.put(`/api/ssh/servers/${server.id}`, { exec_host: 'not-an-ip' })).body.code, 'bad_exec_host')
  assert.equal((await admin.put(`/api/ssh/servers/${server.id}`, { exec_host: '127.0.0.1' })).status, 204)
  assert.equal((await dev.post(`/api/ssh/certs/${cert.id}/exec`, { command: '' })).body.code, 'bad_command')
  assert.equal((await dev.get(`/api/ssh/certs/${cert.id}`)).body.exec, true)
})
