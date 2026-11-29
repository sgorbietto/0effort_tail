// A Claude session open on a workspace, as files the hooks keep: the session marker (the dashboard's remote
// commands are listened for while it exists and its Claude process lives) and the busy marker (a turn is running:
// commands that touch files wait).

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { configDir } from './config.js'

const dir = name => join(configDir(), name)
const safe = id => String(id ?? '').replace(/[^\w-]/g, '').slice(0, 80)
const markerOf = sessionId => join(dir('sessions'), `${safe(sessionId)}.json`)

export function sessionOpened(sessionId, info) {
  if (!safe(sessionId)) return false
  mkdirSync(dir('sessions'), { recursive: true })
  writeFileSync(markerOf(sessionId), JSON.stringify({ ...sessionInfo(sessionId), ...info, at: Date.now() }))
  return true
}

export function sessionInfo(sessionId) {
  try {
    return JSON.parse(readFileSync(markerOf(sessionId), 'utf8'))
  } catch {
    return null
  }
}

export function sessionClosed(sessionId) {
  rmSync(markerOf(sessionId), { force: true })
  turnEnded(sessionId)
}

/** The hooks touch the marker at every prompt and turn end: an idle-for-hours session without a known PID ends. */
export function sessionTouched(sessionId) {
  try {
    const now = new Date()
    utimesSync(markerOf(sessionId), now, now)
  } catch {}
}

export const sessionIdleMs = sessionId => {
  try {
    return Date.now() - statSync(markerOf(sessionId)).mtimeMs
  } catch {
    return Infinity
  }
}

export function turnStarted(sessionId) {
  if (!safe(sessionId)) return
  mkdirSync(dir('busy'), { recursive: true })
  writeFileSync(join(dir('busy'), safe(sessionId)), String(Date.now()))
}

export const turnEnded = sessionId => rmSync(join(dir('busy'), safe(sessionId)), { force: true })

const BUSY_STALE_MS = 30 * 60_000 // a turn interrupted with Esc never runs Stop: its marker must not block forever

/** A turn runs in any open session on `localDir` (several Claude windows may share a folder). */
export function folderBusy(localDir) {
  let ids = []
  try {
    ids = readdirSync(dir('busy'))
  } catch {
    return false
  }
  return ids.some(id => {
    const info = sessionInfo(id)
    if (!info || info.localDir !== localDir) return false
    try {
      return Date.now() - statSync(join(dir('busy'), id)).mtimeMs < BUSY_STALE_MS
    } catch {
      return false
    }
  })
}

export const turnRunning = sessionId => existsSync(join(dir('busy'), safe(sessionId)))

/** Every process as pid → {ppid, name}; empty when the system will not say. */
function processes() {
  const cmd =
    process.platform === 'win32'
      ? ['powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }']]
      : ['ps', ['-A', '-o', 'pid=,ppid=,comm=']]
  return new Promise(resolve =>
    execFile(cmd[0], cmd[1], { encoding: 'utf8', windowsHide: true, timeout: 20_000 }, (error, stdout) => {
      const map = new Map()
      if (!error)
        for (const line of stdout.trim().split(/\r?\n/)) {
          const [pid, ppid, ...name] = line.trim().split(/\s+/)
          map.set(Number(pid), { ppid: Number(ppid), name: name.join(' ') })
        }
      resolve(map)
    }),
  )
}

/** The Claude Code process above `pid` (a hook's parent chain), or null. */
export async function claudeAncestor(pid) {
  const all = await processes()
  for (let i = 0; i < 16 && all.has(pid); i++) {
    if (/(^|[\\/])claude(\.exe)?$/i.test(all.get(pid).name)) return pid
    pid = all.get(pid).ppid
  }
  return null
}

export function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}
