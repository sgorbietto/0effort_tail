// The encryption passphrase, in the browser only: create the vault, open it, re-wrap the same key under a new
// passphrase (change or recovery), seal the key for one PC. The passphrase never leaves this page.

import { api, get } from './api.js'
import { createVault, deriveKek, fromB64, openVault, sealFor, toB64, wrap } from '/shared/crypto.js'

export { WrongSecretError } from '/shared/crypto.js'

export async function readVault() {
  try {
    return await get('/api/vault')
  } catch (error) {
    if (error.status === 404) return null
    throw error
  }
}

export async function makeVault(passphrase) {
  const { vault, recoveryCode } = await createVault(passphrase)
  await api('PUT', '/api/vault', vault)
  return recoveryCode
}

/** Opens with the passphrase or the recovery code, then stores the same key under `next`. */
export async function rewrap(vault, secret, kind, next, password) {
  const key = await openVault(vault, secret, kind)
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const record = {
    iterations: vault.iterations,
    salt: toB64(salt),
    byPassphrase: await wrap(await deriveKek(next, salt, vault.iterations), key),
    recoverySalt: vault.recoverySalt,
    byRecovery: vault.byRecovery,
    password,
  }
  const res = await fetch('/api/vault', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'if-match': String(vault.version),
      'x-csrf-token': /(?:^|; )tail_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? '',
    },
    body: JSON.stringify(record),
  })
  if (!res.ok) throw Object.assign(new Error('vault'), { code: (await res.json().catch(() => ({}))).code ?? 'generic', status: res.status })
}

export async function sealForPc(vault, passphrase, publicKey) {
  return sealFor(publicKey, await openVault(vault, passphrase, 'passphrase'))
}

/** A rough strength score 0–4 for the meter: length first, then variety. */
export function strength(text) {
  if (text.length < 12) return 0
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^\w\s]/, /\s/].filter(re => re.test(text)).length
  return Math.min(4, 1 + Math.floor((text.length - 12) / 6) + Math.max(0, kinds - 2))
}

export { fromB64 }
