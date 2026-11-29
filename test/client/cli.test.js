import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { readWorkspaces, writeWorkspaces } from '../../client/config.js'
import { claudeSlug } from '../../client/paths.js'
import { browserFor } from '../helpers/browser.js'
import { pairedDevice, workspaceFiles } from '../helpers/device.js'
import { client } from '../helpers/http.js'
import { BIN, startServer } from '../helpers/server.js'
import { run, waitFor } from '../helpers/run.js'
import { tmp } from '../helpers/tmp.js'

async function setup(t) {
  const s = await startServer(t, { withRestic: true })
  const browser = await browserFor(s)
  const a = await pairedDevice(t, s, browser, 'PC-A')
  const files = workspaceFiles(t)
  const home = tmp(t, 'tail-home-')
  const env = { TAIL_CONFIG_DIR: a.configDir, TAIL_BIN_DIR: BIN, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude') }
  const hook = (name, extra = {}) =>
    run(name, {
      cwd: files.root,
      env,
      stdin: JSON.stringify({ session_id: 's1', cwd: files.root, transcript_path: join(files.claudeDir, 's1.jsonl'), ...extra }),
    })
  const cli = (...args) => run('cli.js', { cwd: files.root, env, args })
  return { s, a, files, env, home, hook, cli }
}

test('a folder that is not a workspace: the hooks say nothing and never fail', async t => {
  const { hook } = await setup(t)
  for (const name of ['hooks/session-start.js', 'hooks/stop.js', 'hooks/prompt.js']) {
    const r = await hook(name)
    assert.deepEqual([r.code, r.out], [0, ''], name)
  }
})

test('from Claude, add answers at once and uploads the first version in the background', async t => {
  const { a, cli } = await setup(t)
  const r = await cli('--detach', 'add', '--mode', 'full')
  assert.equal(r.out, 'tail: added ws dir è (full) · first version uploading')
  assert.ok(r.ms < 3000, `took ${r.ms} ms`)
  const [ws] = await a.api.workspaces()
  assert.ok(await waitFor(async () => (await a.api.workspace(ws.id)).latest?.seq === 1))
})

test('add, status, a stop that returns at once and pushes in the background', async t => {
  const { a, cli, hook } = await setup(t)
  const added = await cli('add', '--mode', 'full')
  assert.equal(added.code, 0, added.err)
  assert.match(added.out, /^tail: added ws dir è \(full\) · v1$/)
  assert.match((await cli('status')).out, /^tail: ws dir è · v1 from PC-A .+ · lock: PC-A · queue: 0$/)

  const stop = await hook('hooks/stop.js', { hook_event_name: 'Stop' })
  assert.equal(stop.code, 0)
  assert.ok(stop.ms < 1500, `stop took ${stop.ms} ms`)
  const id = Object.values(readWorkspaces())[0].id
  for (let i = 0; i < 100 && (await a.api.workspace(id)).latest.seq < 2; i++) await new Promise(r => setTimeout(r, 200))
  assert.equal((await a.api.workspace(id)).latest.seq, 2)
})

test('session start with the server down still exits 0 and says so once', async t => {
  const { s, cli, hook } = await setup(t)
  await cli('add', '--mode', 'full')
  await s.stop()
  const r = await hook('hooks/session-start.js')
  assert.equal(r.code, 0)
  assert.equal(JSON.parse(r.out).hookSpecificOutput.additionalContext.split('\n')[0], 'tail: server unreachable, changes are queued')
  assert.ok(!(await hook('hooks/session-start.js')).out.includes('unreachable'), 'said once')
})

test('session start on a workspace another device is using tells Claude and takes nothing', async t => {
  const { s, a, cli, hook } = await setup(t)
  await cli('add', '--mode', 'full')
  await cli('release')
  const id = Object.values(readWorkspaces())[0].id
  const b = s.addDevice(a.device.user_id, 'PC-B')
  await client(s.url, { authorization: `Bearer ${b.token}` }).post(`/api/workspaces/${id}/lock`, {})
  const r = await hook('hooks/session-start.js')
  assert.match(JSON.parse(r.out).hookSpecificOutput.additionalContext, /^tail: in use on PC-B since \d\d:\d\d — run "\/tail take" to continue here$/m)
  assert.equal((await a.api.workspace(id)).lock.device_name, 'PC-B')
  assert.match((await cli('take')).out, /^tail: you have the lock · v\d+ from PC-A$/)
  assert.equal((await a.api.workspace(id)).lock.device_name, 'PC-A')
})

test('restore into a new folder maps it and brings the files', async t => {
  const { cli, files, env, home } = await setup(t)
  await cli('add', '--mode', 'full')
  const target = join(tmp(t), 'new dir')
  const r = await run('cli.js', { cwd: files.root, env, args: ['restore', '--id', (await cli('list')).out.split(' ')[1].toLowerCase(), '1', target] })
  assert.equal(r.code, 0, r.err)
  assert.equal(r.out, `tail: restored v1 into ${target}`)
  assert.equal(readFileSync(join(target, 'notes.md'), 'utf8'), 'hello')
  assert.ok(!existsSync(join(target, '.env')))
  assert.ok(readWorkspaces()[target])
  assert.ok(existsSync(join(home, '.claude', 'projects')))
})

test('restore into a folder that is not a workspace adds the files and deletes nothing', async t => {
  const { cli, files, env } = await setup(t)
  await cli('add', '--mode', 'full')
  const target = join(tmp(t), 'existing')
  mkdirSync(target)
  writeFileSync(join(target, 'mine.txt'), 'not in any version')
  const r = await run('cli.js', { cwd: files.root, env, args: ['restore', '--id', (await cli('list')).out.split(' ')[1].toLowerCase(), '1', target] })
  assert.equal(r.code, 0, r.out)
  assert.equal(readFileSync(join(target, 'mine.txt'), 'utf8'), 'not in any version')
  assert.ok(existsSync(join(target, 'notes.md')))
})

test('take saves local work as a conflict copy before restoring, waiting for a running drain', async t => {
  const { s, a, cli, files, hook } = await setup(t)
  await cli('add', '--mode', 'full')
  await cli('release')
  const id = Object.values(readWorkspaces())[0].id
  // Another device pushes a newer version and keeps working.
  const b = s.addDevice(a.device.user_id, 'PC-B')
  const B = client(s.url, { authorization: `Bearer ${b.token}` })
  const v1 = (await a.api.workspace(id)).latest
  await B.post(`/api/workspaces/${id}/versions`, { snapshot_id: v1.snapshot_id, size: 1, files_changed: 0, roots: v1.roots, base_seq: 1 })
  writeFileSync(join(files.root, 'notes.md'), 'local work')
  // A drain from the last turn is still running here.
  const queue = join(a.configDir, 'queue')
  mkdirSync(queue, { recursive: true })
  writeFileSync(join(queue, '.lock'), '')
  setTimeout(() => rmSync(join(queue, '.lock'), { force: true }), 1500)
  const r = await cli('take')
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /local changes saved as safety copy v3 \(kept 24 hours\)$/)
  const saved = await a.api.version(id, 3)
  assert.deepEqual([saved.conflict, saved.device_name], [true, 'PC-A'])
  assert.ok(hook)
})

test('list shows each workspace with its ID; take --id in a folder with files continues it in a subfolder', async t => {
  const { cli, env, files } = await setup(t)
  await cli('add', '--mode', 'full')
  const listed = (await cli('list')).out
  const [, code] = listed.match(/^tail: ([A-Z2-9]{8}) · ws dir è · v1 · in use on PC-A · this folder$/)
  const elsewhere = join(tmp(t), 'continue here')
  mkdirSync(elsewhere)
  writeFileSync(join(elsewhere, 'mine.txt'), 'already here')
  const at = (...args) => run('cli.js', { cwd: elsewhere, env, args })
  assert.match((await at('take')).out, /not a workspace — run "\/tail add", or "\/tail take --id <ID>"/)
  assert.equal((await at('take', '--id', 'NOPE2345')).out, 'tail: no workspace with ID NOPE2345 — /tail list shows them')
  // As on another PC: this one forgets the first folder (one PC keeps a workspace in one folder only).
  writeFileSync(join(env.TAIL_CONFIG_DIR, 'workspaces.json'), '{}')
  const took = await at('take', '--id', code.toLowerCase())
  const sub = join(elsewhere, 'ws dir è')
  assert.equal(took.out, `tail: ws dir è (${code}) is now in ${sub} · v1 · you have the lock — open Claude in that folder and /resume its latest chat`)
  assert.equal(readFileSync(join(sub, 'notes.md'), 'utf8'), 'hello')
  assert.deepEqual(readdirSync(elsewhere).sort(), ['mine.txt', 'ws dir è']) // nothing else lands in the folder it was run from
  assert.match((await run('cli.js', { cwd: sub, env, args: ['status'] })).out, /^tail: ws dir è · v1 /)
  assert.equal((await at('status')).out, `tail: this folder is not a workspace, ${sub} is — open Claude in that folder`)
  assert.ok(files.root)
})

test('take --id in an empty folder (Windows and Claude files aside) brings the workspace and its chats right here', async t => {
  const { cli, env, home, files } = await setup(t)
  const projects = join(home, '.claude', 'projects')
  mkdirSync(join(projects, claudeSlug(files.root)), { recursive: true })
  writeFileSync(join(projects, claudeSlug(files.root), 'chat.jsonl'), '{"a":1}\n')
  await cli('add', '--mode', 'full')
  const code = (await cli('list')).out.split(' ')[1]
  writeFileSync(join(env.TAIL_CONFIG_DIR, 'workspaces.json'), '{}') // as on another PC
  const pippo = join(tmp(t), 'PIPPO')
  mkdirSync(join(pippo, '.claude'), { recursive: true })
  writeFileSync(join(pippo, 'desktop.ini'), 'icon')
  const at = (...args) => run('cli.js', { cwd: pippo, env, args })
  const took = await at('take', '--id', code)
  assert.equal(took.out, `tail: ws dir è (${code}) is now in ${pippo} · v1 · you have the lock — type /resume and pick its latest chat (this one goes away by itself)`)
  assert.equal(readFileSync(join(pippo, 'notes.md'), 'utf8'), 'hello')
  assert.equal(readFileSync(join(pippo, 'desktop.ini'), 'utf8'), 'icon')
  assert.match((await at('status')).out, /^tail: ws dir è · v1 /)
  assert.equal(readFileSync(join(projects, claudeSlug(pippo), 'chat.jsonl'), 'utf8'), '{"a":1}\n')
})

test('take --id in the folder a workspace was moved to: it follows, with its chats, and nothing is restored twice', async t => {
  const { cli, env, files, home } = await setup(t)
  await cli('add', '--mode', 'full')
  const code = (await cli('list')).out.split(' ')[1]
  const projects = join(home, '.claude', 'projects')
  const [oldChats] = readdirSync(projects)
  writeFileSync(join(projects, oldChats, 'chat.jsonl'), '{"a":1}\n')
  const moved = join(tmp(t), 'moved here')
  renameSync(files.root, moved)
  const at = (...args) => run('cli.js', { cwd: moved, env, args })
  const took = await at('take', '--id', code)
  assert.equal(took.out, 'tail: you have the lock · v1 from PC-A')
  assert.deepEqual(Object.keys(readWorkspaces()), [moved])
  const newChats = readWorkspaces()[moved].claudeDir
  assert.equal(readFileSync(join(newChats, 'chat.jsonl'), 'utf8'), '{"a":1}\n')
  assert.ok(!existsSync(join(projects, oldChats)))
  assert.match((await at('status')).out, /^tail: ws dir è · v1 /)
})

test('restore with no arguments in a workspace folder brings back its latest version here', async t => {
  const { cli } = await setup(t)
  await cli('add', '--mode', 'full')
  assert.match((await cli('restore')).out, /^tail: restored v1 into /)
  assert.match((await cli('restore', '1')).out, /^tail: restored v1 into /)
})

test('a /tail command from a subfolder of the workspace (Claude cd-ed into a project) acts on the workspace', async t => {
  const { files, env, cli } = await setup(t)
  await cli('add', '--mode', 'full')
  const sub = join(files.root, 'deeper', 'project')
  mkdirSync(sub, { recursive: true })
  const r = await run('cli.js', { cwd: sub, env, args: ['status'] })
  assert.match(r.out, /^tail: ws dir è · v\d+/, r.err)
})

test('two restores of one workspace at once: the second waits for the first, then does its own', async t => {
  const { a, env, cli, files } = await setup(t)
  await cli('add', '--mode', 'full')
  // A restore holding the lock: this test process, alive, its lock just touched.
  const lock = join(a.configDir, `restoring-${(await a.api.workspaces())[0].id}.pid`)
  writeFileSync(lock, String(process.pid))
  let done = false
  const restoring = run('cli.js', { cwd: files.root, env, args: ['restore', '1'] }).then(r => ((done = true), r))
  await new Promise(r => setTimeout(r, 2500))
  assert.equal(done, false, 'it waits')
  rmSync(lock)
  const r = await restoring
  assert.match(r.out, /restored v1/, r.err)
})

test('a folder still mapped to a workspace deleted for good can be added again', async t => {
  const { files, cli } = await setup(t)
  const map = readWorkspaces()
  map[files.root] = { id: 'gone-for-good', lastSeq: 7 } // the server forgot it after the trash
  writeWorkspaces(map)
  const r = await cli('add', '--mode', 'full')
  assert.match(r.out, /^tail: added /, r.err)
  assert.notEqual(readWorkspaces()[files.root].id, 'gone-for-good')
})
