// What every hook and command needs: this device, its key, the API, restic, and which workspace a folder is.

import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createApi } from './api.js'
import { readDevice, readKey, readWorkspaces } from './config.js'
import { createRestic, resticBin } from './restic.js'
import { alive, claudeAncestor, sessionInfo, sessionOpened } from './session.js'

/** null when this PC is not paired. */
export async function loadContext() {
  const device = readDevice()
  const key = readKey()
  if (!device || !key) return null
  return { device, key, api: createApi(device), restic: createRestic({ bin: await resticBin(), device, key }) }
}

const same = (a, b) =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)

/**
 * The workspace of a hook's session: its folder, or, once the session has moved into a subfolder (cd), the workspace
 * whose Claude dir holds the session's transcript.
 */
export function sessionWorkspace(input, cwd) {
  const byFolder = findWorkspace(cwd)
  if (byFolder || !input.transcript_path) return byFolder
  const dir = dirname(input.transcript_path)
  for (const [localDir, entry] of Object.entries(readWorkspaces())) if (entry.claudeDir && same(entry.claudeDir, dir)) return { localDir, ...entry }
  return null
}

/** The mapped folder for `dir` and its entry {id, lastSeq, claudeDir}, or null. */
export function findWorkspace(dir) {
  for (const [localDir, entry] of Object.entries(readWorkspaces())) if (same(localDir, dir)) return { localDir, ...entry }
  return null
}

/** Starts a client script detached from Claude: it outlives the hook and never makes Claude wait. */
export function spawnDetached(name, args = []) {
  const script = fileURLToPath(new URL(name, import.meta.url))
  // In the system temp dir, not the workspace: on Windows a process's working directory cannot be deleted or renamed.
  spawn(process.execPath, [script, ...args], { cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true }).unref()
}

/**
 * One listener per Claude session on a workspace, for the dashboard's actions. Started by the session start and, when
 * it is missing (the folder became a workspace mid-session, or it died), by the next prompt. In "copy" mode it only
 * waits: the server hands it nothing. A compact or a resume runs the hooks again with the same session id.
 */
export async function ensureListener(sessionId, entry, claude) {
  const open = sessionInfo(sessionId)
  if (open?.listener && alive(open.listener)) return
  if (!sessionOpened(sessionId, { localDir: entry.localDir, workspaceId: entry.id })) return
  // The Claude process is looked up here, while the hook's parent chain is alive: on Windows the shell between Claude
  // and the hook is gone by the time the listener runs, and a listener that cannot see Claude never knows it closed.
  if (claude === undefined) claude = await claudeAncestor(process.ppid).catch(() => null)
  spawnDetached('listen.js', [sessionId, String(process.ppid), claude ? String(claude) : ''])
}

export async function readStdin() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  try {
    return JSON.parse(text || '{}')
  } catch {
    return {}
  }
}

export const hhmm = ms => new Date(ms).toTimeString().slice(0, 5)
