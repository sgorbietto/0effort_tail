// Once per workspace and PC: can git reach origin from here? Tail never moves credentials, so it only says how.

import { execFile } from 'node:child_process'

import { readWorkspaces, writeWorkspaces } from './config.js'
import { addNotice } from './notices.js'

const git = (cwd, args) =>
  new Promise(resolve =>
    execFile('git', args, { cwd, timeout: 10_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' } }, error =>
      resolve(error ? (typeof error.code === 'number' ? error.code : -1) : 0),
    ),
  )

/** 'none' (no origin), 'ok' or 'warned'; the result is kept on the workspace entry and never checked again. */
export async function checkGit(localDir) {
  const entry = readWorkspaces()[localDir]
  if (!entry || entry.gitChecked) return entry?.gitChecked
  let result = 'none'
  if ((await git(localDir, ['remote', 'get-url', 'origin'])) === 0) {
    const code = await git(localDir, ['ls-remote', '--exit-code', 'origin', 'HEAD'])
    // 2: reachable, but the remote has no HEAD yet (an empty repository).
    result = code === 0 || code === 2 ? 'ok' : 'warned'
    if (result === 'warned') addNotice('tail: git cannot reach origin from this PC — set up its credentials here (for GitHub: gh auth login)')
  }
  const map = readWorkspaces()
  if (map[localDir]) {
    map[localDir].gitChecked = result
    writeWorkspaces(map)
  }
  return result
}
