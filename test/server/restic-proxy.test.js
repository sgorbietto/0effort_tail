import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

import { ensureBinary } from '../../client/binaries.js'
import { client } from '../helpers/http.js'
import { BIN, startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'

const run = promisify(execFile)

function restic(url, token, path = '/restic/') {
  return async (...args) => {
    const bin = await ensureBinary('restic', { dir: BIN })
    const repo = url.replace('http://', `rest:http://tail:${token}@`) + path
    const env = { ...process.env, RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: 'pw', RESTIC_CACHE_DIR: join(dir, 'cache') }
    return run(bin, args, { env }).then(r => r.stdout, e => Promise.reject(new Error(e.stderr || e.message)))
  }
}
let dir

test('each user lands in their own append-only repository; pruning needs a grant', async t => {
  dir = tmp(t)
  const s = await startServer(t, { withRestic: true })
  const sam = s.userSession('sam')
  const a = s.addDevice(sam.userId, 'PC-A')
  const A = restic(s.url, a.token)
  writeFileSync(join(dir, 'note.md'), 'hello')

  await A('init')
  assert.equal((await client(s.url, { authorization: `Bearer ${a.token}` }).get('/api/me')).body.repo_ready, true)
  await A('backup', join(dir, 'note.md'), '--tag', 'ws:w1')
  writeFileSync(join(dir, 'note.md'), 'hello again')
  await A('backup', join(dir, 'note.md'), '--tag', 'ws:w1')
  assert.equal(JSON.parse(await A('snapshots', '--json')).length, 2)
  await assert.rejects(A('forget', '--keep-last', '1', '--tag', 'ws:w1', '--prune', '--group-by', ''), /append|forbidden|403|delete/i)

  const ws = (await client(s.url, { authorization: `Bearer ${a.token}` }).post('/api/workspaces', { name: 'w', mode: 'full' })).body
  await client(s.url, { cookie: sam.cookie }).post(`/api/workspaces/${ws.id}/maintenance`, { policy: { keep_last: 1 } })
  const { grant } = (await client(s.url, { authorization: `Bearer ${a.token}` }).get(`/api/workspaces/${ws.id}`)).body.maintenance
  await restic(s.url, a.token, `/restic-maint/${grant}/`)('forget', '--keep-last', '1', '--prune')
  assert.equal(JSON.parse(await A('snapshots', '--json')).length, 1)
  await assert.rejects(restic(s.url, a.token, '/restic-maint/not-a-grant/')('snapshots'), /401|403|forbidden|unauthor/i)

  const b = s.addDevice(s.userSession('alice').userId, 'PC-X')
  await assert.rejects(restic(s.url, b.token)('snapshots'), /does not exist|not found|404/i)
})

test('paths that try to leave the user repository are refused', async t => {
  const s = await startServer(t, { withRestic: true })
  const a = s.addDevice(s.userSession('sam').userId, 'PC-A')
  const auth = { authorization: `Bearer ${a.token}` }
  // Raw requests: fetch would resolve the dot segments before sending.
  const raw = path =>
    new Promise((resolve, reject) =>
      request(s.url, { path, headers: auth }, res => resolve(res.resume().statusCode)).on('error', reject).end())
  for (const path of ['/restic/../other/config', '/restic/%2e%2e/config', '/restic/a%2Fb', '/restic/a%5Cb', '/restic/a\\b'])
    assert.equal(await raw(path), 400, path)
  assert.equal((await fetch(`${s.url}/restic/config`)).status, 401)
})
