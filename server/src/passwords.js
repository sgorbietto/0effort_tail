import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const derive = promisify(scrypt)
const N = 32768
const R = 8
const P = 1
const LENGTH = 32
// scrypt needs 128 * N * r bytes; the default 32 MiB cap is exactly that, so give it room.
const MAXMEM = 64 * 1024 * 1024

export async function hashPassword(password) {
  const salt = randomBytes(16)
  const hash = await derive(password, salt, LENGTH, { N, r: R, p: P, maxmem: MAXMEM })
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${hash.toString('base64url')}`
}

export async function verifyPassword(password, stored) {
  const [kind, n, r, p, salt, hash] = String(stored ?? '').split('$')
  if (kind !== 'scrypt' || !hash) return false
  const expected = Buffer.from(hash, 'base64url')
  const actual = await derive(password, Buffer.from(salt, 'base64url'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: MAXMEM,
  })
  return timingSafeEqual(actual, expected)
}

export const passwordProblem = password =>
  typeof password !== 'string' || password.length < 8 ? 'too_short' : password.length > 1024 ? 'too_long' : null
