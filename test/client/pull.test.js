import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'

import { applyTree } from '../../client/apply.js'
import { readDevice, readKey, readWorkspaces, writeWorkspaces } from '../../client/config.js'
import { takeNotices } from '../../client/notices.js'
import { pull, restoreVersion } from '../../client/pull.js'
import { drainQueue, enqueue } from '../../client/push.js'
import { createRestic, resticBin } from '../../client/restic.js'
import { chatOpened, stopStaleChat } from '../../client/stale-chat.js'
import { browserFor } from '../helpers/browser.js'
import { pairedDevice, workspaceFiles } from '../helpers/device.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'

async function setup(t, mode = 'full') {
  const s = await startServer(t, { withRestic: true })
  const browser = await browserFor(s)
  const A = await pairedDevice(t, s, browser, 'PC-A')
  const ws = await A.api.createWorkspace({ name: 'vps', mode })
  const a = workspaceFiles(t, { 'src/app.js': 'v1' })
  const push = async () => {
    A.use()
    enqueue({ localDir: a.root, workspaceId: ws.id, claudeDir: a.claudeDir, release: true }) // A's session ends
    await drainQueue()
  }
  await push()
  const B = await pairedDevice(t, s, browser, 'PC-B')
  const b = workspaceFiles(t, { '.env': 'SECRET=B', 'node_modules/b.js': 'local' })
  rmSync(join(b.root, 'notes.md'))
  const pullB = async () => {
    B.use()
    const deps = { api: B.api, restic: createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() }), device: B.device }
    return pull({ localDir: b.root, ws: await B.api.workspace(ws.id), claudeDir: b.claudeDir, deps })
  }
  return { s, A, B, ws, a, b, push, pullB }
}

test('a newer version restores under other paths and never touches excluded local files', async t => {
  const { a, b, pullB } = await setup(t)
  const cwd = process.cwd()
  process.chdir(b.root) // on Windows the workspace is Claude's cwd and cannot be renamed
  try {
    assert.equal(await pullB(), 'restored')
  } finally {
    process.chdir(cwd)
  }
  assert.equal(readFileSync(join(b.root, 'notes.md'), 'utf8'), 'hello')
  assert.equal(readFileSync(join(b.root, 'src', 'app.js'), 'utf8'), 'v1')
  assert.equal(readFileSync(join(b.root, '.env'), 'utf8'), 'SECRET=B')
  assert.equal(readFileSync(join(b.root, 'node_modules', 'b.js'), 'utf8'), 'local')
  assert.equal(readFileSync(join(b.claudeDir, 'memory', 'MEMORY.md'), 'utf8'), '- note')
  assert.equal(await pullB(), 'up-to-date')
  assert.ok(existsSync(a.root))
})

test('a repo inside the workspace keeps branches and tags named like excluded folders (build/x, dist/v1)', async t => {
  const { a, b, push, pullB } = await setup(t)
  const repo = join(a.root, 'apps', 'proj')
  mkdirSync(repo, { recursive: true })
  const g = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()
  g(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'a')
  g(repo, 'add', 'a.txt')
  g(repo, 'commit', '-qm', 'x')
  const head = g(repo, 'rev-parse', 'HEAD')
  for (const ref of ['refs/heads/build/foundation', 'refs/heads/a/b', 'refs/heads/research/r', 'refs/remotes/origin/build/x', 'refs/tags/dist/v1'])
    g(repo, 'update-ref', ref, head)
  g(repo, 'checkout', '-q', 'build/foundation')
  mkdirSync(join(a.root, 'build'))
  writeFileSync(join(a.root, 'build', 'out.js'), 'artifact')
  await push()
  const cwd = process.cwd()
  process.chdir(b.root)
  try {
    assert.equal(await pullB(), 'restored')
  } finally {
    process.chdir(cwd)
  }
  const there = join(b.root, 'apps', 'proj')
  for (const ref of ['build/foundation', 'a/b', 'research/r', 'origin/build/x', 'dist/v1', 'main']) assert.equal(g(there, 'rev-parse', ref), head, ref)
  assert.equal(g(there, 'symbolic-ref', 'HEAD'), 'refs/heads/build/foundation')
  assert.ok(!existsSync(join(b.root, 'build')), 'a real build/ folder stays excluded')
})

test('a file deleted on one device disappears on the other', async t => {
  const { a, b, push, pullB } = await setup(t)
  writeFileSync(join(a.root, 'extra.md'), 'x')
  await push()
  await pullB()
  assert.ok(existsSync(join(b.root, 'extra.md')))
  rmSync(join(a.root, 'extra.md'))
  await push()
  assert.equal(await pullB(), 'restored')
  assert.ok(!existsSync(join(b.root, 'extra.md')))
})

test('a newer version is taken at once; local changes here are kept as a safety copy first', async t => {
  const { a, b, B, ws, push, pullB } = await setup(t)
  await pullB()
  writeFileSync(join(b.root, 'notes.md'), 'my local work')
  writeFileSync(join(a.root, 'notes.md'), 'their work')
  await push()
  takeNotices()
  assert.equal(await pullB(), 'restored')
  assert.equal(readFileSync(join(b.root, 'notes.md'), 'utf8'), 'their work')
  const [notice] = takeNotices()
  const [, copy] = notice.match(/^tail: took v\d+ from PC-A · local changes saved as safety copy v(\d+) \(kept 24 hours\)$/)
  assert.ok((await B.api.version(ws.id, copy)).conflict, 'the local work is on the server as a safety copy')
})

test('nothing is restored while another device holds the lock', async t => {
  const { s, ws, A, b, pullB } = await setup(t)
  await client(s.url, { authorization: `Bearer ${A.device.token}` }).post(`/api/workspaces/${ws.id}/lock`, {})
  assert.equal(await pullB(), 'locked')
  assert.ok(!existsSync(join(b.root, 'notes.md')))
})

test('in claude-untracked mode, files git tracks here are kept although the version lacks them', async t => {
  const { b, pullB } = await setup(t, 'claude-untracked')
  mkdirSync(join(b.root, 'src'), { recursive: true })
  writeFileSync(join(b.root, 'src', 'tracked.js'), 'mine')
  const git = (...args) => execFileSync('git', ['-C', b.root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
  git('init', '-q')
  git('add', 'src/tracked.js')
  git('commit', '-qm', 'x')
  assert.equal(await pullB(), 'restored')
  assert.equal(readFileSync(join(b.root, 'src', 'tracked.js'), 'utf8'), 'mine')
})

test('an apply interrupted midway completes when run again', async t => {
  const src = tmp(t)
  const dest = tmp(t)
  for (const name of ['a', 'b', 'c', 'd']) writeFileSync(join(src, name), name)
  writeFileSync(join(dest, 'old'), 'gone')
  let copies = 0
  const failing = (from, to) => {
    if (++copies === 3) throw new Error('disk full')
    copyFileSync(from, to)
  }
  await assert.rejects(applyTree(src, dest, { protect: [], deletions: true, copy: failing }), /disk full/)
  await applyTree(src, dest, { protect: [], deletions: true })
  assert.deepEqual(readdirSync(dest).sort(), ['a', 'b', 'c', 'd'])
})

test('a rename that only changes letter case keeps the file', async t => {
  const src = tmp(t)
  const dest = tmp(t)
  writeFileSync(join(src, 'Readme.md'), 'new')
  writeFileSync(join(dest, 'README.md'), 'old')
  await applyTree(src, dest, { protect: [], deletions: true })
  const left = readdirSync(dest)
  assert.equal(left.length, 1)
  assert.equal(readFileSync(join(dest, left[0]), 'utf8'), 'new')
})

test("this device's own Claude sessions are never deleted by a restore", async t => {
  const { b, pullB } = await setup(t)
  mkdirSync(b.claudeDir, { recursive: true })
  writeFileSync(join(b.claudeDir, 'b-session.jsonl'), '{}')
  await pullB()
  assert.ok(existsSync(join(b.claudeDir, 'b-session.jsonl')))
})

async function gitSetup(t) {
  const ctx = await setup(t, 'claude-untracked')
  const git = (root, ...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
  return { ...ctx, git }
}

test('a version from a git folder never deletes in a folder without git', async t => {
  const { a, b, git, push, pullB } = await gitSetup(t)
  git(a.root, 'init', '-q')
  writeFileSync(join(a.root, 'feature.js'), 'f')
  await push()
  writeFileSync(join(b.root, 'extra.txt'), 'mine')
  assert.equal(await pullB(), 'restored')
  assert.equal(readFileSync(join(b.root, 'extra.txt'), 'utf8'), 'mine')
  assert.ok(existsSync(join(b.root, 'feature.js')))
})

test('uncommitted edits to a file git tracks here are not overwritten', async t => {
  const { a, b, git, push, pullB } = await gitSetup(t)
  git(a.root, 'init', '-q')
  writeFileSync(join(a.root, 'feature.js'), 'f')
  await push()
  writeFileSync(join(b.root, 'notes.md'), 'committed')
  git(b.root, 'init', '-q')
  git(b.root, 'add', 'notes.md')
  git(b.root, 'commit', '-qm', 'x')
  writeFileSync(join(b.root, 'notes.md'), 'my uncommitted edit')
  await pullB()
  assert.equal(readFileSync(join(b.root, 'notes.md'), 'utf8'), 'my uncommitted edit')
})

test('a restore interrupted midway is finished by the next pull, and leaves nothing behind', async t => {
  const { b, B, ws, pullB } = await setup(t)
  B.use()
  const restic = createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() })
  const state = await B.api.workspace(ws.id)
  let copies = 0
  const failing = (from, to) => {
    if (++copies === 2) throw new Error('killed')
    copyFileSync(from, to)
  }
  await assert.rejects(restoreVersion({ localDir: b.root, ws: state, claudeDir: b.claudeDir, deps: { restic, copy: failing } }))
  assert.equal(await pullB(), 'restored')
  assert.equal(readFileSync(join(b.root, 'notes.md'), 'utf8'), 'hello')
  assert.equal(readFileSync(join(b.root, 'src', 'app.js'), 'utf8'), 'v1')
  const leftovers = readdirSync(b.root, { recursive: true }).filter(f => f.includes('.tail-'))
  assert.deepEqual(leftovers, [])
})

test('transcripts that came with a restore are not counted as this device’s usage', async t => {
  const { s, B, ws, a, b, push, pullB } = await setup(t)
  appendFileSync(
    join(a.claudeDir, 'session.jsonl'),
    JSON.stringify({ type: 'user', timestamp: '2026-11-08T10:00:00Z', uuid: 'u1', message: { content: 'go' } }) +
      '\n' +
      JSON.stringify({ type: 'assistant', timestamp: '2026-11-08T10:00:03Z', message: { id: 'm1', model: 'x', usage: { input_tokens: 7 } } }) +
      '\n',
  )
  await push()
  assert.equal(await pullB(), 'restored')
  writeFileSync(join(b.root, 'b-work.md'), 'B was here')
  B.use()
  enqueue({ localDir: b.root, workspaceId: ws.id, claudeDir: b.claudeDir })
  await drainQueue()
  const last = s.db.prepare('SELECT seq, device_id, usage FROM versions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1').get(ws.id)
  assert.equal(last.device_id, B.device.device_id)
  assert.equal(last.usage, null)
})

test('a git workspace restored into an empty folder: the code is cloned at the version, then the rest is applied', async t => {
  process.env.TAIL_TEST_FILE_REMOTES = '1' // local bare repositories stand in for GitHub
  t.after(() => delete process.env.TAIL_TEST_FILE_REMOTES)
  const { a, ws, push, B } = await gitSetup(t)
  const bare = join(tmp(t, 'tail-origin-'), 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', bare])
  const g = (...args) => execFileSync('git', ['-C', a.root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
  g('init', '-q', '-b', 'main')
  writeFileSync(join(a.root, '.gitignore'), '.env\nnode_modules/\n')
  g('add', 'notes.md', 'src/app.js', '.gitignore')
  g('commit', '-qm', 'code')
  g('remote', 'add', 'origin', pathToFileURL(bare).href.replace('file:///', 'file:///'))
  g('push', '-q', 'origin', 'main')
  writeFileSync(join(a.root, 'scratch.md'), 'outside git')
  await push()
  const target = join(tmp(t, 'tail-new-'), 'Client Website')
  B.use()
  const deps = { api: B.api, restic: createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() }), device: B.device }
  const state = await B.api.workspace(ws.id)
  assert.equal(state.latest.roots.git.remote.startsWith('file:'), true)
  assert.equal(await restoreVersion({ localDir: target, ws: state, claudeDir: join(target, '..', 'claude'), deps }), '')
  assert.equal(readFileSync(join(target, 'src', 'app.js'), 'utf8'), 'v1', 'tracked file from the clone')
  assert.equal(readFileSync(join(target, 'scratch.md'), 'utf8'), 'outside git', 'untracked file from the version')
  assert.equal(execFileSync('git', ['-C', target, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), state.latest.roots.git.commit)
})

test('a clone that git cannot do says so and restores nothing', async t => {
  process.env.TAIL_TEST_FILE_REMOTES = '1'
  t.after(() => delete process.env.TAIL_TEST_FILE_REMOTES)
  const { a, ws, push, B } = await gitSetup(t)
  const g = (...args) => execFileSync('git', ['-C', a.root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
  g('init', '-q')
  g('remote', 'add', 'origin', pathToFileURL(join(tmp(t), 'missing.git')).href)
  writeFileSync(join(a.root, 'scratch.md'), 'x')
  await push()
  B.use()
  const deps = { api: B.api, restic: createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() }), device: B.device }
  const target = join(tmp(t, 'tail-new-'), 'ws')
  await assert.rejects(restoreVersion({ localDir: target, ws: await B.api.workspace(ws.id), claudeDir: join(target, '..', 'claude'), deps }), /git could not clone .* gh auth login/)
  assert.ok(!existsSync(join(target, 'scratch.md')))
})

test('a version with nothing under the workspace folder restores the Claude part instead of failing', async t => {
  const { a, ws, push, B } = await gitSetup(t)
  const g = (...args) => execFileSync('git', ['-C', a.root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
  g('init', '-q')
  g('add', '-A')
  g('commit', '-qm', 'all tracked')
  await push()
  B.use()
  const deps = { api: B.api, restic: createRestic({ bin: await resticBin(), device: readDevice(), key: readKey() }), device: B.device }
  const target = join(tmp(t, 'tail-new-'), 'ws')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'mine.md'), 'x') // not empty: no clone
  const claudeDir = join(target, '..', 'claude')
  await restoreVersion({ localDir: target, ws: await B.api.workspace(ws.id), claudeDir, deps, deletions: false })
  assert.equal(readFileSync(join(claudeDir, 'memory', 'MEMORY.md'), 'utf8'), '- note')
})

test('a start that waits for another restore of the same version finds it done: no second safety copy', async t => {
  const { a, b, B, ws, push, pullB } = await setup(t)
  await pullB()
  writeFileSync(join(b.root, 'notes.md'), 'my local work')
  writeFileSync(join(a.root, 'notes.md'), 'their work')
  await push()
  const latest = (await B.api.workspace(ws.id)).latest
  B.use()
  // Another process (Claude opening while the editor syncs) holds the lock and brings this very version.
  const lock = join(B.configDir, `restoring-${ws.id}.pid`)
  writeFileSync(lock, String(process.ppid))
  setTimeout(() => {
    const map = readWorkspaces()
    map[b.root] = { ...map[b.root], lastSeq: latest.seq }
    writeWorkspaces(map)
    rmSync(lock)
  }, 1500)
  takeNotices()
  assert.equal(await pullB(), 'up-to-date')
  assert.deepEqual(takeNotices(), [])
  await assert.rejects(B.api.version(ws.id, latest.seq + 1), 'no safety copy was pushed')
})

test('a chat a restore made longer stops the window that has it open until it is opened again; a new chat does not', async t => {
  const { a, b, push, pullB } = await setup(t)
  writeFileSync(join(a.claudeDir, 'fresh.jsonl'), '{}\n')
  await push()
  await pullB()
  assert.equal(stopStaleChat('fresh'), null, 'a chat this PC did not have yet')
  assert.equal(stopStaleChat('session'), null, 'a chat that did not change')
  appendFileSync(join(a.claudeDir, 'session.jsonl'), '{"more":1}\n')
  await push()
  await pullB()
  assert.equal(stopStaleChat('session'), 'PC-A')
  assert.equal(stopStaleChat('session'), 'PC-A', 'still behind: stopped again')
  chatOpened('session')
  assert.equal(stopStaleChat('session'), null, 'opened again: it goes through')
  appendFileSync(join(a.claudeDir, 'session.jsonl'), '{"more":2}\n')
  await push()
  await pullB()
  assert.deepEqual([1, 2, 3, 4].map(() => stopStaleChat('session')), ['PC-A', 'PC-A', 'PC-A', null], 'never a trap')
})
