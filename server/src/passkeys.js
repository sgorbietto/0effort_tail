// Passkeys (WebAuthn) with user verification: registering from the profile and signing in. A verified passkey is
// already two factors, so it skips the TOTP step.

import { createHmac, timingSafeEqual } from 'node:crypto'

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'

import { appendCookies, cookie, sessionFromRequest } from './auth.js'
import { HttpError, readJson, reply } from './http.js'
import { methodAllowed, signIn } from './login.js'
import { seal, unseal } from './secret.js'
import { getSettings } from './settings.js'

const CHALLENGE_MS = 5 * 60_000

/** The relying party: the public URL when set, else the address the browser used. */
export function party(db, req) {
  const origin = getSettings(db).publicUrl ? new URL(getSettings(db).publicUrl).origin : `http://${req.headers.host}`
  return { origin, rpID: new URL(origin).hostname }
}

export function registerPasskeys(r, { db, now, browserRoute, serverKey }) {
  const sign = text => createHmac('sha256', serverKey).update(text).digest('base64url')
  const used = new Map() // challenge → expiry: a login challenge works once

  browserRoute('POST', '/api/passkeys/register/options', async ({ req, userId }) => {
    if (!methodAllowed(db, userId, 'passkey')) throw new HttpError(403, 'method_not_allowed')
    const user = db.prepare('SELECT name FROM users WHERE id = ?').get(userId)
    const existing = db.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?').all(userId)
    const options = await generateRegistrationOptions({
      rpName: getSettings(db).siteName,
      rpID: party(db, req).rpID,
      userName: user.name,
      userID: new TextEncoder().encode(userId),
      attestationType: 'none',
      excludeCredentials: existing.map(p => ({ id: p.id, transports: JSON.parse(p.transports ?? '[]') })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    })
    db.prepare('UPDATE sessions SET challenge = ? WHERE token_hash = ?')
      .run(seal(serverKey, `webauthn:${options.challenge}`), sessionFromRequest(db, req, now()).tokenHash)
    return options
  })

  browserRoute('POST', '/api/passkeys/register', async ({ req, userId }) => {
    const session = sessionFromRequest(db, req, now())
    const stored = db.prepare('SELECT challenge FROM sessions WHERE token_hash = ?').get(session.tokenHash)?.challenge
    const challenge = stored ? unseal(serverKey, stored) : ''
    if (!challenge.startsWith('webauthn:')) throw new HttpError(409, 'not_started')
    db.prepare('UPDATE sessions SET challenge = NULL WHERE token_hash = ?').run(session.tokenHash)
    const body = await readJson(req)
    const { origin, rpID } = party(db, req)
    let result
    try {
      result = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: challenge.slice(9),
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      })
    } catch {
      throw new HttpError(422, 'bad_passkey')
    }
    if (!result.verified) throw new HttpError(422, 'bad_passkey')
    const { credential } = result.registrationInfo
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 64) : 'Passkey'
    db.prepare('INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(credential.id, userId, Buffer.from(credential.publicKey).toString('base64url'), credential.counter,
        JSON.stringify(credential.transports ?? []), name, now())
    return reply(201, { id: credential.id })
  })

  browserRoute('GET', '/api/passkeys', ({ userId }) =>
    db.prepare('SELECT id, name, created_at AS createdAt FROM passkeys WHERE user_id = ? ORDER BY created_at').all(userId)
      .map(row => ({ ...row })))

  browserRoute('PUT', '/api/passkeys/:id', async ({ req, params, userId }) => {
    const { name } = await readJson(req)
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(422, 'bad_input')
    db.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?').run(name.trim().slice(0, 64), params.id, userId)
  })

  browserRoute('DELETE', '/api/passkeys/:id', ({ params, userId }) => {
    db.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').run(params.id, userId)
  })

  r.add('POST', '/api/login/passkey/options', async ({ req, res }) => {
    const options = await generateAuthenticationOptions({ rpID: party(db, req).rpID, userVerification: 'required' })
    const value = `${options.challenge}.${now() + CHALLENGE_MS}`
    appendCookies(res, [`tail_challenge=${value}.${sign(value)}; HttpOnly; Path=/api/login; SameSite=Lax; Max-Age=300`])
    return options
  })

  r.add('POST', '/api/login/passkey', async ({ req, res }) => {
    const [challenge, expires, mac] = String(cookie(req, 'tail_challenge') ?? '').split('.')
    const expected = sign(`${challenge}.${expires}`)
    const fresh = mac && mac.length === expected.length && timingSafeEqual(Buffer.from(mac), Buffer.from(expected))
    for (const [c, until] of used) if (until < now()) used.delete(c)
    if (!fresh || Number(expires) < now() || used.has(challenge)) throw new HttpError(401, 'bad_login')
    used.set(challenge, Number(expires))
    const { response } = await readJson(req)
    const passkey = typeof response?.id === 'string' && db.prepare('SELECT * FROM passkeys WHERE id = ?').get(response.id)
    const user = passkey && db.prepare("SELECT id FROM users WHERE id = ? AND status = 'active'").get(passkey.user_id)
    if (!user) throw new HttpError(401, 'bad_login')
    if (!methodAllowed(db, user.id, 'passkey')) throw new HttpError(403, 'method_not_allowed')
    const { origin, rpID } = party(db, req)
    let result
    try {
      result = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: passkey.id,
          publicKey: Buffer.from(passkey.public_key, 'base64url'),
          counter: passkey.counter,
          transports: JSON.parse(passkey.transports ?? '[]'),
        },
      })
    } catch {
      throw new HttpError(401, 'bad_login')
    }
    if (!result.verified) throw new HttpError(401, 'bad_login')
    db.prepare('UPDATE passkeys SET counter = ? WHERE id = ?').run(result.authenticationInfo.newCounter, passkey.id)
    appendCookies(res, ['tail_challenge=; HttpOnly; Path=/api/login; SameSite=Lax; Max-Age=0'])
    signIn(db, res, user.id, now())
    return { next: 'done' }
  })
}
