// A remote session end to end, without Docker: the runner's checks on the sealed job, then the agent (the
// container's process) taking the workspace, running one stand-in Claude session (the Agent SDK's shape) for all the
// messages, with a question and a permission request answered from the dashboard, saving versions and ending.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { newDeviceKeys, openCommand, sealCommand, sealFor, toB64 } from '../../shared/crypto.js'
import { eventsOf, usageOf } from '../../runner/agent.js'
import { claudeProjectDir } from '../../client/paths.js'
import { openJob } from '../../runner/main.js'
import { browserFor } from '../helpers/browser.js'
import { pairedDevice, workspaceFiles } from '../helpers/device.js'
import { client } from '../helpers/http.js'
import { run, waitFor } from '../helpers/run.js'
import { BIN, startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'

const AGENT = fileURLToPath(new URL('../../runner/agent.js', import.meta.url))
const FAKE = fileURLToPath(new URL('../helpers/fake-engine.js', import.meta.url))
const bytes = value => new TextEncoder().encode(JSON.stringify(value))
const nonce = () => toB64(globalThis.crypto.getRandomValues(new Uint8Array(16)))

test('the SDK’s messages become the terminal’s events', () => {
  assert.deepEqual(eventsOf({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'ls' } }] } }), [
    { t: 'text', text: 'hi' },
    { t: 'tool', id: 'u1', name: 'Bash', detail: 'ls' },
  ])
  assert.deepEqual(eventsOf({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: 'a', status: 'in_progress', activeForm: 'doing a' }] } }] } }), [
    { t: 'todos', items: [{ text: 'a', status: 'in_progress', active: 'doing a' }] },
  ])
  assert.deepEqual(eventsOf({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: [{ type: 'text', text: 'out' }], is_error: true }] } }), [
    { t: 'tool_result', id: 'u1', ok: false, text: 'out' },
  ])
  assert.equal(eventsOf({ type: 'result', is_error: true, result: 'Invalid API key' })[0].text, 'Invalid API key')
  assert.deepEqual(eventsOf(null), [])
})

test('subscription usage reads as percent, from a fraction or a percentage', () => {
  assert.deepEqual(usageOf({ status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.425, resetsAt: 9 }, seven_day: { used_percentage: 12 } } }), {
    status: 'allowed',
    windows: { five_hour: { pct: 42.5, resets: 9 }, seven_day: { pct: 12, resets: null } },
  })
  assert.deepEqual(usageOf({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.8, resetsAt: 5 }).windows, { seven_day: { pct: 80, resets: 5 } })
})

test('the runner refuses a sealed job made for another workspace, too old, or replayed', async () => {
  const keys = await newDeviceKeys()
  const job = async secret => ({ workspace: { id: 'W1' }, sealed: await sealFor(keys.publicKey, bytes(secret)) })
  const seen = new Set()
  const good = { key: 'k', claude: { token: 't' }, workspace: 'W1', exp: Date.now() + 60_000, nonce: 'n1' }
  assert.equal((await openJob(keys.privateKey, await job(good), seen)).key, 'k')
  await assert.rejects(openJob(keys.privateKey, await job(good), seen), /used twice/)
  await assert.rejects(openJob(keys.privateKey, await job({ ...good, nonce: 'n2', workspace: 'W2' }), seen), /another workspace/)
  await assert.rejects(openJob(keys.privateKey, await job({ ...good, nonce: 'n3', exp: Date.now() - 1 }), seen), /too long ago/)
  await assert.rejects(openJob((await newDeviceKeys()).privateKey, await job({ ...good, nonce: 'n4' }), seen))
})

test('a remote session: one Claude session, questions and permissions answered from the dashboard, a version per turn', async t => {
  const s = await startServer(t, { withRestic: true })
  const browser = await browserFor(s)
  s.db.prepare("UPDATE users SET role_id = 'admin' WHERE id = ?").run(browser.userId)
  const web = browser.web
  const A = await pairedDevice(t, s, browser, 'PC-A')
  const files = workspaceFiles(t)
  // A chat the PC has (and may still have open): the remote session must fork it, never write into it.
  const pcChats = claudeProjectDir(files.root)
  mkdirSync(pcChats, { recursive: true })
  writeFileSync(join(pcChats, '11111111-1111-1111-1111-111111111111.jsonl'), '{"type":"user"}')
  const pcEnv = { TAIL_CONFIG_DIR: A.configDir, TAIL_BIN_DIR: BIN }
  assert.match((await run('cli.js', { cwd: files.root, env: pcEnv, args: ['add', '--mode', 'full'] })).out, /added/)
  const ws = (await A.api.workspaces())[0]
  await A.api.unlock(ws.id)

  // The admin turns it on and adds a runner; the runner registers with its key and is approved.
  await web.put('/api/settings', { remote: { enabled: true } })
  const { code } = (await web.post('/api/runners', { name: 'VPS', vcpu: 2, ram_mb: 2048, max_sessions: 2 })).body
  const keys = await newDeviceKeys()
  const reg = (await client(s.url).post('/api/runner/register', { code, public_key: keys.publicKey })).body
  await web.post(`/api/runners/${reg.runner_id}/approve`)
  const runner = client(s.url, { authorization: `Bearer ${reg.token}` })
  await runner.get('/api/runner/jobs?wait=0')

  // The browser seals the key and the Claude token for the runner's key.
  const runnerKey = (await web.get('/api/me/remote')).body.runners[0].publicKey
  const secret = { key: toB64(browser.key), claude: { kind: 'oauth', token: 'sk-ant-oat-test' }, workspace: ws.id, exp: Date.now() + 600_000, nonce: nonce() }
  const { id } = (await web.post(`/api/workspaces/${ws.id}/remote`, { runner_id: reg.runner_id, vcpu: 1, ram_mb: 1024, sealed: await sealFor(runnerKey, bytes(secret)) })).body
  const [job] = (await runner.get('/api/runner/jobs?wait=0')).body.jobs
  const opened = await openJob(keys.privateKey, job, new Set())

  // The container: here a plain process with its own home, config dir and a stand-in for the Agent SDK.
  const home = tmp(t, 'tail-container-')
  const log = join(tmp(t, 'tail-fake-'), 'options.jsonl')
  writeFileSync(log, '')
  const config = tmp(t, 'tail-run-')
  const secrets = tmp(t, 'tail-secrets-') // the tmpfs in the container
  const agent = spawn(process.execPath, [AGENT], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TAIL_CONFIG_DIR: config, TAIL_SECRET_DIR: secrets, TAIL_BIN_DIR: BIN, TAIL_ENGINE: FAKE, FAKE_ENGINE_LOG: log, TAIL_REMOTE_SESSION: '1' },
  })
  let agentOut = ''
  agent.stdout.on('data', d => (agentOut += d))
  agent.stderr.on('data', d => (agentOut += d))
  const exited = new Promise(r => agent.on('close', r))
  agent.stdin.end(JSON.stringify({ server: s.url, session_id: id, device: job.device, workspace: job.workspace, key: opened.key, claude: opened.claude, idle_minutes: 30 }))
  t.after(() => agent.kill())

  assert.ok(await waitFor(async () => (await web.get(`/api/remote/${id}`)).body.status === 'running'), agentOut)
  assert.equal((await A.api.workspace(ws.id)).lock.device_name, 'VPS · remote')
  // Only the key and the token in the small in-memory dir; the restore staging and the restic cache elsewhere.
  assert.deepEqual(readdirSync(secrets).sort(), ['device.json', 'key'])
  assert.ok(!existsSync(join(config, 'key')) && !existsSync(join(config, 'device.json')))
  assert.ok(existsSync(join(config, 'cache')), 'the restic cache is on the config dir')

  const seen = []
  let after = 0
  const events = async until => {
    for (let i = 0; i < 100 && !seen.some(until); i++) {
      const got = (await web.get(`/api/remote/${id}/events?after=${after}&wait=0`)).body
      for (const m of got.messages) {
        after = m.seq
        seen.push(await openCommand(browser.key, m.box))
      }
      if (!seen.some(until)) await new Promise(r => setTimeout(r, 200))
    }
    assert.ok(seen.some(until), `${until} never came: ${JSON.stringify(seen.map(e => e.t))} ${agentOut}`)
    return seen
  }
  const send = async body => web.post(`/api/remote/${id}/input`, { box: await sealCommand(browser.key, { ...body, session: id, nonce: nonce(), exp: Date.now() + 60_000 }) })
  const say = text => send({ type: 'prompt', text })

  await say('write hello')
  await events(e => e.t === 'saved')
  assert.deepEqual(seen.filter(e => ['user', 'text', 'tool', 'tool_result', 'saved'].includes(e.t)).map(e => e.t), ['user', 'text', 'tool', 'tool_result', 'saved'])
  assert.equal(seen.find(e => e.t === 'text').text, 'token ok: write hello')
  assert.equal(seen.find(e => e.t === 'init').model, 'fake-model')
  assert.equal(seen.find(e => e.t === 'usage').windows.five_hour.pct, 42)
  const v1 = seen.find(e => e.t === 'saved').seq
  assert.equal((await A.api.workspace(ws.id)).latest.device_name, 'VPS · remote')

  // A message the server made up (not sealed with the key) is ignored; a real one goes to the same Claude session.
  await web.post(`/api/remote/${id}/input`, { box: { iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAAAA' } })
  await say('second')
  await events(e => e.t === 'saved' && e.seq > v1)
  const calls = readFileSync(log, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l))
  assert.equal(calls.length, 1, 'one Claude session for the whole remote session')
  // A new chat unless asked: continuing the latest one sends its whole history with every message (a lot of usage).
  assert.ok(!calls[0].resume, 'no earlier chat unless the owner asks')
  assert.ok(!calls[0].forkSession)
  assert.deepEqual(calls[0].settingSources, ['user', 'project', 'local'], "the workspace's own settings and permissions apply")

  // Claude asks a question: it shows in the dashboard and the answer goes back to Claude.
  await say('ask me')
  await events(e => e.t === 'question')
  const q = seen.find(e => e.t === 'question')
  assert.equal(q.questions[0].question, 'Which one?')
  await send({ type: 'answer', id: q.id, answers: { 'Which one?': 'B' } })
  await events(e => e.t === 'text' && e.text === 'answer: B')
  // A permission request, declined from the dashboard: Claude is told.
  await say('permission please')
  await events(e => e.t === 'permission')
  const p = seen.find(e => e.t === 'permission')
  assert.deepEqual([p.tool, p.detail], ['Bash', 'rm -rf build'])
  await send({ type: 'answer', id: p.id, allow: false })
  await events(e => e.t === 'text' && e.text === 'bash: deny')
  await events(e => e.t === 'saved' && e.seq >= v1 + 3)

  await web.post(`/api/remote/${id}/stop`)
  assert.equal(await exited, 0, agentOut)
  await events(e => e.t === 'status' && e.state === 'ended')
  await runner.post(`/api/runner/sessions/${id}`, { ok: true })
  assert.equal((await A.api.workspace(ws.id)).lock, null, 'the lock is given back')

  // The PC takes it and finds Claude's work.
  assert.match((await run('cli.js', { cwd: files.root, env: pcEnv, args: ['take'] })).out, /you have the lock/)
  assert.equal(readFileSync(join(files.root, 'from-claude.txt'), 'utf8'), 'permission please')
})
