// Small building blocks shared by the pages: fields, error messages, form submission, QR codes.

import { html } from './html.js'
import { t } from './i18n.js'
import { alertBox, icon } from './icons.js'

export function field({ id, label, type = 'text', autocomplete = 'off', hint, value = '', required = true, placeholder }) {
  return html`<div class="field">
    <label for=${id}>${label}</label>
    <input class="input" id=${id} name=${id} type=${type} autocomplete=${autocomplete} value=${value} placeholder=${placeholder} ?required=${required}>
    ${hint ? html`<span class="hint">${hint}</span>` : null}
  </div>`
}

/** The message for an API error code, or a generic one. */
export function errorText(error) {
  const key = `error.${error?.code ?? 'generic'}`
  const text = t(key)
  return text === key ? t('error.generic') : text
}

/**
 * Wires a form: on submit it disables the button, calls `submit(values)`, and shows any error above the button.
 * Returns the form element for chaining.
 */
export function onSubmit(form, submit) {
  const box = form.querySelector('[data-errors]')
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const button = form.querySelector('button[type=submit]')
    button.disabled = true
    box?.replaceChildren()
    try {
      await submit(Object.fromEntries(new FormData(form)))
    } catch (error) {
      if (box) box.replaceChildren(alertBox(errorText(error)))
      else throw error
    } finally {
      button.disabled = false
    }
  })
  return form
}

let qrLoading
function loadQr() {
  qrLoading ??= new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = '/vendor/qrcode.js'
    script.onload = () => resolve(window.qrcode)
    script.onerror = reject
    document.head.append(script)
  })
  return qrLoading
}

/** A QR code drawn as SVG squares (no markup strings), with its text label for screen readers. */
export async function qr(text, label) {
  const make = await loadQr()
  const code = make(0, 'M')
  code.addData(text)
  code.make()
  const size = code.getModuleCount()
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', `-2 -2 ${size + 4} ${size + 4}`)
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', label)
  svg.setAttribute('class', 'qr')
  const back = document.createElementNS(ns, 'rect')
  back.setAttribute('x', '-2')
  back.setAttribute('y', '-2')
  back.setAttribute('width', String(size + 4))
  back.setAttribute('height', String(size + 4))
  back.setAttribute('class', 'qr__back')
  svg.append(back)
  for (let r = 0; r < size; r++)
    for (let c = 0; c < size; c++) {
      if (!code.isDark(r, c)) continue
      const cell = document.createElementNS(ns, 'rect')
      cell.setAttribute('x', String(c))
      cell.setAttribute('y', String(r))
      cell.setAttribute('width', '1')
      cell.setAttribute('height', '1')
      svg.append(cell)
    }
  return svg
}

export const backupList = codes => html`<ol class="codes mono">${codes.map(c => html`<li>${c}</li>`)}</ol>`

/** A confirm dialog: `onConfirm(dialog)` runs on OK; an error stays in the dialog. */
/** A modal; without `onConfirm` it only informs or offers its own buttons, and has a single Close. */
export function dialog(content, onConfirm) {
  const buttons = onConfirm
    ? html`<button class="btn" value="cancel" formnovalidate>${t('common.cancel')}</button><button class="btn btn--primary" value="ok">${t('common.confirm')}</button>`
    : html`<button class="btn" value="cancel" formnovalidate>${t('admin.close')}</button>`
  const box = html`<dialog><form method="dialog" class="stack">${content}<div data-errors></div>
    <div class="cluster">${buttons}</div></form></dialog>`.firstElementChild
  document.body.append(box)
  box.addEventListener('close', () => box.remove())
  box.querySelector('form').addEventListener('submit', async event => {
    if (event.submitter?.value !== 'ok' || !onConfirm) return
    event.preventDefault()
    try {
      await onConfirm(box)
      box.close()
    } catch (error) {
      box.querySelector('[data-errors]').replaceChildren(alertBox(errorText(error)))
    }
  })
  box.showModal()
  return box
}

/** A command or link to copy, with its copy button. */
export function copyBlock(url) {
  const block = html`<div class="well cluster"><code class="mono small cmd">${url}</code><button class="btn btn--quiet" type="button">${icon('copy')}${t('link.copy')}</button></div>`
  const button = block.querySelector('button')
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url)
      button.lastChild.textContent = t('link.copied')
    } catch {
      button.lastChild.textContent = t('link.copyFailed')
    }
  })
  return block
}

let tips = 0
/** Help that would take room on the page: an "i" button, its text in a tooltip on hover or focus. */
export function info(text) {
  const id = `tip-${++tips}`
  return html`<span class="info"><button class="info__btn" type="button" aria-label=${t('common.info')} aria-describedby=${id}>${icon('info')}</button><span class="info__tip" role="tooltip" id=${id}>${text}</span></span>`
}
