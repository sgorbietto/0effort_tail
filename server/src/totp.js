// Time-based one-time passwords (RFC 6238: HMAC-SHA1, 30 s, 6 digits) and single-use backup codes.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import { normalizeCode, randomSymbols } from '../../shared/protocol.js'

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const STEP_MS = 30_000

function base32(bytes) {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

function unbase32(text) {
  let bits = 0
  let value = 0
  const out = []
  for (const char of text.replace(/=+$/, '').toUpperCase()) {
    const index = BASE32.indexOf(char)
    if (index === -1) throw new Error('not base32')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export const newTotpSecret = () => base32(randomBytes(20))

export function totp(secret, ms) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(ms / STEP_MS)))
  const mac = createHmac('sha1', unbase32(secret)).update(counter).digest()
  const offset = mac[mac.length - 1] & 15
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

export function verifyTotp(secret, code, ms) {
  if (!/^\d{6}$/.test(String(code))) return false
  const given = Buffer.from(String(code))
  return [-1, 0, 1].some(step => timingSafeEqual(Buffer.from(totp(secret, ms + step * STEP_MS)), given))
}

export const otpauthUrl = (secret, account, issuer) =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&period=30&digits=6`

const hashCode = code => createHash('sha256').update(normalizeCode(code)).digest('hex')

export function newBackupCodes() {
  const codes = Array.from({ length: 10 }, () => randomSymbols(10).replace(/^(.{5})/, '$1-'))
  return { codes, hashes: codes.map(hashCode) }
}

/** The remaining hashes once `code` is spent, or null when it is not one of them. */
export function useBackupCode(hashes, code) {
  const hash = hashCode(String(code))
  return hashes.includes(hash) ? hashes.filter(h => h !== hash) : null
}
