// Start of a session: bring this device to the latest version, unless someone else is working on it or there is
// local work the version would overwrite.

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { ALWAYS_EXCLUDED, DEFAULT_EXCLUDED, REMOTE_WORKSPACE } from '../shared/protocol.js'
import { applyTree, existingFiles, remove } from './apply.js'
import { applyEnvironment } from './environment.js'
import { cloneAt } from './git.js'
import { configDir, readWorkspaces, writeAtomic, writeWorkspaces } from './config.js'
import { differs, scan } from './manifest.js'
import { addNotice } from './notices.js'
import { log, manifestName, pushNow, readManifest, versionSelection } from './push.js'
import { INTERNAL_EXCLUDED, trackedFiles } from './select.js'
import { markRead } from './usage.js'
import { takeLedger } from './ponytail.js'
import { resticPath } from './paths.js'
import { reporter } from './progress.js'
import { alive } from './session.js'
import { chatSizes, noteGrownChats } from './stale-chat.js'

/**
 * One restore of a workspace at a time on this PC: Claude opening while "/tail take" runs would otherwise restore the
 * same folder twice at once. A lock left by a process that is gone is taken over.
 */
const LOCK_FRESH_MS = 2 * 60_000 // the holder touches it every 20 s: older than this, its holder is gone
const LOCK_WAIT_MS = 30 * 60_000

/**
 * Takes the lock, WAITING while another live restore holds it (the editor and Claude both restore when a folder
 * opens). Alive means its process exists and it touched the lock in the last 2 minutes: Windows reuses process ids,
 * so a lock left by a dead restore is never trusted on its pid alone. Returns {release, waited}.
 */
export async function restoreLock(id, { waitMs = LOCK_WAIT_MS, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const file = join(configDir(), `restoring-${id}.pid`)
  mkdirSync(configDir(), { recursive: true })
  const until = Date.now() + waitMs
  let waited = false
  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' })
      const beat = setInterval(() => {
        try {
          utimesSync(file, new Date(), new Date())
        } catch {}
      }, 20_000)
      beat.unref?.()
      return {
        waited,
        release: () => {
          clearInterval(beat)
          rmSync(file, { force: true })
        },
      }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    let held = false
    try {
      const pid = Number(readFileSync(file, 'utf8'))
      held = pid !== process.pid && alive(pid) && Date.now() - statSync(file).mtimeMs < LOCK_FRESH_MS
    } catch {}
    if (!held) {
      rmSync(file, { force: true }) // its holder is gone
      continue
    }
    if (Date.now() > until) throw new Error('another restore of this workspace has been running for 30 minutes on this PC — try again later')
    waited = true
    await sleep(1000)
  }
}

/**
 * Chats whose last work happened under another root (a remote session's container, /home/node/work) are listed by
 * the editor only for that folder: their "cwd" is rewritten to this PC's folder for the workspace. Only chats that
 * ended there (a PC's own chat, maybe open and being written right now, is left alone), never one written to in the
 * last minute. Returns how many were rewritten.
 */
export function localizeChats(claudeDir, fromRoot, localDir, now = Date.now()) {
  if (!fromRoot || fromRoot === localDir) return 0
  const esc = s => JSON.stringify(s).slice(1, -1)
  const from = esc(fromRoot)
  const quoted = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const any = new RegExp(`"cwd":"(${quoted}(?:(?:/|\\\\\\\\)[^"]*)?)"`, 'g')
  const toSep = localDir.includes('\\') ? '\\\\' : '/'
  let done = 0
  let names = []
  try {
    names = readdirSync(claudeDir).filter(n => n.endsWith('.jsonl'))
  } catch {}
  for (const name of names) {
    const file = join(claudeDir, name)
    if (now - statSync(file).mtimeMs < 60_000) continue
    const text = readFileSync(file, 'utf8')
    if (!text.includes(`"cwd":"${from}`)) continue
    const cwds = [...text.matchAll(/"cwd":"((?:[^"\\]|\\.)*)"/g)]
    const last = cwds.at(-1)?.[1] ?? ''
    if (!(last === from || last.startsWith(`${from}/`) || last.startsWith(`${from}\\\\`))) continue
    const out = text.replace(any, (_, cwd) => `"cwd":"${esc(localDir)}${cwd.slice(from.length).replace(/\/|\\\\/g, toSep)}"`)
    writeFileSync(file, out)
    done++
  }
  return done
}

/** A staging folder of this process only; those of restores that were killed (plaintext) go. */
function stagingDir() {
  const root = join(configDir(), 'restore')
  try {
    for (const name of readdirSync(root))
      if (!alive(Number(name.split('-')[0])))
        try {
          remove(join(root, name), { recursive: true, maxRetries: 5, retryDelay: 200 })
        } catch {} // held for now (antivirus, indexer): the next restore takes it away
  } catch {}
  // Its own name every time: a leftover that cannot be removed yet never stands in the way.
  return join(root, `${process.pid}-${randomBytes(4).toString('hex')}`)
}

/**
 * Restores `version` (or ws.latest) into localDir and claudeDir, then records it as this device's state.
 * Deletes in the workspace only when the version mirrors the whole folder and `deletions` is not false; never in
 * the Claude dir (sessions are per-session files that only grow); never over a file git tracks in localDir when the
 * version is not a mirror (an uncommitted edit would be lost). Marked while running, so an interrupted restore is
 * finished by the next pull instead of looking like local work.
 */
export async function restoreVersion(args) {
  const { localDir, ws, version = args.ws.latest } = args
  const lock = await restoreLock(ws.id)
  try {
    // Waited for another restore (the editor and Claude open together): it may have brought this very version.
    const entry = readWorkspaces()[localDir]
    if (lock.waited && entry?.lastSeq === version.seq && !entry.restoring) return ''
    return await restoreUnlocked(args)
  } finally {
    lock.release()
  }
}

async function restoreUnlocked({ localDir, ws, claudeDir, version = ws.latest, deps, deletions }) {
  // "Claude + outside git" into an empty folder: the code comes from its repository first, at the version's commit.
  let note = ''
  const empty = !existsSync(localDir) || readdirSync(localDir).length === 0
  if (version.roots.git?.remote && empty) note = await cloneAt(localDir, version.roots.git)
  const protect = [...new Set([...ALWAYS_EXCLUDED, ...DEFAULT_EXCLUDED, ...ws.excludes, ...INTERNAL_EXCLUDED])]
  const mirror = version.roots.mirror === true && deletions !== false
  const keep = mirror
    ? new Set()
    : new Set([...trackedFiles(localDir)].filter(rel => rel !== 'CLAUDE.md' && !rel.startsWith('.claude/')))
  // Into a folder of something else (deletions: false): what is already there stays, a version only adds.
  if (deletions === false) for (const rel of existingFiles(localDir)) keep.add(rel)
  // Only a file this device had synced (in its last manifest) can be a deletion; anything else was never in a
  // version, and deleting it would lose it for good.
  const synced = new Set(Object.keys(readManifest(ws.id) ?? {}))
  const deletable = rel => synced.has(join(localDir, rel))
  setEntry(localDir, { id: ws.id, claudeDir, restoring: version.seq })
  const chatsBefore = chatSizes(claudeDir)
  const work = stagingDir()
  const bar = deps.api ? reporter(deps.api, ws.id, 'restore') : null
  try {
    for (const [from, to, del, name] of [
      [version.roots.workspace, localDir, mirror, 'workspace'],
      [version.roots.claude, claudeDir, false, 'claude'],
    ]) {
      const temp = join(work, name)
      mkdirSync(temp, { recursive: true })
      try {
        // The workspace is most of the work; Claude's folder the last tenth.
        await deps.restic.restore(version.snapshot_id, from, temp, bar && (name === 'workspace' ? bar.part(0, 0.9) : bar.part(0.9, 1)))
      } catch (error) {
        // A version with nothing under this root (a git workspace whose files are all tracked): nothing to apply.
        if (!/not found/i.test(error.message)) throw error
      }
      // Mirroring deletes here what the version lacks: a staging copy cut short (another process wiped it, a disk
      // error restic shrugged off) would delete real files. Every item the version lists must be there first.
      if (del && deps.restic.ls) {
        const prefix = `${resticPath(from).replace(/\/+$/, '')}/`
        const expected = (await deps.restic.ls(version.snapshot_id)).filter(p => p.startsWith(prefix)).length
        const count = dir => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + 1 + (e.isDirectory() ? count(join(dir, e.name)) : 0), 0)
        const have = existsSync(temp) ? count(temp) : 0
        if (have < expected) throw new Error(`the restore came back incomplete (${have} of ${expected} items) — nothing was changed here; try again`)
      }
      mkdirSync(to, { recursive: true })
      await applyTree(temp, to, { protect, deletions: del, deletable, keep: to === localDir ? keep : new Set(), copy: deps.copy })
    }
  } catch (error) {
    bar?.failed(error)
    throw error
  } finally {
    // A file still held by the antivirus or the indexer: retried, and never turning a done restore into a failure.
    try {
      remove(work, { recursive: true, maxRetries: 10, retryDelay: 200 })
    } catch (error) {
      log(`staging left for the next restore: ${error.message}`)
    }
  }
  bar?.done()
  try {
    noteGrownChats(claudeDir, chatsBefore, version.device_name)
  } catch (error) {
    log(`chats: ${error.message}`)
  }
  // A remote session's chats: listed by the editor for this folder, not for the container's.
  if (version.roots.workspace === REMOTE_WORKSPACE)
    try {
      localizeChats(claudeDir, REMOTE_WORKSPACE, localDir)
    } catch (error) {
      log(`chats: ${error.message}`)
    }
  setEntry(localDir, { id: ws.id, lastSeq: version.seq, claudeDir, restoring: undefined })
  markRead(claudeDir) // sessions that came from another device are not this device's usage
  try {
    takeLedger(localDir, claudeDir)
  } catch (error) {
    log(`ponytail: ${error.message}`)
  }
  writeAtomic(manifestName(ws.id), JSON.stringify(await scan(await versionSelection(localDir, claudeDir, ws))))
  const proposed = applyEnvironment(localDir, version.env, version.device_name)
  if (proposed.length)
    addNotice(`tail: plugins used on ${version.device_name ?? 'another PC'} are proposed for this folder: ${proposed.join(', ')} — accept them when Claude asks (open Claude again in this folder)`)
  return note
}

function setEntry(localDir, fields) {
  const map = readWorkspaces()
  map[localDir] = { ...map[localDir], ...fields }
  writeWorkspaces(map)
}

/**
 * Before a restore overwrites a mapped folder: local work since the last sync (or any files, when this device never
 * synced it) is pushed as a safety copy, kept a day. If that push fails, this throws and nothing gets overwritten.
 */
export async function saveLocalWork(localDir, ws, claudeDir) {
  const manifest = readManifest(ws.id)
  const current = await scan(await versionSelection(localDir, claudeDir, ws))
  if (manifest ? !differs(current, manifest) : Object.keys(current).length === 0) return ''
  let version
  try {
    version = await pushNow({ localDir, workspaceId: ws.id, claudeDir }, { asConflict: true })
  } catch (error) {
    throw Object.assign(new Error(`could not save the local changes, nothing was overwritten: ${error.message}`), { unsaved: true })
  }
  return ` · local changes saved as safety copy v${version.seq} (kept 24 hours)`
}

/**
 * This PC to the latest version, deciding and saving under the restore lock: two starts at once (the editor and
 * Claude, or a take while Claude opens) would each save the same local changes as a safety copy, and one started
 * while a restore runs would save a half-restored folder. The second one waits, then finds it up to date.
 * Returns {result, saved, note}; a save that fails throws (error.unsaved) and nothing is overwritten.
 */
export async function catchUp({ localDir, ws, claudeDir, deps }) {
  const lock = await restoreLock(ws.id)
  try {
    const entry = readWorkspaces()[localDir]
    if (entry?.restoring) {
      const note = await restoreUnlocked({ localDir, ws, claudeDir, version: await deps.api.version(ws.id, entry.restoring), deps })
      return { result: 'restored', saved: '', note }
    }
    if (!ws.latest || ws.latest.seq <= (entry?.lastSeq ?? 0)) return { result: 'up-to-date', saved: '', note: '' }
    // Work always goes on from the latest version: local changes are kept as a safety copy first, never lost.
    const saved = await saveLocalWork(localDir, ws, claudeDir)
    const note = await restoreUnlocked({ localDir, ws, claudeDir, deps })
    return { result: 'restored', saved, note }
  } finally {
    lock.release()
  }
}

export async function pull({ localDir, ws, claudeDir, deps }) {
  if (ws.lock && ws.lock.device_id !== deps.device.device_id) return 'locked'
  try {
    const { result, saved } = await catchUp({ localDir, ws, claudeDir, deps })
    if (saved) addNotice(`tail: took v${ws.latest.seq} from ${ws.latest.device_name}${saved}`)
    return result
  } catch (error) {
    if (!error.unsaved) throw error
    addNotice(`tail: newer version from ${ws.latest.device_name} on the server; ${error.message} — run "/tail restore" to try again`)
    return 'local-changes'
  }
}
