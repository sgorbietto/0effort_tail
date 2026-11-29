import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, win32 } from 'node:path'

/** Claude Code's project folder name for a working directory: every character but A-Z, a-z, 0-9 becomes "-". */
export const claudeSlug = dir => dir.replace(/[^A-Za-z0-9]/g, '-')

/**
 * Where Claude keeps memory and sessions for `dir`. A hook knows it exactly from the transcript path; otherwise
 * an existing folder whose name differs only in case wins (VS Code says "c:", a terminal "C:").
 */
export function claudeProjectDir(dir, { home, transcriptPath } = {}) {
  if (transcriptPath) return dirname(transcriptPath)
  const projects = join(home ? join(home, '.claude') : (process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')), 'projects')
  const slug = claudeSlug(dir)
  let existing = []
  try {
    existing = readdirSync(projects)
  } catch {}
  return join(projects, existing.find(name => name.toLowerCase() === slug.toLowerCase()) ?? slug)
}

/** How restic names a path inside a snapshot: "C:\a b" is "/C/a b". */
export function resticPath(abs) {
  if (!/^[A-Za-z]:/.test(abs)) return abs
  return '/' + abs[0] + abs.slice(2).split(win32.sep).join('/')
}

/** Forward slashes, whatever the platform wrote. */
export const slashes = path => path.split(win32.sep).join('/')
