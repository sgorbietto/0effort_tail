import assert from 'node:assert/strict'
import { test } from 'node:test'

import { hashPassword, passwordProblem, verifyPassword } from '../../server/src/passwords.js'
import { newBackupCodes, newTotpSecret, otpauthUrl, totp, useBackupCode, verifyTotp } from '../../server/src/totp.js'

// RFC 6238 appendix B, SHA-1, secret "12345678901234567890" (base32 below); the last 6 digits of each 8-digit value.
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const VECTORS = [
  [59, '287082'],
  [1111111109, '081804'],
  [1111111111, '050471'],
  [1234567890, '005924'],
  [2000000000, '279037'],
]

test('TOTP matches the RFC 6238 vectors', () => {
  for (const [seconds, code] of VECTORS) assert.equal(totp(RFC_SECRET, seconds * 1000), code, String(seconds))
})

test('a code from the step before or after verifies, two steps away does not', () => {
  const now = 1_700_000_000_000
  const secret = newTotpSecret()
  assert.match(secret, /^[A-Z2-7]{32}$/)
  assert.ok(verifyTotp(secret, totp(secret, now - 30_000), now))
  assert.ok(verifyTotp(secret, totp(secret, now + 30_000), now))
  assert.ok(!verifyTotp(secret, totp(secret, now - 60_000), now))
  assert.ok(!verifyTotp(secret, '12345', now))
  assert.match(otpauthUrl(secret, 'sam', 'tail'), /^otpauth:\/\/totp\/tail:sam\?secret=[A-Z2-7]+&issuer=tail&period=30&digits=6$/)
})

test('passwords: scrypt hash verifies only the right password; under 8 characters is too short', async () => {
  const stored = await hashPassword('correct horse battery')
  assert.match(stored, /^scrypt\$32768\$8\$1\$/)
  assert.equal(await verifyPassword('correct horse battery', stored), true)
  assert.equal(await verifyPassword('wrong', stored), false)
  assert.equal(await verifyPassword('x', 'garbage'), false)
  assert.equal(passwordProblem('short'), 'too_short')
  assert.equal(passwordProblem('1234567'), 'too_short')
  assert.equal(passwordProblem('12345678'), null)
  assert.equal(passwordProblem('long enough pw'), null)
})

test('ten backup codes, each usable once', () => {
  const { codes, hashes } = newBackupCodes()
  assert.equal(codes.length, 10)
  assert.match(codes[0], /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/)
  const left = useBackupCode(hashes, codes[3].toLowerCase())
  assert.equal(left.length, 9)
  assert.equal(useBackupCode(left, codes[3]), null)
  assert.equal(useBackupCode(hashes, 'AAAAA-AAAAA'), null)
})
