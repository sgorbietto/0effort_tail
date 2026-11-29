// People: who is in, with which role; invites; registration requests (only when registration is open).

import { del, get, post, put } from '../api.js'
import { html, render } from '../html.js'
import { language, t } from '../i18n.js'
import { alertBox, icon } from '../icons.js'
import { copyBlock, dialog, errorText } from '../ui.js'

const when = ms => (ms ? new Date(ms).toLocaleString(language(), { dateStyle: 'medium', timeStyle: 'short' }) : t('home.never'))
const size = bytes => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.round(bytes / 1e3)} KB`)

export const adminTabs = current => html`
  <nav class="segmented" aria-label=${t('admin.sections')}>
    ${[['/admin/users', t('nav.users')], ['/admin/roles', t('admin.roles')]].map(([href, label]) =>
      html`<a class="segmented__link" href=${href} data-link aria-current=${current === href ? 'page' : null}>${label}</a>`)}
  </nav>`

export default function adminUsers(ctx) {
  const root = html`
    <div class="page">
      <div class="page-head"><div><h1>${t('nav.users')}</h1><p>${t('admin.usersHint')}</p></div>${adminTabs('/admin/users')}</div>
      <section class="stack" aria-labelledby="u-title"><h2 id="u-title">${t('admin.people')}</h2><div data-users><div class="skeleton"></div></div></section>
      <section class="stack" aria-labelledby="i-title"><h2 id="i-title">${t('admin.invites')}</h2><div data-invites><div class="skeleton"></div></div></section>
      ${ctx.settings.entry === 'invite+register' ? html`<section class="stack" aria-labelledby="r-title"><h2 id="r-title">${t('admin.requests')}</h2><div data-requests><div class="skeleton"></div></div></section>` : null}
    </div>`.firstElementChild
  load(root, ctx)
  ctx.live(['users', 'invites', 'registrations', 'roles', 'invite', 'register'], () => load(root, ctx))
  return root
}

async function load(root, ctx, notice, made) {
  // The invite link just made stays across reloads (also the live ones) until it is closed.
  if (made) root.made = made
  let users, roles, invites, requests
  try {
    ;[users, roles, invites, requests] = await Promise.all([
      get('/api/users'),
      get('/api/roles'),
      get('/api/invites'),
      ctx.settings.entry === 'invite+register' ? get('/api/registrations') : [],
    ])
  } catch (error) {
    const retry = html`<div class="stack">${alertBox(errorText(error))}<button class="btn" type="button">${t('home.retry')}</button></div>`
    retry.querySelector('button').addEventListener('click', () => load(root, ctx))
    render(root.querySelector('[data-users]'), retry)
    return
  }
  const reload = (message, link) => load(root, ctx, message, link)
  render(root.querySelector('[data-users]'), usersTable(users, roles, ctx, reload, notice))
  render(root.querySelector('[data-invites]'), invitesBlock(invites, roles, reload, root.made, () => (root.made = undefined)))
  const box = root.querySelector('[data-requests]')
  if (box) render(box, requestsBlock(requests, roles, reload))
}

const roleSelect = (roles, value, onChange, label) => {
  const select = html`<select class="input" aria-label=${label}>${roles.map(r => html`<option value=${r.id} ?selected=${r.id === value}>${r.name}</option>`)}</select>`.firstElementChild
  select.addEventListener('change', () => onChange(select.value, select))
  return select
}

function usersTable(users, roles, ctx, reload, notice) {
  const errors = html`<div data-errors></div>`.firstElementChild
  if (notice) errors.append(alertBox(notice))
  const act = fn => async (...args) => {
    errors.replaceChildren()
    try {
      await fn(...args)
      reload()
    } catch (error) {
      reload(errorText(error)) // the table is redrawn from the server, the message stays above it
    }
  }
  const table = html`<div class="stack">${errors}<div class="table-wrap"><table class="table">
    <thead><tr><th scope="col">${t('field.username')}</th><th scope="col">${t('admin.role')}</th><th scope="col">${t('admin.status')}</th>
      <th scope="col">${t('admin.lastSignIn')}</th><th scope="col">${t('admin.storage')}</th><th scope="col">${t('home.workspaces')}</th><th scope="col">${t('home.devices')}</th>
      <th scope="col"><span class="visually-hidden">${t('home.actions')}</span></th></tr></thead>
    <tbody>${users.map(u => html`<tr>
      <td><strong>${u.username}</strong>${u.id === ctx.session.user.id ? html` <span class="chip">${t('admin.you')}</span>` : null}</td>
      <td data-label=${t('admin.role')}>${u.status === 'pending' ? t('admin.pending') : roleSelect(roles, u.role, act(role => put(`/api/users/${u.id}`, { role })), t('admin.roleOf', { user: u.username }))}</td>
      <td data-label=${t('admin.status')}>${t(`admin.status.${u.status}`)}</td>
      <td data-label=${t('admin.lastSignIn')}>${when(u.lastLogin)}</td>
      <td data-label=${t('admin.storage')} class="num">${size(u.storageBytes)}</td>
      <td data-label=${t('home.workspaces')} class="num">${u.workspaces}</td>
      <td data-label=${t('home.devices')} class="num">${u.devices}</td>
      <td><button class="btn btn--quiet" type="button" @click=${() => actions(u, act, reload)}>${t('home.actions')}</button></td></tr>`)}</tbody></table></div></div>`
  return table
}

/** The actions on one person, in a modal: a menu inside the scrolling table was cut off by it. */
function actions(u, act, reload) {
  let box
  const run = fn => () => {
    box.close()
    fn()
  }
  const list = html`<div class="stack">
    ${u.status === 'active'
      ? html`<button class="btn" type="button" @click=${run(act(() => put(`/api/users/${u.id}`, { status: 'disabled' })))}>${t('admin.disable')}</button>`
      : u.status === 'disabled' ? html`<button class="btn" type="button" @click=${run(act(() => put(`/api/users/${u.id}`, { status: 'active' })))}>${t('admin.enable')}</button>` : null}
    <button class="btn" type="button" @click=${run(act(() => post(`/api/users/${u.id}/reset-2fa`)))}>${t('admin.reset2fa')}</button>
    <button class="btn" type="button" @click=${run(() => resetLink(u))}>${t('admin.resetPassword')}</button>
    <button class="btn btn--danger" type="button" @click=${run(() => remove(u, reload))}>${t('admin.delete')}</button>
  </div>`
  box = dialog(html`<h2>${t('admin.actionsFor', { user: u.username })}</h2>${list}`)
}

async function resetLink(user) {
  const { url } = await post(`/api/users/${user.id}/password-reset`)
  dialog(html`<h2>${t('admin.resetTitle', { user: user.username })}</h2><p class="muted">${t('admin.resetHint')}</p>${copyBlock(url)}`, async () => {})
}

function remove(user, reload) {
  dialog(html`<h2>${t('admin.deleteTitle', { user: user.username })}</h2><p class="muted">${t('admin.deleteHint')}</p>
    <div class="field"><label for="confirm-name">${t('admin.typeName', { user: user.username })}</label><input class="input" id="confirm-name" autocomplete="off" required></div>`, async box => {
    if (box.querySelector('#confirm-name').value.trim() !== user.username) throw Object.assign(new Error(), { code: 'name_mismatch' })
    await del(`/api/users/${user.id}`)
    reload()
  })
}

function invitesBlock(invites, roles, reload, made, forget) {
  const form = html`<form class="card"><div class="cluster cluster--end">
      <div class="field"><label for="invite-role">${t('admin.role')}</label>${roleSelect(roles.filter(r => r.id !== 'admin'), 'user', () => {}, t('admin.role'))}</div>
      <button class="btn btn--primary" type="submit">${icon('plus')}${t('admin.newInvite')}</button></div><div data-made></div></form>`.firstElementChild
  form.querySelector('select').id = 'invite-role'
  form.addEventListener('submit', async event => {
    event.preventDefault()
    try {
      const { url } = await post('/api/invites', { role: form.querySelector('select').value })
      reload(undefined, url) // the list is redrawn and the new link stays shown until it is closed
    } catch (error) {
      render(form.querySelector('[data-made]'), alertBox(errorText(error)))
    }
  })
  if (made) {
    const shown = html`<div class="stack"><p class="small muted">${t('admin.inviteHint')}</p>${copyBlock(made)}
      <div><button class="btn btn--quiet" type="button" data-close>${t('admin.close')}</button></div></div>`.firstElementChild
    shown.querySelector('[data-close]').addEventListener('click', () => {
      forget()
      shown.remove()
    })
    render(form.querySelector('[data-made]'), shown)
  }
  return html`<div class="stack">${form}${invites.length
    ? html`<ul class="stack">${invites.map(i => html`<li class="cluster"><span>${t('admin.inviteFor', { role: i.role })}</span><span class="small muted">${t('admin.expires', { when: when(i.expiresAt) })}</span>
        <button class="btn btn--quiet btn--danger" type="button" @click=${async () => { await del(`/api/invites/${i.id}`); reload() }}>${t('admin.revokeInvite')}</button></li>`)}</ul>`
    : html`<p class="muted small">${t('admin.noInvites')}</p>`}</div>`
}

function requestsBlock(requests, roles, reload) {
  if (!requests.length) return html`<div class="empty"><p>${t('admin.noRequests')}</p></div>`
  return html`<ul class="stack">${requests.map(r => {
    const select = roleSelect(roles.filter(x => x.id !== 'admin'), 'user', () => {}, t('admin.roleOf', { user: r.username }))
    return html`<li class="card"><div class="cluster"><strong>${r.username}</strong><span class="small muted">${when(r.createdAt)}</span></div>
      ${r.message ? html`<p class="muted">${r.message}</p>` : null}
      <div class="cluster">${select}
        <button class="btn btn--primary" type="button" @click=${async () => { await post(`/api/registrations/${r.id}/approve`, { role: select.value }); reload() }}>${t('admin.approve')}</button>
        <button class="btn btn--quiet btn--danger" type="button" @click=${async () => { await del(`/api/registrations/${r.id}`); reload() }}>${t('admin.reject')}</button></div></li>`
  })}</ul>`
}
