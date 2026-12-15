import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'

import { commandFile, launcherFile, writeTailCommand } from '../../client/command.js'
import { nodeCommand } from '../../client/permission.js'
import { run } from '../helpers/run.js'
import { tmp } from '../helpers/tmp.js'

const PLUGIN = join(import.meta.dirname, '..', '..')
const env = t => {
  process.env.CLAUDE_CONFIG_DIR = tmp(t)
  process.env.TAIL_CONFIG_DIR = tmp(t)
  t.after(() => {
    process.env.CLAUDE_CONFIG_DIR = process.env.TAIL_TEST_CLAUDE
    delete process.env.TAIL_CONFIG_DIR
  })
}
const launch = (t, args) =>
  new Promise(resolve =>
    execFile(process.execPath, [launcherFile(), ...args], { cwd: tmp(t), env: { ...process.env } }, (error, stdout) =>
      resolve({ code: error?.code ?? 0, out: stdout.trim() }),
    ),
  )

test('the short /tail runs the launcher, which stays the same when the plugin moves', t => {
  env(t)
  assert.equal(writeTailCommand('/old/0.1.0'), 'written')
  const shim = readFileSync(commandFile(), 'utf8')
  assert.ok(shim.includes(`!\`${nodeCommand()} "${launcherFile().split(String.fromCharCode(92)).join('/')}" --detach $ARGUMENTS\``))
  assert.ok(shim.includes(`allowed-tools: Bash(${nodeCommand()}:*)`))
  assert.equal(writeTailCommand('/old/0.1.0'), 'current')
  assert.equal(writeTailCommand('/new/0.2.0'), 'written') // only the launcher's fallback changed
  assert.equal(readFileSync(commandFile(), 'utf8'), shim)
})

test('the launcher runs the plugin Claude Code lists as installed', async t => {
  env(t)
  writeTailCommand('/gone/0.1.0')
  mkdirSync(join(process.env.CLAUDE_CONFIG_DIR, 'plugins'), { recursive: true })
  writeFileSync(
    join(process.env.CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { '0effort-tail@0effort-tail': [{ installPath: PLUGIN }] } }),
  )
  const r = await launch(t, ['--detach', 'status'])
  assert.match(r.out, /not paired/)
})

test('with no plugin on disk the launcher says how to repair it', async t => {
  env(t)
  writeTailCommand('/gone/0.1.0')
  const r = await launch(t, ['--detach', 'list'])
  assert.notEqual(r.code, 0)
  assert.match(r.out, /missing or broken.*npx -y --allow-git=all github:sgorbietto\/0effort_tail update/)
})

test('a /tail of the user’s own is never touched', t => {
  env(t)
  mkdirSync(join(process.env.CLAUDE_CONFIG_DIR, 'commands'))
  writeFileSync(commandFile(), 'my own tail')
  assert.equal(writeTailCommand('/plugin'), 'foreign')
  assert.equal(readFileSync(commandFile(), 'utf8'), 'my own tail')
})

test('each session start writes the launcher for the running plugin', async t => {
  const claude = tmp(t)
  const config = tmp(t)
  const r = await run('hooks/session-start.js', {
    cwd: tmp(t),
    stdin: '{}',
    env: { CLAUDE_CONFIG_DIR: claude, CLAUDE_PLUGIN_ROOT: '/opt/plugin root', TAIL_CONFIG_DIR: config },
  })
  assert.equal(r.code, 0)
  assert.ok(readFileSync(join(claude, 'commands', 'tail.md'), 'utf8').includes('tail.mjs'))
  assert.ok(readFileSync(join(config, 'tail.mjs'), 'utf8').includes('"/opt/plugin root"'))
})
