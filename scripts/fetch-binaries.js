// Puts the pinned restic and rest-server in .bin/ for the tests.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { ensureBinary } from '../client/binaries.js'

// Options: --only <name> (one of them), --dir <folder> (default .bin/ in the repo; the Docker image uses its own).
const arg = name => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined)
const dir = arg('--dir') ?? fileURLToPath(new URL('../.bin', import.meta.url))
for (const name of arg('--only') ? [arg('--only')] : ['restic', 'rest-server']) {
  const path = await ensureBinary(name, { dir })
  console.log(execFileSync(path, [name === 'restic' ? 'version' : '--version'], { encoding: 'utf8' }).trim())
}
