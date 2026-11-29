import { rmSync, statSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { join } from 'node:path'

import { keyFingerprint, newDeviceKeys, openSealed } from '../shared/crypto.js'
import { PAIR_POLL_MS, PAIR_TTL_MS } from '../shared/protocol.js'
import { Unreachable, createApi } from './api.js'
import { configDir, writeDevice, writeKey } from './config.js'

/** How a PC shows in the dashboard: its name and the OS user, since every user of a PC has a Tail of their own. */
export function deviceName() {
  let user = ''
  try {
    user = userInfo().username
  } catch {}
  return user ? `${hostname()} · ${user}` : hostname()
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]'])

/** The server address as stored: no trailing slash, https unless it is this machine. */
export function serverUrl(text) {
  const url = new URL(text)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL.has(url.hostname)))
    throw new Error('the Tail Server address must use https')
  return url.origin + url.pathname.replace(/\/+$/, '')
}

/** The restic repository URL: it carries the device token, so it only ever goes in RESTIC_REPOSITORY. */
export function repoUrl(device, path = '/restic/') {
  const url = new URL(device.server)
  url.username = 'tail'
  url.password = device.token
  return `rest:${url.href.replace(/\/+$/, '')}${path}`
}

const wait = ms => new Promise(r => setTimeout(r, ms))

/** A pending pairing past its expiry (its waiter died with a restart) goes, with the private key it holds. */
export function dropStalePairing(now = Date.now()) {
  const file = join(configDir(), 'pairing.json')
  try {
    if (now - statSync(file).mtimeMs > PAIR_TTL_MS + 60_000) rmSync(file, { force: true })
  } catch {}
}

/** Presents a new device key to the Tail Server, with the code from the browser or asking for one. */
export async function present({ server, code, name = deviceName(), fetch }) {
  const base = serverUrl(server)
  const keys = await newDeviceKeys()
  const started = Date.now()
  const presented = await createApi({ server: base, fetch }).pair({ name, public_key: keys.publicKey, ...(code ? { code } : {}) })
  return { base, name, keys, presented, started, fingerprint: await keyFingerprint(keys.publicKey) }
}

/** Waits for the approval of a presented device, opens the sealed workspace key and stores everything. */
export async function waitApproval({ base, name, keys, presented, started }, { fetch, sleep = () => wait(PAIR_POLL_MS), ttl = PAIR_TTL_MS, stillWanted = () => true } = {}) {
  const api = createApi({ server: base, fetch })
  while (Date.now() - started < ttl) {
    if (!stillWanted()) return null
    let state
    try {
      state = await api.pollPair(presented.pair_id, presented.poll_secret)
    } catch (error) {
      if (!(error instanceof Unreachable)) throw error
      await sleep() // a network blip: keep waiting until the pairing expires
      continue
    }
    if (state.state === 'approved') {
      if (!stillWanted()) return null
      writeKey(await openSealed(keys.privateKey, state.sealed_key))
      writeDevice({ server: base, device_id: state.device_id, name, token: state.token, user_id: state.user_id, account: state.account })
      return { server: base, name, account: state.account }
    }
    await sleep()
  }
  throw new Error('pairing expired: start again')
}

/** Links this PC to a Tail Server and waits in the foreground (a terminal, the installer). */
export async function pair({ server, code, name, onCode, fetch, sleep }) {
  const pending = await present({ server, code, name, fetch })
  if (!code) await onCode?.(pending.presented.code, `${pending.base}/pair?code=${pending.presented.code}`, pending.fingerprint)
  else await onCode?.(code, null, pending.fingerprint)
  return waitApproval(pending, { fetch, sleep })
}
