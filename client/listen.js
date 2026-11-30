// Detached child of session start, while "remote" dashboard actions are on: listens for this PC's commands on the
// session's workspace and runs them here. A command is accepted only if it opens with the workspace key (so it was
// sealed by the owner's browser, not made by the server), is for this PC and this workspace, has not expired and
// was never used. Commands that touch files wait for every Claude turn on that folder to end (10 minutes at most).
// It ends with its Claude process (or, when that cannot be found, after 2 hours without a hook), with the session,
// when the device or the workspace is gone, and after 12 hours in any case.
// When its Claude process is gone and the session never ended (closing VS Code kills Claude: no SessionEnd hook runs),
// it does the session end's work: the last version is saved and the lock released, so another PC can go on at once
// (before, the lock stayed until it lapsed, and the dashboard showed the PC as in use for up to two hours).

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openCommand } from '../shared/crypto.js'
import { ApiError, Unreachable } from './api.js'
import { configDir, writeAtomic } from './config.js'
import { loadContext } from './context.js'
import { claudeProjectDir } from './paths.js'
import { drainQueue, enqueue, log } from './push.js'
import { alive, claudeAncestor, folderBusy, sessionClosed, sessionIdleMs, sessionInfo, sessionOpened } from './session.js'

const MAX_LIFE_MS = 12 * 3600_000
const IDLE_WITHOUT_PID_MS = 2 * 3600_000
const WAIT_FOR_TURN_MS = 10 * 60_000
const sleep = ms => new Promise(r => setTimeout(r, ms))
const cli = fileURLToPath(new URL('cli.js', import.meta.url))

const USED = 'used-commands.json'
function usedNonces() {
  try {
    return JSON.parse(readFileSync(join(configDir(), USED), 'utf8'))
  } catch {
    return {}
  }
}

/** The /tail arguments of a valid command, or a reason to refuse it. */
export async function check(key, box, { device, workspace, now = Date.now(), used = usedNonces() }) {
  let c
  try {
    c = await openCommand(key, box)
  } catch {
    return { refused: 'not sealed with this workspace key' }
  }
  if (c.device !== device || c.workspace !== workspace) return { refused: 'meant for another PC or workspace' }
  if (!(c.exp > now)) return { refused: 'expired' }
  if (typeof c.nonce !== 'string' || used[c.nonce]) return { refused: 'already used' }
  const args = {
    take: () => ['take'],
    release: () => ['release'],
    restore: () => (Number.isInteger(c.seq) && c.seq > 0 ? ['restore', String(c.seq)] : null),
    point: () => ['point', typeof c.label === 'string' && c.label.trim() ? c.label.trim().slice(0, 120) : 'restore point'],
  }[c.action]?.()
  if (!args) return { refused: 'unknown action' }
  return { args, nonce: c.nonce, exp: c.exp }
}

function remember(nonce, exp) {
  const used = usedNonces()
  for (const [n, e] of Object.entries(used)) if (e < Date.now()) delete used[n]
  used[nonce] = exp
  writeAtomic(USED, JSON.stringify(used))
}

const runCli = (cwd, args) =>
  new Promise(resolve =>
    execFile(process.execPath, [cli, '--detach', ...args], { cwd, windowsHide: true, timeout: 30 * 60_000 }, (error, stdout) =>
      resolve({ ok: !error, message: stdout.trim() || error?.message || '' }),
    ),
  )

/** Claude closed without its session end: what the SessionEnd hook would have done (the last version, the release). */
export async function endForClaude(sessionId, { enqueueJob = enqueue, drain = drainQueue } = {}) {
  const session = sessionInfo(sessionId)
  if (!session?.workspaceId || !session.localDir) return false
  enqueueJob({ localDir: session.localDir, workspaceId: session.workspaceId, claudeDir: claudeProjectDir(session.localDir), release: true, session: sessionId, endedAt: Date.now() })
  sessionClosed(sessionId)
  await drain()
  return true
}

async function main(sessionId, hookParent, claudeArg) {
  const started = Date.now()
  const ctx = await loadContext()
  if (!ctx) return
  const claude = Number(claudeArg) || (await claudeAncestor(Number(hookParent)))
  sessionOpened(sessionId, { listener: process.pid, claude })
  const living = () => {
    const session = sessionInfo(sessionId)
    if (!session || session.listener !== process.pid || Date.now() - started > MAX_LIFE_MS) return null
    if (claude ? !alive(claude) : sessionIdleMs(sessionId) > IDLE_WITHOUT_PID_MS) return null
    return session
  }
  // Claude's end is seen within two seconds, not at the end of a long poll (up to 50 s)
  const claudeGone = claude
    ? new Promise(resolve => { const t = setInterval(() => !alive(claude) && (clearInterval(t), resolve()), 2000) })
    : new Promise(() => {})
  for (;;) {
    const session = living()
    if (!session) {
      // gone with its Claude, the session still open: Claude was killed (an editor closing), not ended
      if (claude && !alive(claude) && sessionInfo(sessionId)?.listener === process.pid) await endForClaude(sessionId)
      return
    }
    let commands
    try {
      commands = await Promise.race([ctx.api.commands(session.workspaceId), claudeGone.then(() => [])])
    } catch (error) {
      // This device was removed, or the workspace deleted or gone: nothing to listen for any more.
      if (error instanceof ApiError && [401, 404, 410].includes(error.status)) return
      if (!(error instanceof Unreachable)) log(`listen: ${error.message}`)
      await sleep(10_000)
      continue
    }
    for (const { id, box } of commands) {
      const ok = await check(ctx.key, box, { device: ctx.device.device_id, workspace: session.workspaceId })
      if (ok.refused) {
        await ctx.api.commandResult(id, { ok: false, message: `tail: refused (${ok.refused})` }).catch(() => {})
        continue
      }
      remember(ok.nonce, ok.exp)
      // Files change under Claude only between turns, in every session open on this folder.
      const until = Date.now() + WAIT_FOR_TURN_MS
      while (['take', 'restore'].includes(ok.args[0]) && folderBusy(session.localDir) && Date.now() < until && living()) await sleep(2000)
      const result =
        ['take', 'restore'].includes(ok.args[0]) && folderBusy(session.localDir)
          ? { ok: false, message: 'tail: Claude is still working in that folder — try again when its turn is over' }
          : await runCli(session.localDir, ok.args)
      await ctx.api.commandResult(id, result).catch(error => log(`listen: ${error.message}`))
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  try {
    await main(process.argv[2], process.argv[3], process.argv[4])
  } catch (error) {
    log(`listen: ${error.message}`)
  }
