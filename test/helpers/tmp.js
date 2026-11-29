import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A fresh temp dir removed when the test ends. */
export function tmp(t, prefix = 'tail-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
    } catch {} // still held by a background upload the test started (slow Windows PCs): the OS temp folder takes it
  })
  return dir
}
