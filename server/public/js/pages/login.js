import { ApiError, post } from '../api.js'
import { html, render } from '../html.js'
import { t } from '../i18n.js'
import { alertBox, icon } from '../icons.js'
import { backupList, errorText, field, onSubmit, qr } from '../ui.js'
import { passkeysSupported, usePasskey } from '../webauthn.js'

const PROVIDERS = [['github', 'GitHub'], ['google', 'Google'], ['oidc', 'SSO']]

export default function login(ctx) {
  const root = html`<div class="page page--narrow"></div>`.firstElementChild
  const done = async () => {
    await ctx.refreshSession()
    const next = ctx.query.get('next')
    ctx.navigate(next && next.startsWith('/') && !next.startsWith('//') ? next : '/', { replace: true })
  }
  const step = ctx.query.get('step')
  if (step === '2fa') showCode(root, done)
  else if (step === 'setup_2fa') showSetup(root, done)
  else showPassword(root, ctx, done)
  return root
}

function showPassword(root, ctx, done) {
  const { methods, entry } = ctx.settings
  const queryError = ctx.query.get('error')
  const form = html`
    <form class="card" novalidate>
      <div class="stack">
        <h1>${t('login.title')}</h1>
        ${queryError ? alertBox(errorText({ code: queryError })) : null}
      </div>
      ${field({ id: 'username', label: t('field.username'), autocomplete: 'username' })}
      ${field({ id: 'password', label: t('field.password'), type: 'password', autocomplete: 'current-password' })}
      <div data-errors></div>
      <button class="btn btn--primary" type="submit">${t('login.submit')}</button>
      ${methods.passkey || PROVIDERS.some(([p]) => methods[p]) ? html`<p class="muted small">${t('login.or')}</p>` : null}
      ${methods.passkey && passkeysSupported() ? html`<button class="btn" type="button" data-passkey>${icon('key')}${t('login.passkey')}</button>` : null}
      ${PROVIDERS.filter(([p]) => methods[p]).map(([p, name]) => html`<a class="btn" href=${`/auth/${p}/start`}>${icon('external')}${t('login.with', { name })}</a>`)}
      ${entry === 'invite+register' ? html`<p class="small muted">${t('login.noAccount')} <a href="/register" data-link>${t('login.register')}</a></p>` : null}
    </form>`.firstElementChild
  onSubmit(form, async values => {
    const { next } = await post('/api/login', { username: values.username, password: values.password })
    if (next === 'done') return done()
    if (next === '2fa') return showCode(root, done)
    return showSetup(root, done)
  })
  form.querySelector('[data-passkey]')?.addEventListener('click', async () => {
    const box = form.querySelector('[data-errors]')
    box.replaceChildren()
    try {
      const options = await post('/api/login/passkey/options')
      await post('/api/login/passkey', { response: await usePasskey(options) })
      await done()
    } catch (error) {
      if (error instanceof ApiError || error?.name !== 'NotAllowedError') box.replaceChildren(alertBox(errorText(error)))
    }
  })
  render(root, form)
}

function showCode(root, done) {
  const form = html`
    <form class="card">
      <h1>${t('login.codeTitle')}</h1>
      <p class="muted">${t('login.codeHint')}</p>
      ${field({ id: 'code', label: t('field.code'), autocomplete: 'one-time-code' })}
      <div data-errors></div>
      <button class="btn btn--primary" type="submit">${t('login.verify')}</button>
    </form>`.firstElementChild
  onSubmit(form, async ({ code }) => {
    await post('/api/login/2fa', { code: code.trim() })
    await done()
  })
  render(root, form)
}

async function showSetup(root, done) {
  const { secret, otpauth } = await post('/api/login/2fa/setup')
  const form = html`
    <form class="card">
      <h1>${t('twofa.setupTitle')}</h1>
      <p class="muted">${t('twofa.required')}</p>
      <div class="qr-box" data-qr></div>
      <p class="small muted">${t('twofa.secret')} <span class="mono">${secret}</span></p>
      ${field({ id: 'code', label: t('field.code'), autocomplete: 'one-time-code' })}
      <div data-errors></div>
      <button class="btn btn--primary" type="submit">${t('twofa.confirm')}</button>
    </form>`.firstElementChild
  form.querySelector('[data-qr]').append(await qr(otpauth, t('twofa.qrLabel')))
  onSubmit(form, async ({ code }) => {
    const { backupCodes } = await post('/api/login/2fa/setup/confirm', { code: code.trim() })
    const shown = html`
      <div class="card">
        <h1>${t('twofa.backupTitle')}</h1>
        <p class="muted">${t('twofa.backupHint')}</p>
        ${backupList(backupCodes)}
        <button class="btn btn--primary" type="button" data-go>${t('twofa.saved')}</button>
      </div>`.firstElementChild
    shown.querySelector('[data-go]').addEventListener('click', done)
    render(root, shown)
  })
  render(root, form)
}
