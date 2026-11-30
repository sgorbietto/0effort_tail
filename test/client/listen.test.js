import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { randomKey, sealCommand } from '../../shared/crypto.js'
import { check } from '../../client/listen.js'
import { sessionOpened, sessionClosed, turnEnded, turnStarted } from '../../client/session.js'
import { browserFor } from '../helpers/browser.js'
import { pairedDevice, workspaceFiles } from '../helpers/device.js'
import { run, waitFor } from '../helpers/run.js'
import { BIN, startServer } from '../helpers/server.js'

const key = randomKey()
const base = { action: 'point', label: 'x', device: 'd1', workspace: 'w1', nonce: 'n1', exp: Date.now() + 60_000 }
const where = { device: 'd1', workspace: 'w1', used: {} }

test('a PC runs only commands sealed with its workspace key, for itself, in time, once', async () => {
  assert.deepEqual((await check(key, await sealCommand(key, base), where)).args, ['point', 'x'])
  assert.deepEqual((await check(key, await sealCommand(key, { ...base, action: 'restore', seq: 4 }), where)).args, ['restore', '4'])
  assert.equal((await check(randomKey(), await sealCommand(key, base), where)).refused, 'not sealed with this workspace key')
  const tampered = await sealCommand(key, base)
  tampered.ct = tampered.ct.slice(0, -3) + 'AAA'
  assert.equal((await check(key, tampered, where)).refused, 'not sealed with this workspace key')
  assert.equal((await check(key, await sealCommand(key, { ...base, device: 'd2' }), where)).refused, 'meant for another PC or workspace')
  assert.equal((await check(key, await sealCommand(key, { ...base, workspace: 'w2' }), where)).refused, 'meant for another PC or workspace')
  assert.equal((await check(key, await sealCommand(key, { ...base, exp: Date.now() - 1 }), where)).refused, 'expired')
  assert.equal((await check(key, await sealCommand(key, base), { ...where, used: { n1: Date.now() + 1 } })).refused, 'already used')
  assert.equal((await check(key, await sealCommand(key, { ...base, action: 'rm -rf' }), where)).refused, 'unknown action')
  assert.equal((await check(key, await sealCommand(key, { ...base, action: 'restore', seq: '1; echo' }), where)).refused, 'unknown action')
})

test('end to end: the dashboard seals a restore, the listening PC runs it after the turn, the result comes back', async t => {
  const s = await startServer(t, { withRestic: true })
  const browser = await browserFor(s)
  const a = await pairedDevice(t, s, browser, 'PC-A')
  const files = workspaceFiles(t)
  const env = { TAIL_CONFIG_DIR: a.configDir, TAIL_BIN_DIR: BIN }
  await run('cli.js', { cwd: files.root, env, args: ['add', '--mode', 'full'] })
  const [ws] = await a.api.workspaces()
  s.db.prepare("INSERT INTO settings (key, value) VALUES ('actions', '\"remote\"')").run()
  a.use()
  sessionOpened('s1', { localDir: files.root, workspaceId: ws.id })
  turnStarted('s1')
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../client/listen.js', import.meta.url)), 's1'], { env: { ...process.env, ...env }, stdio: 'ignore' })
  t.after(() => child.kill())
  assert.ok(await waitFor(async () => (await browser.web.get(`/api/me/workspaces/${ws.code}`)).body.reachable.length === 1))
  const box = await sealCommand(browser.key, { action: 'restore', seq: 1, workspace: ws.id, device: a.device.device_id, nonce: 'abc', exp: Date.now() + 120_000 })
  const { id } = (await browser.web.post(`/api/workspaces/${ws.id}/commands`, { device_id: a.device.device_id, box })).body
  await new Promise(r => setTimeout(r, 1500))
  assert.equal((await browser.web.get(`/api/commands/${id}`)).body.state, 'running', 'waits while the turn runs')
  turnEnded('s1')
  const done = await waitFor(async () => {
    const c = (await browser.web.get(`/api/commands/${id}`)).body
    return c.state === 'done' && c
  }, 60_000)
  assert.ok(done.result.startsWith('tail: restored v1 into '), done.result)
  sessionClosed('s1')
})

test('Claude killed (an editor closing, no SessionEnd): its listener saves and releases the lock within seconds', async t => {
  const s = await startServer(t, { withRestic: true })
  const browser = await browserFor(s)
  const a = await pairedDevice(t, s, browser, 'PC-A')
  const files = workspaceFiles(t)
  const env = { TAIL_CONFIG_DIR: a.configDir, TAIL_BIN_DIR: BIN }
  await run('cli.js', { cwd: files.root, env, args: ['add', '--mode', 'full'] })
  const [ws] = await a.api.workspaces()
  a.use()
  await a.api.lock(ws.id)
  const { lockTaken } = await import('../../client/push.js')
  lockTaken(ws.id, 's2')
  sessionOpened('s2', { localDir: files.root, workspaceId: ws.id })
  // a stand-in for Claude: any process; the listener is told its pid, as the session start does
  const claude = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  t.after(() => claude.kill())
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../client/listen.js', import.meta.url)), 's2', '0', String(claude.pid)], { env: { ...process.env, ...env }, stdio: 'ignore' })
  t.after(() => child.kill())
  await new Promise(r => setTimeout(r, 1500))
  assert.ok((await a.api.workspace(ws.id)).lock, 'held while Claude runs')
  claude.kill('SIGKILL') // no hook runs
  assert.ok(await waitFor(async () => (await a.api.workspace(ws.id)).lock === null, 30_000), 'released without a SessionEnd')
  const { sessionInfo } = await import('../../client/session.js')
  assert.equal(sessionInfo('s2'), null, 'and the session is closed')
})

test('a command that changes files waits for a turn in any Claude session open on that folder', async t => {
  const { tmp } = await import('../helpers/tmp.js')
  process.env.TAIL_CONFIG_DIR = tmp(t)
  const { folderBusy } = await import('../../client/session.js')
  sessionOpened('a', { localDir: 'C:/w' })
  sessionOpened('b', { localDir: 'C:/w' })
  sessionOpened('c', { localDir: 'C:/other' })
  assert.equal(folderBusy('C:/w'), false)
  turnStarted('b')
  assert.equal(folderBusy('C:/w'), true, 'session b works in the same folder')
  turnStarted('c')
  turnEnded('b')
  assert.equal(folderBusy('C:/w'), false, 'a turn elsewhere does not count')
})
