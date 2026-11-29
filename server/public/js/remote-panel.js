// The "Remote session" tab of a workspace: the session running on it (open the chat, stop it), or the form to start
// one on a runner with the resources chosen within the role's limits and the runner's free room.

import { post } from './api.js'
import { html, render } from './html.js'
import { language, t } from './i18n.js'
import { alertBox } from './icons.js'
import { dialog, errorText } from './ui.js'
import { EFFORTS, MODEL_ALIASES, MODES, fingerprint, mb, startSession } from './sessions.js'

const LIVE = ['starting', 'running', 'stopping']
const when = ms => new Date(ms).toLocaleString(language(), { dateStyle: 'medium', timeStyle: 'short' })

export function remotePanel(ws, remote, ctx, reload) {
  const mine = remote.sessions.filter(s => s.workspace.id === ws.id)
  const live = mine.find(s => LIVE.includes(s.status))
  const past = mine.filter(s => !LIVE.includes(s.status))
  return html`<div class="stack">
    ${live ? liveCard(live, ctx, reload) : startCard(ws, remote, ctx)}
    ${past.length ? html`<section class="card"><h2>${t('rs.past')}</h2><p class="small muted">${t('rs.pastHint')}</p>
      <ul class="stack">${past.map(s => html`<li class="cluster"><a href=${`/w/${ws.code}/s/${s.id}`} data-link>${when(s.createdAt)}</a>
        <span class="chip">${t(`rs.state.${s.status}`)}</span><span class="small muted">${s.runner.name ?? '—'} · ${s.vcpu} vCPU · ${mb(s.ramMb)}</span></li>`)}</ul></section>` : null}
  </div>`
}

function liveCard(s, ctx, reload) {
  const stop = async event => {
    event.currentTarget.disabled = true
    await post(`/api/remote/${encodeURIComponent(s.id)}/stop`).catch(() => {})
    reload()
  }
  return html`<section class="card stack"><h2>${t('rs.title')}</h2>
    <dl class="rows"><dt>${t('rs.stateRow')}</dt><dd><span class="chip chip--accent">${t(`rs.state.${s.status}`)}</span></dd>
      <dt>${t('rs.runner')}</dt><dd>${s.runner.name ?? '—'}</dd>
      <dt>${t('rs.resources')}</dt><dd>${s.vcpu} vCPU · ${mb(s.ramMb)}</dd>
      <dt>${t('rs.since')}</dt><dd>${when(s.createdAt)}</dd></dl>
    <div class="cluster"><a class="btn btn--primary" href=${`/w/${s.workspace.code}/s/${s.id}`} data-link>${t('rs.openChat')}</a>
      ${s.status === 'stopping' ? null : html`<button class="btn btn--danger" type="button" @click=${stop}>${t('rs.stop')}</button>`}</div></section>`
}

function startCard(ws, remote, ctx) {
  const card = html`<section class="card stack"><h2>${t('rs.start')}</h2><p class="muted">${t('rs.startHint')}</p><div data-form></div></section>`.firstElementChild
  const slot = card.querySelector('[data-form]')
  const runners = remote.runners.filter(r => r.online)
  if (!remote.secrets) {
    render(slot, html`${alertBox(t('rs.noToken'), 'info')}<div><a class="btn" href="/profile#remote" data-link>${t('rs.toProfile')}</a></div>`)
    return card
  }
  if (!runners.length) {
    render(slot, alertBox(t(remote.runners.length ? 'rs.runnersOffline' : 'rs.noRunners'), 'info'))
    return card
  }
  // What can be given: the runner's free room, and for a role with limits what is left of them.
  const left = (limit, used) => (limit === null ? Infinity : limit - used)
  const lim = remote.limits
  const sessionsLeft = left(lim.sessions, remote.used.sessions)
  const form = html`<form class="stack" novalidate>
    <div class="field"><label for="rs-runner">${t('rs.runner')}</label>
      <select class="input" id="rs-runner">${runners.map(r => html`<option value=${r.id}>${r.name} — ${t('rs.free', { vcpu: r.free.vcpu, ram: mb(r.free.ram_mb), n: r.free.sessions })}</option>`)}</select>
      <span class="hint" data-fp></span></div>
    <div class="split">
      <div class="field"><label for="rs-vcpu">vCPU</label><input class="input" id="rs-vcpu" type="number" min="1" step="1" value="1" required><span class="hint" data-vcpu-hint></span></div>
      <div class="field"><label for="rs-ram">${t('rs.ram')}</label><input class="input" id="rs-ram" type="number" min="0.5" step="0.5" value="2" required><span class="hint" data-ram-hint></span></div>
    </div>
    <div class="split">
      <div class="field"><label for="rs-mode">${t('term.modeLabel')}</label><select class="input" id="rs-mode">${MODES.map(m => html`<option value=${m}>${t(`term.mode.${m}`)}</option>`)}</select></div>
      <div class="field"><label for="rs-model">${t('term.modelLabel')}</label><select class="input" id="rs-model"><option value="">${t('term.asWorkspace')}</option>${MODEL_ALIASES.map(m => html`<option value=${m}>${m}</option>`)}</select></div>
      <div class="field"><label for="rs-effort">${t('term.effortLabel')}</label><select class="input" id="rs-effort"><option value="">${t('term.asWorkspace')}</option>${EFFORTS.map(e => html`<option value=${e}>${t(`term.effort.${e}`)}</option>`)}</select></div>
    </div>
    <label class="check"><input type="checkbox" id="rs-resume"> ${t('rs.resume')}</label>
    <p class="small muted">${t('rs.resumeHint')}</p>
    <p class="small muted">${lim.sessions === null && lim.vcpu === null && lim.ramMb === null ? t('rs.noLimits') : t('rs.limitsLine', {
      n: lim.sessions ?? '∞', vcpu: lim.vcpu ?? '∞', ram: lim.ramMb == null ? '∞' : mb(lim.ramMb), usedN: remote.used.sessions, usedVcpu: remote.used.vcpu, usedRam: mb(remote.used.ram_mb) })}</p>
    <div data-errors></div>
    <div><button class="btn btn--primary" type="submit" ?disabled=${sessionsLeft < 1}>${t('rs.startButton')}</button></div>
  </form>`.firstElementChild
  const pick = () => runners.find(r => r.id === form.querySelector('#rs-runner').value)
  const bounds = () => {
    const r = pick()
    const vcpu = Math.min(r.free.vcpu, left(lim.vcpu, remote.used.vcpu))
    const ramMb = Math.min(r.free.ram_mb, left(lim.ramMb, remote.used.ram_mb))
    form.querySelector('#rs-vcpu').max = String(vcpu)
    form.querySelector('#rs-ram').max = String(ramMb / 1024)
    form.querySelector('[data-vcpu-hint]').textContent = t('rs.upTo', { n: vcpu })
    form.querySelector('[data-ram-hint]').textContent = t('rs.upTo', { n: mb(ramMb) })
    fingerprint(r.publicKey).then(fp => (form.querySelector('[data-fp]').textContent = t('rs.fingerprint', { fp })))
  }
  form.querySelector('#rs-runner').addEventListener('change', bounds)
  bounds()
  if (sessionsLeft < 1) form.querySelector('[data-errors]').append(alertBox(t('error.limit_sessions')))
  const errors = form.querySelector('[data-errors]')
  const go = async force => {
    const vcpu = Number(form.querySelector('#rs-vcpu').value)
    const ramMb = Math.round(Number(form.querySelector('#rs-ram').value) * 1024)
    try {
      const prefs = { mode: form.querySelector('#rs-mode').value, model: form.querySelector('#rs-model').value || undefined, effort: form.querySelector('#rs-effort').value || undefined, resume: form.querySelector('#rs-resume').checked }
      const { id } = await startSession(ws, pick(), { vcpu, ramMb, force, prefs }, remote.secrets)
      ctx.navigate(`/w/${ws.code}/s/${id}`)
    } catch (error) {
      if (error.message === 'cancelled') return
      // In use on a PC: taking it there means that PC's next turn becomes a safety copy, so ask first.
      if (error.code === 'locked' && !force)
        return dialog(html`<h2>${t('rs.lockedTitle')}</h2><p>${t('rs.lockedHint', { device: error.data?.device ?? '' })}</p>`, () => go(true))
      render(errors, alertBox(errorText(error)))
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault()
    errors.replaceChildren()
    go(false)
  })
  render(slot, form)
  return card
}
