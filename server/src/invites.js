// Ways in: invite links (always), self-registration waiting for approval (only when the admin opens it), and
// password reset links the admin hands out (there is no email).

import { createUser, hashToken, newId, newToken, rateLimit } from './auth.js'
import { HttpError, readJson, reply } from './http.js'
import { signIn } from './login.js'
import { hashPassword, passwordProblem } from './passwords.js'
import { isAdmin } from './roles.js'
import { getSettings } from './settings.js'
import { USERNAME, clientIp } from './setup.js'

const INVITE_MS = 7 * 24 * 3600_000
const RESET_MS = 24 * 3600_000

export function requireAdmin(db, userId) {
  if (!isAdmin(db, userId)) throw new HttpError(403, 'forbidden')
}

export const baseUrl = (db, req) => getSettings(db).publicUrl || `http://${req.headers.host}`

/** A valid new account's username and password hash, or the reason it is not. */
async function newAccount(db, body) {
  const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : ''
  if (!USERNAME.test(username)) throw new HttpError(422, 'bad_username')
  if (db.prepare('SELECT 1 FROM users WHERE name = ?').get(username)) throw new HttpError(409, 'username_taken')
  const problem = passwordProblem(body.password)
  if (problem) throw new HttpError(422, problem)
  return { username, passwordHash: await hashPassword(body.password) }
}

export function registerInvites(r, { db, now, browserRoute, ipHeader, buckets }) {
  const role = id => db.prepare('SELECT id, name FROM roles WHERE id = ?').get(id)
  const liveInvite = token =>
    db.prepare('SELECT i.*, r.name AS role_name FROM invites i JOIN roles r ON r.id = i.role_id WHERE i.token_hash = ?')
      .get(hashToken(token))

  browserRoute('POST', '/api/invites', async ({ req, userId }) => {
    requireAdmin(db, userId)
    const chosen = role((await readJson(req)).role)
    if (!chosen) throw new HttpError(422, 'bad_role')
    const id = newId()
    const token = newToken()
    db.prepare('INSERT INTO invites (id, token_hash, role_id, created_by, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, hashToken(token), chosen.id, userId, now() + INVITE_MS)
    return reply(201, { id, url: `${baseUrl(db, req)}/invite/${token}` })
  })

  browserRoute('GET', '/api/invites', ({ userId }) => {
    requireAdmin(db, userId)
    return db
      .prepare(`SELECT i.id, r.name AS role, i.expires_at AS expiresAt FROM invites i JOIN roles r ON r.id = i.role_id
        WHERE i.used_at IS NULL AND i.expires_at > ? ORDER BY i.expires_at`)
      .all(now())
      .map(row => ({ ...row }))
  })

  browserRoute('DELETE', '/api/invites/:id', ({ params, userId }) => {
    requireAdmin(db, userId)
    db.prepare('DELETE FROM invites WHERE id = ?').run(params.id)
  })

  r.add('GET', '/api/invites/:token', ({ params }) => {
    const invite = liveInvite(params.token)
    if (!invite) throw new HttpError(404, 'invite_gone')
    return { role: invite.role_name, valid: !invite.used_at && invite.expires_at > now() }
  })

  r.add('POST', '/api/invites/:token', async ({ req, res, params }) => {
    rateLimit(`join:${clientIp(req, ipHeader)}`, 10, 60_000, now(), buckets)
    const invite = liveInvite(params.token)
    if (!invite || invite.used_at || invite.expires_at <= now()) throw new HttpError(410, 'invite_gone')
    const body = await readJson(req)
    const account = await newAccount(db, body)
    const used = db.prepare('UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now(), invite.id)
    if (used.changes === 0) throw new HttpError(410, 'invite_gone')
    const userId = createUser(db, account.username, { roleId: invite.role_id, passwordHash: account.passwordHash })
    if (['en', 'it'].includes(body.language)) db.prepare('UPDATE users SET language = ? WHERE id = ?').run(body.language, userId)
    signIn(db, res, userId, now())
    return reply(201, { ok: true })
  })

  r.add('POST', '/api/register', async ({ req }) => {
    if (getSettings(db).entry !== 'invite+register') throw new HttpError(404, 'not_found')
    rateLimit(`register:${clientIp(req, ipHeader)}`, 5, 60_000, now(), buckets)
    const body = await readJson(req)
    const account = await newAccount(db, body)
    const userId = createUser(db, account.username, { roleId: null, status: 'pending', passwordHash: account.passwordHash })
    if (typeof body.message === 'string')
      db.prepare('UPDATE users SET message = ? WHERE id = ?').run(body.message.slice(0, 500), userId)
    return reply(202, { status: 'pending' })
  })

  browserRoute('GET', '/api/registrations', ({ userId }) => {
    requireAdmin(db, userId)
    return db
      .prepare("SELECT id, name AS username, message, created_at AS createdAt FROM users WHERE status = 'pending' ORDER BY created_at")
      .all()
      .map(row => ({ ...row }))
  })

  browserRoute('POST', '/api/registrations/:id/approve', async ({ req, params, userId }) => {
    requireAdmin(db, userId)
    const chosen = role((await readJson(req)).role)
    if (!chosen) throw new HttpError(422, 'bad_role')
    const done = db.prepare("UPDATE users SET status = 'active', role_id = ? WHERE id = ? AND status = 'pending'").run(chosen.id, params.id)
    if (done.changes === 0) throw new HttpError(404, 'not_found')
  })

  browserRoute('DELETE', '/api/registrations/:id', ({ params, userId }) => {
    requireAdmin(db, userId)
    db.prepare("DELETE FROM users WHERE id = ? AND status = 'pending'").run(params.id)
  })

  browserRoute('POST', '/api/users/:id/password-reset', ({ req, params, userId }) => {
    requireAdmin(db, userId)
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(params.id)) throw new HttpError(404, 'not_found')
    const token = newToken()
    db.prepare('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hashToken(token), params.id, now() + RESET_MS)
    return { url: `${baseUrl(db, req)}/reset/${token}` }
  })

  r.add('POST', '/api/password-reset/:token', async ({ req, params }) => {
    rateLimit(`reset:${clientIp(req, ipHeader)}`, 10, 60_000, now(), buckets)
    const row = db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(hashToken(params.token))
    if (!row || row.used_at || row.expires_at <= now()) throw new HttpError(410, 'reset_gone')
    const { password } = await readJson(req)
    const problem = passwordProblem(password)
    if (problem) throw new HttpError(422, problem)
    const used = db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').run(now(), row.token_hash)
    if (used.changes === 0) throw new HttpError(410, 'reset_gone')
    db.prepare('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?')
      .run(await hashPassword(password), row.user_id)
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id)
  })
}
