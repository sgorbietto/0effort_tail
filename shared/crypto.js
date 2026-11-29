// Key handling shared by the browser (part 2) and the device: WebCrypto only, so the same file runs in both.

import { PBKDF2_ITERATIONS, normalizeCode, randomSymbols } from './protocol.js'

const subtle = globalThis.crypto.subtle
const AES = { name: 'AES-GCM', length: 256 }
const SEAL_INFO = new TextEncoder().encode('0effort-tail seal v1')

export class WrongSecretError extends Error {
  constructor() {
    super('wrong secret')
    this.name = 'WrongSecretError'
  }
}

export function toB64(bytes) {
  let s = ''
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromB64(text) {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(s, c => c.charCodeAt(0))
}

const random = n => globalThis.crypto.getRandomValues(new Uint8Array(n))

export const randomKey = () => random(32)

export async function deriveKek(secret, salt, iterations = PBKDF2_ITERATIONS) {
  const base = await subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveKey'])
  return subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base, AES, false, ['encrypt', 'decrypt'])
}

export async function wrap(kek, key) {
  const iv = random(12)
  return { iv: toB64(iv), ct: toB64(await subtle.encrypt({ name: 'AES-GCM', iv }, kek, key)) }
}

export async function unwrap(kek, box) {
  try {
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(box.iv) }, kek, fromB64(box.ct)))
  } catch {
    throw new WrongSecretError()
  }
}

export const newRecoveryCode = () => randomSymbols(25).match(/.{5}/g).join('-')

/** "ABCD-EFGH": 40 bits of the SHA-256 of a device public key, shown on the PC and on the approve page. */
export async function keyFingerprint(publicKey) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', fromB64(publicKey)))
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const symbols = Array.from(digest.slice(0, 8), b => alphabet[b & 31]).join('')
  return `${symbols.slice(0, 4)}-${symbols.slice(4)}`
}

export async function newDeviceKeys() {
  const pair = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])
  return {
    publicKey: toB64(await subtle.exportKey('raw', pair.publicKey)),
    privateKey: toB64(await subtle.exportKey('pkcs8', pair.privateKey)),
  }
}

async function sealKey(privateKey, publicKey, epk) {
  const bits = await subtle.deriveBits({ name: 'X25519', public: publicKey }, privateKey, 256)
  const ikm = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: epk, info: SEAL_INFO }, ikm, AES, false, ['encrypt', 'decrypt'])
}

const importPublic = raw => subtle.importKey('raw', raw, { name: 'X25519' }, true, [])

/** Encrypts `key` so that only the holder of the device private key matching `publicKey` can open it. */
export async function sealFor(publicKey, key) {
  const eph = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])
  const epk = new Uint8Array(await subtle.exportKey('raw', eph.publicKey))
  const aes = await sealKey(eph.privateKey, await importPublic(fromB64(publicKey)), epk)
  return { epk: toB64(epk), ...(await wrap(aes, key)) }
}

export async function openSealed(privateKey, sealed) {
  let aes
  try {
    const own = await subtle.importKey('pkcs8', fromB64(privateKey), { name: 'X25519' }, false, ['deriveBits'])
    const epk = fromB64(sealed.epk)
    aes = await sealKey(own, await importPublic(epk), epk)
  } catch {
    throw new WrongSecretError()
  }
  return unwrap(aes, sealed)
}

export async function createVault(passphrase) {
  const key = randomKey()
  const recoveryCode = newRecoveryCode()
  const salt = random(16)
  const recoverySalt = random(16)
  const vault = {
    iterations: PBKDF2_ITERATIONS,
    salt: toB64(salt),
    byPassphrase: await wrap(await deriveKek(passphrase, salt), key),
    recoverySalt: toB64(recoverySalt),
    byRecovery: await wrap(await deriveKek(normalizeCode(recoveryCode), recoverySalt), key),
  }
  return { vault, key, recoveryCode }
}

export async function openVault(vault, secret, kind) {
  const recovery = kind === 'recovery'
  const salt = fromB64(recovery ? vault.recoverySalt : vault.salt)
  const kek = await deriveKek(recovery ? normalizeCode(secret) : secret, salt, vault.iterations)
  return unwrap(kek, recovery ? vault.byRecovery : vault.byPassphrase)
}

// ---------- commands from the dashboard to a PC ----------
// Sealed in the browser with a key derived from the workspace key, which only the owner's browser (with the
// passphrase) and their PCs hold: the server relays a blob it can neither read nor forge. AES-GCM authenticates.
const COMMAND_INFO = new TextEncoder().encode('0effort-tail commands v1')

async function commandKey(key) {
  const base = await subtle.importKey('raw', key, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: COMMAND_INFO }, base, AES, false, ['encrypt', 'decrypt'])
}

/** {iv, ct} for `command` (a plain object) under the workspace key. */
export async function sealCommand(key, command) {
  const iv = random(12)
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, await commandKey(key), new TextEncoder().encode(JSON.stringify(command)))
  return { iv: toB64(iv), ct: toB64(ct) }
}

/** The command in `box`; throws WrongSecretError when it was not sealed with this key or was changed. */
export async function openCommand(key, box) {
  try {
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(box.iv) }, await commandKey(key), fromB64(box.ct))
    return JSON.parse(new TextDecoder().decode(plain))
  } catch {
    throw new WrongSecretError()
  }
}
