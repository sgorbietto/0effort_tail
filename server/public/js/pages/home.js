import { del, get, put } from '../api.js'
import { html, render } from '../html.js'
import { vname } from '../history.js'
import { language, t } from '../i18n.js'
import { alertBox, icon } from '../icons.js'
import { dialog, errorText } from '../ui.js'
import { activityBar, followActivity } from '../activity.js'

const when = ms => (ms ? new Date(ms).toLocaleString(language(), { dateStyle: 'medium', timeStyle: 'short' }) : t('home.never'))

export default function home(ctx) {
  const root = html`
    <div class="page">
      <div class="page-head">
        <div><h1>${t('home.title')}</h1><p>${t('home.subtitle')}</p></div>
        <a class="btn btn--primary" href="/link" data-link>${icon('plus')}${t('nav.link')}</a>
      </div>
      <section class="card card--table" aria-labelledby="ws-title"><div class="panel__head"><h2 id="ws-title">${t('home.workspaces')}</h2></div><div data-ws><div class="skeleton"></div></div></section>
      <section class="card card--table" aria-labelledby="dev-title"><div class="panel__head"><h2 id="dev-title">${t('home.devices')}</h2></div><div data-dev><div class="skeleton"></div></div></section>
    </div>`.firstElementChild
  load(root)
  // A PC pushes a version, takes a lock, is linked or removed: the page shows it without a reload.
  ctx.live(['workspaces', 'devices', 'pair', 'pairings'], () => load(root))
  // A PC's progress redraws only the workspace table, from what is already here.
  followActivity(ctx, () => root.isConnected || !shown.list, all => {
    shown.activity = all
    if (shown.list) render(root.querySelector('[data-ws]'), workspaces(shown.list))
  })
  return root
}

const shown = { list: null, activity: {} }

async function load(root) {
  let data
  try {
    data = await get('/api/me/overview')
  } catch (error) {
    const retry = html`<div class="stack">${alertBox(errorText(error))}<button class="btn" type="button">${t('home.retry')}</button></div>`
    retry.querySelector('button').addEventListener('click', () => load(root))
    render(root.querySelector('[data-ws]'), retry)
    root.querySelector('[data-dev]').replaceChildren()
    return
  }
  shown.list = data.workspaces
  render(root.querySelector('[data-ws]'), workspaces(data.workspaces))
  render(root.querySelector('[data-dev]'), devices(data.devices, root, data.pluginVersion))
}

function workspaces(list) {
  if (!list.length) return html`<div class="empty"><p>${t('home.noWorkspaces')}</p><p class="small">${t('home.noWorkspacesHint')}</p></div>`
  return html`<div class="table-wrap"><table class="table">
    <thead><tr><th scope="col">${t('home.name')}</th><th scope="col">${t('home.code')}</th><th scope="col">${t('home.mode')}</th><th scope="col">${t('home.state')}</th><th scope="col">${t('home.latest')}</th></tr></thead>
    <tbody>${list.map(ws => html`<tr>
      <td><a href=${`/w/${ws.code}`} data-link><strong>${ws.name}</strong></a></td>
      <td data-label=${t('home.code')}><span class="mono">${ws.code}</span></td>
      <td data-label=${t('home.mode')}>${t(`mode.${ws.mode}`)}</td>
      <td data-label=${t('home.state')}>${ws.lock ? html`<span class="dot dot--live" aria-hidden="true"></span>${t('home.inUse')} <strong>${ws.lock.deviceName}</strong>` : t('home.free')}${activityBar(shown.activity[ws.id])}</td>
      <td data-label=${t('home.latest')}>${ws.latest ? html`<strong class="ver">${vname(ws.latest.seq)}</strong> ${t('home.from', { device: ws.latest.deviceName })}<br><span class="small muted">${when(ws.latest.createdAt)}</span>` : html`<span class="muted">${t('home.noVersion')}</span>`}</td>
    </tr>`)}</tbody></table></div>`
}

const UPDATE = 'npx -y --allow-git=all github:sgorbietto/0effort_tail update'
const STALE_MS = 7 * 86400_000
const older = (a, b) => {
  const [x, y] = [a, b].map(v => v.split('.').map(Number))
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/** Plugin state of a PC: as of its last call to this server, so a PC that is off shows it next time it starts. */
function plugin(d, latest) {
  const copy = async button => {
    try {
      await navigator.clipboard.writeText(UPDATE)
      button.textContent = t('link.copied')
    } catch {
      button.textContent = t('link.copyFailed')
    }
  }
  const update = html`<button class="btn btn--quiet" type="button" title=${UPDATE} @click=${e => copy(e.currentTarget)}>${t('home.copyUpdate')}</button>`
  if (!d.clientVersion) return html`<span class="chip">${t('home.pluginUnknown')}</span> ${update}`
  if (older(d.clientVersion, latest) < 0)
    return html`<span class="chip chip--warn">${t('home.pluginOld', { have: d.clientVersion, latest })}</span> ${update}`
  const quiet = !d.lastSeen || Date.now() - d.lastSeen > STALE_MS
  return html`<span class=${quiet ? 'chip' : 'chip chip--accent'}>${t(quiet ? 'home.pluginQuiet' : 'home.pluginOk', { have: d.clientVersion })}</span>`
}

function devices(list, root, latest) {
  if (!list.length) return html`<div class="empty"><p>${t('home.noDevices')}</p><a class="btn btn--primary" href="/link" data-link>${t('nav.link')}</a></div>`
  return html`<div class="table-wrap"><table class="table">
    <thead><tr><th scope="col">${t('home.device')}</th><th scope="col">${t('home.lastSeen')}</th><th scope="col">${t('home.plugin')}</th><th scope="col">${t('home.linked')}</th><th scope="col"><span class="visually-hidden">${t('home.actions')}</span></th></tr></thead>
    <tbody>${list.map(d => html`<tr>
      <td>${d.name}</td>
      <td data-label=${t('home.lastSeen')}>${when(d.lastSeen)}</td>
      <td data-label=${t('home.plugin')}><div class="cluster">${plugin(d, latest)}</div></td>
      <td data-label=${t('home.linked')}>${when(d.createdAt)}</td>
      <td><div class="cluster">
        <button class="btn btn--quiet" type="button" @click=${() => rename(d, root)}>${t('home.rename')}</button>
        <button class="btn btn--quiet btn--danger" type="button" @click=${() => revoke(d, root)}>${t('home.revoke')}</button>
      </div></td></tr>`)}</tbody></table></div>`
}

function rename(device, root) {
  dialog(html`<h2>${t('home.renameTitle')}</h2><div class="field"><label for="dev-name">${t('home.device')}</label><input class="input" id="dev-name" value=${device.name} maxlength="64" required></div>`, async box => {
    await put(`/api/devices/${encodeURIComponent(device.id)}`, { name: box.querySelector('#dev-name').value })
    load(root)
  })
}

function revoke(device, root) {
  dialog(html`<h2>${t('home.revokeTitle', { device: device.name })}</h2><p class="muted">${t('home.revokeHint')}</p>`, async () => {
    await del(`/api/devices/${encodeURIComponent(device.id)}`)
    load(root)
  })
}
