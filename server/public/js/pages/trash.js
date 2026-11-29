// Deleted workspaces, kept 7 days before they go for good. The Global admin sees everyone's; a person sees their
// own only when their role allows it. Restoring brings the workspace back; nothing on any PC was ever deleted.

import { get, post } from '../api.js'
import { html, render } from '../html.js'
import { language, t } from '../i18n.js'
import { alertBox } from '../icons.js'
import { dialog, errorText } from '../ui.js'

const when = ms => new Date(ms).toLocaleString(language(), { dateStyle: 'medium', timeStyle: 'short' })

export default function trash(ctx) {
  const root = html`<div class="page">
    <div class="page-head"><div><h1>${t('trash.title')}</h1><p>${t('trash.hint')}</p></div></div>
    <div data-body><div class="skeleton"></div></div></div>`.firstElementChild
  let kept = null // {text, until}
  const load = async (notice, kind = 'ok') => {
    if (notice) {
      kept = { text: notice, kind, until: Date.now() + 6000 }
      setTimeout(() => root.isConnected && kept?.until <= Date.now() && load(), 6100)
    }
    const note = kept && kept.until > Date.now() ? kept : null
    let list
    let people = []
    try {
      ;[list, people] = await Promise.all([get('/api/trash'), ctx.session.user.isAdmin ? get('/api/users/deleted') : []])
    } catch (error) {
      return render(root.querySelector('[data-body]'), alertBox(errorText(error)))
    }
    const restore = async w => {
      try {
        await post(`/api/trash/${encodeURIComponent(w.id)}/restore`)
        load(t('trash.restored', { name: w.name, code: w.code }))
      } catch (error) {
        load(errorText(error), 'error')
      }
    }
    const bringBack = async u => {
      try {
        await post(`/api/users/${encodeURIComponent(u.id)}/restore`)
        load(t('trash.userRestored', { name: u.username }))
      } catch (error) {
        load(errorText(error), 'error')
      }
    }
    const user = ctx.session.user
    const mayPurge = user.isAdmin || user.permissions.includes('workspace.purge')
    // For good, now: typed ID to confirm, as when deleting.
    const purge = w =>
      dialog(html`<h2>${t('trash.purgeTitle', { name: w.name })}</h2><p class="muted">${t('trash.purgeHint')}</p>
        <div class="field"><label for="purge-ws">${t('ws.typeCode', { code: w.code })}</label><input class="input mono" id="purge-ws" autocomplete="off" required></div>`, async box => {
        if (box.querySelector('#purge-ws').value.trim().toUpperCase() !== w.code) throw Object.assign(new Error(), { code: 'name_mismatch' })
        await post(`/api/trash/${encodeURIComponent(w.id)}/purge`)
        load(t('trash.purged', { name: w.name }))
      })
    render(root.querySelector('[data-body]'), html`<div class="stack">
      ${note ? alertBox(note.text, note.kind) : null}
      ${list.length
        ? html`<div class="table-wrap"><table class="table">
          <thead><tr><th scope="col">${t('trash.workspace')}</th>${ctx.session.user.isAdmin ? html`<th scope="col">${t('trash.owner')}</th>` : null}
            <th scope="col">${t('trash.deleted')}</th><th scope="col">${t('trash.goesOn')}</th><th scope="col"><span class="visually-hidden">${t('home.actions')}</span></th></tr></thead>
          <tbody>${list.map(w => html`<tr>
            <td><strong>${w.name}</strong> <span class="chip mono">${w.code}</span></td>
            ${ctx.session.user.isAdmin ? html`<td data-label=${t('trash.owner')}>${w.owner}</td>` : null}
            <td data-label=${t('trash.deleted')}>${when(w.deletedAt)}</td>
            <td data-label=${t('trash.goesOn')}>${when(w.purgeAt)}</td>
            <td><div class="cluster"><button class="btn btn--quiet" type="button" @click=${() => restore(w)}>${t('trash.restore')}</button>
              ${mayPurge ? html`<button class="btn btn--quiet btn--danger" type="button" @click=${() => purge(w)}>${t('trash.purgeNow')}</button>` : null}</div></td></tr>`)}</tbody></table></div>`
        : html`<div class="empty"><p>${t('trash.empty')}</p></div>`}
      ${people.length
        ? html`<h2>${t('trash.users')}</h2><div class="table-wrap"><table class="table">
          <thead><tr><th scope="col">${t('trash.user')}</th><th scope="col">${t('home.workspaces')}</th><th scope="col">${t('trash.deleted')}</th>
            <th scope="col">${t('trash.goesOn')}</th><th scope="col"><span class="visually-hidden">${t('home.actions')}</span></th></tr></thead>
          <tbody>${people.map(u => html`<tr><td><strong>${u.username}</strong></td>
            <td data-label=${t('home.workspaces')} class="num">${u.workspaces}</td>
            <td data-label=${t('trash.deleted')}>${when(u.deletedAt)}</td><td data-label=${t('trash.goesOn')}>${when(u.purgeAt)}</td>
            <td><button class="btn btn--quiet" type="button" @click=${() => bringBack(u)}>${t('trash.restore')}</button></td></tr>`)}</tbody></table></div>`
        : null}</div>`)
  }
  load()
  ctx.live(['workspaces', 'trash'], () => load())
  return root
}
