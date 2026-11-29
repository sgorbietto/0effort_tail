import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { createServer as netServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ensureBinary } from '../../client/binaries.js'
import { createApp } from '../../server/src/app.js'
import { createSession, createUser, hashToken, newId, newToken } from '../../server/src/auth.js'
import { openDb } from '../../server/src/db.js'

export const BIN = fileURLToPath(new URL('../../.bin', import.meta.url))

export const freePort = () =>
  new Promise(resolve => {
    const s = netServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

async function restServer(t, data, appendOnly) {
  const bin = await ensureBinary('rest-server', { dir: BIN })
  const port = await freePort()
  const args = ['--no-auth', '--path', data, '--listen', `127.0.0.1:${port}`, ...(appendOnly ? ['--append-only'] : [])]
  const child = spawn(bin, args, { stdio: 'ignore' })
  t.after(() => child.kill())
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) return `http://127.0.0.1:${port}`
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error('rest-server did not start')
}

/** A Tail Server on a random port with a temp db; `withRestic` also runs both rest-servers. Stopped after the test. */
export async function startServer(t, { withRestic = false, providers } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tail-server-'))
  const db = openDb(join(dir, 'tail.db'))
  const resticData = join(dir, 'restic')
  mkdirSync(resticData)
  const clock = { offset: 0 }
  const deps = { db, resticData, dataDir: dir, providers, now: () => Date.now() + clock.offset }
  if (withRestic) {
    deps.resticUrl = await restServer(t, resticData, true)
    deps.resticFullUrl = await restServer(t, resticData, false)
  }
  const app = createApp(deps)
  const server = createServer(app)
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  let open = true
  const stop = () => {
    if (!open) return Promise.resolve()
    open = false
    server.closeAllConnections()
    return new Promise(r => server.close(r))
  }
  t.after(async () => {
    await stop()
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return {
    url: `http://127.0.0.1:${port}`,
    db,
    dir,
    advance: ms => (clock.offset += ms),
    stop,
    restart: () => {
      open = true
      return new Promise(r => server.listen(port, '127.0.0.1', r))
    },
    browserRoutes: app.browserRoutes,
    /** A signed-in browser: its cookie carries the session and the CSRF cookie (client() echoes it as a header). */
    userSession(name, { role = 'user' } = {}) {
      const userId = db.prepare('SELECT id FROM users WHERE name = ?').get(name)?.id ?? createUser(db, name, { roleId: role })
      const { token, csrf } = createSession(db, userId, deps.now())
      return { userId, csrf, cookie: `tail_session=${token}; tail_csrf=${csrf}` }
    },
    addDevice(userId, name) {
      const id = newId()
      const token = newToken()
      db.prepare('INSERT INTO devices (id, user_id, name, pubkey, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, userId, name, '', hashToken(token), Date.now())
      return { id, token }
    },
  }
}
