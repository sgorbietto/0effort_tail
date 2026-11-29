// Instance settings, as tabs kept in the URL (?tab=): branding, who can join, sign-in, sync defaults, address.

import { api, get, put } from '../api.js'
import { html, render } from '../html.js'
import { t } from '../i18n.js'
import { alertBox } from '../icons.js'
import { errorText, field } from '../ui.js'
import { remoteSettings } from './settings-remote.js'

const TABS = ['brand', 'access', 'methods', 'sync', 'address', 'remote']
const MODES = ['claude-untracked', 'full', 'claude']
const MASK = '••••'

export default async function settings(ctx) {
  const tab = TABS.includes(ctx.query.get('tab')) ? ctx.query.get('tab') : 'brand'
  const root = html`
    <div class="page">
      <div class="page-head"><div><h1>${t('nav.settings')}</h1><p>${t('settings.hint')}</p></div></div>
      <nav class="segmented" aria-label=${t('nav.settings')}>
        ${TABS.map(name => html`<a class="segmented__link" href=${`/settings?tab=${name}`} data-link aria-current=${tab === name ? 'page' : null}>${t(`settings.tab.${name}`)}</a>`)}
      </nav>
      <div data-body><div class="skeleton"></div></div>
    </div>`.firstElementChild
  let current
  try {
    current = await get('/api/settings')
  } catch (error) {
    render(root.querySelector('[data-body]'), alertBox(errorText(error)))
    return root
  }
  render(root.querySelector('[data-body]'), panel(tab, current, ctx))
  return root
}

function saveForm(content, collect, ctx) {
  const form = html`<form class="card" novalidate>${content}<div data-errors></div><div><button class="btn btn--primary" type="submit">${t('admin.save')}</button></div></form>`.firstElementChild
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const box = form.querySelector('[data-errors]')
    try {
      await put('/api/settings', collect(form))
      await ctx.reloadSettings()
      ctx.flash(t('profile.saved'))
      ctx.navigate(location.pathname + location.search, { replace: true })
    } catch (error) {
      box.replaceChildren(alertBox(errorText(error)))
    }
  })
  return form
}

function logoField(slot, src, ctx) {
  const block = html`<div class="well stack"><span class="label">${t(`settings.logo.${slot}`)}</span>
    <div class="cluster">${src ? html`<img src=${src} alt="" width="48" height="48" class="logo-preview">` : html`<span class="small muted">${t('settings.noLogo')}</span>`}
      <label class="btn">${t('settings.upload')}<input type="file" accept="image/png,image/svg+xml,image/webp" class="visually-hidden"></label>
      <button class="btn btn--quiet" type="button">${t('settings.reset')}</button></div><div data-errors></div>
    <p class="small muted">${t('settings.logoHint')}</p></div>`.firstElementChild
  const box = block.querySelector('[data-errors]')
  block.querySelector('input').addEventListener('change', async event => {
    const file = event.target.files[0]
    if (!file) return
    try {
      await api('PUT', `/api/settings/logo?slot=${slot}`, file, { raw: true, contentType: file.type })
      await ctx.reloadSettings()
      ctx.flash(t('profile.saved'))
      ctx.navigate(location.pathname + location.search, { replace: true })
    } catch (error) {
      box.replaceChildren(alertBox(errorText(error)))
    }
  })
  block.querySelector('button').addEventListener('click', async () => {
    await api('DELETE', `/api/settings/logo?slot=${slot}`)
    await ctx.reloadSettings()
    ctx.navigate(location.pathname + location.search, { replace: true })
  })
  return block
}

function panel(tab, s, ctx) {
  if (tab === 'remote') return remoteSettings(s, ctx)
  if (tab === 'brand')
    return html`<div class="stack">
      ${saveForm(html`
        ${field({ id: 'siteName', label: t('setup.siteName'), value: s.siteName })}
        ${field({ id: 'craftedText', label: t('setup.craftedText'), value: s.crafted.text, required: false })}
        ${field({ id: 'craftedName', label: t('setup.craftedName'), value: s.crafted.name, required: false })}
        ${field({ id: 'craftedLink', label: t('setup.craftedLink'), type: 'url', value: s.crafted.link, required: false, placeholder: 'https://' })}
        <p class="small muted">${t('settings.signatureHint')}</p>`,
        f => ({ siteName: f.elements.siteName.value, crafted: { text: f.elements.craftedText.value, name: f.elements.craftedName.value, link: f.elements.craftedLink.value } }), ctx)}
      <div class="grid">${logoField('site', s.logo, ctx)}${logoField('crafted', s.crafted.logo, ctx)}</div></div>`
  if (tab === 'access')
    return saveForm(html`<h2>${t('setup.s4')}</h2>
      ${['invite', 'invite+register'].map(e => html`<label class="check"><input type="radio" name="entry" value=${e} ?checked=${s.entry === e}>${t(`setup.entry.${e}`)}</label>`)}`,
      f => ({ entry: f.elements.entry.value }), ctx)
  if (tab === 'methods') {
    const base = (s.publicUrl || location.origin).replace(/\/+$/, '')
    return saveForm(html`<h2>${t('setup.s5')}</h2><p class="muted">${t('setup.passwordAlways')}</p>
      <label class="check"><input type="checkbox" name="password" ?checked=${s.methods.password}>${t('settings.passwordForAll')}</label>
      <label class="check"><input type="checkbox" name="passkey" ?checked=${s.methods.passkey}>${t('setup.passkeys')}</label>
      ${['github', 'google', 'oidc'].map(p => html`<details class="well" ?open=${Boolean(s.methods[p])}><summary>${t(`setup.provider.${p}`)}${s.methods[p] ? html` <span class="chip">${t('settings.on')}</span>` : null}</summary>
        <div class="stack"><p class="small muted">${t('setup.callback')} <span class="mono">${base}/auth/${p}/callback</span></p>
          ${p === 'oidc' ? field({ id: `${p}.issuer`, label: t('setup.issuer'), value: s.methods.oidc?.issuer ?? '', required: false, placeholder: 'https://' }) : null}
          ${field({ id: `${p}.clientId`, label: t('setup.clientId'), value: s.methods[p]?.clientId ?? '', required: false })}
          ${field({ id: `${p}.clientSecret`, label: t('setup.clientSecret'), type: 'password', value: s.methods[p] ? MASK : '', required: false, hint: s.methods[p] ? t('settings.secretKept') : null })}
        </div></details>`)}`,
      f => {
        const methods = { password: f.elements.password.checked, passkey: f.elements.passkey.checked }
        for (const p of ['github', 'google', 'oidc']) {
          const clientId = f.elements[`${p}.clientId`].value.trim()
          methods[p] = clientId ? { clientId, clientSecret: f.elements[`${p}.clientSecret`].value, ...(p === 'oidc' ? { issuer: f.elements['oidc.issuer'].value.trim() } : {}) } : null
        }
        return { methods }
      }, ctx)
  }
  if (tab === 'sync')
    return saveForm(html`<h2>${t('setup.s6')}</h2>
      ${MODES.map(m => html`<label class="check"><input type="radio" name="mode" value=${m} ?checked=${s.sync.mode === m}><span><strong>${t(`mode.${m}`)}</strong> <span class="muted small">${t(`mode.${m}.hint`)}</span></span></label>`)}
      <div class="field"><label for="excludes">${t('setup.excludes')}</label><textarea class="input mono" id="excludes" name="excludes">${s.sync.excludes.join('\n')}</textarea><span class="hint">${t('setup.excludesHint')}</span></div>
      <fieldset class="stack"><legend class="label">${t('settings.actions')}</legend>
          ${['copy', 'remote'].map(a => html`<label class="check"><input type="radio" name="actions" value=${a} ?checked=${s.actions === a}><span>${t(`settings.actions.${a}`)}</span></label>`)}</fieldset>`,
      f => ({ sync: { mode: f.elements.mode.value, excludes: f.elements.excludes.value.split('\n').map(x => x.trim()).filter(Boolean) }, actions: f.elements.actions.value }), ctx)
  return saveForm(html`<h2>${t('setup.s7')}</h2>${field({ id: 'publicUrl', label: t('setup.publicUrl'), type: 'url', value: s.publicUrl, hint: t('setup.publicUrlHint') })}`,
    f => ({ publicUrl: f.elements.publicUrl.value.trim() }), ctx)
}
