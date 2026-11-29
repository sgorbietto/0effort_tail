// What the files looked like at the last sync, to tell "nothing changed here" from local work.

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { allPatterns, isExcluded } from './select.js'

function walk(dir, root, excludes, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (isExcluded(relative(root, path), excludes)) continue
    if (entry.isDirectory()) walk(path, root, excludes, out)
    else if (entry.isFile()) {
      const st = statSync(path)
      out[path] = [st.size, Math.round(st.mtimeMs)]
    }
  }
}

/** Size and mtime of every file of a selection (the same shape `selectFiles` returns, plus the Claude dir). */
export async function scan(sel) {
  const { paths = [], filesFrom = [] } = sel
  const excludes = allPatterns(sel)
  const out = {}
  for (const root of paths) walk(root, root, excludes, out)
  for (const file of filesFrom) {
    if (!existsSync(file)) continue
    const st = statSync(file)
    if (st.isDirectory()) walk(file, file, excludes, out)
    else out[file] = [st.size, Math.round(st.mtimeMs)]
  }
  return out
}

export function differs(a, b) {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return true
  return keys.some(k => !b[k] || b[k][0] !== a[k][0] || b[k][1] !== a[k][1])
}
