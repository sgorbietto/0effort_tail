// The git side of a workspace in "Claude + outside git" mode: a version records where the code comes from (origin,
// commit, branch), so a restore into an empty folder can clone it first. Credentials never travel: the remote is
// stored without user or password, and cloning uses this PC's own git credentials.

import { execFile, execFileSync } from 'node:child_process'
import { safeBranch, safeRemote } from '../shared/protocol.js'

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' }

const git = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe', windowsHide: true, env: ENV }).trim()

/** A remote address with any user or password taken out ("https://user:token@host/x" → "https://host/x"). */
export function publicRemote(url) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const u = new URL(url)
      u.username = ''
      u.password = ''
      return u.href
    } catch {
      return null
    }
  }
  return url // scp-like "git@host:owner/repo.git": the user is the SSH login, not a secret
}

/** {remote, commit, branch} of the folder's repository, or null without git or without an origin. */
export function gitInfo(dir) {
  try {
    const remote = publicRemote(git(dir, ['remote', 'get-url', 'origin']))
    if (!remote) return null
    let commit = null
    let branch = null
    try {
      commit = git(dir, ['rev-parse', 'HEAD'])
      branch = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
    } catch {} // a repository with no commit yet
    return { remote, commit, branch: branch === 'HEAD' ? null : branch }
  } catch {
    return null
  }
}

const run = (args, cwd) =>
  new Promise((resolve, reject) =>
    execFile('git', args, { cwd, timeout: 300_000, windowsHide: true, env: ENV }, (error, stdout, stderr) =>
      error ? reject(new Error((stderr || error.message).trim().split('\n').pop())) : resolve(stdout),
    ),
  )

/**
 * Clones `info.remote` into the empty folder `dir` and moves it to the version's commit. Throws when git cannot
 * clone (credentials); returns a one-line note when the commit is not on the remote (never pushed).
 */
export async function cloneAt(dir, info) {
  // From server metadata: only an ordinary remote, and '--' so nothing after it is read as an option.
  if (!safeRemote(info.remote)) throw new Error('this version names a git remote this PC will not clone')
  const branch = info.branch && safeBranch(info.branch) ? info.branch : null
  const commit = /^[0-9a-f]{40,64}$/.test(info.commit ?? '') ? info.commit : null
  info = { ...info, branch, commit }
  try {
    await run(['clone', '--quiet', ...(info.branch ? ['--branch', info.branch] : []), '--', info.remote, dir])
  } catch (error) {
    throw new Error(
      `git could not clone ${info.remote} (${error.message}) — set up git's credentials on this PC (for GitHub: gh auth login) and run the command again`,
    )
  }
  if (!info.commit) return ''
  try {
    await run(['-C', dir, 'checkout', '--quiet', '-B', info.branch ?? 'tail-restore', info.commit])
    return ''
  } catch {
    return ` · commit ${info.commit.slice(0, 7)} is not on ${info.remote} (not pushed?): left at the latest ${info.branch ?? 'commit'}`
  }
}
