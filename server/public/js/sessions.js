// Remote sessions in the browser: the owner's key opened with the passphrase (once per tab, see remote.js), the
// Claude token kept sealed with it on the server, and the start of a session, sealed for the chosen runner's key.

import { get, post, put } from './api.js'
import { unlock } from './remote.js'
import { keyFingerprint, openCommand, sealCommand, sealFor, toB64 } from '/shared/crypto.js'

export { unlock }

const nonce = () => toB64(globalThis.crypto.getRandomValues(new Uint8Array(16)))

export const fingerprint = publicKey => (publicKey ? keyFingerprint(publicKey) : Promise.resolve('—'))

/** Stores the Claude token (and an optional GitHub token) sealed with the owner's key: the server cannot read it. */
export async function saveSecrets({ kind, token, github }) {
  const key = await unlock()
  await put('/api/profile/remote-secrets', { box: await sealCommand(key, { claude: { kind, token }, github: github ? { token: github } : null }) })
}

/**
 * Starts a session: the key and the tokens sealed for the runner (for this workspace, for 10 minutes, once), sent
 * through the server, which can only relay them.
 */
export async function startSession(ws, runner, { vcpu, ramMb, force = false, prefs = {} }, secretsBox) {
  const key = await unlock()
  const secrets = await openCommand(key, secretsBox)
  const payload = { key: toB64(key), claude: secrets.claude, github: secrets.github, prefs, workspace: ws.id, exp: Date.now() + 10 * 60_000, nonce: nonce() }
  const sealed = await sealFor(runner.publicKey, new TextEncoder().encode(JSON.stringify(payload)))
  return post(`/api/workspaces/${encodeURIComponent(ws.id)}/remote`, { runner_id: runner.id, vcpu, ram_mb: ramMb, force, sealed })
}

/** One message to the container: a prompt or an interrupt, sealed for this session only, for 10 minutes. */
export async function sendToSession(sessionId, message) {
  const key = await unlock()
  const box = await sealCommand(key, { ...message, session: sessionId, nonce: nonce(), exp: Date.now() + 10 * 60_000 })
  return post(`/api/remote/${encodeURIComponent(sessionId)}/input`, { box })
}

/** The chat so far after `after`, opened with the key; waits up to 25 s for something new. */
export async function readEvents(sessionId, after, wait = true) {
  const key = await unlock()
  const got = await get(`/api/remote/${encodeURIComponent(sessionId)}/events?after=${after}${wait ? '' : '&wait=0'}`)
  const events = []
  for (const m of got.messages) {
    try {
      // `cursor`, not `seq`: an event may carry a seq of its own (the version it saved).
      events.push({ ...(await openCommand(key, m.box)), cursor: m.seq })
    } catch {
      events.push({ t: 'unreadable', cursor: m.seq })
    }
  }
  return { events, status: got.status, message: got.message }
}

export const mb = n => (n >= 1024 ? `${Math.round((n / 1024) * 10) / 10} GB` : `${n} MB`)

// How Claude works in a session, as in Claude Code: the permission mode, the model, the effort.
export const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
export const MODEL_ALIASES = ['opus', 'sonnet', 'haiku']
