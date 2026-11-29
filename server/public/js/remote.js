// "Remote" dashboard actions: the command is sealed here with the workspace key (opened with the passphrase, once
// per tab, kept in memory only) and sent to a PC whose Claude session listens on this workspace. The server only
// relays it; the PC checks it and answers with the /tail line it printed.

import { get, post } from './api.js'
import { html, render } from './html.js'
import { vname } from './history.js'
import { t } from './i18n.js'
import { alertBox } from './icons.js'
import { dialog, errorText } from './ui.js'
import { WrongSecretError, readVault } from './vault.js'
import { openVault, sealCommand, toB64 } from '/shared/crypto.js'

const TTL_MS = 2 * 60_000
let workspaceKey = null // this tab only, gone on reload

export function unlock() {
  if (workspaceKey) return Promise.resolve(workspaceKey)
  return new Promise((resolve, reject) => {
    const box = dialog(
      html`<h2>${t('remote.unlockTitle')}</h2><p class="muted">${t('remote.unlockHint')}</p>
        <div class="field"><label for="remote-phrase">${t('vault.phrase')}</label><input class="input" id="remote-phrase" type="password" autocomplete="current-password" required></div>`,
      async dlg => {
        const vault = await readVault()
        try {
          workspaceKey = await openVault(vault, dlg.querySelector('#remote-phrase').value, 'passphrase')
        } catch (error) {
          if (error instanceof WrongSecretError) throw Object.assign(new Error(), { code: 'wrong_phrase' })
          throw error
        }
        resolve(workspaceKey)
      },
    )
    box.addEventListener('close', () => workspaceKey || reject(new Error('cancelled')))
  })
}

/** Seals and sends one action to one PC, then follows it until the PC answers. */
// The last state shown in a workspace's actions card: the page redraws live (the PC's own change arrives as an
// event), and the answer must survive that.
const shown = new Map()
const intoCard = ws => node => {
  shown.set(ws.id, node)
  const out = document.querySelector('[data-remote-out]')
  if (out) render(out, node)
}
const line = text => html`<p class="state-line" role="status">${text}</p>`.firstElementChild
const box = (text, kind) => alertBox(text, kind).firstElementChild

/** Seals and sends one action to one PC, then follows it until the PC answers; `place` shows each state. */
async function send(ws, deviceId, action, extra, place) {
  const key = await unlock()
  const nonce = toB64(globalThis.crypto.getRandomValues(new Uint8Array(16)))
  const sealed = await sealCommand(key, { action, ...extra, workspace: ws.id, device: deviceId, nonce, exp: Date.now() + TTL_MS })
  const { id } = await post(`/api/workspaces/${encodeURIComponent(ws.id)}/commands`, { device_id: deviceId, box: sealed })
  place(line(t('remote.sent')))
  for (let i = 0; i < 400; i++) {
    await new Promise(r => setTimeout(r, 1500))
    const c = await get(`/api/commands/${id}`)
    if (c.state === 'done' || c.state === 'failed') return place(box(c.result || t(`remote.${c.state}`), c.state === 'done' ? 'ok' : 'error'))
    if (c.state === 'expired') return place(box(t('remote.expired')))
    if (c.state === 'lost') return place(box(t('remote.lost')))
    if (c.state === 'running') place(line(t('remote.running')))
  }
  place(box(t('remote.lost')))
}

/** A choice of the PCs listening on this workspace. */
export const devicePicker = (ws, id) =>
  html`<select class="input" id=${id} aria-label=${t('remote.device')}>${ws.reachable.map(d => html`<option value=${d.deviceId}>${d.name}</option>`)}</select>`

/** Where the answers of this workspace's commands show; the last one survives the live redraws. */
export function remoteOutput(ws) {
  const out = html`<div data-remote-out></div>`.firstElementChild
  if (shown.has(ws.id)) render(out, shown.get(ws.id))
  return out
}

/** Sends one action to one PC; its states and its answer go to the workspace's output. */
export function runRemote(ws, deviceId, action, extra = {}) {
  const place = intoCard(ws)
  send(ws, deviceId, action, extra, place).catch(error => error.message !== 'cancelled' && place(box(errorText(error))))
}

export function remoteRestore(ws, seq, showCommand) {
  if (!ws.reachable.length) return showCommand(ws, 'restore', seq)
  const body = html`<div class="stack"><h2>${t('ws.act.restore')} ${vname(seq)}</h2><p class="muted">${t('remote.restoreHint')}</p>
    <div class="field"><label for="remote-pc-restore">${t('remote.on')}</label>${devicePicker(ws, 'remote-pc-restore')}</div>
    <div><button class="btn btn--primary" type="button" data-go>${t('ws.restore')}</button></div><div data-out></div></div>`.firstElementChild
  const out = body.querySelector('[data-out]')
  const place = node => render(out, node)
  body.querySelector('[data-go]').addEventListener('click', () =>
    send(ws, body.querySelector('#remote-pc-restore').value, 'restore', { seq }, place).catch(error => error.message !== 'cancelled' && place(box(errorText(error)))),
  )
  return dialog(body)
}
