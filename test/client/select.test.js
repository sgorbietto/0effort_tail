import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { claudeProjectDir, claudeSlug, resticPath } from '../../client/paths.js'
import { allPatterns, isExcluded, selectFiles } from '../../client/select.js'
import { DEFAULT_EXCLUDED } from '../../shared/protocol.js'
import { tmp } from '../helpers/tmp.js'

function fixture(t, { git = true } = {}) {
  const root = join(tmp(t), 'ws dir è')
  for (const [file, text] of [
    ['.env', 'SECRET=1'], ['id_ed25519', 'key'], ['node_modules/x/index.js', 'x'], ['notes.md', 'n'],
    ['src/a.js', 'a'], ['CLAUDE.md', 'c'], ['.claude/settings.json', '{}'],
  ]) {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  if (git) {
    const g = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
    g('init', '-q')
    g('add', 'src/a.js', 'CLAUDE.md')
    g('commit', '-qm', 'x')
  }
  return root
}

const rel = (root, files) => files.map(f => f.slice(root.length + 1).replaceAll('\\', '/')).sort()

test('full mode backs up the folder minus secrets and the default excludes', async t => {
  const root = fixture(t)
  const sel = await selectFiles({ root, mode: 'full', excludes: DEFAULT_EXCLUDED })
  assert.deepEqual(sel.paths, [root])
  const all = allPatterns(sel)
  assert.ok(all.includes('.env*') && all.includes('node_modules') && all.includes('.ssh'))
  assert.ok(sel.iexcludes.includes('.env*'), 'secrets ignore letter case')
})

test('claude-untracked lists Claude files and what git does not track, never secrets', async t => {
  const root = fixture(t)
  const sel = await selectFiles({ root, mode: 'claude-untracked', excludes: DEFAULT_EXCLUDED })
  assert.deepEqual(rel(root, sel.filesFrom), ['.claude/settings.json', 'CLAUDE.md', 'notes.md'])
})

test('claude-untracked outside git behaves as full', async t => {
  const root = fixture(t, { git: false })
  assert.deepEqual((await selectFiles({ root, mode: 'claude-untracked', excludes: [] })).paths, [root])
})

test('claude mode lists only CLAUDE.md and .claude/', async t => {
  const root = fixture(t)
  const sel = await selectFiles({ root, mode: 'claude', excludes: [] })
  assert.deepEqual(rel(root, sel.filesFrom), ['.claude/settings.json', 'CLAUDE.md'])
})

test("git's own folder is never cut by a folder name, but paths and excluded folders still apply", () => {
  const p = [...DEFAULT_EXCLUDED, 'id_*', '*.tail-????????', 'apps/big/']
  for (const kept of ['.git/refs/heads/build/foundation', 'x/.git/refs/remotes/origin/dist/a', '.git/refs/tags/build/v1', '.git/logs/refs/heads/build/f', '.git/refs/heads/id_x'])
    assert.ok(!isExcluded(kept, p), kept)
  for (const cut of ['build/out.js', 'node_modules/pkg/.git/refs/heads/main', 'apps/big/.git/HEAD', '.git/index.tail-abcdefgh'])
    assert.ok(isExcluded(cut, p), cut)
  assert.ok(isExcluded('.git/refs/heads/main', [...p, '.git']), 'excluding .git itself still works')
})

test('exclude patterns match any path segment', () => {
  const p = ['.env*', 'node_modules', 'id_*', '.ssh']
  assert.ok(isExcluded('.env', p))
  assert.ok(isExcluded('app/.env.local', p))
  assert.ok(isExcluded('node_modules/x/index.js', p))
  assert.ok(isExcluded('home/.ssh/config', p))
  assert.ok(!isExcluded('src/environment.js', p))
  assert.ok(!isExcluded('notes.md', p))
})

test('Claude project dir: the slug rule, an existing dir in another case, the transcript path first', t => {
  const home = tmp(t)
  assert.equal(claudeSlug('C:\\Users\\F\\my.project workspace'), 'C--Users-F-my-project-workspace')
  assert.equal(claudeSlug('/home/f/ws dir è'), '-home-f-ws-dir--')
  mkdirSync(join(home, '.claude', 'projects', 'C--Users-F-ws'), { recursive: true })
  assert.equal(claudeProjectDir('c:\\Users\\F\\ws', { home }), join(home, '.claude', 'projects', 'C--Users-F-ws'))
  assert.equal(claudeProjectDir('/x/new', { home }), join(home, '.claude', 'projects', '-x-new'))
  assert.equal(claudeProjectDir('/x', { home, transcriptPath: join(home, 'p', 's.jsonl') }), join(home, 'p'))
})

test('restic paths', () => {
  assert.equal(resticPath('C:\\a b\\è'), '/C/a b/è')
  assert.equal(resticPath('/home/f/ws'), '/home/f/ws')
})

test('a pattern with a slash matches that run of folders at any depth, as restic does', () => {
  assert.ok(isExcluded('docs/private/p.txt', ['docs/private']))
  assert.ok(isExcluded('a/docs/private/x', ['docs/private/']))
  assert.ok(!isExcluded('docs/privatex/y', ['docs/private']))
  assert.ok(!isExcluded('docs/p.txt', ['docs/private']))
})
