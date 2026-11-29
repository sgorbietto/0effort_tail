import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  WrongSecretError, createVault, newDeviceKeys, newRecoveryCode, openSealed, openVault, randomKey, sealFor,
} from '../../shared/crypto.js'

test('vault opens with the passphrase and with the recovery code, not with a wrong one', async () => {
  const { vault, key, recoveryCode } = await createVault('correct horse')
  assert.deepEqual(await openVault(vault, 'correct horse', 'passphrase'), key)
  assert.deepEqual(await openVault(vault, recoveryCode.toLowerCase(), 'recovery'), key)
  await assert.rejects(openVault(vault, 'wrong', 'passphrase'), WrongSecretError)
  assert.equal(vault.iterations, 600_000)
  assert.equal(key.length, 32)
})

test('a key sealed for one device opens only with that device key', async () => {
  const a = await newDeviceKeys()
  const b = await newDeviceKeys()
  const key = randomKey()
  const sealed = await sealFor(a.publicKey, key)
  assert.deepEqual(await openSealed(a.privateKey, sealed), key)
  await assert.rejects(openSealed(b.privateKey, sealed), WrongSecretError)
})

test('recovery code shape', () => {
  assert.match(newRecoveryCode(), /^([A-HJ-NP-Z2-9]{5}-){4}[A-HJ-NP-Z2-9]{5}$/)
})
