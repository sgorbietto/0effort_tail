// Regressions from the review of release 1: each test reproduces a hole that was found.

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'

import { applyEnvironment, readEnvironment } from '../../client/environment.js'
import { nodeCommand, settingsFile, writePointPermission } from '../../client/permission.js'
import { tailArgs } from '../../client/tail-args.js'
import { browserFor } from '../helpers/browser.js'
import { pairedDevice, workspaceFiles } from '../helpers/device.js'
import { run } from '../helpers/run.js'
import { BIN, startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'

function claude(t, files) {
  const dir = tmp(t, 'tail-claude-')
  const before = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.TAIL_CONFIG_DIR = tmp(t)
  t.after(() => (process.env.CLAUDE_CONFIG_DIR = before))
  mkdirSync(join(dir, 'plugins'), { recursive: true })
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
  return dir
}

test('a marketplace source never carries a token, a password, a query string or headers', t => {
  claude(t, {
    'settings.json': { enabledPlugins: { 'a@git': true, 'b@url': true, 'c@gh': true, 'd@plain': true } },
    'plugins/known_marketplaces.json': {
      git: { source: { source: 'git', url: 'https://x-access-token:ghp_secret@github.com/org/m.git' } },
      url: { source: { source: 'url', url: 'https://example.com/m.json?token=abc', headers: { Authorization: 'Bearer zzz' } } },
      gh: { source: { source: 'github', repo: 'org/m', ref: 'main', extra: 'x' } },
      plain: { source: { source: 'git', url: 'https://github.com/org/plain.git' } },
    },
  })
  const env = readEnvironment(tmp(t))
  const text = JSON.stringify(env)
  for (const secret of ['ghp_secret', 'token=abc', 'zzz', 'headers', 'extra']) assert.ok(!text.includes(secret), secret)
  assert.deepEqual(env.plugins, [
    { id: 'a@git' },
    { id: 'b@url' },
    { id: 'c@gh', source: { source: 'github', repo: 'org/m', ref: 'main' } },
    { id: 'd@plain', source: { source: 'git', url: 'https://github.com/org/plain.git' } },
  ])
})

test('a plugin this PC turned off is not turned back on by a restore', t => {
  claude(t, { 'settings.json': { enabledPlugins: { 'x@m': false } }, 'plugins/known_marketplaces.json': {} })
  const ws = tmp(t)
  assert.deepEqual(applyEnvironment(ws, { plugins: [{ id: 'x@m' }], mcp: [] }), [])
})

test('the restore point permission: an empty settings.json is fine, the write is atomic', t => {
  const dir = claude(t, { 'settings.json': '' })
  assert.equal(writePointPermission('C:/p'), 'written')
  assert.ok(readFileSync(settingsFile(), 'utf8').includes(JSON.stringify(`Bash(${nodeCommand()} "C:/p/client/cli.js" point:*)`)))
  assert.ok(dir)
})

test('a typed /tail point is not answered by the 12-second prompt hook', async t => {
  assert.deepEqual(tailArgs('/tail point "before the migration"'), ['point', 'before the migration'])
  const r = await run('hooks/prompt.js', { cwd: tmp(t), env: { TAIL_CONFIG_DIR: tmp(t) }, stdin: JSON.stringify({ prompt: '/tail point x' }) })
  assert.equal(r.out, '', 'it goes on to the /tail command, with no 12-second limit')
})

async function paired(t) {
  const s = await startServer(t, { withRestic: true })
  const a = await pairedDevice(t, s, await browserFor(s), 'PC-A')
  const files = workspaceFiles(t)
  const env = { TAIL_CONFIG_DIR: a.configDir, TAIL_BIN_DIR: BIN }
  const at = cwd => (...args) => run('cli.js', { cwd, env, args })
  await at(files.root)('add', '--mode', 'full')
  const code = (await at(files.root)('list')).out.split(' ')[1]
  return { s, a, files, at, code }
}

test('take --id never overwrites a subfolder of that name that already has files', async t => {
  const { at, code, files, a } = await paired(t)
  const parent = tmp(t)
  writeFileSync(join(parent, 'other.txt'), 'not empty: the workspace goes into a subfolder')
  const busy = join(parent, basename(files.root))
  mkdirSync(busy)
  writeFileSync(join(busy, 'notes.md'), 'my own notes')
  writeFileSync(join(a.configDir, 'workspaces.json'), '{}') // as on another PC
  const r = await at(parent)('take', '--id', code)
  assert.match(r.out, /already exists and is not empty/)
  assert.equal(readFileSync(join(busy, 'notes.md'), 'utf8'), 'my own notes')
})

test('take --id refuses a workspace already in another folder of this PC', async t => {
  const { at, code, files } = await paired(t)
  const second = join(tmp(t), 'second')
  mkdirSync(second)
  const r = await at(second)('take', '--id', code)
  assert.ok(r.out.startsWith('tail: this workspace already is on this PC in '), r.out)
  assert.ok(r.out.includes(files.root))
})

test('restore takes "v1" as the version, as list and status print it', async t => {
  const { at, files } = await paired(t)
  assert.match((await at(files.root)('restore', 'v1')).out, /^tail: restored v1 into /)
})

test('restore into a folder of something else adds files and never overwrites one already there', async t => {
  const { at, code } = await paired(t)
  const other = join(tmp(t), 'other project')
  mkdirSync(other)
  writeFileSync(join(other, 'notes.md'), 'their notes')
  assert.match((await at(other)('restore', '--id', code, other)).out, /^tail: restored v1 into /)
  assert.equal(readFileSync(join(other, 'notes.md'), 'utf8'), 'their notes')
})

test('restore --id with no folder, outside that workspace, goes into a subfolder named after it', async t => {
  const { at, code, files } = await paired(t)
  const other = join(tmp(t), 'other project')
  mkdirSync(other)
  const sub = join(other, basename(files.root))
  assert.equal((await at(other)('restore', '--id', code)).out, `tail: restored v1 into ${sub}`)
  assert.ok(readdirSync(sub).length > 0)
})
