// SSH access (admin): the certificate authority, the servers that trust it, who reaches each one as which unix user,
// and every certificate asked. Each step that happens on the host is a guide: the command, what to expect, a check.

import { del, get, post, put } from '../api.js'
import { html, render } from '../html.js'
import { language, t } from '../i18n.js'
import { alertBox, icon } from '../icons.js'
import { copyBlock, dialog, errorText, field } from '../ui.js'
import { secondFactor } from './ssh-approve.js'

const when = ms => (ms ? new Date(ms).toLocaleString(language(), { dateStyle: 'short', timeStyle: 'short' }) : '—')

export default function adminSsh(ctx) {
  const root = html`<div class="page">
    <div class="page-head"><div><h1>${t('ssh.title')}</h1><p>${t('ssh.hint')}</p></div></div>
    <div data-body><div class="skeleton"></div></div>
  </div>`.firstElementChild
  // What was just shown (a new access's commands) stays across the live reloads until it is closed.
  const state = { made: null }
  const load = async () => {
    let data
    try {
      data = await get('/api/ssh')
    } catch (error) {
      return render(root.querySelector('[data-body]'), alertBox(errorText(error)))
    }
    render(root.querySelector('[data-body]'), body(data, state, load))
  }
  load()
  ctx.live(['ssh', 'users', 'roles'], load)
  return root
}

function body(data, state, load) {
  return html`<div class="stack">
    ${data.servers.length ? null : emptyState()}
    ${data.servers.map(s => serverCard(s, data, state, load))}
    ${addServer(load)}
    ${caCard(data.ca, load)}
  </div>`
}

const emptyState = () => html`<section class="card stack">
  <h2>${t('ssh.empty.title')}</h2>
  <p>${t('ssh.empty.what')}</p>
  <ul class="stack small">${['cert', 'ip', 'approve', 'log'].map(k => html`<li>${t(`ssh.empty.${k}`)}</li>`)}</ul>
  ${alertBox(t('ssh.empty.risk'))}
  <p class="small muted">${t('ssh.empty.first')}</p>
</section>`

function caCard(ca, load) {
  const card = html`<section class="card stack"><h2>${t('ssh.ca')}</h2><p class="small muted">${t('ssh.caHint')}</p>
    <dl class="rows"><dt>${t('ssh.fingerprint')}</dt><dd><span class="mono">${ca.fingerprint}</span></dd><dt>${t('ssh.created')}</dt><dd>${when(ca.createdAt)}</dd></dl>
    <div><button class="btn btn--quiet btn--danger" type="button">${t('ssh.rotate')}</button></div></section>`.firstElementChild
  card.querySelector('button').addEventListener('click', () => {
    const box = dialog(html`<h2>${t('ssh.rotate')}</h2><p>${t('ssh.rotateHint')}</p><div data-factor></div>`)
    render(box.querySelector('[data-factor]'), secondFactor('/api/ssh/ca/options', '/api/ssh/ca/rotate', t('ssh.rotate'), () => {
      box.close()
      load()
    }))
  })
  return card
}

/** Where a server stands: needs the install, installed, an access works, or the last try failed. */
function stateOf(s) {
  if (!s.hostKey) return ['install', 'chip--warn']
  if (s.grants.some(g => g.lastResult === 'ok')) return ['works', 'chip--accent']
  if (s.grants.some(g => g.lastResult && g.lastResult !== 'ok')) return ['problem', 'chip--warn']
  return ['installed', '']
}

function serverCard(s, data, state, load) {
  const [st, chip] = stateOf(s)
  const card = html`<section class="card stack">
    <div class="cluster"><h2>${s.name}</h2><span class="mono small">${s.host}:${s.port}</span><span class=${`chip ${chip}`}>${t(`ssh.state.${st}`)}</span>${s.gate ? html`<span class="chip">${t('ssh.gate')}</span>` : null}</div>
    <ol class="stack guide">
      <li class="stack"><strong>${t('ssh.step.install')}</strong><span class="small">${t('ssh.step.installHint', { host: s.host })}</span>
        ${copyBlock(data.ca.install)}
        <span class="small muted">${t('ssh.step.installExpect')}</span>
        <div class="cluster"><button class="btn" type="button" data-check>${t('ssh.check')}</button><span data-checked class="small"></span></div></li>
      <li class="stack"><strong>${t('ssh.step.hostKey')}</strong><span class="small">${t('ssh.step.hostKeyHint')}</span>
        <form class="stack" novalidate data-hostkey>
          <div class="field"><label for=${`hk-${s.id}`}>${t('ssh.hostKey')}</label><input class="input mono" id=${`hk-${s.id}`} name="hostKey" value=${s.hostKey ?? ''} placeholder="ssh-ed25519 AAAA…"></div>
          ${s.hostKeyFingerprint ? html`<span class="small muted">${t('ssh.hostKeyFp', { fp: s.hostKeyFingerprint })}</span>` : null}
          <div data-errors></div><div><button class="btn" type="submit">${t('admin.save')}</button></div></form></li>
      <li class="stack"><strong>${t('ssh.step.grant')}</strong><span class="small">${t('ssh.step.grantHint')}</span>
        ${s.grants.map(g => grantRow(g, s, state, load))}
        ${s.hostKey ? addGrant(s, data.users, state, load) : html`<span class="small muted">${t('ssh.step.grantAfter')}</span>`}</li>
      <li class="stack"><strong>${t('ssh.step.test')}</strong><span class="small">${t('ssh.step.testHint')}</span>
        ${copyBlock(`/tail ssh ${s.name} -- true`)}
        <span class="small muted">${t('ssh.step.testExpect')}</span></li>
    </ol>
    <details class="well"><summary>${t('ssh.log', { n: s.requests.length })}</summary>${requestsTable(s.requests)}</details>
    <div class="cluster"><button class="btn" type="button" data-edit>${t('admin.edit')}</button>
      <button class="btn btn--quiet btn--danger" type="button" data-remove>${icon('trash')}${t('admin.delete')}</button></div>
  </section>`.firstElementChild

  // The result is kept in the page's state: the check is a write, and the live reload it causes redraws this card.
  const shown = card.querySelector('[data-checked]')
  shown.textContent = state.checked?.[s.id] ?? ''
  const button = card.querySelector('[data-check]')
  button.addEventListener('click', async () => {
    button.disabled = true
    let text
    try {
      const r = await post(`/api/ssh/servers/${s.id}/check`)
      text = r.ok ? t('ssh.checkOk', { banner: r.banner }) : t(`ssh.check.${r.problem}`, { host: s.host, port: s.port })
      if (r.ok && !r.hostKey) text += ` ${t('ssh.checkNext')}`
      if (!r.ok && r.gate) text += ` ${t('ssh.checkGate')}`
    } catch (error) {
      text = errorText(error)
    }
    state.checked = { ...state.checked, [s.id]: text }
    shown.textContent = text
    button.disabled = false
  })
  const hostKey = card.querySelector('[data-hostkey]')
  hostKey.addEventListener('submit', async event => {
    event.preventDefault()
    try {
      await put(`/api/ssh/servers/${s.id}`, { host_key: hostKey.elements.hostKey.value })
      load()
    } catch (error) {
      hostKey.querySelector('[data-errors]').replaceChildren(alertBox(errorText(error)))
    }
  })
  card.querySelector('[data-edit]').addEventListener('click', () => {
    const box = dialog(html`<h2>${t('admin.edit')} · ${s.name}</h2>${serverForm(s, async body => {
      await put(`/api/ssh/servers/${s.id}`, body)
      box.close()
      load()
    })}`)
  })
  card.querySelector('[data-remove]').addEventListener('click', () =>
    dialog(html`<h2>${t('ssh.removeServer', { name: s.name })}</h2><p>${t('ssh.removeServerHint')}</p>${copyBlock('sudo rm -f /etc/ssh/sshd_config.d/50-tail.conf /etc/ssh/tail_ca.pub && sudo rm -rf /etc/ssh/tail_principals && sudo systemctl reload ssh')}`, async () => {
      await del(`/api/ssh/servers/${s.id}`)
      load()
    }))
  return card
}

/** What the admin (or the person) does next with this access, so nobody has to ask Claude to carry it on. */
function nextStep(g, s) {
  if (g.lastResult === 'ok') return null
  if (g.pending) return alertBox(t('ssh.next.pending', { user: g.username }), 'info')
  if (!g.workspaces) return alertBox(t('ssh.next.switch', { user: g.username }), 'info')
  return html`<div class="stack">${alertBox(g.lastResult ? t('ssh.next.retry', { why: t(`ssh.result.${g.lastResult}`) }) : t('ssh.next.test', { user: g.username }), 'info')}
    ${copyBlock(`/tail ssh ${s.name} -- true`)}${g.approval === '2fa' ? html`<span class="small muted">${t('ssh.next.approve')}</span>` : null}</div>`
}

function grantRow(g, s, state, load) {
  const fresh = state.made === g.id
  const row = html`<article class="well stack">
    <div class="cluster"><strong>${g.username}</strong><span>→</span><span class="mono">${g.unixUser}@${s.name}</span>
      <span class=${`chip ${g.approval === '2fa' ? 'chip--warn' : ''}`}>${t(`ssh.approval.${g.approval}`)}</span>
      ${g.lastResult ? html`<span class=${`chip ${g.lastResult === 'ok' ? 'chip--accent' : 'chip--warn'}`}>${t(`ssh.result.${g.lastResult}`)}</span>` : html`<span class="chip">${t('ssh.result.none')}</span>`}</div>
    <span class="small muted">${t('ssh.lastUsed', { when: when(g.lastUsedAt) })}</span>
    ${nextStep(g, s)}
    <details ?open=${fresh}><summary class="small">${t('ssh.grantCommand')}</summary><div class="stack">
      <span class="small">${t('ssh.grantCommandHint', { user: g.unixUser, host: s.host })}</span>${copyBlock(g.command)}
      <span class="small muted">${t('ssh.restrictNote')}</span></div></details>
    <div><button class="btn btn--quiet btn--danger" type="button">${t('ssh.removeGrant')}</button></div></article>`.firstElementChild
  row.querySelector('button.btn--danger').addEventListener('click', () =>
    dialog(html`<h2>${t('ssh.removeGrant')}</h2><p>${t('ssh.removeGrantHint')}</p>${copyBlock(g.revoke)}`, async () => {
      await del(`/api/ssh/grants/${g.id}`)
      load()
    }))
  return row
}

function addGrant(s, users, state, load) {
  if (!users.length) return html`<p class="small muted">${t('ssh.noUsers')}</p>`
  const form = html`<form class="well stack" novalidate>
    <div class="split">
      <div class="field"><label for=${`gu-${s.id}`}>${t('field.username')}</label><select class="input" id=${`gu-${s.id}`} name="user">${users.map(u => html`<option value=${u.id}>${u.username}</option>`)}</select></div>
      ${field({ id: `gx-${s.id}`, label: t('ssh.unixUser'), placeholder: 'deploy', hint: t('ssh.unixUserHint') })}
    </div>
    <fieldset class="stack"><legend class="label">${t('ssh.approval')}</legend>
      ${['2fa', 'auto'].map(a => html`<label class="check"><input type="radio" name="approval" value=${a} ?checked=${a === '2fa'}><span><strong>${t(`ssh.approval.${a}`)}</strong> <span class="small muted">${t(`ssh.approval.${a}.hint`)}</span></span></label>`)}</fieldset>
    <label class="check"><input type="checkbox" name="root"><span>${t('ssh.canRoot')} <span class="small muted">${t('ssh.canRootHint')}</span></span></label>
    <div data-errors></div><div><button class="btn btn--primary" type="submit">${icon('plus')}${t('ssh.addGrant')}</button></div></form>`.firstElementChild
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const f = form.elements
    try {
      const { id } = await post('/api/ssh/grants', { server_id: s.id, user_id: f.user.value, unix_user: f[`gx-${s.id}`].value.trim(), approval: f.approval.value, root: f.root.checked })
      state.made = id
      load()
    } catch (error) {
      form.querySelector('[data-errors]').replaceChildren(alertBox(errorText(error)))
    }
  })
  return form
}

function requestsTable(requests) {
  if (!requests.length) return html`<p class="small muted">${t('ssh.noRequests')}</p>`
  return html`<div class="table-wrap"><table class="table">
    <thead><tr>${['when', 'who', 'from', 'ip', 'workspace', 'state', 'by', 'result'].map(c => html`<th scope="col">${t(`ssh.col.${c}`)}</th>`)}</tr></thead>
    <tbody>${requests.map(r => html`<tr>
      <td>${when(r.created_at)}</td><td>${r.username} → ${r.unix_user ?? '—'}</td>
      <td>${r.device_kind === 'session' ? t('ssh.remoteSession') : r.device ?? '—'}</td><td class="mono">${r.ip}</td>
      <td>${r.workspace ?? '—'}</td><td>${t(`ssh.req.${r.state}`)}</td><td>${r.approved_by ?? '—'}</td>
      <td>${r.result ? t(`ssh.result.${r.result}`) : '—'}</td></tr>`)}</tbody></table></div>`
}

/** Name, host, port and the optional gate (its token is kept sealed; empty keeps the one saved). */
function serverForm(s, save) {
  const form = html`<form class="stack" novalidate>
    <div class="split">
      ${field({ id: 'sv-name', label: t('ssh.name'), value: s?.name ?? '', placeholder: 'web1', hint: t('ssh.nameHint') })}
      ${field({ id: 'sv-host', label: t('ssh.host'), value: s?.host ?? '', placeholder: '203.0.113.10' })}
      ${field({ id: 'sv-port', label: t('ssh.port'), type: 'number', value: String(s?.port ?? 22) })}
    </div>
    ${field({ id: 'sv-exec', label: t('ssh.execHost'), value: s?.execHost ?? '', required: false, placeholder: '127.0.0.1', hint: t('ssh.execHint') })}
    <details class="well" ?open=${Boolean(s?.gate)}><summary>${t('ssh.gateTitle')}</summary><div class="stack">
      <p class="small muted">${t('ssh.gateHint')}</p>
      ${field({ id: 'sv-gate', label: t('ssh.gateUrl'), type: 'url', value: s?.gateUrl ?? '', required: false, placeholder: 'https://' })}
      ${field({ id: 'sv-token', label: t('ssh.gateToken'), type: 'password', required: false, hint: s?.gate ? t('settings.secretKept') : null })}
    </div></details>
    <div data-errors></div><div><button class="btn btn--primary" type="submit">${t('admin.save')}</button></div></form>`.firstElementChild
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const f = form.elements
    try {
      await save({ name: f['sv-name'].value, host: f['sv-host'].value, port: Number(f['sv-port'].value), exec_host: f['sv-exec'].value, gate_url: f['sv-gate'].value, gate_token: f['sv-token'].value })
    } catch (error) {
      form.querySelector('[data-errors]').replaceChildren(alertBox(errorText(error)))
    }
  })
  return form
}

function addServer(load) {
  return html`<section class="card stack"><h2>${t('ssh.addServer')}</h2><p class="small muted">${t('ssh.addServerHint')}</p>${serverForm(null, async body => {
    await post('/api/ssh/servers', body)
    load()
  })}</section>`
}
