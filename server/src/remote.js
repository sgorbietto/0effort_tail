// Remote sessions: Claude Code in a container on a runner, driven from the dashboard (spec:
// docs/specs/2026-11-14-remote-sessions-design.md).
//
// A runner is a machine with Docker that connects out to this server (it needs no open port). The admin adds it with
// a one-time code and approves it once the fingerprint of its key matches what the runner printed. To start a
// session the owner's browser seals the workspace key and their Claude token for that runner's key: the server
// relays the blob, it can never open it. The container then is a device of the owner for that workspace only (a
// token that dies with the session): it takes the workspace, runs Claude, saves a version after every turn and gives
// the lock back at the end. The chat goes both ways sealed with the workspace key, so the server only relays it.

import { existsSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizeCode, newCode } from '../../shared/protocol.js'
import { hashToken, newId, newToken, rateLimit } from './auth.js'
import { HANDLED, HttpError, readJson, reply } from './http.js'
import { text } from './pairing.js'
import { can, isAdmin, limitOf } from './roles.js'
import { getSettings } from './settings.js'

const POLL_MS = 50_000 // under Cloudflare's 100 s
const ONLINE_MS = 70_000
const CODE_TTL_MS = 30 * 60_000
const DELIVER_TIMEOUT_MS = 10 * 60_000 // a runner that never picks a session up
const READY_TIMEOUT_MS = 20 * 60_000 // building the image the first time, then the workspace download
const KILL_AFTER_MS = 3 * 60_000 // asked to stop, still there: the runner kills the container
const GONE_AFTER_MS = 90_000 // delivered, but the runner no longer lists its container
const KEEP_MESSAGES_MS = 24 * 3600_000
const MAX_BOX = 64 * 1024
const MAX_MESSAGES = 20_000 // per session and direction
const ACTIVE = "('starting', 'running', 'stopping')"
const DEFAULT_IDLE_MINUTES = 30

const clientIp = (req, header) => (header && req.headers[header]) || req.socket.remoteAddress

function bearer(req) {
  const header = req.headers.authorization ?? ''
  return header.startsWith('Bearer ') ? header.slice(7) : null
}

const int = (v, min, max) => {
  if (!Number.isInteger(v) || v < min || v > max) throw new HttpError(422, 'bad_input')
  return v
}

const sealedBox = v => {
  if (!v || typeof v !== 'object') throw new HttpError(422, 'bad_input')
  const out = {}
  for (const f of Object.keys(v)) {
    if (!['epk', 'iv', 'ct'].includes(f) || typeof v[f] !== 'string' || v[f].length > MAX_BOX) throw new HttpError(422, 'bad_input')
    out[f] = v[f]
  }
  if (!out.iv || !out.ct) throw new HttpError(422, 'bad_input')
  return out
}

/** Wake-ups for long polls: several waiters per key (two tabs on one chat). */
function createWaiters() {
  const map = new Map()
  return {
    wait(key, wake) {
      if (!map.has(key)) map.set(key, new Set())
      map.get(key).add(wake)
      return () => map.get(key)?.delete(wake)
    },
    wake(key) {
      for (const wake of map.get(key) ?? []) wake()
    },
  }
}

/** Holds the request until `ready()` has something or `ms` pass; a closed request ends the wait. */
function hold(req, waiters, key, ms, ready) {
  const now = ready()
  if (now) return now
  return new Promise(resolve => {
    let stop = () => {}
    const done = value => {
      clearTimeout(timer)
      stop()
      resolve(value)
    }
    const timer = setTimeout(() => done(ready() ?? null), Math.min(Math.max(ms, 0), POLL_MS))
    stop = waiters.wait(key, () => {
      const value = ready()
      if (value) done(value)
    })
    req.on('close', () => done(HANDLED))
  })
}

export function registerRemote(r, deps) {
  const { db, now, browserRoute, ipHeader, buckets, device, events } = deps
  const waiters = createWaiters()
  const enabled = () => getSettings(db).remote?.enabled === true
  const adminOnly = userId => {
    if (!isAdmin(db, userId)) throw new HttpError(403, 'forbidden')
  }
  const online = runner => runner.status === 'active' && runner.last_seen && now() - runner.last_seen < ONLINE_MS
  const usedOn = runnerId =>
    db.prepare(`SELECT COUNT(*) AS sessions, COALESCE(SUM(vcpu), 0) AS vcpu, COALESCE(SUM(ram_mb), 0) AS ram_mb
      FROM remote_sessions WHERE runner_id = ? AND status IN ${ACTIVE}`).get(runnerId)
  const usedBy = userId =>
    db.prepare(`SELECT COUNT(*) AS sessions, COALESCE(SUM(vcpu), 0) AS vcpu, COALESCE(SUM(ram_mb), 0) AS ram_mb
      FROM remote_sessions WHERE user_id = ? AND status IN ${ACTIVE}`).get(userId)
  const free = runner => {
    const used = usedOn(runner.id)
    return { sessions: runner.max_sessions - used.sessions, vcpu: runner.vcpu - used.vcpu, ram_mb: runner.ram_mb - used.ram_mb }
  }

  /** Ends a session: its device token dies, the lock it held goes, and its pages hear of it. */
  function end(session, status, message = null) {
    const done = db
      .prepare(`UPDATE remote_sessions SET status = ?, message = COALESCE(?, message), ended_at = ?, sealed = NULL
        WHERE id = ? AND status IN ${ACTIVE}`)
      .run(status, message, now(), session.id)
    if (done.changes === 0) return
    if (session.device_id) {
      db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), session.device_id)
      db.prepare('DELETE FROM locks WHERE device_id = ?').run(session.device_id)
    }
    waiters.wake(`out:${session.id}`)
    waiters.wake(`in:${session.id}`)
    events.publish({ userId: session.user_id, topic: 'remote' })
    events.publish({ userId: session.user_id, topic: 'workspaces' })
  }

  /** Sessions that can no longer go anywhere: never picked up, never ready, or their runner is gone. */
  function sweep() {
    for (const s of db.prepare(`SELECT * FROM remote_sessions WHERE status IN ${ACTIVE}`).all()) {
      if (!s.delivered_at && now() - s.created_at > DELIVER_TIMEOUT_MS) end(s, 'failed', 'runner_offline')
      else if (s.delivered_at && !s.ready_at && now() - s.delivered_at > READY_TIMEOUT_MS) end(s, 'failed', 'start_timeout')
    }
    db.prepare(`DELETE FROM remote_messages WHERE session_id IN
      (SELECT id FROM remote_sessions WHERE status NOT IN ${ACTIVE} AND ended_at < ?)`).run(now() - KEEP_MESSAGES_MS)
    db.prepare(`DELETE FROM remote_sessions WHERE status NOT IN ${ACTIVE} AND ended_at < ?`).run(now() - 30 * 24 * 3600_000)
  }

  function runnerFromRequest(req) {
    const token = bearer(req)
    const row = token && db.prepare("SELECT * FROM runners WHERE token_hash = ? AND status IN ('registered', 'active')").get(hashToken(token))
    if (!row) throw new HttpError(401, 'runner_unknown')
    db.prepare('UPDATE runners SET last_seen = ? WHERE id = ?').run(now(), row.id)
    return { ...row, last_seen: now() }
  }

  const ownSession = (id, userId) => {
    const s = db.prepare('SELECT * FROM remote_sessions WHERE id = ? AND user_id = ?').get(id, userId)
    if (!s) throw new HttpError(404, 'not_found')
    return s
  }
  const deviceSession = (id, req) => {
    const dev = device(req)
    const s = db.prepare(`SELECT * FROM remote_sessions WHERE id = ? AND device_id = ?`).get(id, dev.id)
    if (!s) throw new HttpError(404, 'not_found')
    return s
  }
  const messages = (sessionId, direction, after) =>
    db.prepare('SELECT seq, blob FROM remote_messages WHERE session_id = ? AND direction = ? AND seq > ? ORDER BY seq LIMIT 500')
      .all(sessionId, direction, after)
      .map(m => ({ seq: m.seq, box: JSON.parse(m.blob) }))
  function append(sessionId, direction, boxes) {
    const last = db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM remote_messages WHERE session_id = ? AND direction = ?').get(sessionId, direction).n
    if (last + boxes.length > MAX_MESSAGES) throw new HttpError(409, 'too_many_messages')
    const insert = db.prepare('INSERT INTO remote_messages (session_id, seq, direction, blob, created_at) VALUES (?, ?, ?, ?, ?)')
    boxes.forEach((box, i) => insert.run(sessionId, last + i + 1, direction, JSON.stringify(box), now()))
    waiters.wake(`${direction}:${sessionId}`)
    return last + boxes.length
  }

  // ---------- the admin: runners ----------
  const runnerView = row => ({
    id: row.id,
    name: row.name,
    status: row.status,
    publicKey: row.pubkey,
    vcpu: row.vcpu,
    ramMb: row.ram_mb,
    maxSessions: row.max_sessions,
    place: row.place === 'remote' ? 'remote' : 'local', // where the admin said it runs: which commands to show
    host: row.host ? JSON.parse(row.host) : null,
    lastSeen: row.last_seen,
    online: Boolean(online(row)),
    codeExpiresAt: row.status === 'waiting' ? row.code_expires_at : null,
    used: usedOn(row.id),
  })
  const runnerBody = body => ({
    name: text(typeof body.name === 'string' ? body.name.trim() : '', 64),
    vcpu: int(body.vcpu, 1, 1024),
    ram_mb: int(body.ram_mb, 512, 4 * 1024 * 1024),
    max_sessions: int(body.max_sessions, 1, 1000),
    where: body.where === 'remote' ? 'remote' : 'local',
  })

  // For a runner on this machine: the Tail Server's own git checkout, to copy it from with no GitHub access (the
  // repository may be private), and the user owning it (the copy runs as that user). null in the Docker image.
  browserRoute('GET', '/api/runners/setup', ({ userId }) => {
    adminOnly(userId)
    const repo = fileURLToPath(new URL('../..', import.meta.url)).replace(/[/\\]+$/, '')
    if (!existsSync(join(repo, '.git'))) return { local: null }
    const own = statSync(repo).uid === process.getuid?.()
    return { local: { repo, user: own ? userInfo().username : null } }
  })

  browserRoute('GET', '/api/runners', ({ userId }) => {
    adminOnly(userId)
    sweep()
    return db.prepare('SELECT * FROM runners ORDER BY created_at').all().map(runnerView)
  })

  browserRoute('POST', '/api/runners', async ({ req, userId }) => {
    adminOnly(userId)
    const b = runnerBody(await readJson(req))
    const id = newId()
    const code = newCode()
    db.prepare(`INSERT INTO runners (id, name, code_hash, code_expires_at, status, vcpu, ram_mb, max_sessions, created_at, place)
      VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?)`).run(id, b.name, hashToken(code), now() + CODE_TTL_MS, b.vcpu, b.ram_mb, b.max_sessions, now(), b.where)
    return reply(201, { id, code, expiresAt: now() + CODE_TTL_MS })
  })

  // A new code for a runner that has not registered yet (the first one expired or got lost).
  browserRoute('POST', '/api/runners/:id/code', ({ params, userId }) => {
    adminOnly(userId)
    const code = newCode()
    const done = db.prepare("UPDATE runners SET code_hash = ?, code_expires_at = ? WHERE id = ? AND status = 'waiting'")
      .run(hashToken(code), now() + CODE_TTL_MS, params.id)
    if (done.changes === 0) throw new HttpError(404, 'not_found')
    return { code, expiresAt: now() + CODE_TTL_MS }
  })

  browserRoute('PUT', '/api/runners/:id', async ({ req, params, userId }) => {
    adminOnly(userId)
    const b = runnerBody(await readJson(req))
    const done = db.prepare('UPDATE runners SET name = ?, vcpu = ?, ram_mb = ?, max_sessions = ? WHERE id = ?')
      .run(b.name, b.vcpu, b.ram_mb, b.max_sessions, params.id)
    if (done.changes === 0) throw new HttpError(404, 'not_found')
  })

  // Only once the admin has seen the same fingerprint on the runner and here.
  browserRoute('POST', '/api/runners/:id/approve', ({ params, userId }) => {
    adminOnly(userId)
    const done = db.prepare("UPDATE runners SET status = 'active' WHERE id = ? AND status = 'registered'").run(params.id)
    if (done.changes === 0) throw new HttpError(404, 'not_found')
    waiters.wake(`runner:${params.id}`)
  })

  browserRoute('DELETE', '/api/runners/:id', ({ params, userId }) => {
    adminOnly(userId)
    const row = db.prepare('SELECT id FROM runners WHERE id = ?').get(params.id)
    if (!row) throw new HttpError(404, 'not_found')
    for (const s of db.prepare(`SELECT * FROM remote_sessions WHERE runner_id = ? AND status IN ${ACTIVE}`).all(row.id)) end(s, 'failed', 'runner_removed')
    db.prepare('DELETE FROM runners WHERE id = ?').run(row.id)
    waiters.wake(`runner:${row.id}`)
  })

  // ---------- the runner ----------
  r.add('POST', '/api/runner/register', async ({ req }) => {
    rateLimit(`runner:${clientIp(req, ipHeader)}`, 10, 60_000, now(), buckets)
    const body = await readJson(req)
    const code = normalizeCode(text(body.code, 16))
    const publicKey = text(body.public_key, 128)
    const h = body.host ?? {}
    const host = {
      cpus: Number.isInteger(h.cpus) ? h.cpus : null,
      ramMb: Number.isInteger(h.ram_mb) ? h.ram_mb : null,
      docker: typeof h.docker === 'string' ? h.docker.slice(0, 64) : null,
      name: typeof h.name === 'string' ? h.name.slice(0, 64) : null,
    }
    const row = db.prepare("SELECT id, name FROM runners WHERE code_hash = ? AND status = 'waiting' AND code_expires_at > ?").get(hashToken(code), now())
    if (!row) throw new HttpError(404, 'invalid_code')
    const token = newToken()
    db.prepare("UPDATE runners SET pubkey = ?, token_hash = ?, host = ?, status = 'registered', code_hash = NULL, last_seen = ? WHERE id = ?")
      .run(publicKey, hashToken(token), JSON.stringify(host), now(), row.id)
    events.publish({ userId: null, topic: 'runners' })
    return reply(201, { runner_id: row.id, name: row.name, token })
  })

  /**
   * The runner's long poll. It lists the session containers it has, so the server can tell one that is gone; it gets
   * the sessions to start (each with its device token, made here and stored only hashed) and those to kill.
   */
  r.add('GET', '/api/runner/jobs', async ({ req, res, url }) => {
    const runner = runnerFromRequest(req)
    const running = new Set((url.searchParams.get('running') ?? '').split(',').filter(Boolean))
    const ready = () => {
      const row = db.prepare('SELECT * FROM runners WHERE id = ?').get(runner.id)
      if (!row) return { status: 'removed' }
      if (row.status !== 'active') return null
      sweep()
      for (const s of db.prepare(`SELECT * FROM remote_sessions WHERE runner_id = ? AND status IN ${ACTIVE} AND delivered_at IS NOT NULL`).all(runner.id))
        if (!running.has(s.id) && now() - s.delivered_at > GONE_AFTER_MS) end(s, s.status === 'stopping' ? 'ended' : 'failed', s.status === 'stopping' ? null : 'container_gone')
      const kill = db
        .prepare(`SELECT id FROM remote_sessions WHERE runner_id = ? AND status = 'stopping' AND stop_at < ?`)
        .all(runner.id, now() - KILL_AFTER_MS)
        .map(s => s.id)
      const jobs = []
      for (const s of db.prepare(`SELECT s.*, w.code, w.name AS ws_name FROM remote_sessions s JOIN workspaces w ON w.id = s.workspace_id
          WHERE s.runner_id = ? AND s.status = 'starting' AND s.delivered_at IS NULL ORDER BY s.created_at`).all(runner.id)) {
        const deviceId = newId()
        const token = newToken()
        const claimed = db.prepare('UPDATE remote_sessions SET delivered_at = ?, device_id = ?, sealed = NULL WHERE id = ? AND delivered_at IS NULL')
          .run(now(), deviceId, s.id)
        if (claimed.changes === 0) continue
        const name = `${row.name} · remote`
        db.prepare("INSERT INTO devices (id, user_id, name, pubkey, token_hash, created_at, kind) VALUES (?, ?, ?, '', ?, ?, 'remote')")
          .run(deviceId, s.user_id, name, hashToken(token), now())
        jobs.push({
          session_id: s.id,
          sealed: JSON.parse(s.sealed),
          device: { device_id: deviceId, token, name, user_id: s.user_id },
          workspace: { id: s.workspace_id, code: s.code, name: s.ws_name },
          vcpu: s.vcpu,
          ram_mb: s.ram_mb,
          idle_minutes: s.idle_minutes,
          force: s.force === 1,
        })
      }
      return jobs.length || kill.length ? { status: 'active', jobs, kill } : null
    }
    const out = await hold(req, waiters, `runner:${runner.id}`, Number(url.searchParams.get('wait') ?? POLL_MS), ready)
    if (out === HANDLED || res.writableEnded || res.destroyed) return HANDLED
    if (out) return out
    const row = db.prepare('SELECT status FROM runners WHERE id = ?').get(runner.id)
    return { status: row?.status ?? 'removed', jobs: [], kill: [] }
  })

  // The runner tells how a session's container ended.
  r.add('POST', '/api/runner/sessions/:id', async ({ req, params }) => {
    const runner = runnerFromRequest(req)
    const body = await readJson(req)
    const s = db.prepare('SELECT * FROM remote_sessions WHERE id = ? AND runner_id = ?').get(params.id, runner.id)
    if (!s) throw new HttpError(404, 'not_found')
    const message = typeof body.message === 'string' ? body.message.slice(0, 500) : null
    end(s, body.ok === true ? 'ended' : 'failed', message)
  })

  // ---------- the container (a device of the owner, for this session only) ----------
  r.add('POST', '/api/remote-relay/:id/ready', ({ req, params }) => {
    const s = deviceSession(params.id, req)
    db.prepare("UPDATE remote_sessions SET status = 'running', ready_at = ? WHERE id = ? AND status = 'starting'").run(now(), s.id)
    waiters.wake(`out:${s.id}`)
    events.publish({ userId: s.user_id, topic: 'remote' })
  })

  r.add('GET', '/api/remote-relay/:id/inbox', async ({ req, res, url, params }) => {
    const s = deviceSession(params.id, req)
    const after = Number(url.searchParams.get('after') ?? 0) || 0
    const ready = () => {
      const row = db.prepare('SELECT status FROM remote_sessions WHERE id = ?').get(s.id)
      const list = messages(s.id, 'in', after)
      const stop = row?.status !== 'starting' && row?.status !== 'running'
      return list.length || stop ? { messages: list, stop } : null
    }
    const out = await hold(req, waiters, `in:${s.id}`, Number(url.searchParams.get('wait') ?? POLL_MS), ready)
    if (out === HANDLED || res.writableEnded || res.destroyed) return HANDLED
    return out ?? { messages: [], stop: false }
  })

  r.add('POST', '/api/remote-relay/:id/outbox', async ({ req, params }) => {
    const s = deviceSession(params.id, req)
    const body = await readJson(req, 1024 * 1024)
    if (!Array.isArray(body.boxes) || body.boxes.length === 0 || body.boxes.length > 100) throw new HttpError(422, 'bad_input')
    return { seq: append(s.id, 'out', body.boxes.map(sealedBox)) }
  })

  // ---------- the owner ----------
  const limits = userId =>
    isAdmin(db, userId)
      ? { sessions: null, vcpu: null, ramMb: null }
      : { sessions: limitOf(db, userId, 'remote_max_sessions'), vcpu: limitOf(db, userId, 'remote_max_vcpu'), ramMb: limitOf(db, userId, 'remote_max_ram_mb') }
  const sessionView = s => ({
    id: s.id,
    status: s.status,
    message: s.message,
    vcpu: s.vcpu,
    ramMb: s.ram_mb,
    idleMinutes: s.idle_minutes,
    createdAt: s.created_at,
    readyAt: s.ready_at,
    endedAt: s.ended_at,
    workspace: { id: s.workspace_id, code: s.code, name: s.ws_name },
    runner: { id: s.runner_id, name: s.runner_name, publicKey: s.pubkey },
  })
  const sessionsOf = (where, ...args) =>
    db.prepare(`SELECT s.*, w.code, w.name AS ws_name, r.name AS runner_name, r.pubkey FROM remote_sessions s
      JOIN workspaces w ON w.id = s.workspace_id LEFT JOIN runners r ON r.id = s.runner_id WHERE ${where} ORDER BY s.created_at DESC`).all(...args).map(sessionView)

  // What the workspace page needs: is the feature on for this person, the runners with their free room, the limits.
  browserRoute('GET', '/api/me/remote', ({ userId }) => {
    sweep()
    const allowed = enabled() && can(db, userId, 'remote.sessions')
    const user = db.prepare('SELECT claude_token FROM users WHERE id = ?').get(userId)
    return {
      enabled: enabled(),
      allowed,
      limits: limits(userId),
      used: usedBy(userId),
      runners: allowed
        ? db.prepare("SELECT * FROM runners WHERE status = 'active' ORDER BY name").all().map(r => ({ id: r.id, name: r.name, publicKey: r.pubkey, online: Boolean(online(r)), free: free(r) }))
        : [],
      secrets: user?.claude_token ? JSON.parse(user.claude_token) : null,
      sessions: sessionsOf(`s.user_id = ? AND (s.status IN ${ACTIVE} OR s.ended_at > ?)`, userId, now() - KEEP_MESSAGES_MS),
    }
  })

  // The Claude token (and an optional GitHub token), sealed in the browser with the owner's key.
  browserRoute('PUT', '/api/profile/remote-secrets', async ({ req, userId }) => {
    const box = sealedBox((await readJson(req)).box)
    db.prepare('UPDATE users SET claude_token = ? WHERE id = ?').run(JSON.stringify(box), userId)
  })
  browserRoute('DELETE', '/api/profile/remote-secrets', ({ userId }) => {
    db.prepare('UPDATE users SET claude_token = NULL WHERE id = ?').run(userId)
  })

  browserRoute('POST', '/api/workspaces/:id/remote', async ({ req, params, userId }) => {
    if (!enabled()) throw new HttpError(409, 'remote_sessions_off')
    if (!can(db, userId, 'remote.sessions')) throw new HttpError(403, 'forbidden')
    // Only the owner: the key that opens the workspace is theirs.
    const ws = db.prepare("SELECT id FROM workspaces WHERE (id = ? OR code = upper(?)) AND user_id = ? AND status = 'active'").get(params.id, params.id, userId)
    if (!ws) throw new HttpError(404, 'not_found')
    const body = await readJson(req)
    const vcpu = int(body.vcpu, 1, 1024)
    const ramMb = int(body.ram_mb, 512, 4 * 1024 * 1024)
    const sealed = sealedBox(body.sealed)
    if (!sealed.epk) throw new HttpError(422, 'bad_input')
    const runner = db.prepare('SELECT * FROM runners WHERE id = ?').get(String(body.runner_id ?? ''))
    if (!runner || !online(runner)) throw new HttpError(409, 'runner_offline')
    if (db.prepare(`SELECT 1 FROM remote_sessions WHERE workspace_id = ? AND status IN ${ACTIVE}`).get(ws.id)) throw new HttpError(409, 'remote_busy')
    const lock = db.prepare(`SELECT d.name FROM locks l JOIN devices d ON d.id = l.device_id WHERE l.workspace_id = ? AND l.expires_at > ?`).get(ws.id, now())
    if (lock && body.force !== true) throw new HttpError(409, 'locked', { device: lock.name })
    // The role's limits (the admin has none, but still chooses), then what the runner has left.
    const mine = limits(userId)
    const used = usedBy(userId)
    if (mine.sessions !== null && used.sessions + 1 > mine.sessions) throw new HttpError(409, 'limit_sessions', { limit: mine.sessions })
    if (mine.vcpu !== null && used.vcpu + vcpu > mine.vcpu) throw new HttpError(409, 'limit_vcpu', { left: mine.vcpu - used.vcpu })
    if (mine.ramMb !== null && used.ram_mb + ramMb > mine.ramMb) throw new HttpError(409, 'limit_ram', { left: mine.ramMb - used.ram_mb })
    const room = free(runner)
    if (room.sessions < 1 || room.vcpu < vcpu || room.ram_mb < ramMb) throw new HttpError(409, 'runner_full', { free: room })
    const idle = limitOf(db, userId, 'remote_idle_minutes') ?? DEFAULT_IDLE_MINUTES
    const id = newId()
    db.prepare(`INSERT INTO remote_sessions (id, user_id, workspace_id, runner_id, vcpu, ram_mb, idle_minutes, force, sealed, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?)`)
      .run(id, userId, ws.id, runner.id, vcpu, ramMb, Math.max(1, idle), body.force === true ? 1 : 0, JSON.stringify(sealed), now())
    waiters.wake(`runner:${runner.id}`)
    events.publish({ userId, topic: 'remote' })
    return reply(201, { id })
  })

  browserRoute('GET', '/api/remote/:id', ({ params, userId }) => {
    ownSession(params.id, userId)
    return sessionsOf('s.id = ?', params.id)[0]
  })

  // The chat as the container wrote it, sealed: the page opens it with the key. Long poll while nothing is new.
  browserRoute('GET', '/api/remote/:id/events', async ({ req, res, url, params, userId }) => {
    const s = ownSession(params.id, userId)
    const after = Number(url.searchParams.get('after') ?? 0) || 0
    const status = () => db.prepare('SELECT status, message FROM remote_sessions WHERE id = ?').get(s.id)
    const first = status()
    const ready = () => {
      const list = messages(s.id, 'out', after)
      const now = status()
      return list.length || now.status !== first.status ? { messages: list, ...now } : null
    }
    const wait = url.searchParams.get('wait') === '0' ? 0 : 25_000
    const out = await hold(req, waiters, `out:${s.id}`, wait, ready)
    if (out === HANDLED || res.writableEnded || res.destroyed) return HANDLED
    return out ?? { messages: [], ...status() }
  })

  browserRoute('POST', '/api/remote/:id/input', async ({ req, params, userId }) => {
    const s = ownSession(params.id, userId)
    if (s.status !== 'starting' && s.status !== 'running') throw new HttpError(409, 'session_over')
    const box = sealedBox((await readJson(req, 256 * 1024)).box)
    return reply(201, { seq: append(s.id, 'in', [box]) })
  })

  // The container saves a last version, gives the lock back and goes; killed if it is still there 3 minutes later.
  browserRoute('POST', '/api/remote/:id/stop', ({ params, userId }) => {
    const s = ownSession(params.id, userId)
    if (s.status === 'starting' && !s.delivered_at) return end(s, 'ended', 'stopped')
    db.prepare(`UPDATE remote_sessions SET status = 'stopping', stop_at = ? WHERE id = ? AND status IN ('starting', 'running')`).run(now(), s.id)
    waiters.wake(`in:${s.id}`)
    waiters.wake(`out:${s.id}`)
  })
}
