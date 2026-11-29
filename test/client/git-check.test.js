import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'

import { readWorkspaces, writeWorkspaces } from '../../client/config.js'
import { checkGit } from '../../client/git-check.js'
import { takeNotices } from '../../client/notices.js'
import { tmp } from '../helpers/tmp.js'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore' })

function workspace(t) {
  process.env.TAIL_CONFIG_DIR = tmp(t, 'tail-cfg-')
  const dir = join(tmp(t, 'tail-git-'), 'ws')
  mkdirSync(dir)
  git(dir, 'init', '-q')
  writeWorkspaces({ [dir]: { id: 'w1', lastSeq: 0 } })
  return dir
}

test('no origin: nothing to say', async t => {
  const dir = workspace(t)
  assert.equal(await checkGit(dir), 'none')
  assert.deepEqual(takeNotices(), [])
})

test('an origin git cannot reach: one hint, never again', async t => {
  const dir = workspace(t)
  git(dir, 'remote', 'add', 'origin', pathToFileURL(join(dir, '..', 'missing.git')).href)
  assert.equal(await checkGit(dir), 'warned')
  assert.deepEqual(takeNotices(), ['tail: git cannot reach origin from this PC — set up its credentials here (for GitHub: gh auth login)'])
  assert.equal(await checkGit(dir), 'warned')
  assert.deepEqual(takeNotices(), [])
  assert.equal(readWorkspaces()[dir].gitChecked, 'warned')
})

test('a reachable origin, even an empty one, is fine', async t => {
  const dir = workspace(t)
  const bare = join(dir, '..', 'origin.git')
  git(join(dir, '..'), 'init', '-q', '--bare', bare)
  git(dir, 'remote', 'add', 'origin', pathToFileURL(bare).href)
  assert.equal(await checkGit(dir), 'ok')
  assert.deepEqual(takeNotices(), [])
})

test('the remote a version records never carries a user or a password', async () => {
  const { publicRemote } = await import('../../client/git.js')
  assert.equal(publicRemote('https://sam:ghp_secret@github.com/sgorbietto/x.git'), 'https://github.com/sgorbietto/x.git')
  assert.equal(publicRemote('git@github.com:sgorbietto/x.git'), 'git@github.com:sgorbietto/x.git')
})
