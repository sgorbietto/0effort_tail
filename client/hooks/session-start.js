// SessionStart: latest version in, lock taken, one line to Claude only when there is something to say.
// It always exits 0: a sync problem must never stop Claude from starting.

import { LOCK_TTL_MS } from '../../shared/protocol.js'
import { ApiError, Unreachable } from '../api.js'
import { writeTailCommand } from '../command.js'
import { pointCommand, pointRule, writePointPermission } from '../permission.js'
import { dropStalePairing } from '../pair.js'
import { ensureListener, findWorkspace, hhmm, loadContext, readStdin, spawnDetached } from '../context.js'
import { claudeAncestor } from '../session.js'
import { folderKey } from '../config.js'
import { addNotice, clearOnce, takeNotices } from '../notices.js'
import { claudeProjectDir } from '../paths.js'
import { pull } from '../pull.js'
import { lockTaken, log } from '../push.js'
import { chatOpened } from '../stale-chat.js'
import { dropTakeChats } from '../take-chat.js'

const inUse = lock =>
  addNotice(`tail: in use on ${lock.device_name} since ${hhmm(lock.expires_at - LOCK_TTL_MS)} — run "/tail take" to continue here`)

let mappedHere = null
let sshAccesses = []

async function main() {
  const input = await readStdin()
  try {
    chatOpened(input.session_id) // this window (re)opened the chat: it shows the whole file
  } catch {}
  try {
    dropTakeChats(input.session_id)
  } catch (error) {
    log(`take chat: ${error.message}`)
  }
  const cwd = folderKey(input.cwd ?? process.cwd())
  const entry = findWorkspace(cwd)
  if (!entry) return
  mappedHere = entry.localDir
  const ctx = await loadContext()
  if (!ctx) return
  const claudeDir = claudeProjectDir(entry.localDir, { transcriptPath: input.transcript_path })
  // Claude's own process, found alongside the network work (it takes a second on Windows), for the listener
  const claudePid = claudeAncestor(process.ppid).catch(() => null)
  try {
    spawnDetached('drain.js')
    spawnDetached('run-purge.js')
    const ws = await ctx.api.workspace(entry.id)
    sshAccesses = ws.ssh ?? []
    clearOnce('unreachable')
    const result = await pull({ localDir: entry.localDir, ws, claudeDir, deps: ctx })
    chatOpened(input.session_id) // a chat opening now may be read after this restore: never a false alarm
    if (result === 'locked') inUse(ws.lock)
    else {
      try {
        await ctx.api.lock(ws.id)
        lockTaken(ws.id, input.session_id)
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) inUse(error.body.lock)
        else throw error
      }
    }
    if (ws.maintenance) spawnDetached('run-maintenance.js', [entry.localDir])
    await ensureListener(input.session_id, { localDir: entry.localDir, id: ws.id }, await claudePid)
  } catch (error) {
    if (error instanceof Unreachable) addNotice('tail: server unreachable, changes are queued', 'unreachable')
    else if (error instanceof ApiError && error.body?.code === 'account_deleted')
      addNotice('tail: your Tail account was deleted; nothing is synced. An admin can restore it within 7 days')
    else log(`session-start: ${error.message}`)
  }
}

try {
  dropStalePairing()
  if (process.env.CLAUDE_PLUGIN_ROOT) {
    writeTailCommand(process.env.CLAUDE_PLUGIN_ROOT)
    writePointPermission(process.env.CLAUDE_PLUGIN_ROOT)
  }
} catch (error) {
  log(`/tail command: ${error.message}`)
}
try {
  await main()
} catch (error) {
  log(`session-start: ${error.message}`)
}
const notices = takeNotices()
// The same root as the permission written above, so the command Claude is told is the one it may run.
if (mappedHere) {
  notices.push(pointRule(process.env.CLAUDE_PLUGIN_ROOT || undefined)) // in a workspace Claude always gets the restore point rule
  if (sshAccesses.length) {
    const run = pointCommand(process.env.CLAUDE_PLUGIN_ROOT || undefined).replace(/ point$/, ' ssh')
    const list = sshAccesses.map(a => `${a.server} as ${a.unix_user}${a.approval === '2fa' ? ' (approved by the person each hour)' : ''}`).join(', ')
    notices.push(`tail: SSH to ${list}: ${run} <server> -- <command> (a one-hour certificate, no stored key); when it prints an approve link, give the link to the person and run the same command again once they approved`)
  }
  // The same workspace lives in a differently named folder on each PC: an absolute path in a note is wrong elsewhere.
  notices.push(`tail: on this PC this workspace is ${mappedHere}; on other PCs it is in another folder — in files, docs and memory write paths relative to the workspace, never absolute`)
}
if (notices.length)
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: notices.join('\n') } }),
  )
