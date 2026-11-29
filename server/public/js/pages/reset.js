import { post } from '../api.js'
import { html, render } from '../html.js'
import { t } from '../i18n.js'
import { field, onSubmit } from '../ui.js'

export default function reset(ctx) {
  const root = html`<div class="page page--narrow"></div>`.firstElementChild
  const form = html`
    <form class="card" novalidate>
      <h1>${t('reset.title')}</h1>
      ${field({ id: 'password', label: t('reset.new'), type: 'password', autocomplete: 'new-password', hint: t('field.passwordHint') })}
      <div data-errors></div>
      <button class="btn btn--primary" type="submit">${t('reset.submit')}</button>
    </form>`.firstElementChild
  onSubmit(form, async ({ password }) => {
    await post(`/api/password-reset/${encodeURIComponent(ctx.params.token)}`, { password })
    render(root, html`<div class="card"><h1>${t('reset.done')}</h1><a class="btn btn--primary" href="/login" data-link>${t('login.title')}</a></div>`)
  })
  render(root, form)
  return root
}
