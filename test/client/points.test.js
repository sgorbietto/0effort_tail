import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { nodeCommand, pointCommand, pointRule, settingsFile, writePointPermission } from '../../client/permission.js'
import { browserFor } from '../helpers/browser.js'
import { pairedDevice, workspaceFiles } from '../helpers/device.js'
import { run } from '../helpers/run.js'
import { BIN, startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'

const ROOT = 'C:/Users/x/.claude/plugins/cache/0effort-tail/0effort-tail/0.3.0'

function claudeConfig(t) {
  const before = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = tmp(t)
  t.after(() => (process.env.CLAUDE_CONFIG_DIR = before))
  return settingsFile()
}

test('the restore point permission is one entry, for that command only, and everything else stays', t => {
  const file = claudeConfig(t)
  assert.equal(writePointPermission(ROOT), 'written', 'no settings.json yet')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).permissions.allow, [`Bash(${nodeCommand()} "${ROOT}/client/cli.js" point:*)`])
  writeFileSync(
    file,
    JSON.stringify({ model: 'opus', enabledPlugins: { 'x@y': true }, permissions: { allow: ['Bash(git status)', `Bash(node "/old/client/cli.js" point:*)`], deny: ['Read(.env)'] } }),
  )
  assert.equal(writePointPermission(ROOT), 'written')
  const after = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(after.permissions, { allow: ['Bash(git status)', `Bash(${nodeCommand()} "${ROOT}/client/cli.js" point:*)`], deny: ['Read(.env)'] })
  assert.equal(after.env?.TAIL_NODE, process.platform === 'win32' ? process.execPath.split(String.fromCharCode(92)).join('/') : undefined)
  assert.equal(after.model, 'opus')
  assert.deepEqual(after.enabledPlugins, { 'x@y': true })
  assert.equal(writePointPermission(ROOT), 'current')
  writeFileSync(file, '{ not json')
  assert.equal(writePointPermission(ROOT), 'unreadable')
  assert.equal(readFileSync(file, 'utf8'), '{ not json', 'a file we cannot read is left as it is')
})

test('the rule Claude reads names the exact command the permission allows', () => {
  assert.ok(pointRule().includes(`${pointCommand()} "<short reason>"`))
  assert.ok(pointCommand().startsWith(`${nodeCommand()} "`))
  assert.match(pointCommand(), /^(node|"[^"]+node(\.exe)?") ".*\/client\/cli\.js" point$/)
})

test('a restore point is a named version, made even when nothing changed', async t => {
  const s = await startServer(t, { withRestic: true })
  const a = await pairedDevice(t, s, await browserFor(s), 'PC-A')
  const files = workspaceFiles(t)
  const env = { TAIL_CONFIG_DIR: a.configDir, TAIL_BIN_DIR: BIN }
  const cli = (...args) => run('cli.js', { cwd: files.root, env, args })
  await cli('add', '--mode', 'full')
  assert.equal((await cli('point', 'before', 'the', 'migration')).out, 'tail: restore point v2 "before the migration"')
  const [ws] = await a.api.workspaces()
  const latest = (await a.api.workspace(ws.id)).latest
  assert.equal(latest.seq, 2)
  assert.equal(latest.label, 'before the migration')
  assert.equal((await cli('point')).out, 'tail: restore point v3 "restore point"')
})

test('in a workspace the session starts with the restore point rule; elsewhere nothing is said', async t => {
  const s = await startServer(t, { withRestic: true })
  const a = await pairedDevice(t, s, await browserFor(s), 'PC-A')
  const files = workspaceFiles(t)
  const claude = tmp(t)
  const env = { TAIL_CONFIG_DIR: a.configDir, TAIL_BIN_DIR: BIN, CLAUDE_CONFIG_DIR: claude, CLAUDE_PLUGIN_ROOT: ROOT }
  await run('cli.js', { cwd: files.root, env, args: ['add', '--mode', 'full'] })
  const hook = cwd => run('hooks/session-start.js', { cwd, env, stdin: JSON.stringify({ cwd, transcript_path: join(files.claudeDir, 's.jsonl') }) })
  const inside = JSON.parse((await hook(files.root)).out).hookSpecificOutput.additionalContext
  assert.match(inside, /create a restore point first: (node|"[^"]+") ".*\/client\/cli\.js" point "<short reason>"$/m)
  // The folder differs per PC: Claude is told where it is here, so notes do not carry another PC's paths.
  assert.ok(inside.includes(`tail: on this PC this workspace is ${files.root};`), inside)
  const other = tmp(t)
  mkdirSync(other, { recursive: true })
  assert.equal((await hook(other)).out, '')
  assert.ok(readFileSync(join(claude, 'settings.json'), 'utf8').includes(JSON.stringify(`Bash(${nodeCommand()} "${ROOT}/client/cli.js" point:*)`)))
})
