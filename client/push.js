// End of a turn: a job in the queue, drained in the background (one drainer at a time) into a restic snapshot
// and a version on the Tail Server. Offline, jobs wait; a lost lock makes the version a safety copy (kept a day).

import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { ApiError, Unreachable, createApi, forgetWorkspace } from './api.js'
import { configDir, folderKey, readDevice, readKey, readWorkspaces, writeAtomic, writeWorkspaces } from './config.js'
import { differs, scan } from './manifest.js'
import { addNotice, clearOnce } from './notices.js'
import { createRestic, resticBin } from './restic.js'
import { selectFiles } from './select.js'
import { checkGit } from './git-check.js'
import { readEnvironment, writeSessionEnv } from './environment.js'
import { gitInfo } from './git.js'
import { readUsage } from './usage.js'
import { reporter } from './progress.js'
import { ledgerRows, shareLedger } from './ponytail.js'

const STALE_LOCK_MS = 10 * 60_000
const queueDir = () => join(configDir(), 'queue')

/** The selection of a workspace version: its folder by mode, plus the Claude project dir. */
export async function versionSelection(localDir, claudeDir, ws) {
  const sel = await selectFiles({ root: localDir, mode: ws.mode, excludes: ws.excludes })
  return sel.paths ? { ...sel, paths: [...sel.paths, claudeDir] } : { ...sel, filesFrom: [...sel.filesFrom, claudeDir] }
}

export const manifestName = id => `manifest-${id}.json`

/**
 * Which session on this PC took a workspace's lock last, and when. Opening a chat in VS Code ends the session that
 * was open in that panel: its release landed after the new session took the lock, freeing it while the new one
 * worked. A session's end releases only a lock it took itself, before it ended. "/tail take" clears it (its session
 * is not known): the next end releases, as before.
 */
const holderFile = id => join(configDir(), `holder-${id}.json`)
export const lockTaken = (workspaceId, session) => writeAtomic(`holder-${workspaceId}.json`, JSON.stringify({ session, at: Date.now() }))
export const lockTakenByCommand = workspaceId => rmSync(holderFile(workspaceId), { force: true })

function mayRelease(job) {
  if (!job.session) return true
  try {
    const holder = JSON.parse(readFileSync(holderFile(job.workspaceId), 'utf8'))
    return holder.session === job.session && holder.at <= job.endedAt
  } catch {
    return true
  }
}

export function readManifest(id) {
  try {
    return JSON.parse(readFileSync(join(configDir(), manifestName(id)), 'utf8'))
  } catch {
    return null
  }
}

export function enqueue(job) {
  const dir = queueDir()
  mkdirSync(dir, { recursive: true })
  // One pending job per workspace: a backup takes the files as they are when it runs. A pending release stays.
  for (const name of readdirSync(dir).filter(n => n.endsWith('.json'))) {
    const pending = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    if (pending.workspaceId !== job.workspaceId) continue
    if (job.release) writeFileSync(join(dir, name), JSON.stringify({ ...pending, release: true, session: job.session, endedAt: job.endedAt }))
    return
  }
  writeFileSync(join(dir, `${Date.now()}-${randomBytes(4).toString('hex')}.json`), JSON.stringify(job))
}

function acquire(dir) {
  const lock = join(dir, '.lock')
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(lock, 'wx'))
      return () => rmSync(lock, { force: true })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (Date.now() - statSync(lock).mtimeMs < STALE_LOCK_MS) return null
      rmSync(lock, { force: true })
    }
  }
  return null
}

/**
 * Pushes one job ({localDir, workspaceId, claudeDir, release?}): snapshot, version, bookkeeping, lock release at
 * session end. With `asConflict` the version is stored as a safety copy (local work saved before a restore).
 */
export async function pushJob(job, { api, restic, device }, { asConflict = false, label } = {}) {
  job = { ...job, localDir: folderKey(job.localDir) } // a job queued before keys were one spelling
  const ws = await api.workspace(job.workspaceId)
  if (!(await api.me()).repo_ready) await restic.init()
  const baseSeq = readWorkspaces()[job.localDir]?.lastSeq ?? 0
  try {
    shareLedger(job.localDir, job.claudeDir, device.device_id) // before the scan: the version carries it
  } catch (error) {
    log(`ponytail: ${error.message}`)
  }
  try {
    writeSessionEnv(job.localDir, job.claudeDir) // before the scan too: for a remote session on this workspace
  } catch (error) {
    log(`session env: ${error.message}`)
  }
  const sel = await versionSelection(job.localDir, job.claudeDir, ws)
  const manifest = await scan(sel)
  // Tagged before the backup: re-tagging rewrites a snapshot, and append-only keeps the old one too. The server's
  // answer below stays the authority on whether this version is a safety copy.
  const lostLock = ws.lock && ws.lock.device_id !== device.device_id
  const stale = (ws.latest?.seq ?? 0) > baseSeq
  // Session end with nothing new since the last version: only the lock is given back, no empty version.
  const previous = readManifest(ws.id)
  // A folder that lost most of its files (a restore cut short, a disk problem) never becomes the latest version, which
  // every other PC would then mirror: the turn is kept as a safety copy, and said. A restore point saves it on purpose.
  const before = previous ? Object.keys(previous).length : 0
  const gone = before - Object.keys(manifest).length
  if (!label && !asConflict && before >= 50 && gone > before / 2) {
    asConflict = true
    addNotice(`tail: ${gone} of the ${before} files synced from here are gone — this turn was kept as a safety copy, not as the latest version; if you removed them on purpose, "/tail point" with a reason saves it as the latest`, `gone:${ws.id}`)
  }
  if (job.release && !asConflict && !label && !lostLock && !stale && previous && !differs(manifest, previous)) {
    if (mayRelease(job)) await api.unlock(ws.id)
    return null
  }
  const tags = [`ws:${ws.id}`, `dev:${device.device_id}`, `mode:${ws.mode}`, ...(lostLock || stale || asConflict ? ['conflict'] : [])]
  const bar = reporter(api, ws.id, asConflict ? 'safety' : label ? 'point' : 'upload')
  let snap
  try {
    snap = await restic.backup({ ...sel, tags, onProgress: share => bar.step(share * 0.95) })
  } catch (error) {
    bar.failed(error)
    throw error
  }
  let environment = null
  try {
    environment = readEnvironment(job.localDir)
  } catch (error) {
    log(`environment: ${error.message}`)
  }
  let usage = { usage: null, commit() {} }
  // Mid-restore the Claude dir may hold another device's sessions: no usage until the restore has finished.
  if (!readWorkspaces()[job.localDir]?.restoring)
    try {
      usage = readUsage(job.claudeDir)
    } catch (error) {
      log(`usage: ${error.message}`)
    }
  const version = await api.addVersion(ws.id, {
    snapshot_id: snap.snapshot_id,
    size: snap.size,
    files_changed: snap.files_changed,
    base_seq: baseSeq,
    roots: { workspace: job.localDir, claude: job.claudeDir, mirror: Boolean(sel.paths), ...(sel.paths ? {} : { git: gitInfo(job.localDir) ?? undefined }) },
    ...(asConflict ? { conflict: true } : {}),
    ...(usage.usage ? { usage: usage.usage } : {}),
    ...(label ? { label } : {}),
    ...(environment ? { env: environment } : {}),
  })
  bar.done()
  // Ponytail's statistics for the dashboard board: best effort, never holds up or fails the push.
  const rows = ledgerRows(job.claudeDir)
  if (rows.length) await api.ponytail(ws.id, rows).catch(error => log(`ponytail rows: ${error.message}`))
  try {
    usage.commit()
  } catch (error) {
    // The version is stored: failing here must not push it again (a duplicate with the same usage).
    log(`usage: ${error.message}`)
  }
  if (version.conflict) {
    if (!asConflict) {
      const now = await api.workspace(ws.id)
      if (now.lock && now.lock.device_id !== device.device_id)
        addNotice(`tail: ${now.lock.device_name} took over this workspace; your last turn was saved as a safety copy, kept 24 hours`)
      else
        addNotice(
          `tail: a newer version from ${now.latest?.device_name ?? 'another device'} is on the server; your last turn was saved as a safety copy, kept 24 hours — it is taken when Claude opens again here (or now with "/tail restore")`,
        )
    }
    return version
  }
  const map = readWorkspaces()
  map[job.localDir] = { ...map[job.localDir], id: ws.id, lastSeq: version.seq, claudeDir: job.claudeDir }
  writeWorkspaces(map)
  writeAtomic(manifestName(ws.id), JSON.stringify(manifest))
  if (job.release && mayRelease(job)) await api.unlock(ws.id)
  return version
}

const unreachable = error =>
  error instanceof Unreachable || /connection refused|dial tcp|no such host|timeout/i.test(error.message)

async function context() {
  const device = readDevice()
  const key = readKey()
  if (!device || !key) return null
  return { device, api: createApi(device), restic: createRestic({ bin: await resticBin(), device, key }) }
}

/**
 * Pushes every queued job, including those queued while it runs. A job being pushed is renamed `.running`, so
 * `enqueue` never folds a new job (a session-end release) into one already read. `afterEach` is for tests.
 */
/** True (and the workspace forgotten on this PC) when the server no longer knows it at all. */
async function goneForGood(ctx, id) {
  if (!id) return false
  try {
    await ctx.api.workspace(id)
    return false
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) return false
    forgetWorkspace(id)
    return true
  }
}

export async function drainQueue({ afterEach } = {}) {
  const dir = queueDir()
  mkdirSync(dir, { recursive: true })
  const release = acquire(dir)
  if (!release) return
  try {
    // Left by a drainer that was killed: they were never pushed.
    for (const name of readdirSync(dir).filter(n => n.endsWith('.running')))
      renameSync(join(dir, name), join(dir, name.replace(/\.running$/, '.json')))
    const ctx = await context()
    if (!ctx) return
    const failed = new Set()
    for (;;) {
      const name = readdirSync(dir).filter(n => n.endsWith('.json') && !failed.has(n)).sort()[0]
      if (!name) return
      const running = join(dir, name.replace(/\.json$/, '.running'))
      renameSync(join(dir, name), running)
      let job
      try {
        job = JSON.parse(readFileSync(running, 'utf8'))
        await pushJob(job, ctx)
        rmSync(running, { force: true })
        await checkGit(job.localDir).catch(error => log(`git check: ${error.message}`))
        clearOnce('unreachable')
        await afterEach?.()
      } catch (error) {
        // A workspace removed from the dashboard: its pending turns have nowhere to go (the folder stays as it is).
        // One deleted for good (past the trash) answers 404 everywhere: forgotten here, like a removed one.
        if (error instanceof ApiError && (error.status === 410 || (error.status === 404 && (await goneForGood(ctx, job?.workspaceId))))) {
          rmSync(running, { force: true })
          continue
        }
        renameSync(running, join(dir, name))
        if (unreachable(error)) {
          addNotice('tail: server unreachable, changes are queued', 'unreachable')
          return
        }
        failed.add(name)
        log(`push ${name}: ${error.message}`)
      }
    }
  } finally {
    release()
  }
}

/**
 * Pushes `job` now and says whether it worked, waiting for a drain already running instead of skipping: callers
 * (tail take, tail restore) overwrite local files right after, so a save that did not happen must stop them.
 */
export async function pushNow(job, { asConflict = false, label, waitMs = 120_000 } = {}) {
  const dir = queueDir()
  mkdirSync(dir, { recursive: true })
  const until = Date.now() + waitMs
  let release
  while (!(release = acquire(dir))) {
    if (Date.now() > until) throw new Error('another sync is still running — try again in a minute')
    await new Promise(r => setTimeout(r, 200))
  }
  try {
    const ctx = await context()
    if (!ctx) throw new Error('this PC is not paired')
    return await pushJob(job, ctx, { asConflict, label })
  } finally {
    release()
  }
}

export function log(line) {
  try {
    mkdirSync(join(configDir(), 'log'), { recursive: true })
    writeFileSync(join(configDir(), 'log', 'tail.log'), `${new Date().toISOString()} ${line}\n`, { flag: 'a' })
  } catch {}
}

