import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { PIECE, changedFiles, insideWork, scanFiles } from '../../runner/agent.js'

test('the files a session made or changed are listed, newest first, without .git and the like', t => {
  const work = mkdtempSync(join(tmpdir(), 'tail-files-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  mkdirSync(join(work, 'docs'))
  mkdirSync(join(work, '.git'))
  mkdirSync(join(work, 'node_modules', 'x'), { recursive: true })
  writeFileSync(join(work, 'docs', 'old.md'), 'old')
  writeFileSync(join(work, 'same.txt'), 'same')
  const before = scanFiles(work)

  writeFileSync(join(work, 'docs', 'guide.pdf'), 'pdf bytes')
  writeFileSync(join(work, 'docs', 'old.md'), 'changed!')
  utimesSync(join(work, 'docs', 'old.md'), new Date(), new Date(Date.now() + 5000))
  writeFileSync(join(work, '.git', 'index'), 'git')
  writeFileSync(join(work, 'node_modules', 'x', 'a.js'), 'dep')

  const list = changedFiles(before, scanFiles(work))
  assert.deepEqual(list.map(f => f.path), ['docs/old.md', 'docs/guide.pdf'])
  assert.equal(list[1].size, 9)
})

test('a requested path must stay inside the work folder', () => {
  const work = join(tmpdir(), 'work')
  assert.equal(insideWork(work, 'docs/guide.pdf'), join(work, 'docs', 'guide.pdf'))
  for (const bad of ['../etc/passwd', 'docs/../../x', '/etc/passwd', '', 'a\0b', null, 42, '.']) assert.equal(insideWork(work, bad), null, String(bad))
})

test("a file's pieces stay well under the relay's limit once sealed", () => {
  // base64 of a piece, inside JSON, encrypted and base64 again: about 1.8 times the raw size
  assert.ok(Math.ceil(PIECE / 3) * 4 * 1.4 < 64 * 1024)
})
