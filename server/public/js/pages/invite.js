import { ApiError, get, post } from '../api.js'
import { html, render } from '../html.js'
import { language, t } from '../i18n.js'
import { field, onSubmit } from '../ui.js'

export default async function invite(ctx) {
  const root = html`<div class="page page--narrow"></div>`.firstElementChild
  const token = ctx.params.token
  let info
  try {
    info = await get(`/api/invites/${encodeURIComponent(token)}`)
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    info = { valid: false }
  }
  if (!info.valid) {
    render(root, html`<div class="empty"><h1>${t('invite.gone')}</h1><p>${t('invite.goneHint')}</p></div>`)
    return root
  }
  const form = html`
    <form class="card" novalidate>
      <h1>${t('invite.title', { site: ctx.settings.siteName })}</h1>
      <p class="muted">${t('invite.role', { role: info.role })}</p>
      ${field({ id: 'username', label: t('field.username'), autocomplete: 'username', hint: t('field.usernameHint') })}
      ${field({ id: 'password', label: t('field.password'), type: 'password', autocomplete: 'new-password', hint: t('field.passwordHint') })}
      <div data-errors></div>
      <button class="btn btn--primary" type="submit">${t('invite.submit')}</button>
    </form>`.firstElementChild
  onSubmit(form, async values => {
    await post(`/api/invites/${encodeURIComponent(token)}`, { ...values, language: language() })
    location.assign('/')
  })
  render(root, form)
  return root
}
