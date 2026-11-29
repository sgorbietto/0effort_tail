import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'

import { ApiError, Unreachable, createApi } from '../../client/api.js'
import { readDevice, readKey } from '../../client/config.js'
import { dropStalePairing, pair, repoUrl } from '../../client/pair.js'
import { browserFor } from '../helpers/browser.js'
import { freePort, startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'
import { run, waitFor } from '../helpers/run.js'
import { takeNotices } from '../../client/notices.js'

const fast = { sleep: () => new Promise(r => setTimeout(r, 20)) }

test('pairing with a code from the browser stores the server, the token and the key', async t => {
  process.env.TAIL_CONFIG_DIR = tmp(t)
  const s = await startServer(t)
  const browser = await browserFor(s)
  const code = await browser.newCode()
  await Promise.all([pair({ server: `${s.url}/`, code, name: 'PC-A', ...fast }), browser.approve(code)])

  const device = readDevice()
  assert.equal(device.server, s.url)
  assert.equal(device.name, 'PC-A')
  assert.equal(device.user_id, browser.userId)
  assert.deepEqual(readKey(), browser.key)
  assert.equal((await createApi(device).me()).device.name, 'PC-A')
  assert.equal(repoUrl(device), `rest:${s.url.replace('http://', `http://tail:${device.token}@`)}/restic/`)
})

test('PC-first pairing reports its code and waits for the browser', async t => {
  process.env.TAIL_CONFIG_DIR = tmp(t)
  const s = await startServer(t)
  const browser = await browserFor(s)
  let shown
  await pair({ server: s.url, name: 'PC-B', onCode: (code, url) => (shown = { code, url }) && browser.approve(code), ...fast })
  assert.equal(shown.url, `${s.url}/pair?code=${shown.code}`)
  assert.deepEqual(readKey(), browser.key)
})

test('an unreachable server writes nothing', async t => {
  process.env.TAIL_CONFIG_DIR = tmp(t)
  await assert.rejects(pair({ server: `http://127.0.0.1:${await freePort()}`, code: 'ABCDEF' }), Unreachable)
  assert.equal(readDevice(), null)
  assert.equal(readKey(), null)
})

test('a plain http server that is not this machine is refused', async () => {
  await assert.rejects(pair({ server: 'http://tail.example.com' }), /https/)
})

test("a revoked device forgets its token at the first 401 and keeps the user key", async t => {
  process.env.TAIL_CONFIG_DIR = tmp(t)
  const s = await startServer(t)
  const browser = await browserFor(s)
  const code = await browser.newCode()
  await Promise.all([pair({ server: s.url, code, ...fast }), browser.approve(code)])
  s.db.prepare('UPDATE devices SET revoked_at = 1').run()
  await assert.rejects(createApi(readDevice()).me(), e => e instanceof ApiError && e.status === 401)
  assert.notEqual(readKey(), null) // the user key stays: a revoked token alone never destroys a copy of it
  assert.equal(readDevice(), null)
})

test('an error page from a proxy in front of a down server counts as unreachable', async t => {
  for (const [status, body] of [[502, '<html>Bad gateway</html>'], [530, '<html>tunnel down</html>'], [200, '<html>login</html>']]) {
    const server = createServer((_, res) => res.writeHead(status, { 'content-type': 'text/html' }).end(body))
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    t.after(() => server.close())
    const api = createApi({ server: `http://127.0.0.1:${server.address().port}`, token: 'x' })
    await assert.rejects(api.me(), Unreachable, String(status))
  }
})

const cliPair = (configDir, args, env = {}) => run('cli.js', { cwd: configDir, args: ['--detach', 'pair', ...args], env: { TAIL_CONFIG_DIR: configDir, ...env } })

test('a pairing from Claude returns at once and finishes in the background with a notice', async t => {
  const configDir = tmp(t)
  process.env.TAIL_CONFIG_DIR = configDir
  const s = await startServer(t)
  const browser = await browserFor(s)
  const r = await cliPair(configDir, [s.url])
  assert.equal(r.code, 0)
  const code = r.out.match(/\/pair\?code=(\w+) to approve this PC \(code \1, fingerprint [A-Z2-9]{4}-[A-Z2-9]{4}\)$/)[1]
  await browser.approve(code)
  assert.ok(await waitFor(() => readDevice()), 'paired in the background')
  assert.deepEqual(readKey(), browser.key)
  assert.match((await waitFor(() => takeNotices().join(''))) ?? '', /^tail: paired with http:\/\/127\.0\.0\.1:\d+ as /)
})

test('a second pairing replaces the first, whose waiter writes nothing', async t => {
  const configDir = tmp(t)
  process.env.TAIL_CONFIG_DIR = configDir
  const s = await startServer(t)
  const browser = await browserFor(s)
  const first = (await cliPair(configDir, [s.url])).out.match(/code (\w+), fingerprint/)[1]
  const second = (await cliPair(configDir, [s.url])).out.match(/code (\w+), fingerprint/)[1]
  await browser.approve(first)
  await new Promise(r => setTimeout(r, 3000))
  assert.equal(readDevice(), null, 'the replaced waiter stopped')
  await browser.approve(second)
  assert.ok(await waitFor(() => readDevice()))
})

test('an expired pairing leaves a notice to start again', async t => {
  const configDir = tmp(t)
  process.env.TAIL_CONFIG_DIR = configDir
  const s = await startServer(t)
  await cliPair(configDir, [s.url], { TAIL_PAIR_TTL_MS: '500' })
  assert.deepEqual(await waitFor(() => takeNotices()[0]), 'tail: pairing expired, run /tail pair again')
  assert.equal(readDevice(), null)
})

test('a network blip while waiting does not end the pairing', async t => {
  process.env.TAIL_CONFIG_DIR = tmp(t)
  const s = await startServer(t)
  const browser = await browserFor(s)
  const code = await browser.newCode()
  let polls = 0
  const flaky = (url, init) => (String(url).includes('/api/pair/') && ++polls === 1 ? Promise.reject(new TypeError('fetch failed')) : fetch(url, init))
  await Promise.all([pair({ server: s.url, code, name: 'PC-A', fetch: flaky, ...fast }), browser.approve(code)])
  assert.equal(readDevice().name, 'PC-A')
})

test('a pending pairing long expired is removed with its private key', async t => {
  const configDir = tmp(t)
  process.env.TAIL_CONFIG_DIR = configDir
  const { writeFileSync, utimesSync, existsSync } = await import('node:fs')
  const { join } = await import('node:path')
  const file = join(configDir, 'pairing.json')
  writeFileSync(file, '{}')
  dropStalePairing()
  assert.ok(existsSync(file), 'a fresh one stays')
  utimesSync(file, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000))
  dropStalePairing()
  assert.ok(!existsSync(file))
})
