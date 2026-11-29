// First-run setup in seven steps; everything here can be changed later in Settings.

import { post } from '../api.js'
import { html, render } from '../html.js'
import { loadLanguage, t } from '../i18n.js'
import { errorText, field } from '../ui.js'
import { alertBox } from '../icons.js'

const STEPS = 7
const MODES = ['claude-untracked', 'full', 'claude']

export default function setup(ctx) {
  const defaults = ctx.settings
  const data = {
    code: '',
    language: document.documentElement.lang || 'en',
    username: '',
    password: '',
    twofa: true,
    siteName: defaults.siteName,
    craftedText: defaults.crafted.text,
    craftedName: defaults.crafted.name,
    craftedLink: defaults.crafted.link,
    entry: defaults.entry,
    passkey: true,
    github: { clientId: '', clientSecret: '' },
    google: { clientId: '', clientSecret: '' },
    oidc: { clientId: '', clientSecret: '', issuer: '' },
    mode: 'claude-untracked', actions: 'copy',
    excludes: 'node_modules/\n.venv/\ndist/\nbuild/\n__pycache__/\n.cache/',
    publicUrl: location.origin,
  }
  const root = html`<div class="page page--narrow"></div>`.firstElementChild
  let step = 1

  const callback = p => `${data.publicUrl.replace(/\/+$/, '')}/auth/${p}/callback`
  const bind = (form, names) => names.forEach(n => (data[n] = form.elements[n]?.type === 'checkbox' ? form.elements[n].checked : form.elements[n]?.value ?? data[n]))

  function body() {
    switch (step) {
      case 1:
        return html`
          <h2>${t('setup.s1')}</h2>
          <p class="muted">${t('setup.codeHint')}</p>
          ${field({ id: 'code', label: t('setup.code'), value: data.code, placeholder: 'XXXXXXXXXXXX' })}
          <div class="field"><span class="label">${t('nav.language')}</span>
            <div class="segmented" role="group" aria-label=${t('nav.language')}>
              ${['en', 'it'].map(l => html`<button type="button" aria-pressed=${String(data.language === l)} @click=${async () => { data.language = l; await loadLanguage(l); draw() }}>${l.toUpperCase()}</button>`)}
            </div></div>`
      case 2:
        return html`
          <h2>${t('setup.s2')}</h2>
          ${field({ id: 'username', label: t('field.username'), value: data.username, autocomplete: 'username', hint: t('field.usernameHint') })}
          ${field({ id: 'password', label: t('field.password'), type: 'password', value: data.password, autocomplete: 'new-password', hint: t('field.passwordHint') })}
          <label class="check"><input type="checkbox" name="twofa" ?checked=${data.twofa}>${t('setup.twofaNow')}</label>`
      case 3:
        return html`
          <h2>${t('setup.s3')}</h2>
          ${field({ id: 'siteName', label: t('setup.siteName'), value: data.siteName })}
          ${field({ id: 'craftedText', label: t('setup.craftedText'), value: data.craftedText, required: false })}
          ${field({ id: 'craftedName', label: t('setup.craftedName'), value: data.craftedName, required: false })}
          ${field({ id: 'craftedLink', label: t('setup.craftedLink'), type: 'url', value: data.craftedLink, required: false, placeholder: 'https://' })}
          <div class="well"><span class="label">${t('setup.preview')}</span>
            <div class="brand"><img src=${defaults.logo} alt="" width="36" height="36"><span data-preview-name>${data.siteName}</span></div>
            <p class="small muted">${t('setup.logoLater')}</p></div>`
      case 4:
        return html`
          <h2>${t('setup.s4')}</h2>
          ${['invite', 'invite+register'].map(e => html`<label class="check"><input type="radio" name="entry" value=${e} ?checked=${data.entry === e}>${t(`setup.entry.${e}`)}</label>`)}`
      case 5:
        return html`
          <h2>${t('setup.s5')}</h2>
          <p class="muted">${t('setup.passwordAlways')}</p>
          <label class="check"><input type="checkbox" name="passkey" ?checked=${data.passkey}>${t('setup.passkeys')}</label>
          ${['github', 'google', 'oidc'].map(p => html`
            <details class="well"><summary>${t(`setup.provider.${p}`)}</summary>
              <div class="stack">
                <p class="small muted">${t('setup.callback')} <span class="mono">${callback(p)}</span></p>
                ${p === 'oidc' ? field({ id: `${p}.issuer`, label: t('setup.issuer'), value: data.oidc.issuer, required: false, placeholder: 'https://' }) : null}
                ${field({ id: `${p}.clientId`, label: t('setup.clientId'), value: data[p].clientId, required: false })}
                ${field({ id: `${p}.clientSecret`, label: t('setup.clientSecret'), type: 'password', value: data[p].clientSecret, required: false })}
              </div></details>`)}`
      case 6:
        return html`
          <h2>${t('setup.s6')}</h2>
          ${MODES.map(m => html`<label class="check"><input type="radio" name="mode" value=${m} ?checked=${data.mode === m}><span><strong>${t(`mode.${m}`)}</strong> <span class="muted small">${t(`mode.${m}.hint`)}</span></span></label>`)}
          <div class="field"><label for="excludes">${t('setup.excludes')}</label>
            <textarea class="input mono" id="excludes" name="excludes">${data.excludes}</textarea>
            <span class="hint">${t('setup.excludesHint')}</span></div>
          <fieldset class="stack"><legend class="label">${t('settings.actions')}</legend>
          ${['copy', 'remote'].map(a => html`<label class="check"><input type="radio" name="actions" value=${a} ?checked=${data.actions === a}><span>${t(`settings.actions.${a}`)}</span></label>`)}</fieldset>`
      default:
        return html`
          <h2>${t('setup.s7')}</h2>
          ${field({ id: 'publicUrl', label: t('setup.publicUrl'), type: 'url', value: data.publicUrl, hint: t('setup.publicUrlHint') })}`
    }
  }

  function collect(form) {
    const names = { 1: ['code'], 2: ['username', 'password', 'twofa'], 3: ['siteName', 'craftedText', 'craftedName', 'craftedLink'], 4: ['entry'], 6: ['mode', 'excludes'], 7: ['publicUrl'] }[step] ?? []
    bind(form, names)
    if (step === 4) data.entry = form.elements.entry.value
    if (step === 6) {
      data.mode = form.elements.mode.value
      data.actions = form.elements.actions.value
    }
    if (step === 5) {
      data.passkey = form.elements.passkey.checked
      for (const p of ['github', 'google', 'oidc'])
        for (const f of Object.keys(data[p])) data[p][f] = form.elements[`${p}.${f}`]?.value.trim() ?? ''
    }
  }

  async function finish(box) {
    const provider = p => (data[p].clientId ? { ...data[p] } : null)
    await post('/api/setup', {
      code: data.code.trim().toUpperCase(),
      admin: { username: data.username.trim().toLowerCase(), password: data.password, language: data.language },
      settings: {
        siteName: data.siteName,
        language: data.language,
        crafted: { text: data.craftedText, name: data.craftedName, link: data.craftedLink },
        entry: data.entry,
        methods: { password: true, passkey: data.passkey, github: provider('github'), google: provider('google'), oidc: provider('oidc') },
        sync: { mode: data.mode, excludes: data.excludes.split('\n').map(s => s.trim()).filter(Boolean) },
        publicUrl: data.publicUrl,
        actions: data.actions,
      },
    }).catch(error => {
      box.replaceChildren(alertBox(errorText(error)))
      throw error
    })
    location.assign(data.twofa ? '/profile?twofa=1' : '/')
  }

  function draw() {
    const form = html`
      <form class="card" novalidate>
        <div class="stack">
          <p class="muted small">${t('setup.progress', { n: step, total: STEPS })}</p>
          <progress max=${STEPS} value=${step} aria-label=${t('setup.progress', { n: step, total: STEPS })}></progress>
        </div>
        ${body()}
        <div data-errors></div>
        <div class="cluster">
          ${step > 1 ? html`<button class="btn" type="button" data-back>${t('setup.back')}</button>` : null}
          <button class="btn btn--primary" type="submit">${step === STEPS ? t('setup.finish') : t('setup.next')}</button>
        </div>
      </form>`.firstElementChild
    form.querySelector('[data-back]')?.addEventListener('click', () => {
      collect(form)
      step -= 1
      draw()
    })
    form.elements.siteName?.addEventListener('input', e => (form.querySelector('[data-preview-name]').textContent = e.target.value))
    form.addEventListener('submit', async event => {
      event.preventDefault()
      collect(form)
      const box = form.querySelector('[data-errors]')
      if (step === 1 && !data.code.trim()) return box.replaceChildren(alertBox(t('error.bad_code')))
      if (step === 2 && data.password.length < 8) return box.replaceChildren(alertBox(t('error.too_short')))
      if (step < STEPS) {
        step += 1
        return draw()
      }
      form.querySelector('button[type=submit]').disabled = true
      await finish(box).catch(() => (form.querySelector('button[type=submit]').disabled = false))
    })
    render(root, form)
    form.querySelector('input, textarea')?.focus()
  }

  draw()
  return root
}
