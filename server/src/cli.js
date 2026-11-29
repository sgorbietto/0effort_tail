// Way back in for whoever runs the server, when nobody can sign in (a lost password and a lost phone, or the only
// admin locked): `docker compose exec tail node server/src/cli.js reset-link <username> [--clear-2fa]`.

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { hashToken, newToken } from './auth.js'
import { openDb } from './db.js'
import { getSettings } from './settings.js'

const RESET_MS = 24 * 3600_000

/** A one-time password reset link for `username` (24 hours); it also clears the lockout, and 2FA if asked. */
export function resetLink(db, username, { clear2fa = false, now = Date.now() } = {}) {
  const user = db.prepare("SELECT id FROM users WHERE name = ? AND status != 'deleted'").get(username)
  if (!user) throw new Error(`no user named "${username}"`)
  const token = newToken()
  db.prepare('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hashToken(token), user.id, now + RESET_MS)
  db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(user.id)
  if (clear2fa) db.prepare('UPDATE users SET totp_secret = NULL, backup_codes = NULL WHERE id = ?').run(user.id)
  return `${getSettings(db).publicUrl || 'http://localhost:8080'}/reset/${token}`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, username] = process.argv.slice(2)
  if (command !== 'reset-link' || !username) {
    console.log('usage: node server/src/cli.js reset-link <username> [--clear-2fa]')
    process.exit(1)
  }
  const db = openDb(process.env.TAIL_DB ?? join(process.env.TAIL_DATA ?? '/data', 'tail.db'))
  try {
    console.log(resetLink(db, username, { clear2fa: process.argv.includes('--clear-2fa') }))
  } catch (error) {
    console.log(error.message)
    process.exitCode = 1
  }
}
