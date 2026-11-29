// Approving one SSH certificate: who asks, from where, as which unix user, for how long. Approve needs a fresh second
// factor (a passkey or the authenticator app's code), never a code typed into the chat.

import { get, post } from '../api.js'
import { html, render } from '../html.js'
import { language, t } from '../i18n.js'
import { alertBox } from '../icons.js'
import { errorText } from '../ui.js'
import { passkeysSupported, usePasskey } from '../webauthn.js'

const when = ms => new Date(ms).toLocaleString(language(), { dateStyle: 'short', timeStyle: 'short' })

/** A passkey button and/or a TOTP code field; `done` runs once the server accepted the factor. */
export function secondFactor(optionsPath, submitPath, label, done) {
  const box = html`<div class="stack"><div class="skeleton"></div></div>`.firstElementChild
  post(optionsPath).then(options => {
    const errors = html`<div data-errors></div>`.firstElementChild
    const send = async body => {
      errors.replaceChildren()
      try {
        await post(submitPath, body)
        done()
      } catch (error) {
        errors.replaceChildren(alertBox(errorText(error)))
      }
    }
    const passkey = options.passkey && passkeysSupported()
      ? html`<div><button class="btn btn--primary" type="button" @click=${async () => {
          try {
            send({ passkey: await usePasskey(options.passkey) })
          } catch {
            errors.replaceChildren(alertBox(t('error.bad_passkey')))
          }
        }}>${t('sshok.passkey', { action: label })}</button></div>`
      : null
    const code = options.totp
      ? html`<form class="cluster cluster--end" novalidate><div class="field"><label for="ssh-code">${t('sshok.code')}</label>
          <input class="input mono" id="ssh-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></div>
          <button class="btn" type="submit">${label}</button></form>`.firstElementChild
      : null
    code?.addEventListener('submit', event => {
      event.preventDefault()
      send({ code: code.elements.code.value.trim() })
    })
    render(box, passkey || code
      ? html`${passkey}${code}${errors}`
      : alertBox(t('sshok.noFactor')))
  }, error => render(box, alertBox(errorText(error))))
  return box
}

export default function sshApprove(ctx) {
  const root = html`<div class="page page--narrow"><div data-body><div class="skeleton"></div></div></div>`.firstElementChild
  const id = ctx.params.id
  const load = async () => {
    let r
    try {
      r = await get(`/api/ssh/requests/${encodeURIComponent(id)}`)
    } catch (error) {
      return render(root.querySelector('[data-body]'), html`<div class="empty"><h1>${t('sshok.gone')}</h1><p>${errorText(error)}</p></div>`)
    }
    const pending = r.state === 'pending'
    render(root.querySelector('[data-body]'), html`<section class="card stack">
      <h1>${t('sshok.title', { user: r.unix_user, server: r.server })}</h1>
      <dl class="rows">
        <dt>${t('ssh.col.from')}</dt><dd>${r.device_kind === 'session' ? t('ssh.remoteSession') : r.device}</dd>
        <dt>${t('ssh.col.ip')}</dt><dd class="mono">${r.ip}</dd>
        <dt>${t('ssh.col.workspace')}</dt><dd>${r.workspace ?? '—'}</dd>
        <dt>${t('ssh.unixUser')}</dt><dd class="mono">${r.unix_user}@${r.server}</dd>
        <dt>${t('sshok.for')}</dt><dd>${t('sshok.minutes', { n: r.valid_minutes })}</dd>
        <dt>${t('ssh.col.when')}</dt><dd>${when(r.created_at)}</dd>
      </dl>
      ${pending
        ? html`<p class="small muted">${t('sshok.hint')}</p>
          ${secondFactor(`/api/ssh/requests/${encodeURIComponent(id)}/options`, `/api/ssh/requests/${encodeURIComponent(id)}/approve`, t('sshok.approve'), load)}
          <div><button class="btn btn--quiet btn--danger" type="button" @click=${async () => { await post(`/api/ssh/requests/${encodeURIComponent(id)}/refuse`).catch(() => {}); load() }}>${t('sshok.refuse')}</button></div>`
        : alertBox(t(`sshok.done.${r.state}`, { minutes: r.valid_minutes }), r.state === 'signed' ? 'ok' : 'info')}
    </section>`)
  }
  load()
  return root
}
