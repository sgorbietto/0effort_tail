// One workspace: its ID, who is working on it, its history with the restore points, the PCs that used it, and the
// actions (a /tail command to paste, or sent to a PC with Claude open when the server is set to "remote").

import { del, get, put } from '../api.js'
import { html, render } from '../html.js'
import { language, t } from '../i18n.js'
import { alertBox, icon } from '../icons.js'
import { copyBlock, dialog, errorText, info } from '../ui.js'
import { remoteOutput, remoteRestore, runRemote } from '../remote.js'
import { activityBar, followActivity } from '../activity.js'
import { drawBoard } from '../board.js'
import { groups, vname } from '../history.js'
import { remotePanel } from '../remote-panel.js'
import { SAFETY_TTL_MS } from '/shared/protocol.js'

const when = ms => (ms ? new Date(ms).toLocaleString(language(), { dateStyle: 'medium', timeStyle: 'short' }) : '—')
const short = ms => new Date(ms).toLocaleString(language(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const compact = n => new Intl.NumberFormat(language(), { notation: 'compact', maximumFractionDigits: 1 }).format(n)
const minutes = ms => `${Math.max(1, Math.round(ms / 60_000))} min`

export default function workspace(ctx) {
  const root = html`<div class="page"><div data-body><div class="skeleton"></div></div></div>`.firstElementChild
  const state = { onlyPoints: false, open: new Set(), tab: ctx.query.get('tab'), ws: null }
  // Tabs, the restore-point filter and opening a group redraw from what is already here: no fetch, no reload.
  state.draw = () => state.ws && render(root.querySelector('[data-body]'), page(state.ws, state, load, ctx))
  const load = async () => {
    let ws
    try {
      ;[ws, state.remote] = await Promise.all([
        get(`/api/me/workspaces/${encodeURIComponent(ctx.params.code)}`),
        get('/api/me/remote').catch(() => null), // the remote tab only: the page works without it
      ])
    } catch (error) {
      return render(root.querySelector('[data-body]'), html`<div class="empty"><h1>${t('ws.gone')}</h1><p>${errorText(error)}</p><a class="btn" href="/" data-link>${t('nav.home')}</a></div>`)
    }
    state.ws = ws
    state.draw()
  }
  load()
  ctx.live(['workspaces', 'devices', 'commands', 'remote'], load)
  followActivity(ctx, () => root.isConnected || !state.ws, all => {
    state.activity = state.ws ? all[state.ws.id] : null
    const slot = root.querySelector('[data-activity]')
    if (slot) render(slot, activityBar(state.activity) ?? '')
  })
  return root
}

const TABS = ['history', 'stats', 'devices', 'manage']

function page(ws, state, load, ctx) {
  // Remote sessions: for the owner, when the server has them on and the role allows them.
  const tabs = state.remote?.allowed && ws.mine ? [...TABS, 'remote'] : TABS
  const tab = tabs.includes(state.tab) ? state.tab : 'history'
  const latest = ws.versions.find(v => !v.conflict)
  const href = name => `/w/${ws.code}${name === 'history' ? '' : `?tab=${name}`}`
  // The tab lives in the URL (a link, the back button), but switching it only redraws this page.
  const go = name => event => {
    event.preventDefault()
    window.history.pushState(null, '', href(name)) // window.: this module has a history() of its own
    state.tab = name
    state.draw()
  }
  return html`<div class="stack">
    <nav class="crumbs" aria-label=${t('nav.main')}><a href="/" data-link>${t('nav.home')}</a><span aria-hidden="true">/</span><span>${ws.name}</span></nav>
    <div class="page-head"><div><h1>${ws.name}</h1></div></div>

    <section class="card" aria-labelledby="state-title">
      <div class="panel__head"><h2 id="state-title">${t('ws.status')}</h2></div>
      <div data-activity>${activityBar(state.activity)}</div>
      <dl class="rows">
        <dt>${t('ws.lockRow')}</dt><dd>${ws.lock ? html`<span class="dot dot--live" aria-hidden="true"></span><strong>${ws.lock.deviceName}</strong>` : t('home.free')}</dd>
        <dt>${t('ws.latest')}</dt><dd>${latest ? t('ws.latestLine', { n: vname(latest.seq), device: latest.deviceName, when: when(latest.createdAt) }) : t('home.noVersion')}</dd>
        <dt>${t('home.code')}</dt><dd><span class="mono">${ws.code}</span></dd>
        <dt>${t('home.mode')}</dt><dd>${t(`mode.${ws.mode}`)}</dd>
        ${ws.mine ? null : html`<dt>${t('profile.user')}</dt><dd>${t('ws.owner', { user: ws.owner })}</dd>`}
      </dl>
    </section>

    <section class="card" aria-labelledby="act-title">
      <div class="panel__head"><h2 id="act-title">${t('ws.actions')}</h2></div>
      ${actions(ws, load, href, go)}
    </section>

    <nav class="tabs" aria-label=${ws.name}>${tabs.map(name => html`<a class="tab" href=${href(name)} @click=${go(name)} aria-current=${name === tab ? 'page' : null}>${t(`ws.tab.${name}`)}</a>`)}</nav>
    ${tab === 'remote' ? remotePanel(ws, state.remote, ctx, load) : tab === 'history' ? historyPanel(ws, state, load) : tab === 'stats' ? statsPanel(ws, state) : tab === 'devices' ? devicesPanel(ws) : managePanel(ws, ctx)}
  </div>`
}

const PAGE_SIZES = [10, 25, 50, 100]
// Rows per page: a per-viewer convenience, so the browser keeps it (and the page works without it).
const savedSize = () => {
  try {
    const n = Number(localStorage.getItem('tail-history-size'))
    return PAGE_SIZES.includes(n) ? n : 25
  } catch {
    return 25
  }
}

function historyPanel(ws, state, load) {
  const points = ws.versions.filter(v => v.label)
  const shown = state.onlyPoints ? points : ws.versions
  const toggle = () => {
    state.onlyPoints = !state.onlyPoints
    state.page = 0
    state.draw()
  }
  // A page holds rows as shown: a group of turns counts as one row, opened or not.
  const all = groups(shown)
  const size = (state.pageSize ??= savedSize())
  const pages = Math.max(1, Math.ceil(all.length / size))
  const page = Math.min(state.page ?? 0, pages - 1)
  const go = n => {
    state.page = n
    state.draw()
  }
  const resize = event => {
    state.pageSize = Number(event.target.value)
    state.page = 0
    try {
      localStorage.setItem('tail-history-size', String(state.pageSize))
    } catch {}
    state.draw()
  }
  const pager = all.length > PAGE_SIZES[0]
    ? html`<div class="pager">
        <label class="pager__size">${t('ws.perPage')} <select class="input" @change=${resize}>${PAGE_SIZES.map(n => html`<option value=${n} ?selected=${n === size}>${n}</option>`)}</select></label>
        <span class="muted">${t('ws.pageRange', { from: page * size + 1, to: Math.min(all.length, (page + 1) * size), n: all.length })}</span>
        <span class="pager__nav">
          <button class="btn btn--quiet" type="button" aria-label=${t('ws.pagePrev')} ?disabled=${page === 0} @click=${() => go(page - 1)}>${icon('chevron-left')}</button>
          <span>${t('ws.pageOf', { page: page + 1, pages })}</span>
          <button class="btn btn--quiet" type="button" aria-label=${t('ws.pageNext')} ?disabled=${page >= pages - 1} @click=${() => go(page + 1)}>${icon('chevron-right')}</button>
        </span>
      </div>`
    : null
  return html`<section class="card card--table" aria-labelledby="hist-title" id="history">
    <div class="panel__head"><h2 id="hist-title">${t('ws.history')}</h2>
      <button class="btn btn--quiet" type="button" aria-pressed=${String(state.onlyPoints)} @click=${toggle}>${t('ws.onlyPoints', { n: points.length })}</button></div>
    ${shown.length ? [history(all.slice(page * size, (page + 1) * size), ws, state, load), pager] : html`<div class="empty"><p>${state.onlyPoints ? t('ws.noPoints') : t('home.noVersion')}</p></div>`}
  </section>`
}

/** Ponytail's board for this workspace, grouped by the PC each session started on. */
function statsPanel(ws, state) {
  const box = html`<div data-board><div class="skeleton"></div></div>`.firstElementChild
  box.dataset.label = ws.name
  state.board ??= {}
  Promise.all([get('/api/me/stats'), get('/api/me/turns').catch(() => null)])
    .then(([rows, turns]) => drawBoard(box, rows.filter(r => r.workspace === ws.code), { group: 'device', state: state.board, turns: turns?.filter(r => r.workspace === ws.code) }))
    .catch(error => render(box, alertBox(errorText(error))))
  return box
}

function devicesPanel(ws) {
  return html`<section class="card card--table" aria-labelledby="pcs-title">
    <div class="panel__head"><h2 id="pcs-title">${t('ws.devices')}</h2></div>
    ${ws.devices.length
      ? html`<div class="table-wrap"><table class="table"><thead><tr><th scope="col">${t('home.device')}</th><th scope="col">${t('ws.tab.history')}</th></tr></thead>
          <tbody>${ws.devices.map(d => html`<tr><td><strong>${d.name}</strong></td><td data-label=${t('ws.tab.history')}>${t('ws.deviceVersions', { n: d.versions, when: when(d.lastAt) })}</td></tr>`)}</tbody></table></div>`
      : html`<div class="empty"><p>${t('ws.noDevices')}</p></div>`}
  </section>`
}

function managePanel(ws, ctx) {
  return html`<div class="stack">${ws.mine ? sshCard(ws) : null}<section class="card" aria-labelledby="manage-title">
    <div class="panel__head"><h2 id="manage-title">${t('ws.manageDelete')} ${info(t('ws.manageDeleteInfo'))}</h2></div>
    <button class="btn btn--danger" type="button" @click=${() => remove(ws, ctx)}>${icon('trash')}${t('ws.delete')}</button>
  </section></div>`
}

/** Which of the accesses the admin gave this person this workspace's Claude may use (none shown without the permission). */
function sshCard(ws) {
  const card = html`<div></div>`.firstElementChild
  get('/api/me/ssh').then(({ grants }) => {
    if (!grants.length) return
    render(card, html`<section class="card stack" aria-labelledby="ssh-title">
      <div class="panel__head"><h2 id="ssh-title">${t('wssh.title')} ${info(t('wssh.info'))}</h2></div>
      ${grants.map(g => {
        const box = html`<label class="check"><input type="checkbox" ?checked=${g.workspaces.includes(ws.code)}><span><strong class="mono">${g.unixUser}@${g.server}</strong> <span class="small muted">${t(`ssh.approval.${g.approval}`)}</span></span></label>`.firstElementChild
        box.querySelector('input').addEventListener('change', async event => {
          try {
            await put(`/api/me/ssh/${g.id}`, { workspace: ws.code, on: event.target.checked })
          } catch (error) {
            event.target.checked = !event.target.checked
            box.after(alertBox(errorText(error)))
          }
        })
        return box
      })}
      <p class="small muted">${t('wssh.hint')}</p></section>`)
  }, () => {})
  return card
}

/** The /tail command for an action, to paste in Claude on the PC. */
export const commandFor = (ws, action, seq) =>
  ({
    take: `/tail take --id ${ws.code}`,
    release: '/tail release',
    restore: `/tail restore --id ${ws.code} ${seq ?? ''}`.trim(),
    point: '/tail point "…"',
  })[action]

function showCommand(ws, action, seq) {
  dialog(html`<h2>${t(`ws.act.${action}`)}</h2><p class="muted">${t(`ws.hint.${action}`)}</p>${copyBlock(commandFor(ws, action, seq))}`)
}

/**
 * Each action in its own box: what it does in its "i", then its control. An action that cannot run now is disabled,
 * and its "i" says why. In "remote" mode the dashboard sends it to a PC with Claude open; otherwise it shows the
 * /tail command to paste there.
 */
function actions(ws, load, href, go) {
  if (!ws.mine) return html`<p class="muted">${t('ws.notYours')}</p>`
  const remote = ws.actions === 'remote'
  const latest = ws.versions.some(v => !v.conflict)
  // Point and release run on the PC that has the lock; remote, only when that PC is listening.
  const holder = ws.lock && ws.reachable?.find(d => d.name === ws.lock.deviceName)
  const onHolder = !ws.lock ? t('ws.off.noLock') : remote && !holder ? t('ws.off.noListener') : null
  const box = (name, title, why, control) => html`<div class=${why ? 'action action--off' : 'action'}>
    <div class="action__head"><h3>${title}</h3>${info(why ?? t(`ws.${name}.info`))}</div>${control}</div>`
  const off = label => html`<button class="btn" type="button" disabled>${label}</button>`
  const command = (action, why) => (why ? off(t('ws.copyCmd')) : copyBlock(commandFor(ws, action)))

  // The version is chosen right here (newest first, restore points named); the history has the same button per row.
  const restore = latest
    ? (() => {
        const pick = html`<select class="input" aria-label=${t('ws.version')}>${ws.versions.map(v => html`<option value=${v.seq}>${vname(v.seq)}, ${short(v.createdAt)}${v.label ? `, ${v.label}` : v.conflict ? `, ${t('ws.conflict')}` : ''}</option>`)}</select>`.firstElementChild
        const run = () => (ws.actions === 'remote' ? remoteRestore(ws, Number(pick.value), showCommand) : showCommand(ws, 'restore', Number(pick.value)))
        return box('restore', t('ws.restoreTitle'), null, html`<div class="cluster">${pick}<button class="btn btn--primary" type="button" @click=${run}>${t('ws.restore')}</button></div>`)
      })()
    : box('restore', t('ws.restoreTitle'), t('ws.off.noVersion'), off(t('ws.restore')))

  const pointWhy = onHolder
  const point = remote && !pointWhy
    ? (() => {
        const name = html`<input class="input" id="point-label" maxlength="120" placeholder=${t('remote.pointPlaceholder')} aria-label=${t('remote.pointLabel')}>`.firstElementChild
        return box('point', t('ws.act.point'), null, html`<div class="cluster">${name}
          <button class="btn btn--primary" type="button" @click=${() => runRemote(ws, holder.deviceId, 'point', { label: name.value })}>${t('ws.pointCreate')}</button></div>`)
      })()
    : box('point', t('ws.act.point'), pointWhy, remote
        ? html`<div class="cluster"><input class="input" disabled placeholder=${t('remote.pointPlaceholder')} aria-label=${t('remote.pointLabel')}>${off(t('ws.pointCreate'))}</div>`
        : command('point', pointWhy))

  const lockLine = html`<span>${ws.lock ? t('ws.lockHeld', { device: ws.lock.deviceName }) : t('ws.lockFree')}</span>`
  const releaseWhy = ws.lock ? onHolder : null
  const release = !ws.lock
    ? box('lock', t('ws.act.lock'), null, html`<div class="cluster">${lockLine}</div>`)
    : box('lock', t('ws.act.lock'), releaseWhy, html`<div class="cluster">${lockLine}${
        remote && !releaseWhy
          ? html`<button class="btn" type="button" @click=${() => runRemote(ws, holder.deviceId, 'release')}>${t('ws.act.release')}</button>`
          : remote ? off(t('ws.act.release')) : command('release', releaseWhy)}</div>`)

  return html`<div class="stack"><div class="actions">${restore}${point}${release}</div>${remote ? remoteOutput(ws) : null}</div>`
}

const usageLine = u => (u ? t('ws.usageLine', { turns: u.turns, tokens: compact(u.tokens), time: minutes(u.activeMs) }) : '—')
const sum = items => {
  const used = items.filter(v => v.usage)
  return {
    files: items.reduce((n, v) => n + (v.filesChanged ?? 0), 0),
    usage: used.length ? used.reduce((u, v) => ({ turns: u.turns + v.usage.turns, tokens: u.tokens + v.usage.tokens, activeMs: u.activeMs + v.usage.activeMs }), { turns: 0, tokens: 0, activeMs: 0 }) : null,
  }
}

/** One version in full; a safety copy says until when it stays. */
function details(v) {
  dialog(html`<h2>${vname(v.seq)}</h2><dl class="rows">
    ${v.label ? html`<dt>${t('ws.pointRow')}</dt><dd>${v.label}</dd>` : null}
    ${v.conflict ? html`<dt>${t('ws.kind')}</dt><dd>${t('ws.conflict')}</dd><dt>${t('ws.keptUntil')}</dt><dd>${t('ws.keptUntilLine', { when: when(v.createdAt + SAFETY_TTL_MS) })}</dd>` : null}
    <dt>${t('ws.when')}</dt><dd>${when(v.createdAt)}</dd>
    <dt>${t('home.device')}</dt><dd>${v.deviceName}</dd>
    <dt>${t('ws.files')}</dt><dd>${v.filesChanged ?? '—'}</dd>
    <dt>${t('ws.usage')}</dt><dd>${usageLine(v.usage)}</dd>
  </dl>`)
}

function history(groupsShown, ws, state, load) {
  const restore = seq => (ws.actions === 'remote' ? remoteRestore(ws, seq, showCommand) : showCommand(ws, 'restore', seq))
  const restoreButton = seq => (ws.mine ? html`<button class="btn btn--quiet" type="button" @click=${() => restore(seq)}>${t('ws.restore')}</button>` : null)
  const row = (v, inner) => html`<tr class=${inner ? 'row--inner' : ''}>
      <td><button class="btn btn--quiet" type="button" @click=${() => details(v)}><strong class="ver">${vname(v.seq)}</strong></button>${v.label ? html` <span class="chip chip--accent">${v.label}</span>` : null}${v.conflict ? html` <span class="chip">${t('ws.conflict')}</span>` : null}</td>
      <td data-label=${t('ws.when')}>${when(v.createdAt)}</td>
      <td data-label=${t('home.device')}>${v.deviceName}</td>
      <td data-label=${t('ws.files')} class="num">${v.filesChanged ?? '—'}</td>
      <td data-label=${t('ws.usage')}>${usageLine(v.usage)}</td>
      <td>${restoreButton(v.seq)}</td>
    </tr>`
  const group = ({ items }) => {
    if (items.length === 1) return [row(items[0])]
    const [newest, oldest] = [items[0], items.at(-1)]
    const open = state.open.has(newest.seq)
    const toggle = () => {
      open ? state.open.delete(newest.seq) : state.open.add(newest.seq)
      state.draw()
    }
    const total = sum(items)
    return [
      html`<tr>
        <td><button class="btn btn--quiet" type="button" aria-expanded=${String(open)} @click=${toggle}>${icon(open ? 'chevron-down' : 'chevron-right')}<strong class="ver">${vname(oldest.seq)}–${vname(newest.seq)}</strong></button> <span class="chip">${t('ws.turns', { n: items.length })}</span></td>
        <td data-label=${t('ws.when')}>${when(oldest.createdAt)} → ${when(newest.createdAt)}</td>
        <td data-label=${t('home.device')}>${newest.deviceName}</td>
        <td data-label=${t('ws.files')} class="num">${total.files}</td>
        <td data-label=${t('ws.usage')}>${usageLine(total.usage)}</td>
        <td>${restoreButton(newest.seq)}</td>
      </tr>`,
      ...(open ? items.map(v => row(v, true)) : []),
    ]
  }
  return html`<div class="table-wrap"><table class="table">
    <thead><tr><th scope="col">${t('ws.version')}</th><th scope="col">${t('ws.when')}</th><th scope="col">${t('home.device')}</th>
      <th scope="col">${t('ws.files')}</th><th scope="col">${t('ws.usage')}</th><th scope="col"><span class="visually-hidden">${t('home.actions')}</span></th></tr></thead>
    <tbody>${groupsShown.flatMap(group)}</tbody></table></div>`
}

function remove(ws, ctx) {
  dialog(html`<h2>${t('ws.deleteTitle', { name: ws.name })}</h2><p class="muted">${t('ws.deleteHint')}</p>
    <div class="field"><label for="confirm-ws">${t('ws.typeCode', { code: ws.code })}</label><input class="input mono" id="confirm-ws" autocomplete="off" required></div>`, async box => {
    if (box.querySelector('#confirm-ws').value.trim().toUpperCase() !== ws.code) throw Object.assign(new Error(), { code: 'name_mismatch' })
    await del(`/api/workspaces/${encodeURIComponent(ws.id)}`)
    ctx.flash(t('ws.deleted', { name: ws.name }))
    ctx.navigate('/')
  })
}

