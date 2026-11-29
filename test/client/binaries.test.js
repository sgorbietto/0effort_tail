import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'

import { PINNED, TAR, ensureBinary } from '../../client/binaries.js'
import { tmp } from '../helpers/tmp.js'

const exe = process.platform === 'win32' ? '.exe' : ''

async function serve(t, file) {
  const server = createServer((_, res) => res.end(readFileSync(file)))
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}/a.tar.gz`
}

function fakeArchive(t) {
  const src = tmp(t)
  mkdirSync(join(src, 'rest-server_9_x'))
  writeFileSync(join(src, 'rest-server_9_x', `rest-server${exe}`), 'binary')
  const archive = join(tmp(t), 'a.tar.gz')
  execFileSync(TAR, ['-czf', archive, '-C', src, 'rest-server_9_x'])
  return { archive, sha256: createHash('sha256').update(readFileSync(archive)).digest('hex') }
}

test('a download whose checksum does not match is refused and leaves nothing', async t => {
  const { archive } = fakeArchive(t)
  const dir = tmp(t)
  const asset = { url: await serve(t, archive), sha256: '0'.repeat(64), format: 'tar.gz', version: '9' }
  await assert.rejects(ensureBinary('rest-server', { dir, asset }), /checksum/)
  assert.deepEqual(readdirSync(dir), [])
})

test('a verified download is extracted once and reused', async t => {
  const { archive, sha256 } = fakeArchive(t)
  const dir = tmp(t)
  const asset = { url: await serve(t, archive), sha256, format: 'tar.gz', version: '9' }
  const path = await ensureBinary('rest-server', { dir, asset })
  assert.equal(readFileSync(path, 'utf8'), 'binary')
  assert.deepEqual(readdirSync(dir), [`rest-server-9${exe}`])
  const again = await ensureBinary('rest-server', { dir, asset: { ...asset, url: 'http://127.0.0.1:1/' } })
  assert.equal(again, path)
})

test('every platform asset is pinned with a sha256', () => {
  for (const { assets } of Object.values(PINNED))
    for (const a of Object.values(assets)) assert.match(a.sha256, /^[0-9a-f]{64}$/)
})
