// The Tail Server process: everything lives under TAIL_DATA (default /data, the Docker volume). It runs the two
// rest-servers itself (append-only for devices, full for granted pruning) on local ports and restarts them if they
// stop, so one container is the whole install.

import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as netServer } from 'node:net'
import { join } from 'node:path'

import { ensureBinary } from '../../client/binaries.js'
import { purgeDeleted } from './admin.js'
import { expireSafetyCopies, purgeTrash } from './trash.js'
import { purgePairings } from './pairing.js'
import { createApp } from './app.js'
import { openDb } from './db.js'
import { ensureSetupCode } from './setup.js'
import { refreshPrices } from './prices.js'
import { purgeSshRequests } from './ssh.js'

const env = process.env
const host = env.TAIL_HOST ?? '127.0.0.1'
const port = Number(env.TAIL_PORT ?? 8080)
const dataDir = env.TAIL_DATA ?? '/data'
const resticData = env.RESTIC_DATA ?? join(dataDir, 'restic')
mkdirSync(resticData, { recursive: true })
const db = openDb(env.TAIL_DB ?? join(dataDir, 'tail.db'))

const freePort = () =>
  new Promise(resolve => {
    const s = netServer().listen(0, '127.0.0.1', () => {
      const { port: p } = s.address()
      s.close(() => resolve(p))
    })
  })

/** Starts rest-server on a fixed local port and starts it again whenever it exits. */
function supervise(bin, listen, appendOnly) {
  const args = ['--no-auth', '--path', resticData, '--listen', `127.0.0.1:${listen}`, ...(appendOnly ? ['--append-only'] : [])]
  const start = () => {
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'inherit'] })
    child.on('exit', code => {
      console.error(`rest-server (${appendOnly ? 'append-only' : 'full'}) stopped with ${code}; restarting`)
      setTimeout(start, 1000)
    })
  }
  start()
  return `http://127.0.0.1:${listen}`
}

let resticUrl = env.RESTIC_URL
let resticFullUrl = env.RESTIC_FULL_URL
if (!resticUrl || !resticFullUrl) {
  const bin = await ensureBinary('rest-server', { dir: env.TAIL_BIN_DIR ?? join(dataDir, 'bin') })
  resticUrl = supervise(bin, await freePort(), true)
  resticFullUrl = supervise(bin, await freePort(), false)
}

const app = createApp({
  db,
  dataDir,
  resticUrl,
  resticFullUrl,
  resticData,
  // Only behind a proxy that sets it (Cloudflare: cf-connecting-ip); anyone can send it otherwise.
  ipHeader: env.TAIL_CLIENT_IP_HEADER?.toLowerCase(),
})
createServer(app).listen(port, host, () => {
  console.log(`Tail Server on http://${host}:${port}`)
  const code = ensureSetupCode(db)
  if (code) console.log(`First-run code: ${code}`)
})

// Accounts deleted more than 7 days ago go for good, with their archive.
const purge = () => {
  purgeDeleted(db, resticData)
  purgeTrash(db)
  expireSafetyCopies(db)
  purgePairings(db)
  purgeSshRequests(db)
}
purge()
setInterval(purge, 3600_000).unref()

// Claude prices for the statistics, refreshed daily (TAIL_PRICES_URL empty: the built-in table only).
const prices = () => refreshPrices(dataDir, env.TAIL_PRICES_URL === undefined ? {} : { url: env.TAIL_PRICES_URL })
prices()
setInterval(prices, 24 * 3600_000).unref()
