// Puts a restored tree in place file by file: the workspace folder is Claude's working directory, which Windows
// will not let anyone rename. Running it again after a failure finishes the job.

import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

import { slashes } from './paths.js'
import { isExcluded } from './select.js'

const TEMP = /[.]tail-[0-9a-f]{8}$/
const GIT_OBJECT = /(^|[\\/])[.]git[\\/]objects[\\/]/

function files(root, dir = root, out = new Map(), skip = () => false) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    const rel = relative(root, path)
    if (skip(rel)) continue
    if (entry.isDirectory()) files(root, path, out, skip)
    else if (entry.isFile()) out.set(rel, statSync(path))
  }
  return out
}

/**
 * rmSync, also for read-only files: VS Code's Node (Electron) refuses them with EPERM where plain Node does not, and
 * git makes its objects read-only. On a refusal the files are made writable and the removal tried once more.
 */
export function remove(path, options = {}) {
  const opts = { force: true, ...options }
  try {
    rmSync(path, opts)
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error
    const writable = p => {
      try {
        chmodSync(p, 0o666)
        if (statSync(p).isDirectory()) for (const name of readdirSync(p)) writable(join(p, name))
      } catch {}
    }
    writable(path)
    rmSync(path, opts)
  }
}

function replace(from, to, copy) {
  mkdirSync(dirname(to), { recursive: true })
  const temp = `${to}.tail-${randomBytes(4).toString('hex')}` // matches TEMP and INTERNAL_EXCLUDED
  try {
    copy(from, temp)
    const st = statSync(from)
    utimesSync(temp, st.atime, st.mtime)
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temp, to)
        return
      } catch (error) {
        // A file another program has open (an editor, an indexer) frees up after a moment.
        if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
        // A read-only file (git makes its packs read-only) cannot be replaced on Windows until it is writable.
        if (attempt === 0)
          try {
            chmodSync(to, 0o666)
          } catch {}
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
      }
    }
  } finally {
    remove(temp)
  }
}

/**
 * Makes `dest` hold the files of `src`. Files matching `protect` are never touched in `dest` (secrets, dependency
 * folders: they are not in versions), nor those in `keep` (relative, forward slashes). Files missing from `src` are
 * deleted only with `deletions`, and only those `deletable(rel)` accepts.
 */
/** Every file under `root` (relative, with forward slashes), .git left out. */
export const existingFiles = root => new Set([...files(root, root, new Map(), rel => rel === '.git').keys()].map(slashes))

export async function applyTree(src, dest, { protect, deletions, deletable = () => true, keep = new Set(), copy = copyFileSync }) {
  // Temp copies left by an apply that was killed.
  for (const rel of files(dest).keys()) if (TEMP.test(rel)) remove(join(dest, rel))
  const wanted = files(src)
  const present = files(dest, dest, new Map(), rel => isExcluded(rel, protect, { ignoreCase: true }))
  for (const [rel, st] of wanted) {
    if (isExcluded(rel, protect, { ignoreCase: true }) || keep.has(slashes(rel))) continue
    const have = present.get(rel)
    // git's objects and packs are named by their content: same name and size is the same file, whatever its date.
    if (have && have.size === st.size && (GIT_OBJECT.test(rel) || Math.round(have.mtimeMs) === Math.round(st.mtimeMs))) continue
    replace(join(src, rel), join(dest, rel), copy)
  }
  if (!deletions) return
  // Windows and macOS file names ignore case: "README.md" was just overwritten by "Readme.md", it is not gone.
  const fold = ['win32', 'darwin'].includes(process.platform) ? rel => rel.toLowerCase() : rel => rel
  const kept = new Set([...wanted.keys()].map(fold))
  for (const rel of present.keys()) if (!kept.has(fold(rel)) && deletable(rel)) remove(join(dest, rel))
}
