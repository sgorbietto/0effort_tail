// The extension in a real VS Code (the one installed on this PC, own profile): a folder behind the latest version is
// brought to it as soon as it opens, before any Claude session. Run: node --test --import ./test/helpers/isolate.js vscode/e2e/run.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { writeWorkspaces } from '../../client/config.js'
import { drainQueue, enqueue } from '../../client/push.js'
import { browserFor } from '../../test/helpers/browser.js'
import { pairedDevice, workspaceFiles } from '../../test/helpers/device.js'
import { BIN, startServer } from '../../test/helpers/server.js'
import { tmp } from '../../test/helpers/tmp.js'

const here = dirname(dirname(fileURLToPath(import.meta.url)))

function vscodeBinary() {
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['code'], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0]
  if (!which) return null
  const exe = process.platform === 'win32' ? join(dirname(dirname(which)), 'Code.exe') : which
  return existsSync(exe) ? exe : null
}

test('opening a workspace folder takes the latest version at once', { skip: !vscodeBinary() && 'VS Code is not installed' }, async t => {
  spawnSync(process.execPath, [join(here, 'build.mjs')])
  const s = await startServer(t, { withRestic: true })
  const browser = await browserFor(s)
  const A = await pairedDevice(t, s, browser, 'PC-A')
  const ws = await A.api.createWorkspace({ name: 'vps', mode: 'full' })
  const a = workspaceFiles(t, { 'src/app.js': 'v1' })
  enqueue({ localDir: a.root, workspaceId: ws.id, claudeDir: a.claudeDir, release: true })
  await drainQueue()
  const B = await pairedDevice(t, s, browser, 'PC-B')
  const b = workspaceFiles(t, { 'src/app.js': 'old' })
  writeWorkspaces({ [b.root]: { id: ws.id, lastSeq: 0, claudeDir: b.claudeDir } })

  const profile = tmp(t, 'tail-vscode-')
  const out = join(profile, 'out.json')
  const env = { ...process.env, TAIL_CONFIG_DIR: B.configDir, TAIL_BIN_DIR: BIN, TAIL_NO_INSTALL: '1', TAIL_E2E_OUT: out }
  delete env.ELECTRON_RUN_AS_NODE
  // VS Code waits for the server: the test process must not block, so it runs as a child that we await.
  const { spawn } = await import('node:child_process')
  const code = await new Promise(resolve => {
    const child = spawn(vscodeBinary(), [b.root, `--extensionDevelopmentPath=${here}`, `--extensionTestsPath=${join(here, 'e2e', 'inside.cjs')}`,
      `--user-data-dir=${join(profile, 'data')}`, `--extensions-dir=${join(profile, 'ext')}`, '--disable-workspace-trust', '--disable-extensions', '--new-window'], { env, stdio: 'ignore' })
    child.on('close', resolve)
  })
  assert.equal(code, 0)
  const seen = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(seen.synced, 'v1', 'the folder has the latest version')
  for (const id of ['tail.menu', 'tail.pair', 'tail.take', 'tail.restore', 'tail.point']) assert.ok(seen.commands.includes(id), id)
})
