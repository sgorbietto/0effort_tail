// Two PCs, one Tail Server, one workspace: the whole life of a workspace through the real scripts.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { createRestic, resticBin } from '../../client/restic.js'
import { claudeProjectDir } from '../../client/paths.js'
import { browserFor } from '../helpers/browser.js'
import { pairedDevice, workspaceFiles } from '../helpers/device.js'
import { client } from '../helpers/http.js'
import { run, waitFor } from '../helpers/run.js'
import { BIN, startServer } from '../helpers/server.js'
import { tmp } from '../helpers/tmp.js'

function pc(t, paired, root) {
  const home = tmp(t, 'tail-home-')
  const env = { TAIL_CONFIG_DIR: paired.configDir, TAIL_BIN_DIR: BIN, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude') }
  const transcript = () => join(claudeProjectDir(root, { home }), 'session.jsonl')
  return {
    ...paired,
    root,
    home,
    cli: (...args) => run('cli.js', { cwd: root, env, args }),
    hook: (name, event) =>
      run(`hooks/${name}.js`, {
        cwd: root,
        env,
        stdin: JSON.stringify({ session_id: 's', cwd: root, transcript_path: transcript(), hook_event_name: event }),
      }),
    context: async name => {
      const out = (await run(`hooks/${name}.js`, {
        cwd: root,
        env,
        stdin: JSON.stringify({ session_id: 's', cwd: root, transcript_path: transcript() }),
      })).out
      return out ? JSON.parse(out).hookSpecificOutput.additionalContext : ''
    },
  }
}

test('two devices share a workspace from first add to revocation', async t => {
  const s = await startServer(t, { withRestic: true })
  const browser = await browserFor(s)
  const A = pc(t, await pairedDevice(t, s, browser, 'PC-A'), workspaceFiles(t).root)
  const B = pc(t, await pairedDevice(t, s, browser, 'PC-B'), join(tmp(t), 'B dir è'))
  const latest = async () => (await A.api.workspace(id)).latest

  // A starts the workspace; its session ends, which pushes and frees the lock.
  assert.match((await A.cli('add', '--mode', 'full')).out, /^tail: added ws dir è \(full\) · v1$/)
  const id = (await A.api.workspaces())[0].id
  writeFileSync(join(A.root, 'last-turn.md'), 'written in the last turn')
  await A.hook('stop', 'SessionEnd')
  assert.equal(await waitFor(async () => (await A.api.workspace(id)).lock === null), true)

  // B gets it under another path (a new, empty folder) and starts working: it takes the lock.
  mkdirSync(B.root)
  assert.equal((await B.cli('restore', '--id', (await A.api.workspaces())[0].code, '2', B.root)).out, `tail: restored v2 into ${B.root}`)
  assert.equal(readFileSync(join(B.root, 'notes.md'), 'utf8'), 'hello')
  assert.ok(!existsSync(join(B.root, '.env')))
  assert.match(await B.context('session-start'), /^tail: before a risky change/, 'only the restore point rule: nothing to report')
  assert.equal((await A.api.workspace(id)).lock.device_name, 'PC-B')

  // A comes back: told B is working, then takes over.
  assert.match(await A.context('session-start'), /^tail: in use on PC-B since \d\d:\d\d — run "\/tail take" to continue here$/m)
  assert.match((await A.cli('take')).out, /^tail: you have the lock · v2 from PC-A$/)

  // B's next turn lost the lock: kept as a conflict copy, B is told.
  writeFileSync(join(B.root, 'notes.md'), 'B was here')
  await B.hook('stop', 'Stop')
  assert.ok(await waitFor(async () => (await B.context('prompt')).includes('PC-A took over this workspace')))
  assert.equal((await latest()).seq, 2)

  // Offline: A's turn waits in the queue and goes up at the next session start.
  await s.stop()
  writeFileSync(join(A.root, 'offline.md'), 'written offline')
  await A.hook('stop', 'Stop')
  await s.restart()
  await A.context('session-start')
  assert.ok(await waitFor(async () => (await latest()).seq > 3))
  assert.equal((await latest()).device_name, 'PC-A')

  // The dashboard asks to keep one version: the next session start prunes.
  await browser.web.post(`/api/workspaces/${id}/maintenance`, { policy: { keep_last: 1 } })
  A.use()
  const restic = createRestic({ bin: await resticBin(), device: A.device, key: browser.key })
  const count = async () => (await restic.snapshots()).filter(sn => sn.tags.includes(`ws:${id}`)).length
  assert.ok((await count()) > 1)
  await A.context('session-start')
  // Polled slowly: each look takes a repository lock the prune has to wait for.
  assert.equal(await waitFor(async () => (await count()) === 1, 120_000, 3_000), true)
  assert.equal((await A.api.workspace(id)).maintenance, null)

  // B is removed from the dashboard: its next call forgets its token (the user key stays: a revoked token alone
  // never destroys a copy of it).
  s.db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').run(Date.now(), B.device.device_id)
  assert.equal((await B.cli('status')).code, 1)
  assert.ok(!existsSync(join(B.configDir, 'device.json')))
  assert.ok(existsSync(join(A.configDir, 'key')))
  assert.equal((await client(s.url, { authorization: `Bearer ${B.device.token}` }).get('/api/me')).status, 401)
})
