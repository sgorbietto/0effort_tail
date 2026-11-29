// Settings → Remote sessions: turning them on (with what that means), the runners (approve, change, remove) and
// adding one, here or on another machine, with the commands to run there.

import { del, get, post, put } from '../api.js'
import { html, render } from '../html.js'
import { language, t } from '../i18n.js'
import { alertBox, icon } from '../icons.js'
import { copyBlock, dialog, errorText } from '../ui.js'
import { fingerprint, mb } from '../sessions.js'

const REPO = 'https://github.com/sgorbietto/0effort_tail.git'
const when = ms => (ms ? new Date(ms).toLocaleString(language(), { dateStyle: 'short', timeStyle: 'short' }) : '—')

export function remoteSettings(s, ctx) {
  const root = html`<div class="stack"><div data-switch></div><div data-runners><div class="skeleton"></div></div><div data-add></div></div>`.firstElementChild
  render(root.querySelector('[data-switch]'), switchCard(s, ctx))
  if (s.remote?.enabled) {
    loadRunners(root, s)
    // Apart from the list: the live reloads of the list must not wipe the commands just shown here.
    render(root.querySelector('[data-add]'), addCard(s, () => loadRunners(root, s)))
  } else render(root.querySelector('[data-runners]'), '')
  ctx.live?.(['runners', 'remote'], () => s.remote?.enabled && loadRunners(root, s))
  return root
}

function switchCard(s, ctx) {
  const on = s.remote?.enabled === true
  const form = html`<form class="card stack" novalidate>
    <h2>${t('rset.title')}</h2>
    <p>${t('rset.what')}</p>
    <ul class="stack small">${['how', 'key', 'claude', 'perms', 'net', 'git', 'docker'].map(k => html`<li>${t(`rset.point.${k}`)}</li>`)}</ul>
    ${alertBox(t('rset.warning'))}
    <label class="check"><input type="checkbox" name="enabled" ?checked=${on}><span>${t('rset.enable')}</span></label>
    <p class="small muted">${t('rset.rolesHint')}</p>
    <div data-errors></div>
    <div><button class="btn btn--primary" type="submit">${t('admin.save')}</button></div></form>`.firstElementChild
  form.addEventListener('submit', async event => {
    event.preventDefault()
    try {
      await put('/api/settings', { remote: { enabled: form.elements.enabled.checked } })
      ctx.flash(t('profile.saved'))
      ctx.navigate(location.pathname + location.search, { replace: true })
    } catch (error) {
      form.querySelector('[data-errors]').replaceChildren(alertBox(errorText(error)))
    }
  })
  return form
}

async function loadRunners(root, s) {
  const slot = root.querySelector('[data-runners]')
  let runners
  try {
    runners = await get('/api/runners')
  } catch (error) {
    return render(slot, alertBox(errorText(error)))
  }
  const reload = () => loadRunners(root, s)
  const prints = await Promise.all(runners.map(r => fingerprint(r.publicKey)))
  render(slot, html`<section class="card stack"><h2>${t('rset.runners')}</h2>
      ${runners.length ? null : html`<p class="muted">${t('rset.none')}</p>`}
      ${runners.map((r, i) => runnerRow(r, prints[i], reload, s))}</section>`)
}

function runnerRow(r, fp, reload, s) {
  const state = r.status === 'active' ? (r.online ? 'online' : 'offline') : r.status
  const row = html`<article class="well stack">
    <div class="cluster"><strong>${r.name}</strong><span class=${`chip ${state === 'online' ? 'chip--accent' : state === 'registered' ? 'chip--warn' : ''}`}>${t(`rset.state.${state}`)}</span></div>
    <dl class="rows">
      ${r.status === 'waiting' ? null : html`<dt>${t('rset.fingerprint')}</dt><dd><span class="mono">${fp}</span></dd>`}
      ${r.host ? html`<dt>${t('rset.host')}</dt><dd>${t('rset.hostLine', { name: r.host.name ?? '—', cpus: r.host.cpus ?? '?', ram: r.host.ramMb ? mb(r.host.ramMb) : '?', docker: r.host.docker ?? '?' })}</dd>` : null}
      <dt>${t('rset.allotment')}</dt><dd>${t('rset.allotLine', { vcpu: r.vcpu, ram: mb(r.ramMb), n: r.maxSessions })}</dd>
      <dt>${t('rset.inUse')}</dt><dd>${t('rset.allotLine', { vcpu: r.used.vcpu, ram: mb(r.used.ram_mb), n: r.used.sessions })}</dd>
      <dt>${t('rset.lastSeen')}</dt><dd>${when(r.lastSeen)}</dd>
    </dl>
    <div class="cluster" data-actions></div><div data-out></div></article>`.firstElementChild
  const actions = row.querySelector('[data-actions]')
  const out = row.querySelector('[data-out]')
  const fail = error => render(out, alertBox(errorText(error)))
  if (r.status === 'registered')
    actions.append(html`<button class="btn btn--primary" type="button" @click=${() =>
      dialog(html`<h2>${t('rset.approveTitle')}</h2><p>${t('rset.approveHint')}</p><p class="mono">${fp}</p>`, async () => {
        await post(`/api/runners/${r.id}/approve`)
        reload()
      })}>${t('rset.approve')}</button>`)
  if (r.status === 'waiting')
    actions.append(html`<button class="btn" type="button" @click=${async () => {
      try {
        const { code } = await post(`/api/runners/${r.id}/code`)
        const setup = r.place === 'local' ? await get('/api/runners/setup').catch(() => ({ local: null })) : { local: null }
        // In a dialog: the list redraws live (this very request announces a change) and would wipe it. All the steps:
        // each skips itself when already done, so following them top to bottom always works.
        dialog(html`<h2>${t('rset.newCodeTitle')}</h2><p class="small">${t('rset.newCodeHint')}</p>${instructions(code, r.place, s, setup.local)}`)
      } catch (error) {
        fail(error)
      }
    }}>${t('rset.newCode')}</button>`)
  actions.append(
    html`<button class="btn" type="button" @click=${() => {
      const box = dialog(html`<h2>${t('admin.edit')} · ${r.name}</h2>${runnerForm(r, async body => {
        await put(`/api/runners/${r.id}`, body)
        box.close()
        reload()
      })}`)
    }}>${t('admin.edit')}</button>`,
    html`<button class="btn btn--quiet btn--danger" type="button" @click=${() =>
      dialog(html`<h2>${t('rset.removeTitle', { name: r.name })}</h2><p>${t('rset.removeHint')}</p>`, async () => {
        await del(`/api/runners/${r.id}`)
        reload()
      })}>${icon('trash')}${t('admin.delete')}</button>`,
  )
  return row
}

/** Name and what the runner may give in all: vCPU, RAM, sessions at once. */
function runnerForm(r, save, extra = null) {
  const form = html`<form class="stack" novalidate>
    ${extra}
    <div class="field"><label for="rn-name">${t('profile.name')}</label><input class="input" id="rn-name" name="name" value=${r?.name ?? ''} required maxlength="64"></div>
    <div class="split">
      <div class="field"><label for="rn-vcpu">vCPU</label><input class="input" id="rn-vcpu" name="vcpu" type="number" min="1" value=${r?.vcpu ?? 2} required></div>
      <div class="field"><label for="rn-ram">${t('rs.ram')}</label><input class="input" id="rn-ram" name="ram" type="number" min="0.5" step="0.5" value=${r ? r.ramMb / 1024 : 4} required></div>
      <div class="field"><label for="rn-n">${t('rset.maxSessions')}</label><input class="input" id="rn-n" name="n" type="number" min="1" value=${r?.maxSessions ?? 2} required></div>
    </div>
    <p class="small muted">${t('rset.allotHint')}</p>
    <div data-errors></div><div><button class="btn btn--primary" type="submit">${t('admin.save')}</button></div></form>`.firstElementChild
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const f = form.elements
    try {
      await save({ name: f.name.value.trim(), vcpu: Number(f.vcpu.value), ram_mb: Math.round(Number(f.ram.value) * 1024), max_sessions: Number(f.n.value), where: f.where?.value })
    } catch (error) {
      form.querySelector('[data-errors]').replaceChildren(alertBox(errorText(error)))
    }
  })
  return form
}

function addCard(s, reload) {
  const card = html`<section class="card stack"><h2>${t('rset.add')}</h2><p class="muted">${t('rset.addHint')}</p><div data-body></div></section>`.firstElementChild
  const where = html`<fieldset class="stack"><legend class="label">${t('rset.where')}</legend>
    <label class="check"><input type="radio" name="where" value="local" checked><span><strong>${t('rset.where.local')}</strong> <span class="muted small">${t('rset.where.localHint')}</span></span></label>
    <label class="check"><input type="radio" name="where" value="remote"><span><strong>${t('rset.where.remote')}</strong> <span class="muted small">${t('rset.where.remoteHint')}</span></span></label></fieldset>`
  render(card.querySelector('[data-body]'), runnerForm(null, async body => {
    const { code } = await post('/api/runners', body)
    const setup = body.where === 'local' ? await get('/api/runners/setup').catch(() => ({ local: null })) : { local: null }
    reload()
    render(card.querySelector('[data-body]'), html`<div class="stack">${instructions(code, body.where, s, setup.local)}
      <div><button class="btn" type="button" @click=${() => card.replaceWith(addCard(s, reload))}>${t('rset.done')}</button></div></div>`)
  }, where))
  return card
}

const serverOf = s => (s.publicUrl || location.origin).replace(/\/+$/, '')
// -H: the runner keeps its key in its own home; some sudo setups would leave HOME at the caller's.
const registerCommand = (s, code) => `cd /opt/0effort_tail && sudo -H -u tail-runner node runner/main.js register ${serverOf(s)} ${code}`
const PRIVATE = '10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 100.64.0.0/10'

/**
 * Everything the runner's machine needs, assuming nothing: check the requirements, a user of its own in the docker
 * group, the program, register, the firewall, the service, a check that it runs. Steps 1 and 2 skip themselves when
 * already done, so the list can always be followed again from the top. On the Tail Server's machine the program is
 * copied from the server's own checkout (no GitHub access needed); elsewhere it comes from GitHub.
 */
function instructions(code, where, s = {}, local = null) {
  const copy = where === 'local' && local?.user
  const step = (label, command, hint) => html`<li class="stack"><span class="small">${t(label)}</span>${command ? copyBlock(command) : null}${hint ? html`<span class="small muted">${hint}</span>` : null}</li>`
  return html`<div class="stack guide">
    <p>${t('rset.codeLine', { code })}</p>
    <p class="small muted">${t('rset.needs')}</p>
    ${where === 'local' ? alertBox(t('rset.localNote'), 'info') : where === 'remote' ? alertBox(t('rset.remoteNote'), 'info') : null}
    <ol class="stack">
      ${step('rset.step0', "systemctl --version | head -1; sudo docker version --format 'Docker {{.Server.Version}}'; node --version; git --version", t('rset.step0Hint'))}
      ${step('rset.step1', 'id tail-runner >/dev/null 2>&1 || sudo useradd --system --create-home --groups docker tail-runner; sudo -H -u tail-runner node --version', t('rset.step1Hint'))}
      ${copy
        ? step('rset.step2Local', `[ -d /opt/0effort_tail ] || { sudo -u ${local.user} git clone -q ${local.repo} /tmp/0effort_tail && sudo mv /tmp/0effort_tail /opt/0effort_tail && sudo chown -R tail-runner: /opt/0effort_tail; }`)
        : step('rset.step2Git', `[ -d /opt/0effort_tail ] || { sudo git clone ${REPO} /opt/0effort_tail && sudo chown -R tail-runner: /opt/0effort_tail; }`, t('rset.gitPrivate'))}
      ${step('rset.step3', registerCommand(s, code), t('rset.afterRegister'))}
      <li class="stack"><span class="small">${t('rset.stepFirewall')}</span><span class="small muted">${t('rset.firewallWhy')}</span>
        <span class="small">${t('rset.firewallNft')}</span>${copyBlock(`iifname "tailrun0" oifname != "tailrun0" ip daddr != { ${PRIVATE} } accept`)}
        <span class="small">${t('rset.firewallIpt')}</span>${copyBlock(`sudo iptables -I DOCKER-USER -i tailrun0 -d ${PRIVATE.replace(/, /g, ',')} -j DROP && sudo iptables -I INPUT -i tailrun0 -j DROP`)}
        <span class="small muted">${t('rset.firewallKeep')}</span></li>
      ${step('rset.step5', 'sed "s|/usr/bin/node|$(command -v node)|" /opt/0effort_tail/deploy/tail-runner.service | sudo tee /etc/systemd/system/tail-runner.service >/dev/null && sudo systemctl daemon-reload && sudo systemctl enable --now tail-runner')}
      ${step('rset.step6', 'sudo journalctl -u tail-runner -f', t('rset.step6Hint'))}
    </ol></div>`
}
