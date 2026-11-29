// Which files of a workspace a version holds, by mode (spec: "Modalità ed esclusioni").

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { ALWAYS_EXCLUDED } from '../shared/protocol.js'
import { slashes } from './paths.js'

/** Patterns as restic takes them: "node_modules/" means the folder anywhere, restic writes it "node_modules". */
export const resticPatterns = patterns => [...new Set(patterns.map(p => p.replace(/\/+$/, '')))]

function glob(pattern, text) {
  // * and ? only, the way the exclude lists use them.
  let p = 0
  let t = 0
  let star = -1
  let mark = 0
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++
      t++
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++
      mark = t
    } else if (star !== -1) {
      p = star + 1
      t = ++mark
    } else return false
  }
  while (pattern[p] === '*') p++
  return p === pattern.length
}

/** True when a pattern matches a run of path segments anywhere ("node_modules", "docs/private"), as restic does. */
export function isExcluded(relPath, patterns, { ignoreCase = process.platform === 'win32' } = {}) {
  const fold = ignoreCase ? s => s.toLowerCase() : s => s
  const segments = slashes(relPath).split('/').map(fold)
  return resticPatterns(patterns).some(pattern => {
    const parts = fold(pattern).split('/')
    for (let start = 0; start + parts.length <= segments.length; start++)
      if (parts.every((part, i) => glob(part, segments[start + i]))) return true
    return false
  })
}

export function isGit(root) {
  try {
    execFileSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], { stdio: 'pipe', windowsHide: true })
    return true
  } catch {
    return false
  }
}

function claudeFiles(root) {
  const files = []
  if (existsSync(join(root, 'CLAUDE.md'))) files.push(join(root, 'CLAUDE.md'))
  const dir = join(root, '.claude')
  if (existsSync(dir))
    for (const entry of readdirSync(dir, { recursive: true }))
      if (statSync(join(dir, entry)).isFile()) files.push(join(dir, entry))
  return files
}

/** Files tail itself writes for a moment (apply.js temp copies): never part of a version. */
export const INTERNAL_EXCLUDED = ['*.tail-????????']

/**
 * The restic input for one workspace root: `paths` (a whole folder) or `filesFrom` (a file list), with
 * `iexcludes` (letter case ignored: the secrets list always, everything on Windows) and `excludes`.
 */
export async function selectFiles({ root, mode, excludes }) {
  const always = resticPatterns([...ALWAYS_EXCLUDED, ...INTERNAL_EXCLUDED])
  const own = resticPatterns(excludes)
  const windows = process.platform === 'win32'
  const out = { iexcludes: windows ? [...always, ...own] : always, excludes: windows ? [] : own }
  if (mode === 'full' || (mode === 'claude-untracked' && !isGit(root))) return { paths: [root], ...out }
  const files = claudeFiles(root)
  if (mode === 'claude-untracked') {
    const listed = execFileSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'utf8', windowsHide: true })
    for (const rel of listed.split('\0').filter(Boolean)) files.push(join(root, rel))
  }
  const kept = [...new Set(files)].filter(file => !isExcluded(file.slice(root.length + 1), allPatterns(out)))
  return { filesFrom: kept, ...out }
}

/** Every pattern of a selection, for the checks tail does itself. */
export const allPatterns = sel => [...(sel.iexcludes ?? []), ...(sel.excludes ?? [])]

/** Files git tracks in `root` (forward slashes), or an empty set outside git. */
export function trackedFiles(root) {
  if (!isGit(root)) return new Set()
  const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true })
  return new Set(out.split('\0').filter(Boolean))
}
