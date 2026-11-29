import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import { HttpError } from './http.js'

const SESSION_TTL_MS = 12 * 60 * 60_000

export const newToken = () => randomBytes(32).toString('base64url')
export const newId = () => randomBytes(16).toString('base64url')
export const hashToken = token => createHash('sha256').update(token).digest('hex')

export function createUser(db, name, { roleId = 'user', status = 'active', passwordHash = null } = {}) {
  const id = newId()
  db.prepare('INSERT INTO users (id, name, created_at, role_id, status, password_hash) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, name, Date.now(), roleId, status, passwordHash)
  return id
}

/** A new browser session; `pending2fa` sessions only reach the second sign-in step. */
export function createSession(db, userId, now = Date.now(), { pending2fa = false } = {}) {
  const token = newToken()
  const csrf = newToken()
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, csrf, pending_2fa, last_seen) VALUES (?, ?, ?, ?, ?, ?)')
    .run(hashToken(token), userId, now + (pending2fa ? 10 * 60_000 : SESSION_TTL_MS), csrf, pending2fa ? 1 : 0, now)
  return { token, csrf }
}

export function cookie(req, name) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=')
    if (key === name) return value.join('=')
  }
  return null
}

/** The session behind the request (pending or full), or 401. Full sessions slide forward with use. */
export function sessionFromRequest(db, req, now = Date.now()) {
  const token = cookie(req, 'tail_session')
  const row =
    token &&
    db.prepare(`SELECT s.token_hash, s.user_id, s.expires_at, s.csrf, s.pending_2fa FROM sessions s
      JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND u.status = 'active'`).get(hashToken(token))
  if (!row || row.expires_at < now) throw new HttpError(401, 'login_required')
  if (!row.pending_2fa) db.prepare('UPDATE sessions SET expires_at = ?, last_seen = ? WHERE token_hash = ?')
    .run(now + SESSION_TTL_MS, now, row.token_hash)
  return { userId: row.user_id, csrf: row.csrf, pending2fa: row.pending_2fa === 1, tokenHash: row.token_hash }
}

export function sessionUser(db, req, now = Date.now()) {
  const session = sessionFromRequest(db, req, now)
  if (session.pending2fa) throw new HttpError(401, 'login_required')
  return session.userId
}

/** A full session, plus the CSRF double-submit check on anything that is not a read. */
export function browserUser(db, req, now = Date.now()) {
  const session = sessionFromRequest(db, req, now)
  if (session.pending2fa) throw new HttpError(401, 'login_required')
  if (!['GET', 'HEAD'].includes(req.method)) checkCsrf(req, session.csrf)
  return session.userId
}

export function checkCsrf(req, expected) {
  const given = Buffer.from(String(req.headers['x-csrf-token'] ?? ''))
  const want = Buffer.from(String(expected ?? ''))
  if (!expected || given.length !== want.length || !timingSafeEqual(given, want)) throw new HttpError(403, 'csrf')
}

const MAX_AGE = SESSION_TTL_MS / 1000

/** Adds cookies to those already set on this response. */
export function appendCookies(res, cookies) {
  const current = res.getHeader('set-cookie') ?? []
  res.setHeader('set-cookie', [...(Array.isArray(current) ? current : [current]), ...cookies])
}

export function setSessionCookies(res, { token, csrf }, secure) {
  const tail = `; Path=/; SameSite=Lax; Max-Age=${MAX_AGE}${secure ? '; Secure' : ''}`
  appendCookies(res, [`tail_session=${token}; HttpOnly${tail}`, `tail_csrf=${csrf}${tail}`])
}

export function clearSessionCookies(res, secure) {
  const tail = `; Path=/; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
  appendCookies(res, [`tail_session=; HttpOnly${tail}`, `tail_csrf=${tail}`])
}

function bearer(req) {
  const header = req.headers.authorization ?? ''
  if (header.startsWith('Bearer ')) return header.slice(7)
  if (header.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
    return decoded.slice(decoded.indexOf(':') + 1)
  }
  return null
}

/** The device behind the request: Bearer token, or the Basic password restic sends. */
export function deviceFromRequest(db, req, now = Date.now()) {
  const token = bearer(req)
  const row =
    token &&
    db.prepare(`SELECT d.id, d.user_id, d.name, u.status FROM devices d JOIN users u ON u.id = d.user_id
      WHERE d.token_hash = ? AND d.revoked_at IS NULL AND u.status != 'disabled'`).get(hashToken(token))
  if (!row) throw new HttpError(401, 'device_unknown')
  // An account in the trash: its PCs keep their pairing (a 401 would make them forget it), so a restore brings them back.
  if (row.status === 'deleted') throw new HttpError(403, 'account_deleted')
  db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').run(now, row.id)
  // restic sends no version; the plugin does, on every call.
  const version = req.headers['x-tail-client']
  if (typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version))
    db.prepare('UPDATE devices SET client_version = ? WHERE id = ?').run(version, row.id)
  return { id: row.id, user_id: row.user_id, name: row.name }
}

const shared = new Map()

// shortcut: in-memory, per server instance; fine for one container, move it to the db if it ever runs replicas.
export function rateLimit(key, max, windowMs, now = Date.now(), buckets = shared) {
  const recent = (buckets.get(key) ?? []).filter(at => at > now - windowMs)
  if (recent.length >= max) throw new HttpError(429, 'slow_down')
  recent.push(now)
  buckets.set(key, recent)
  if (buckets.size > 10_000) buckets.clear()
}
