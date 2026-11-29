// Signing in with a password, the second step (TOTP or a backup code), the forced 2FA setup a role can ask for,
// signing out, and "who am I" for the browser.

import { checkCsrf, clearSessionCookies, createSession, rateLimit, sessionFromRequest, setSessionCookies } from './auth.js'
import { HttpError, readJson } from './http.js'
import { hashPassword, verifyPassword } from './passwords.js'
import { PERMISSIONS, can, isAdmin, roleOf } from './roles.js'
import { seal, unseal } from './secret.js'
import { getSettings } from './settings.js'
import { clientIp, isSecure } from './setup.js'
import { newBackupCodes, newTotpSecret, otpauthUrl, useBackupCode, verifyTotp } from './totp.js'

const LOCK_MS = 15 * 60_000
const MAX_FAILURES = 5
// Wrong passwords lock the account and address that sent them; the account as a whole only after many, from
// anywhere, so someone who only knows a username cannot keep its owner out.
const ACCOUNT_MAX_FAILURES = 50
let dummyHash

/** One more failed attempt for this user; returns the lock end once it reaches `max` (five for the second step). */
export function recordFailure(db, userId, now, max = MAX_FAILURES) {
  // Incremented in SQL: parallel attempts each count, none reads a stale value.
  const { failed_logins: failures } = db.prepare('UPDATE users SET failed_logins = failed_logins + 1 WHERE id = ? RETURNING failed_logins').get(userId)
  if (failures < max) return null
  const until = now + LOCK_MS
  db.prepare('UPDATE users SET failed_logins = 0, locked_until = ? WHERE id = ?').run(until, userId)
  return until
}

/** Replaces the current (pending) session with a full one: a new token, so a pending cookie can never be promoted. */
export function signIn(db, res, userId, now, replacing) {
  if (replacing) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(replacing)
  db.prepare('UPDATE users SET last_login = ?, failed_logins = 0, locked_until = NULL WHERE id = ?').run(now, userId)
  setSessionCookies(res, createSession(db, userId, now), isSecure(db))
}

/**
 * After the first factor: signed in, or on to the 2FA code (or to setting it up, when the role requires it).
 * `provider`: GitHub, Google or OIDC. An identity can only be linked from a session that already passed this
 * account's 2FA, so its sign-in skips the code (the user's choice: the code again made the provider pointless).
 */
export function afterFirstFactor(db, res, user, now, { provider = false } = {}) {
  const needs = user.totp_secret ? (provider ? null : '2fa') : can(db, user.id, 'login.require_2fa') ? 'setup_2fa' : null
  if (!needs) {
    signIn(db, res, user.id, now)
    return { next: 'done' }
  }
  setSessionCookies(res, createSession(db, user.id, now, { pending2fa: true }), isSecure(db))
  return { next: needs }
}

export const methodAllowed = (db, userId, method) =>
  isAdmin(db, userId) && method === 'password'
    ? true
    : Boolean(getSettings(db).methods[method]) && can(db, userId, `login.${method}`)

/** Wrong passwords for one account from one address in the last 15 minutes; the lock end once there are five. */
function addressLock(buckets, key, now, fail = false) {
  const recent = (buckets.get(key) ?? []).filter(at => at > now - LOCK_MS)
  if (fail) recent.push(now)
  buckets.set(key, recent)
  return recent.length >= MAX_FAILURES ? recent[0] + LOCK_MS : null
}

function pendingSession(db, req, now) {
  const session = sessionFromRequest(db, req, now)
  if (!session.pending2fa) throw new HttpError(409, 'not_pending')
  checkCsrf(req, session.csrf)
  return session
}

export function registerLogin(r, deps) {
  const { db, now, browserRoute, ipHeader, buckets, serverKey } = deps

  r.add('POST', '/api/login', async ({ req, res }) => {
    const ip = clientIp(req, ipHeader)
    rateLimit(`login:${ip}`, 20, 60_000, now(), buckets)
    const { username, password } = await readJson(req)
    const user = typeof username === 'string' && db.prepare('SELECT * FROM users WHERE name = ?').get(username.toLowerCase())
    const pairKey = user && `pwfail:${user.id}:${ip}`
    const held = user && (user.locked_until > now() ? user.locked_until : addressLock(buckets, pairKey, now()))
    if (held) throw new HttpError(423, 'locked', { until: held })
    dummyHash ??= await hashPassword('timing equaliser')
    const ok = await verifyPassword(String(password ?? ''), user?.password_hash ?? dummyHash)
    if (!user || !ok || !user.password_hash) {
      const lock = user && (addressLock(buckets, pairKey, now(), true) ?? recordFailure(db, user.id, now(), ACCOUNT_MAX_FAILURES))
      if (lock) throw new HttpError(423, 'locked', { until: lock })
      throw new HttpError(401, 'bad_login')
    }
    buckets.delete(pairKey)
    if (user.status === 'pending') throw new HttpError(403, 'pending')
    if (user.status !== 'active') throw new HttpError(401, 'bad_login')
    if (!methodAllowed(db, user.id, 'password')) throw new HttpError(403, 'method_not_allowed')
    return afterFirstFactor(db, res, user, now())
  })

  r.add('POST', '/api/login/2fa', async ({ req, res }) => {
    const session = pendingSession(db, req, now())
    rateLimit(`2fa:${session.tokenHash}`, 10, 60_000, now(), buckets)
    rateLimit(`2fa-ip:${clientIp(req, ipHeader)}`, 30, 60_000, now(), buckets)
    // The body first, then the account's state: a request held open cannot keep guessing after a lock.
    const code = String((await readJson(req)).code ?? '').trim()
    if (!db.prepare('SELECT 1 FROM sessions WHERE token_hash = ?').get(session.tokenHash)) throw new HttpError(401, 'no_session')
    const user = db.prepare('SELECT id, totp_secret, backup_codes, locked_until FROM users WHERE id = ?').get(session.userId)
    const dropPending = () => db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(session.tokenHash)
    if (user.locked_until > now()) {
      dropPending()
      throw new HttpError(423, 'locked', { until: user.locked_until })
    }
    if (!user.totp_secret) throw new HttpError(409, 'setup_required')
    if (verifyTotp(unseal(serverKey, user.totp_secret), code, now())) {
      signIn(db, res, user.id, now(), session.tokenHash)
      return { next: 'done' }
    }
    const left = useBackupCode(JSON.parse(user.backup_codes ?? '[]'), code)
    // Spent only if nobody spent a code meanwhile: the same code never signs in twice.
    if (left && db.prepare('UPDATE users SET backup_codes = ? WHERE id = ? AND backup_codes IS ?').run(JSON.stringify(left), user.id, user.backup_codes).changes === 1) {
      signIn(db, res, user.id, now(), session.tokenHash)
      return { next: 'done' }
    }
    // Wrong codes count like wrong passwords: five lock the account, and a fresh sign-in does not reset them.
    const lock = recordFailure(db, user.id, now())
    if (lock) {
      dropPending()
      throw new HttpError(423, 'locked', { until: lock })
    }
    throw new HttpError(401, 'bad_code')
  })

  // A role that requires two-factor: the pending session sets it up, then is signed in.
  // Only for an account that has no second factor yet: otherwise the password alone could replace it.
  const setupSession = req => {
    const session = pendingSession(db, req, now())
    if (db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(session.userId).totp_secret)
      throw new HttpError(409, '2fa_already_set')
    return session
  }
  r.add('POST', '/api/login/2fa/setup', ({ req }) => startTotp(db, setupSession(req), serverKey))
  r.add('POST', '/api/login/2fa/setup/confirm', async ({ req, res }) => {
    const session = setupSession(req)
    const backupCodes = await confirmTotp(db, req, session, serverKey, now())
    signIn(db, res, session.userId, now(), session.tokenHash)
    return { backupCodes }
  })

  browserRoute('POST', '/api/logout', ({ req, res }) => {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sessionFromRequest(db, req, now()).tokenHash)
    clearSessionCookies(res, isSecure(db))
  })

  browserRoute('GET', '/api/session', ({ req, userId }) => {
    const user = db.prepare('SELECT id, name, language, theme, totp_secret FROM users WHERE id = ?').get(userId)
    const role = roleOf(db, userId)
    return {
      user: {
        id: user.id,
        username: user.name,
        language: user.language,
        theme: user.theme,
        role: { id: role.id, name: role.name },
        permissions: PERMISSIONS.filter(p => can(db, userId, p)),
        isAdmin: role.id === 'admin',
        twoFactor: Boolean(user.totp_secret),
      },
      csrf: sessionFromRequest(db, req, now()).csrf,
    }
  })
}

/** Keeps a new TOTP secret in the session until the user proves their app has it. */
export function startTotp(db, session, key) {
  const secret = newTotpSecret()
  db.prepare('UPDATE sessions SET challenge = ? WHERE token_hash = ?').run(seal(key, `totp:${secret}`), session.tokenHash)
  const user = db.prepare('SELECT name FROM users WHERE id = ?').get(session.userId)
  return { secret, otpauth: otpauthUrl(secret, user.name, getSettings(db).siteName) }
}

export async function confirmTotp(db, req, session, key, now) {
  const row = db.prepare('SELECT challenge FROM sessions WHERE token_hash = ?').get(session.tokenHash)
  const pending = row?.challenge ? unseal(key, row.challenge) : ''
  if (!pending.startsWith('totp:')) throw new HttpError(409, 'not_started')
  const secret = pending.slice(5)
  if (!verifyTotp(secret, String((await readJson(req)).code ?? '').trim(), now)) throw new HttpError(422, 'bad_code')
  const { codes, hashes } = newBackupCodes()
  db.prepare('UPDATE users SET totp_secret = ?, backup_codes = ? WHERE id = ?').run(seal(key, secret), JSON.stringify(hashes), session.userId)
  db.prepare('UPDATE sessions SET challenge = NULL WHERE token_hash = ?').run(session.tokenHash)
  return codes
}

