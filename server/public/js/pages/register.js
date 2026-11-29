import { post } from '../api.js'
import { html, render } from '../html.js'
import { t } from '../i18n.js'
import { field, onSubmit } from '../ui.js'

export default function register(ctx) {
  const root = html`<div class="page page--narrow"></div>`.firstElementChild
  if (ctx.settings.entry !== 'invite+register') {
    render(root, html`<div class="empty"><h1>${t('register.closed')}</h1><p>${t('register.closedHint')}</p></div>`)
    return root
  }
  const form = html`
    <form class="card" novalidate>
      <h1>${t('register.title')}</h1>
      <p class="muted">${t('register.hint')}</p>
      ${field({ id: 'username', label: t('field.username'), autocomplete: 'username', hint: t('field.usernameHint') })}
      ${field({ id: 'password', label: t('field.password'), type: 'password', autocomplete: 'new-password', hint: t('field.passwordHint') })}
      <div class="field"><label for="message">${t('register.message')}</label><textarea class="input" id="message" name="message" maxlength="500"></textarea></div>
      <div data-errors></div>
      <button class="btn btn--primary" type="submit">${t('register.submit')}</button>
    </form>`.firstElementChild
  onSubmit(form, async values => {
    await post('/api/register', values)
    render(root, html`<div class="card"><h1>${t('register.sent')}</h1><p class="muted">${t('register.sentHint')}</p><a class="btn" href="/login" data-link>${t('login.title')}</a></div>`)
  })
  render(root, form)
  return root
}
