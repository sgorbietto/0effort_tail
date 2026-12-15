// Link a PC: the encryption passphrase the first time, then the one command to run on the PC.

import { PAIR_TTL_MS } from '/shared/protocol.js'

import { get, post } from '../api.js'
import { html, render } from '../html.js'
import { t } from '../i18n.js'
import { alertBox, icon } from '../icons.js'
import { errorText } from '../ui.js'
import { makeVault, readVault, strength } from '../vault.js'

export default async function link(ctx) {
  const root = html`<div class="page page--narrow"></div>`.firstElementChild
  const vault = await readVault()
  if (vault) showCommand(root, ctx)
  else showPassphrase(root, ctx)
  return root
}

function showPassphrase(root, ctx) {
  const form = html`
    <form class="card" novalidate>
      <h1>${t('vault.title')}</h1>
      <p class="muted">${t('vault.hint')}</p>
      <div class="field"><label for="phrase">${t('vault.phrase')}</label>
        <input class="input" id="phrase" type="password" autocomplete="new-password" required minlength="12">
        <meter min="0" max="4" low="2" high="3" optimum="4" value="0" aria-label=${t('vault.strength')}></meter>
        <span class="hint" data-strength>${t('vault.s0')}</span></div>
      <div class="field"><label for="again">${t('vault.again')}</label><input class="input" id="again" type="password" autocomplete="new-password" required></div>
      <div data-errors></div>
      <button class="btn btn--primary" type="submit">${t('vault.create')}</button>
    </form>`.firstElementChild
  const phrase = form.querySelector('#phrase')
  phrase.addEventListener('input', () => {
    const score = strength(phrase.value)
    form.querySelector('meter').value = score
    form.querySelector('[data-strength]').textContent = t(`vault.s${score}`)
  })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const box = form.querySelector('[data-errors]')
    if (phrase.value.length < 12) return box.replaceChildren(alertBox(t('error.phrase_short')))
    if (phrase.value !== form.querySelector('#again').value) return box.replaceChildren(alertBox(t('vault.mismatch')))
    form.querySelector('button[type=submit]').disabled = true
    try {
      showRecovery(root, ctx, await makeVault(phrase.value))
    } catch (error) {
      box.replaceChildren(alertBox(errorText(error)))
      form.querySelector('button[type=submit]').disabled = false
    }
  })
  render(root, form)
}

function showRecovery(root, ctx, code) {
  const last = code.split('-').pop()
  const form = html`
    <form class="card" novalidate>
      <h1>${t('vault.recoveryTitle')}</h1>
      <p class="muted">${t('vault.recoveryHint')}</p>
      <p class="well code-tile">${code}</p>
      <div class="field"><label for="last">${t('vault.confirmLast')}</label><input class="input mono" id="last" autocomplete="off" required></div>
      <div data-errors></div>
      <button class="btn btn--primary" type="submit">${t('vault.continue')}</button>
    </form>`.firstElementChild
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (form.querySelector('#last').value.trim().toUpperCase() !== last)
      return form.querySelector('[data-errors]').replaceChildren(alertBox(t('vault.lastWrong')))
    showCommand(root, ctx)
  })
  render(root, form)
}

async function showCommand(root, ctx) {
  const { code } = await post('/api/pairings')
  // Counted from now on this device: the server's clock may differ from this one.
  const expires = Date.now() + PAIR_TTL_MS
  const server = ctx.settings.publicUrl || location.origin
  const commands = [`npx -y --allow-git=all github:sgorbietto/0effort_tail pair ${server} ${code}`, `/tail pair ${server} ${code}`]
  const copy = async (text, button) => {
    try {
      await navigator.clipboard.writeText(text)
      button.textContent = t('link.copied')
    } catch {
      button.textContent = t('link.copyFailed')
    }
  }
  const card = html`
    <div class="card">
      <h1>${t('link.title')}</h1>
      <p class="muted">${t('link.hint')}</p>
      ${commands.map((command, i) => html`
        <div class="field"><span class="label">${t(i === 0 ? 'link.terminal' : 'link.claude')}</span>
          <div class="well cluster"><code class="mono small cmd">${command}</code>
            <button class="btn btn--quiet" type="button" @click=${e => copy(command, e.currentTarget)}>${icon('copy')}${t('link.copy')}</button></div></div>`)}
      <p class="state-line" role="status" data-wait>${t('link.waiting', { code })}</p>
      <p class="small muted" data-left></p>
    </div>`.firstElementChild
  render(root, card)
  const left = card.querySelector('[data-left]')
  const tick = () => {
    if (!root.isConnected) return
    const ms = expires - Date.now()
    if (ms <= 0) return
    const s = Math.ceil(ms / 1000)
    left.textContent = t('link.left', { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` })
    setTimeout(tick, 1000)
  }
  tick()
  const expired = () => {
    left.textContent = ''
    const again = html`<div class="stack">${alertBox(t('link.expired'))}<div><button class="btn btn--primary" type="button">${t('link.newCode')}</button></div></div>`.firstElementChild
    again.querySelector('button').addEventListener('click', () => showCommand(root, ctx))
    render(root.querySelector('[data-wait]'), again)
  }
  const poll = async () => {
    if (!root.isConnected) return
    if (Date.now() > expires) return expired()
    try {
      // 202 {state: 'waiting'} is a success status: only a PC that presented itself has a name and a key.
      const seen = await get(`/api/pairings/${code}`)
      if (seen?.public_key) return ctx.navigate(`/pair?code=${code}`)
    } catch (error) {
      return render(root.querySelector('[data-wait]'), alertBox(errorText(error)))
    }
    setTimeout(poll, 2000)
  }
  setTimeout(poll, 2000)
}
