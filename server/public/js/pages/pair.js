// Approve this PC: compare name and code, then the passphrase seals the key for that PC only.

import { api, get } from '../api.js'
import { keyFingerprint } from '/shared/crypto.js'
import { html, render } from '../html.js'
import { t } from '../i18n.js'
import { alertBox } from '../icons.js'
import { errorText } from '../ui.js'
import { WrongSecretError, readVault, sealForPc } from '../vault.js'

export default async function pair(ctx) {
  const root = html`<div class="page"></div>`.firstElementChild
  const code = (ctx.query.get('code') ?? '').toUpperCase()
  const wait = html`<div class="card"><h1>${t('pair.title')}</h1><p class="state-line" role="status">${t('pair.waiting')}</p></div>`
  render(root, wait)
  const vault = await readVault()
  if (!vault) {
    ctx.navigate('/link', { replace: true })
    return root
  }
  const lookup = async () => {
    if (!root.isConnected) return
    try {
      const seen = await get(`/api/pairings/${encodeURIComponent(code)}`)
      // 202 {state: 'waiting'}: the PC has not presented itself yet.
      if (!seen?.public_key) return setTimeout(lookup, 2000)
      await show(root, ctx, code, vault, seen)
    } catch (error) {
      render(root, html`<div class="empty"><h1>${t('pair.gone')}</h1><p>${errorText(error)}</p><a class="btn" href="/link" data-link>${t('nav.link')}</a></div>`)
    }
  }
  setTimeout(lookup, 0) // after the router has put the page in the document
  return root
}

async function show(root, ctx, code, vault, pending) {
  pending = { ...pending, fingerprint: await keyFingerprint(pending.public_key) }
  const view = html`
    <div class="split">
      <form class="card" novalidate>
        <h1>${t('pair.title')}</h1>
        <p class="muted">${t('pair.hint')}</p>
        <div class="split">
          <div class="well"><span class="label">${t('pair.device')}</span><p><strong>${pending.device_name}</strong></p></div>
          <div class="well"><span class="label">${t('pair.code')}</span><p class="code-tile">${code}</p></div>
          <div class="well"><span class="label">${t('pair.fingerprint')}</span><p class="code-tile">${pending.fingerprint}</p></div>
        </div>
        <p class="small muted">${t('pair.compare')}</p>
        <div class="field"><label for="phrase">${t('vault.phrase')}</label>
          <input class="input" id="phrase" type="password" autocomplete="off" required>
          <span class="hint">${t('pair.phraseHint')}</span></div>
        <div data-errors></div>
        <div class="cluster">
          <button class="btn btn--primary" type="submit">${t('pair.approve')}</button>
          <a class="btn" href="/" data-link>${t('common.cancel')}</a>
        </div>
      </form>
      <aside class="card">
        <h2>${t('pair.whatTitle')}</h2>
        <ol class="stack muted">
          <li>${t('pair.what1')}</li><li>${t('pair.what2')}</li><li>${t('pair.what3')}</li>
        </ol>
      </aside>
    </div>`
  const form = view.querySelector('form')
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const box = form.querySelector('[data-errors]')
    const button = form.querySelector('button[type=submit]')
    button.disabled = true
    try {
      const sealed = await sealForPc(vault, form.querySelector('#phrase').value, pending.public_key)
      await api('POST', `/api/pair/${encodeURIComponent(pending.pair_id)}/approve`, { sealed_key: sealed })
      render(root, html`<div class="card"><h1>${t('pair.done', { device: pending.device_name })}</h1><p class="muted">${t('pair.doneHint')}</p><a class="btn btn--primary" href="/" data-link>${t('nav.home')}</a></div>`)
    } catch (error) {
      box.replaceChildren(alertBox(error instanceof WrongSecretError ? t('pair.wrongPhrase') : errorText(error)))
      button.disabled = false
    }
  })
  render(root, view)
}
