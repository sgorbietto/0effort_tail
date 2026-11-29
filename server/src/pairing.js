// Linking a device to an account: a one-time code, the device's public key, and the workspace key sealed
// for that key in the browser. The server never sees the key in clear.

import { PAIR_TTL_MS, newCode, normalizeCode } from '../../shared/protocol.js'
import { hashToken, newId, newToken, rateLimit } from './auth.js'
import { HttpError, readJson, reply } from './http.js'
import { verifyPassword } from './passwords.js'
import { limitOf } from './roles.js'

export function text(value, max) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) throw new HttpError(422, 'bad_input')
  return value
}

const box = (value, fields) => {
  if (!value || typeof value !== 'object') throw new HttpError(422, 'bad_input')
  return Object.fromEntries(fields.map(f => [f, text(value[f], 4096)]))
}

const clientIp = (req, header) => (header && req.headers[header]) || req.socket.remoteAddress

/** Hourly: pairings past their expiry (with an hour of grace) are deleted, approved or not. */
export function purgePairings(db, now = Date.now()) {
  return Number(db.prepare('DELETE FROM pairings WHERE expires_at < ?').run(now - 3600_000).changes)
}

export function registerPairing(r, { db, now, browserRoute, ipHeader, buckets }) {
  const byCode = code =>
    db.prepare('SELECT * FROM pairings WHERE code = ? AND expires_at > ?').get(normalizeCode(code), now())

  browserRoute('PUT', '/api/vault', async ({ req, userId }) => {
    const body = await readJson(req)
    const vault = {
      iterations: Number.isInteger(body.iterations) && body.iterations >= 100_000 ? body.iterations : null,
      salt: text(body.salt, 64),
      byPassphrase: box(body.byPassphrase, ['iv', 'ct']),
      recoverySalt: text(body.recoverySalt, 64),
      byRecovery: box(body.byRecovery, ['iv', 'ct']),
    }
    if (!vault.iterations) throw new HttpError(422, 'bad_input')
    const ifMatch = req.headers['if-match']
    if (ifMatch !== undefined) {
      // A new passphrase (or a recovery) re-wraps the same key: only over the version the browser read, with the
      // account password (a stolen session alone cannot), and never touching the recovery wrap, so the recovery
      // code always still opens the key whatever a re-wrap stored.
      const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId)
      if (user?.password_hash && !(await verifyPassword(String(body.password ?? ''), user.password_hash)))
        throw new HttpError(403, 'bad_password')
      const row = db.prepare('SELECT record FROM vaults WHERE user_id = ?').get(userId)
      const old = row && JSON.parse(row.record)
      if (old && (old.recoverySalt !== vault.recoverySalt || JSON.stringify(old.byRecovery) !== JSON.stringify(vault.byRecovery)))
        throw new HttpError(409, 'recovery_locked')
      const done = db.prepare('UPDATE vaults SET record = ?, version = version + 1 WHERE user_id = ? AND version = ?')
        .run(JSON.stringify(vault), userId, Number(ifMatch))
      if (done.changes === 0) throw new HttpError(412, 'vault_changed')
      return
    }
    const done = db.prepare('INSERT OR IGNORE INTO vaults (user_id, record) VALUES (?, ?)').run(userId, JSON.stringify(vault))
    if (done.changes === 0) throw new HttpError(409, 'vault_exists')
  })

  browserRoute('GET', '/api/vault', ({ req, userId }) => {
    const row = db.prepare('SELECT record, version FROM vaults WHERE user_id = ?').get(userId)
    if (!row) throw new HttpError(404, 'no_vault')
    return { ...JSON.parse(row.record), version: row.version }
  })

  browserRoute('POST', '/api/pairings', ({ req, userId }) => {
    const code = newCode()
    const expires = now() + PAIR_TTL_MS
    db.prepare('INSERT INTO pairings (id, user_id, code, expires_at) VALUES (?, ?, ?, ?)').run(newId(), userId, code, expires)
    return reply(201, { code, expires_at: expires })
  })

  r.add('POST', '/api/pair', async ({ req }) => {
    rateLimit(`pair:${clientIp(req, ipHeader)}`, 10, 60_000, now(), buckets)
    const body = await readJson(req)
    const name = text(body.name, 64)
    const publicKey = text(body.public_key, 128)
    const secret = newToken()
    let row
    if (body.code !== undefined) {
      row = byCode(text(body.code, 16))
      if (!row || row.device_pubkey) throw new HttpError(404, 'invalid_code')
    } else {
      row = { id: newId(), code: newCode() }
      db.prepare('INSERT INTO pairings (id, code, expires_at) VALUES (?, ?, ?)').run(row.id, row.code, now() + PAIR_TTL_MS)
    }
    db.prepare('UPDATE pairings SET device_name = ?, device_pubkey = ?, poll_secret_hash = ? WHERE id = ?')
      .run(name, publicKey, hashToken(secret), row.id)
    return reply(201, { pair_id: row.id, poll_secret: secret, code: row.code })
  })

  browserRoute('GET', '/api/pairings/:code', ({ req, params, userId }) => {
    const row = byCode(params.code)
    if (!row) throw new HttpError(404, 'invalid_code')
    if (row.user_id && row.user_id !== userId) throw new HttpError(404, 'invalid_code')
    if (!row.device_pubkey) return reply(202, { state: 'waiting' })
    return { pair_id: row.id, device_name: row.device_name, public_key: row.device_pubkey }
  })

  browserRoute('POST', '/api/pair/:id/approve', async ({ req, params, userId }) => {
    const sealed = box((await readJson(req)).sealed_key, ['epk', 'iv', 'ct'])
    const limit = limitOf(db, userId, 'max_devices')
    if (limit !== null) {
      // Approved pairings not yet picked up count too: approving several at once must not slip past the limit.
      const used = db.prepare(`SELECT (SELECT COUNT(*) FROM devices WHERE user_id = ? AND revoked_at IS NULL AND kind = 'pc')
        + (SELECT COUNT(*) FROM pairings WHERE user_id = ? AND approved_at IS NOT NULL AND delivered_at IS NULL AND expires_at > ?) AS n`)
        .get(userId, userId, now()).n
      if (used >= limit) throw new HttpError(409, 'device_limit')
    }
    const done = db
      .prepare(`UPDATE pairings SET sealed = ?, approved_at = ?, user_id = ?
        WHERE id = ? AND (user_id = ? OR user_id IS NULL) AND device_pubkey IS NOT NULL AND approved_at IS NULL AND expires_at > ?`)
      .run(JSON.stringify(sealed), now(), userId, params.id, userId, now())
    if (done.changes === 0) throw new HttpError(404, 'invalid_code')
  })

  r.add('GET', '/api/pair/:id', ({ req, params }) => {
    const row = db.prepare('SELECT * FROM pairings WHERE id = ?').get(params.id)
    const secret = req.headers['x-poll-secret']
    if (!row || !row.poll_secret_hash || typeof secret !== 'string' || hashToken(secret) !== row.poll_secret_hash)
      throw new HttpError(404, 'not_found')
    if (row.delivered_at) throw new HttpError(410, 'gone')
    if (row.expires_at <= now()) throw new HttpError(410, 'expired')
    if (!row.approved_at) return reply(202, { state: 'pending' })
    // The token exists only from here on: it is never stored in clear, not even while waiting.
    const deviceId = newId()
    const token = newToken()
    const claimed = db
      .prepare('UPDATE pairings SET delivered_at = ?, device_id = ? WHERE id = ? AND delivered_at IS NULL')
      .run(now(), deviceId, row.id)
    if (claimed.changes === 0) throw new HttpError(410, 'gone')
    db.prepare('INSERT INTO devices (id, user_id, name, pubkey, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(deviceId, row.user_id, row.device_name, row.device_pubkey, hashToken(token), now())
    const account = db.prepare('SELECT name FROM users WHERE id = ?').get(row.user_id)?.name ?? null
    return { state: 'approved', device_id: deviceId, token, sealed_key: JSON.parse(row.sealed), user_id: row.user_id, account }
  })
}
