// My account: password, two-factor, passkeys, linked sign-ins, encryption passphrase, deleting it.

import { del, get, post, put } from '../api.js'
import { html, render } from '../html.js'
import { language, t } from '../i18n.js'
import { alertBox, icon } from '../icons.js'
import { backupList, dialog, errorText, field, onSubmit, qr } from '../ui.js'
import { WrongSecretError, readVault, rewrap } from '../vault.js'
import { createPasskey, passkeysSupported } from '../webauthn.js'
import { saveSecrets } from '../sessions.js'

const PROVIDERS = [['github', 'GitHub'], ['google', 'Google'], ['oidc', 'SSO']]

export default async function profile(ctx) {
  const root = html`
    <div class="page">
      <div class="page-head"><div><h1>${t('profile.title')}</h1><p>${ctx.session.user.username}</p></div></div>
      <div data-notice></div>
      <div class="stack" data-sections></div>
    </div>`.firstElementChild
  const linked = ctx.query.get('linked')
  const error = ctx.query.get('error')
  if (linked) render(root.querySelector('[data-notice]'), alertBox(t('profile.linkedOk', { name: linked }), 'ok'))
  if (error) render(root.querySelector('[data-notice]'), alertBox(errorText({ code: error })))
  const sections = root.querySelector('[data-sections]')
  sections.append(passwordCard(), await twofaCard(ctx), await passkeyCard(ctx), await identityCard(ctx), await vaultCard(), await remoteCard(), await sshCard(), deleteCard(ctx))
  return root
}

/** The SSH accesses an admin gave me and the certificates asked with them; nothing for roles without SSH. */
async function sshCard() {
  const data = await get('/api/me/ssh').catch(() => null)
  if (!data) return ''
  const when = ms => (ms ? new Date(ms).toLocaleString(language(), { dateStyle: 'short', timeStyle: 'short' }) : '—')
  return html`<section class="card stack" id="ssh"><h2>${t('pssh.title')}</h2><p class="muted">${t('pssh.hint')}</p>
    ${data.grants.length ? html`<ul class="stack">${data.grants.map(g => html`<li class="cluster"><span class="mono">${g.unixUser}@${g.server}</span>
      <span class="chip">${t(`ssh.approval.${g.approval}`)}</span><span class="small muted">${t('pssh.workspaces', { n: g.workspaces.length })}</span></li>`)}</ul>`
      : html`<p class="small muted">${t('pssh.none')}</p>`}
    ${data.requests.length ? html`<details class="well"><summary>${t('ssh.log', { n: data.requests.length })}</summary><ul class="stack small">
      ${data.requests.map(r => html`<li>${when(r.created_at)} · <span class="mono">${r.unix_user}@${r.server}</span> · ${r.device_kind === 'session' ? t('ssh.remoteSession') : r.device} · <span class="mono">${r.ip}</span> · ${t(`ssh.req.${r.state}`)}${r.state === 'pending' ? html` · <a href=${`/ssh/approve/${r.id}`} data-link>${t('sshok.approve')}</a>` : null}</li>`)}</ul></details>` : null}
  </section>`
}

/** The Claude token remote sessions log in with, sealed here with the encryption key; only for roles that have them. */
async function remoteCard() {
  const remote = await get('/api/me/remote').catch(() => null)
  if (!remote?.allowed) return ''
  const card = html`<section class="card stack" id="remote"></section>`.firstElementChild
  const draw = saved => {
    const form = html`<form class="stack" novalidate>
      <h2>${t('rs.secretsTitle')}</h2><p class="muted">${t('rs.secretsHint')}</p>
      ${saved ? alertBox(t('rs.secretsSaved'), 'ok') : null}
      <fieldset class="stack"><legend class="label">${t('rs.kind')}</legend>
        <label class="check"><input type="radio" name="kind" value="oauth" checked><span>${t('rs.kind.oauth')}</span></label>
        <label class="check"><input type="radio" name="kind" value="api"><span>${t('rs.kind.api')}</span></label></fieldset>
      ${field({ id: 'token', label: t('rs.token'), type: 'password', hint: t('rs.tokenHint') })}
      ${field({ id: 'github', label: t('rs.github'), type: 'password', required: false, hint: t('rs.githubHint') })}
      <div data-errors></div>
      <div class="cluster"><button class="btn btn--primary" type="submit">${t('admin.save')}</button>
        ${saved ? html`<button class="btn btn--quiet btn--danger" type="button" data-remove>${t('rs.secretsRemove')}</button>` : null}</div>
    </form>`.firstElementChild
    form.addEventListener('submit', async event => {
      event.preventDefault()
      // Copied from a terminal, a long token may carry line breaks where it wrapped: tokens never hold whitespace.
      const token = form.elements.token.value.replace(/\s+/g, '')
      if (!token) return form.querySelector('[data-errors]').replaceChildren(alertBox(t('error.bad_input')))
      try {
        await saveSecrets({ kind: form.elements.kind.value, token, github: form.elements.github.value.replace(/\s+/g, '') })
        draw(true)
      } catch (error) {
        if (error.message !== 'cancelled') form.querySelector('[data-errors]').replaceChildren(alertBox(errorText(error)))
      }
    })
    form.querySelector('[data-remove]')?.addEventListener('click', async () => {
      await del('/api/profile/remote-secrets')
      draw(false)
    })
    render(card, form)
  }
  draw(Boolean(remote.secrets))
  return card
}

function passwordCard() {
  const form = html`
    <form class="card" novalidate>
      <h2>${t('profile.password')}</h2>
      ${field({ id: 'current', label: t('profile.current'), type: 'password', autocomplete: 'current-password', required: false })}
      ${field({ id: 'next', label: t('reset.new'), type: 'password', autocomplete: 'new-password', hint: t('field.passwordHint') })}
      <div data-errors></div>
      <button class="btn btn--primary" type="submit">${t('reset.submit')}</button>
    </form>`.firstElementChild
  return onSubmit(form, async ({ current, next }) => {
    await put('/api/profile/password', { current, next })
    form.reset()
    form.querySelector('[data-errors]').replaceChildren(alertBox(t('profile.saved'), 'ok'))
  })
}

async function twofaCard(ctx) {
  const card = html`<section class="card"></section>`.firstElementChild
  const off = () => {
    render(card, html`<h2>${t('profile.twofa')}</h2>
      <dl class="rows"><dt>${t('profile.twofaState')}</dt><dd>${t('profile.twofaInactive')}<button class="btn btn--primary" type="button" @click=${start}>${t('twofa.confirm')}</button></dd></dl>
      <p class="small muted">${t('profile.twofaOffHint')}</p>`)
  }
  // On: the state and one button; the password is asked only when turning it off.
  const on = () => {
    render(card, html`<h2>${t('profile.twofa')}</h2>
      <dl class="rows"><dt>${t('profile.twofaState')}</dt><dd><span class="status-ok">${icon('check')}${t('profile.twofaActive')}</span>
        <button class="btn btn--quiet btn--danger" type="button" @click=${disable}>${t('profile.twofaDisable')}</button></dd></dl>`)
  }
  const disable = () =>
    dialog(html`<h2>${t('profile.twofaDisableTitle')}</h2><p class="muted">${t('profile.twofaDisableHint')}</p>
      <div class="field"><label for="twofa-password">${t('field.password')}</label><input class="input" id="twofa-password" type="password" autocomplete="current-password"></div>`, async box => {
      await del('/api/profile/2fa', { password: box.querySelector('#twofa-password').value })
      ctx.session.user.twoFactor = false
      off()
    })
  async function start() {
    const { secret, otpauth } = await post('/api/profile/2fa/start')
    const form = html`<form class="stack" novalidate><p class="muted">${t('profile.twofaScan')}</p>
      <div class="qr-box" data-qr></div><p class="small muted">${t('twofa.secret')} <span class="mono">${secret}</span></p>
      ${field({ id: 'code', label: t('field.code'), autocomplete: 'one-time-code' })}
      <div data-errors></div><button class="btn btn--primary" type="submit">${t('twofa.confirm')}</button></form>`.firstElementChild
    form.querySelector('[data-qr]').append(await qr(otpauth, t('twofa.qrLabel')))
    onSubmit(form, async ({ code }) => {
      const { backupCodes } = await post('/api/profile/2fa/confirm', { code: code.trim() })
      ctx.session.user.twoFactor = true
      render(card, html`<h2>${t('twofa.backupTitle')}</h2><p class="muted">${t('twofa.backupHint')}</p>${backupList(backupCodes)}<button class="btn btn--primary" type="button" @click=${on}>${t('twofa.saved')}</button>`)
    })
    render(card, html`<h2>${t('twofa.setupTitle')}</h2>${form}`)
  }
  if (ctx.session.user.twoFactor) on()
  else if (ctx.query.get('twofa') === '1') await start()
  else off()
  return card
}

async function passkeyCard(ctx) {
  const card = html`<section class="card"></section>`.firstElementChild
  const allowed = ctx.settings.methods.passkey && passkeysSupported()
  const draw = async () => {
    const list = await get('/api/passkeys').catch(() => [])
    render(card, html`
      <h2>${t('profile.passkeys')}</h2>
      ${list.length
        ? html`<ul class="stack">${list.map(p => html`<li class="cluster"><span>${p.name}</span>
            <button class="btn btn--quiet" type="button" @click=${() => renamePasskey(p, draw)}>${t('home.rename')}</button>
            <button class="btn btn--quiet btn--danger" type="button" @click=${() => removePasskey(p, draw)}>${t('profile.remove')}</button></li>`)}</ul>`
        : html`<p class="muted">${t('profile.noPasskeys')}</p>`}
      <div data-errors></div>
      ${allowed ? html`<button class="btn" type="button" @click=${add}>${icon('key')}${t('profile.addPasskey')}</button>` : html`<p class="small muted">${t('profile.passkeysOff')}</p>`}`)
  }
  async function add() {
    const box = card.querySelector('[data-errors]')
    try {
      const options = await post('/api/passkeys/register/options')
      await post('/api/passkeys/register', { response: await createPasskey(options), name: navigator.platform || 'Passkey' })
      await draw()
    } catch (error) {
      if (error?.name !== 'NotAllowedError') box.replaceChildren(alertBox(errorText(error)))
    }
  }
  await draw()
  return card
}

function renamePasskey(passkey, done) {
  dialog(html`<h2>${t('profile.renamePasskey')}</h2><div class="field"><label for="pk-name">${t('profile.name')}</label><input class="input" id="pk-name" value=${passkey.name} maxlength="64" required></div>`, async box => {
    await put(`/api/passkeys/${encodeURIComponent(passkey.id)}`, { name: box.querySelector('#pk-name').value })
    await done()
  })
}

function removePasskey(passkey, done) {
  dialog(html`<h2>${t('profile.removePasskey', { name: passkey.name })}</h2>`, async () => {
    await del(`/api/passkeys/${encodeURIComponent(passkey.id)}`)
    await done()
  })
}

async function identityCard(ctx) {
  const card = html`<section class="card"></section>`.firstElementChild
  const enabled = PROVIDERS.filter(([p]) => ctx.settings.methods[p])
  const draw = async () => {
    const linked = new Set((await get('/api/identities').catch(() => [])).map(i => i.provider))
    render(card, html`
      <h2>${t('profile.identities')}</h2>
      ${enabled.length
        ? html`<ul class="stack">${enabled.map(([p, name]) => html`<li class="cluster"><span>${name}</span>
            ${linked.has(p)
              ? html`<span class="chip">${t('profile.linked')}</span><button class="btn btn--quiet btn--danger" type="button" @click=${async () => { await del(`/api/identities/${p}`); draw() }}>${t('profile.unlink')}</button>`
              : html`<button class="btn btn--quiet" type="button" @click=${async () => { location.assign((await post(`/api/identities/${p}/link`)).url) }}>${t('profile.link')}</button>`}</li>`)}</ul>`
        : html`<p class="muted">${t('profile.noProviders')}</p>`}`)
  }
  await draw()
  return card
}

/** My account into the trash: typed name and password to confirm; an admin can bring it back for 7 days. */
function deleteCard(ctx) {
  const name = ctx.session.user.username
  const remove = () =>
    dialog(html`<h2>${t('profile.deleteTitle')}</h2><p class="muted">${t('profile.deleteHint')}</p>
      <div class="field"><label for="del-name">${t('profile.deleteType', { name })}</label><input class="input" id="del-name" autocomplete="off" required></div>
      <div class="field"><label for="del-pass">${t('profile.current')}</label><input class="input" id="del-pass" type="password" autocomplete="current-password"></div>`, async box => {
      if (box.querySelector('#del-name').value.trim() !== name) throw Object.assign(new Error(), { code: 'name_mismatch' })
      await del('/api/profile', { password: box.querySelector('#del-pass').value })
      location.assign('/login')
    })
  return html`<section class="card"><h2>${t('profile.delete')}</h2><p class="muted">${t('profile.deleteHint')}</p>
    <div><button class="btn btn--danger" type="button" @click=${remove}>${t('profile.deleteButton')}</button></div></section>`.firstElementChild
}

async function vaultCard() {
  const card = html`<section class="card"></section>`.firstElementChild
  const vault = await readVault()
  if (!vault) {
    render(card, html`<h2>${t('vault.title')}</h2><p class="muted">${t('profile.noVault')}</p><a class="btn" href="/link" data-link>${t('nav.link')}</a>`)
    return card
  }
  const draw = mode => {
    const recovery = mode === 'recovery'
    const form = html`<form class="stack" novalidate>
      <div class="segmented" role="group" aria-label=${t('vault.title')}>
        <button type="button" aria-pressed=${String(!recovery)} @click=${() => draw('change')}>${t('profile.vaultChange')}</button>
        <button type="button" aria-pressed=${String(recovery)} @click=${() => draw('recovery')}>${t('profile.vaultForgot')}</button>
      </div>
      ${recovery
        ? field({ id: 'secret', label: t('profile.recoveryCode'), autocomplete: 'off', placeholder: 'XXXXX-XXXXX-XXXXX-XXXXX-XXXXX' })
        : field({ id: 'secret', label: t('profile.currentPhrase'), type: 'password', autocomplete: 'off' })}
      ${field({ id: 'next', label: t('profile.newPhrase'), type: 'password', autocomplete: 'new-password', hint: t('vault.s0') })}
      ${field({ id: 'again', label: t('vault.again'), type: 'password', autocomplete: 'new-password' })}
      ${field({ id: 'account', label: t('profile.current'), type: 'password', autocomplete: 'current-password', required: false })}
      <div data-errors></div>
      <button class="btn btn--primary" type="submit">${t('profile.vaultSave')}</button></form>`.firstElementChild
    form.addEventListener('submit', async event => {
      event.preventDefault()
      const box = form.querySelector('[data-errors]')
      const { secret, next, again, account } = Object.fromEntries(new FormData(form))
      if (next.length < 12) return box.replaceChildren(alertBox(t('error.phrase_short')))
      if (next !== again) return box.replaceChildren(alertBox(t('vault.mismatch')))
      try {
        await rewrap(await readVault(), secret, recovery ? 'recovery' : 'passphrase', next, account)
        form.reset()
        box.replaceChildren(alertBox(t('profile.vaultSaved'), 'ok'))
      } catch (error) {
        box.replaceChildren(alertBox(error instanceof WrongSecretError ? t(recovery ? 'profile.wrongRecovery' : 'pair.wrongPhrase') : errorText(error)))
      }
    })
    render(card, html`<h2>${t('vault.title')}</h2>${form}`)
  }
  draw('change')
  return card
}
