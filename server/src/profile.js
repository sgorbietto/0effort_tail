// What a signed-in user changes about their own account: password, two-factor, language, deleting it.

import { sessionFromRequest } from './auth.js'
import { HttpError, readJson } from './http.js'
import { confirmTotp, startTotp } from './login.js'
import { hashPassword, passwordProblem, verifyPassword } from './passwords.js'
import { deleteUser } from './admin.js'
import { can } from './roles.js'

export function registerProfile(r, { db, now, browserRoute, serverKey }) {
  browserRoute('PUT', '/api/profile/password', async ({ req, userId }) => {
    const { current, next } = await readJson(req)
    const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId)
    // An account without a password (none can be made that way today) sets one without a current one.
    if (user.password_hash && !(await verifyPassword(String(current ?? ''), user.password_hash)))
      throw new HttpError(403, 'bad_password')
    const problem = passwordProblem(next)
    if (problem) throw new HttpError(422, problem)
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(next), userId)
  })

  browserRoute('POST', '/api/profile/2fa/start', ({ req }) => startTotp(db, sessionFromRequest(db, req, now()), serverKey))

  browserRoute('POST', '/api/profile/2fa/confirm', async ({ req }) => ({
    backupCodes: await confirmTotp(db, req, sessionFromRequest(db, req, now()), serverKey, now()),
  }))

  // My account into the trash: the password confirms it; an admin can restore it for 7 days.
  browserRoute('DELETE', '/api/profile', async ({ req, userId }) => {
    const { password } = await readJson(req)
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId)
    if (user.password_hash && !(await verifyPassword(String(password ?? ''), user.password_hash)))
      throw new HttpError(403, 'bad_password')
    deleteUser(db, user, now())
  })

  browserRoute('DELETE', '/api/profile/2fa', async ({ req, userId }) => {
    if (can(db, userId, 'login.require_2fa')) throw new HttpError(409, '2fa_required')
    const { password } = await readJson(req)
    const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId)
    if (user.password_hash && !(await verifyPassword(String(password ?? ''), user.password_hash)))
      throw new HttpError(403, 'bad_password')
    db.prepare('UPDATE users SET totp_secret = NULL, backup_codes = NULL WHERE id = ?').run(userId)
  })

  // null: follow the system (light or dark as the device prefers).
  browserRoute('PUT', '/api/profile/theme', async ({ req, userId }) => {
    const { theme } = await readJson(req)
    if (![null, 'light', 'dark'].includes(theme)) throw new HttpError(422, 'bad_input')
    db.prepare('UPDATE users SET theme = ? WHERE id = ?').run(theme, userId)
  })

  browserRoute('PUT', '/api/profile/language', async ({ req, userId }) => {
    const { language } = await readJson(req)
    if (!['en', 'it'].includes(language)) throw new HttpError(422, 'bad_input')
    db.prepare('UPDATE users SET language = ? WHERE id = ?').run(language, userId)
  })
}
