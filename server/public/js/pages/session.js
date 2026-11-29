// A remote session as a terminal, like Claude Code: what Claude does line by line (its text, each tool with its result,
// its to-do list), its questions and permission requests to answer right there, the subscription usage, and a prompt
// at the bottom. Every message is opened and sealed here with the workspace key; the server only relays them.

import { get, post } from '../api.js'
import { fetchActivity } from '../activity.js'
import { html, render } from '../html.js'
import { vname } from '../history.js'
import { language, t } from '../i18n.js'
import { errorText } from '../ui.js'
import { EFFORTS, MODEL_ALIASES, MODES, mb, readEvents, sendToSession, unlock } from '../sessions.js'

const LIVE = ['starting', 'running', 'stopping']
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const time = ms => new Date(ms).toLocaleTimeString(language(), { hour: '2-digit', minute: '2-digit' })
const why = m => {
  const text = t(`rs.why.${m}`)
  return text === `rs.why.${m}` ? (m ?? '') : text
}

/** Claude's text, lightly: ``` blocks as code, `inline` as code, **bold**; everything else as written. */
function prose(text) {
  const out = []
  text.split(/```/).forEach((part, i) => {
    if (i % 2) {
      const body = part.replace(/^[\w+-]*\n/, '')
      out.push(html`<pre class="term__code">${body.replace(/\n$/, '')}</pre>`)
      return
    }
    part = i ? part.replace(/^\n+/, '') : part // the line break that closed a code block
    part = part.replace(/\n+$/, '')
    if (!part) return
    const p = document.createElement('div')
    p.className = 'term__prose'
    part.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).forEach(bit => {
      if (/^`[^`]+`$/.test(bit)) p.append(Object.assign(document.createElement('code'), { textContent: bit.slice(1, -1) }))
      else if (/^\*\*[^*]+\*\*$/.test(bit)) p.append(Object.assign(document.createElement('strong'), { textContent: bit.slice(2, -2) }))
      else p.append(bit)
    })
    out.push(p)
  })
  return out
}

export default async function session(ctx) {
  const root = html`<div class="page page--term"><div data-body><div class="skeleton"></div></div></div>`.firstElementChild
  let info
  try {
    info = await get(`/api/remote/${encodeURIComponent(ctx.params.id)}`)
  } catch (error) {
    render(root.querySelector('[data-body]'), html`<div class="empty"><h1>${t('ws.gone')}</h1><p>${errorText(error)}</p><a class="btn" href="/" data-link>${t('nav.home')}</a></div>`)
    return root
  }
  const state = { status: info.status, message: info.message, after: 0, busy: false, since: 0, tool: null, waiting: 0, model: null, taking: false, history: [], back: -1 }
  render(root.querySelector('[data-body]'), html`
    <nav class="crumbs" aria-label=${t('nav.main')}><a href="/" data-link>${t('nav.home')}</a><span aria-hidden="true">/</span>
      <a href=${`/w/${info.workspace.code}?tab=remote`} data-link>${info.workspace.name}</a><span aria-hidden="true">/</span><span>${t('rs.title')}</span></nav>
    <section class="term" aria-label=${t('rs.title')}>
      <header class="term__bar">
        <span class="term__dot" data-dot aria-hidden="true"></span>
        <span class="term__title"><strong>${info.workspace.name}</strong> <span class="term__dim" data-meta>${info.runner.name ?? '—'} · ${info.vcpu} vCPU · ${mb(info.ramMb)}</span></span>
        <span class="term__prefs">
          <label class="visually-hidden" for="term-mode">${t('term.modeLabel')}</label>
          <select class="term__select" id="term-mode" data-pref="mode" title=${t('term.modeLabel')}>${MODES.map(m => html`<option value=${m}>${t(`term.mode.${m}`)}</option>`)}</select>
          <label class="visually-hidden" for="term-model">${t('term.modelLabel')}</label>
          <select class="term__select" id="term-model" data-pref="model" title=${t('term.modelLabel')}>${MODEL_ALIASES.map(m => html`<option value=${m}>${m}</option>`)}</select>
          <label class="visually-hidden" for="term-effort">${t('term.effortLabel')}</label>
          <select class="term__select" id="term-effort" data-pref="effort" title=${t('term.effortLabel')}><option value="" disabled>${t('term.effortLabel')}</option>${EFFORTS.map(e => html`<option value=${e}>${t(`term.effort.${e}`)}</option>`)}</select>
        </span>
        <span class="term__usage" data-usage></span>
        <span class="term__actions">
          <button class="term__btn" type="button" data-files-btn aria-expanded="false" aria-controls="term-files">${t('term.files')} <span data-files-n>0</span></button>
          <button class="term__btn" type="button" data-interrupt hidden title="Esc">${t('rs.interrupt')}</button>
          <button class="term__btn term__btn--danger" type="button" data-stop>${t('rs.stop')}</button>
        </span>
      </header>
      <div class="term__main">
        <div class="term__log" data-log role="log" aria-live="polite" tabindex="0"></div>
        <aside class="term__files" id="term-files" data-files hidden aria-label=${t('term.files')}>
          <div class="term__files-head"><strong>${t('term.files')}</strong><button class="term__btn" type="button" data-files-close>${t('term.close')}</button></div>
          <p class="term__dim term__files-hint">${t('term.filesHint')}</p>
          <ul class="term__files-list" data-files-list><li class="term__dim">${t('term.filesEmpty')}</li></ul>
        </aside>
      </div>
      <button class="term__jump" type="button" data-jump hidden>${t('term.newLines')}</button>
      <div class="term__status" data-status role="status"></div>
      <form class="term__input" data-form>
        <span class="term__prompt" aria-hidden="true">❯</span>
        <label class="visually-hidden" for="term-input">${t('rs.write')}</label>
        <textarea id="term-input" rows="1" spellcheck="false" autocomplete="off" placeholder=${t('term.placeholder')}></textarea>
      </form>
    </section>`)
  const log = root.querySelector('[data-log]')
  const input = root.querySelector('textarea')
  const statusLine = root.querySelector('[data-status]')
  const jump = root.querySelector('[data-jump]')
  const tools = new Map() // tool id → its line, to hang the result under it
  const cards = new Map() // question/permission id → its card
  // Claude's actions in a row (commands, file reads…) fold into one block that shows the latest: the log stays readable.
  let group = null
  const endGroup = () => (group = null)
  const groupFor = () => {
    if (group?.isConnected) return group
    group = html`<details class="term__group"><summary class="term__ln term__ln--tool"><span class="term__bullet" aria-hidden="true"></span><span class="term__group-sum" data-sum></span></summary><div class="term__group-body" data-gbody></div></details>`.firstElementChild
    group.count = 0
    return append(group)
  }
  const sumGroup = (g, e) => {
    g.count = (g.count ?? 0) + (e ? 1 : 0)
    if (e) g.last = e
    const running = g.querySelector('.term__ln--running')
    g.querySelector('summary').classList.toggle('term__ln--running', Boolean(running))
    g.querySelector('summary').classList.toggle('term__ln--failed', Boolean(g.querySelector('.term__ln--failed')) && !running)
    const last = g.last
    g.querySelector('[data-sum]').replaceChildren(
      Object.assign(document.createElement('span'), { className: 'term__tool', textContent: last.name }),
      ...(last.detail ? [Object.assign(document.createElement('span'), { className: 'term__dim', textContent: `(${last.detail.length > 120 ? `${last.detail.slice(0, 120)}…` : last.detail})` })] : []),
      ...(g.count > 1 ? [Object.assign(document.createElement('span'), { className: 'term__dim term__group-n', textContent: t('term.actions', { n: g.count }) })] : []),
    )
  }

  // Scrolling: it follows the end until YOU scroll up (wheel, touch, keys, the scrollbar: a layout change or a phone
  // keyboard never counts as that); then new lines wait behind a button, and coming back to the end follows again.
  let follow = true
  let userAt = 0
  const toEnd = () => (log.scrollTop = log.scrollHeight)
  const atEnd = () => log.scrollTop + log.clientHeight >= log.scrollHeight - 24
  for (const name of ['wheel', 'touchmove', 'keydown', 'pointerdown']) log.addEventListener(name, () => (userAt = Date.now()), { passive: true })
  log.addEventListener('scroll', () => {
    if (atEnd()) {
      follow = true
      jump.hidden = true
    } else if (Date.now() - userAt < 1000) follow = false
  })
  new ResizeObserver(() => follow && toEnd()).observe(log)
  new MutationObserver(() => (follow ? toEnd() : (jump.hidden = false))).observe(log, { childList: true, subtree: true })
  jump.addEventListener('click', () => {
    follow = true
    jump.hidden = true
    toEnd()
  })
  const append = node => {
    log.append(node)
    return node
  }
  const line = (cls, ...content) => {
    const el = document.createElement('div')
    el.className = `term__ln ${cls}`
    el.append(...content.flat())
    return el
  }
  const dim = text => line('term__ln--dim', text)

  // ---------- questions and permission requests: answered here, shown as answered once done ----------
  const answer = async (id, body, card) => {
    card.querySelectorAll('button, input').forEach(el => (el.disabled = true))
    try {
      await sendToSession(info.id, { type: 'answer', id, ...body })
    } catch (error) {
      card.querySelectorAll('button, input').forEach(el => (el.disabled = false))
      card.append(line('term__ln--err', errorText(error)))
    }
  }
  function questionCard(e) {
    const card = html`<div class="term__card"><div class="term__card-title">${t('term.question')}</div></div>`.firstElementChild
    const picks = e.questions.map((q, qi) => {
      const box = html`<fieldset class="term__q"><legend><span class="term__chip">${q.header ?? ''}</span> ${q.question}</legend></fieldset>`.firstElementChild
      q.options.forEach((o, oi) =>
        box.append(html`<label class="term__opt"><input type=${q.multiSelect ? 'checkbox' : 'radio'} name=${`q${qi}`} value=${o.label}>
          <span><strong>${o.label}</strong>${o.description ? html` <span class="term__dim">${o.description}</span>` : null}</span></label>`))
      box.append(html`<label class="term__opt"><input type=${q.multiSelect ? 'checkbox' : 'radio'} name=${`q${qi}`} value="__other"><span>${t('term.other')}</span>
        <input class="term__other" type="text" aria-label=${t('term.other')}></label>`)
      card.append(box)
      return { q, box }
    })
    const send = html`<div class="term__card-actions"><button class="term__btn term__btn--primary" type="button">${t('term.answer')}</button></div>`.firstElementChild
    send.querySelector('button').addEventListener('click', () => {
      const answers = {}
      for (const { q, box } of picks) {
        const chosen = [...box.querySelectorAll('input:checked')].map(el => (el.value === '__other' ? box.querySelector('.term__other').value.trim() : el.value)).filter(Boolean)
        if (!chosen.length) return box.classList.add('term__q--missing')
        answers[q.question] = q.multiSelect ? chosen : chosen[0]
      }
      answer(e.id, { answers }, card)
    })
    card.append(send)
    return card
  }
  function permissionCard(e) {
    const card = html`<div class="term__card term__card--warn"><div class="term__card-title">${t('term.permission')}</div>
      <div class="term__ln"><span class="term__tool">${e.tool}</span>${e.detail ? html`<span class="term__dim">(${e.detail})</span>` : null}</div>
      <input class="term__other" type="text" placeholder=${t('term.denyWhy')} aria-label=${t('term.denyWhy')}>
      <div class="term__card-actions">
        <button class="term__btn term__btn--primary" type="button" data-yes>${t('term.allow')}</button>
        ${e.canRemember ? html`<button class="term__btn" type="button" data-always>${t('term.always')}</button>` : null}
        <button class="term__btn term__btn--danger" type="button" data-no>${t('term.deny')}</button></div></div>`.firstElementChild
    card.querySelector('[data-yes]').addEventListener('click', () => answer(e.id, { allow: true }, card))
    card.querySelector('[data-always]')?.addEventListener('click', () => answer(e.id, { allow: true, always: true }, card))
    card.querySelector('[data-no]').addEventListener('click', () => answer(e.id, { allow: false, message: card.querySelector('.term__other').value.trim() }, card))
    return card
  }
  const answered = e => {
    const card = cards.get(e.id)
    if (!card) return
    cards.delete(e.id)
    state.waiting = Math.max(0, state.waiting - 1)
    const said = e.answers ? Object.values(e.answers).map(v => (Array.isArray(v) ? v.join(', ') : v)).join(' · ') : e.allow ? t('term.allowed') : t('term.denied')
    card.replaceWith(line(`term__ln--dim ${e.allow === false ? 'term__ln--err' : ''}`, `✓ ${said}`))
  }

  // ---------- how Claude works: mode, model, effort, changed from the bar while the session runs ----------
  function showPrefs({ mode, model, effort }) {
    const set = (id, value) => {
      const select = root.querySelector(id)
      if (!value) return
      if (![...select.options].some(o => o.value === value)) select.append(Object.assign(document.createElement('option'), { value, textContent: value }))
      select.value = value
    }
    if (model) state.model = model
    set('#term-mode', mode)
    set('#term-model', model)
    set('#term-effort', effort)
  }
  root.querySelector('#term-effort').value = '' // unknown until chosen: the workspace's own
  root.querySelectorAll('[data-pref]').forEach(select =>
    select.addEventListener('change', () =>
      sendToSession(info.id, { type: 'set', [select.dataset.pref]: select.value }).catch(error => append(line('term__ln--err', errorText(error)))),
    ),
  )

  // ---------- the subscription usage, in the bar ----------
  function usage(e) {
    const names = { five_hour: t('term.usage5h'), seven_day: t('term.usage7d'), seven_day_opus: 'Opus 7d', seven_day_sonnet: 'Sonnet 7d' }
    const slot = root.querySelector('[data-usage]')
    slot.replaceChildren(...Object.entries(e.windows ?? {}).filter(([, w]) => typeof w.pct === 'number').map(([name, w]) => {
      const resets = w.resets ? new Date((w.resets < 1e12 ? w.resets * 1000 : w.resets)).toLocaleString(language(), { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : null
      const meter = html`<span class="term__meter" title=${resets ? t('term.resets', { when: resets }) : ''}><span>${names[name] ?? name}</span>
        <span class="term__meter-bar"><span class=${w.pct >= 80 ? 'term__meter-hot' : ''}></span></span><span>${Math.round(w.pct)}%</span></span>`.firstElementChild
      // Set from script: the page's policy refuses style attributes written in the HTML (the bar would stay full).
      meter.querySelector('.term__meter-bar > span').style.width = `${Math.min(100, Math.max(0, w.pct))}%`
      return meter
    }))
  }

  function add(e) {
    if (['user', 'text', 'todos', 'question', 'permission', 'result', 'error'].includes(e.t)) endGroup()
    if (e.t === 'user') {
      state.busy = true
      state.since = e.at
      state.tool = null
      append(line('term__ln--user', html`<span class="term__prompt">❯</span>`, html`<span class="term__user">${e.text}</span>`, html`<span class="term__time">${time(e.at)}</span>`))
    } else if (e.t === 'text') append(line('term__ln--claude', html`<span class="term__bullet" aria-hidden="true"></span>`, html`<div class="term__body"></div>`)).querySelector('.term__body').append(...prose(e.text))
    else if (e.t === 'tool') {
      state.tool = e
      const g = groupFor()
      const el = line('term__ln--tool term__ln--running', html`<span class="term__bullet" aria-hidden="true"></span>`, html`<span><span class="term__tool">${e.name}</span>${e.detail ? html`<span class="term__dim">(${e.detail})</span>` : null}</span>`)
      g.querySelector('[data-gbody]').append(el)
      el.group = g
      sumGroup(g, e)
      if (e.id) tools.set(e.id, el)
    } else if (e.t === 'tool_result') {
      const el = tools.get(e.id)
      if (state.tool?.id === e.id) state.tool = null
      el?.classList.remove('term__ln--running')
      if (!e.ok) el?.classList.add('term__ln--failed')
      const text = (e.text ?? '').trimEnd()
      const lines = text ? text.split('\n') : []
      const first = lines[0] ? (lines[0].length > 160 ? `${lines[0].slice(0, 160)}…` : lines[0]) : t('term.noOutput')
      const res = lines.length > 1
        ? html`<details class="term__res"><summary><span class="term__elbow">⎿</span> ${first} <span class="term__dim">${t('term.moreLines', { n: lines.length - 1 })}</span></summary><pre>${text}</pre></details>`.firstElementChild
        : line(`term__res ${e.ok ? '' : 'term__ln--err'}`, html`<span class="term__elbow">⎿</span>`, ` ${first}`)
      if (el) el.after(res)
      else append(res)
      if (el?.group) sumGroup(el.group)
    } else if (e.t === 'todos') {
      const mark = { completed: '☒', in_progress: '◐', pending: '☐' }
      append(line('term__todos', ...e.items.map(i => html`<div class=${`term__todo term__todo--${i.status}`}>${mark[i.status] ?? '☐'} ${i.status === 'in_progress' && i.active ? i.active : i.text}</div>`)))
    } else if (e.t === 'question' || e.t === 'permission') {
      if (cards.has(e.id)) return
      state.waiting++
      cards.set(e.id, append(e.t === 'question' ? questionCard(e) : permissionCard(e)))
    } else if (e.t === 'answered') answered(e)
    else if (e.t === 'result') {
      state.busy = false
      state.tool = null
      append(e.ok ? dim(`✻ ${t('term.done', { s: Math.round((e.ms ?? 0) / 1000), cost: (e.cost ?? 0).toFixed(2), turns: e.turns ?? 0 })}`) : line('term__ln--err', `✗ ${e.text || t('rs.turnFailed')}`))
    } else if (e.t === 'saved') append(dim(`⎘ ${t('rs.saved', { n: vname(e.seq) })}`))
    else if (e.t === 'init') {
      state.model = e.model
      showPrefs({ mode: e.mode, model: e.model })
      root.querySelector('[data-meta]').textContent = [info.runner.name ?? '—', e.model, `${info.vcpu} vCPU · ${mb(info.ramMb)}`].filter(Boolean).join(' · ')
      const mcp = (e.mcp ?? []).map(s => `${s.name}${s.status === 'connected' ? '' : ` (${s.status})`}`).join(', ')
      append(dim(t('term.init', { model: e.model ?? '—', mode: e.mode ?? '—', plugins: (e.plugins ?? []).join(', ') || '—', skills: e.skills ?? 0, mcp: mcp || '—' })))
    } else if (e.t === 'setup') {
      if (e.missing?.length) append(line('term__ln--warn', `⚠ ${t('term.pluginsMissing', { list: e.missing.join(', ') })}`))
    } else if (e.t === 'prefs') showPrefs(e)
    else if (e.t === 'files') showFiles(e.list ?? [])
    else if (e.t === 'file_start' || e.t === 'file_piece' || e.t === 'file_end' || e.t === 'file_error') fileEvent(e)
    else if (e.t === 'usage') usage(e)
    else if (e.t === 'models') {
      const select = root.querySelector('#term-model')
      const list = e.list?.length ? e.list : MODEL_ALIASES.map(m => ({ value: m, name: m }))
      select.replaceChildren(...list.map(m => Object.assign(document.createElement('option'), { value: m.value, textContent: m.name })))
      showPrefs({ model: state.model })
    } else if (e.t === 'set') {
      showPrefs(e)
      append(dim(t('term.changed', { what: [e.mode && t(`term.mode.${e.mode}`), e.model, e.effort && t(`term.effort.${e.effort}`)].filter(Boolean).join(' · ') })))
    }
    else if (e.t === 'error') {
      state.busy = false
      append(line('term__ln--err', `✗ ${e.text}`))
    } else if (e.t === 'login') append(line('term__ln--err', `✗ ${t('rs.loginProblem')}`))
    else if (e.t === 'status') {
      state.taking = e.state === 'taking' || e.state === 'setup'
      if (e.state !== 'taking' && e.state !== 'setup') append(dim(t(`rs.status.${e.state}`, { seq: e.seq ? vname(e.seq) : '', device: e.text ?? '' })))
    } else if (e.t === 'unreadable') append(dim(t('rs.unreadable')))
  }

  // ---------- the session's files: listed after each turn, fetched on request, previewed or saved here ----------
  const filesPanel = root.querySelector('[data-files]')
  const filesBtn = root.querySelector('[data-files-btn]')
  const filesList = root.querySelector('[data-files-list]')
  const toggleFiles = open => {
    filesPanel.hidden = !open
    filesBtn.setAttribute('aria-expanded', String(open))
  }
  filesBtn.addEventListener('click', () => toggleFiles(filesPanel.hidden))
  root.querySelector('[data-files-close]').addEventListener('click', () => toggleFiles(false))
  // Shown in the browser only when it cannot run anything: PDF, images, plain text. The rest is saved.
  const PREVIEW = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', txt: 'text/plain', md: 'text/plain', csv: 'text/plain', json: 'text/plain', log: 'text/plain' }
  const extOf = p => (p.split('.').pop() ?? '').toLowerCase()
  const sizeOf = n => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`)
  const fetches = new Map() // request id → { path, item, pieces, parts }
  const items = new Map() // path → its list item
  function showFiles(list) {
    root.querySelector('[data-files-n]').textContent = String(list.length)
    if (!list.length) return filesList.replaceChildren(html`<li class="term__dim">${t('term.filesEmpty')}</li>`.firstElementChild)
    filesList.replaceChildren(...list.map(f => {
      const item = html`<li class="term__file"><div class="term__file-name">${f.path}</div><div class="term__file-row"><span class="term__dim">${sizeOf(f.size)}</span><span class="term__file-actions"><button class="term__btn" type="button">${t('term.fileGet')}</button></span></div></li>`.firstElementChild
      item.querySelector('button').addEventListener('click', () => getFile(f.path, item))
      items.set(f.path, item)
      return item
    }))
  }
  async function getFile(path, item) {
    const id = crypto.randomUUID()
    fetches.set(id, { path, item, parts: [] })
    item.querySelector('.term__file-actions').replaceChildren(Object.assign(document.createElement('span'), { className: 'term__dim', textContent: t('term.fileGetting') }))
    try {
      await sendToSession(info.id, { type: 'file', path, id })
    } catch (error) {
      fetches.delete(id)
      item.querySelector('.term__file-actions').replaceChildren(Object.assign(document.createElement('span'), { className: 'term__ln--err', textContent: errorText(error) }))
    }
  }
  function fileEvent(e) {
    const f = fetches.get(e.id)
    if (!f) return // a file fetched by another page, or before a reload: its pieces are skipped
    const actions = f.item.querySelector('.term__file-actions')
    if (e.t === 'file_error') {
      fetches.delete(e.id)
      return actions.replaceChildren(Object.assign(document.createElement('span'), { className: 'term__ln--err', textContent: t(`term.fileErr.${e.code}`) }))
    }
    if (e.t === 'file_start') f.pieces = e.pieces
    else if (e.t === 'file_piece') {
      f.parts[e.i] = e.data
      if (f.pieces) actions.firstElementChild.textContent = `${t('term.fileGetting')} ${Math.round((100 * f.parts.filter(Boolean).length) / f.pieces)}%`
    } else if (e.t === 'file_end') {
      fetches.delete(e.id)
      const bytes = f.parts.map(b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0)))
      const type = PREVIEW[extOf(f.path)]
      const url = URL.createObjectURL(new Blob(bytes, { type: type ?? 'application/octet-stream' }))
      const name = f.path.split('/').pop()
      const save = Object.assign(document.createElement('a'), { className: 'term__btn', href: url, download: name, textContent: t('term.fileSave') })
      const open = type ? Object.assign(document.createElement('a'), { className: 'term__btn term__btn--primary', href: url, target: '_blank', rel: 'noopener', textContent: t('term.fileOpen') }) : null
      actions.replaceChildren(...[open, save].filter(Boolean))
    }
  }

  // ---------- the status line under the log: what Claude is doing now ----------
  let spin = 0
  let progress = null
  const showStatus = () => {
    const live = LIVE.includes(state.status)
    root.querySelector('[data-dot]').className = `term__dot ${!live ? 'term__dot--off' : state.waiting ? 'term__dot--wait' : state.busy ? 'term__dot--busy' : 'term__dot--on'}`
    root.querySelector('[data-interrupt]').hidden = !(live && state.busy)
    root.querySelector('[data-stop]').hidden = !live
    input.disabled = !live || state.status === 'stopping'
    root.querySelectorAll('[data-pref]').forEach(select => (select.disabled = !live || state.status !== 'running'))
    let text
    if (!live) text = state.status === 'failed' ? `✗ ${t('rs.failed', { why: why(state.message) })}` : t(`rs.state.${state.status}`)
    else if (state.status === 'starting' || state.taking) {
      const pct = progress?.percent
      text = `${SPIN[spin]} ${t(state.taking && progress ? 'term.taking' : 'rs.state.starting')}${typeof pct === 'number' ? ` ${'█'.repeat(Math.round(pct / 5))}${'░'.repeat(20 - Math.round(pct / 5))} ${pct}%` : ''}`
    } else if (state.waiting) text = `◆ ${t('term.waitingYou')}`
    else if (state.busy) {
      const s = Math.max(0, Math.round((Date.now() - state.since) / 1000))
      text = `${SPIN[spin]} ${state.tool ? `${state.tool.name}${state.tool.detail ? `: ${state.tool.detail.slice(0, 80)}` : ''}` : t('term.thinking')} · ${s}s · ${t('term.escHint')}`
    } else text = t('term.ready')
    statusLine.textContent = text
  }
  const ticker = setInterval(() => {
    if (!root.isConnected) return clearInterval(ticker)
    spin = (spin + 1) % SPIN.length
    showStatus()
  }, 120)
  // While the workspace comes down: its progress, as the PCs' restores report it.
  const progressTimer = setInterval(async () => {
    if (!root.isConnected) return clearInterval(progressTimer)
    if (!(state.status === 'starting' || state.taking)) return (progress = null)
    progress = (await fetchActivity())[info.workspace.id] ?? null
  }, 2000)

  async function followEvents() {
    while (!root.isConnected) await new Promise(r => setTimeout(r, 50)) // the passphrase dialog needs the page shown
    try {
      await unlock()
    } catch {
      append(line('term__ln--dim', t('rs.locked'), ' ', html`<button class="term__btn" type="button" @click=${() => ctx.navigate(location.pathname, { replace: true })}>${t('rs.unlock')}</button>`))
      return
    }
    let wait = false
    while (root.isConnected) {
      try {
        const got = await readEvents(info.id, state.after, wait)
        for (const e of got.events) {
          state.after = e.cursor
          add(e)
        }
        state.status = got.status
        state.message = got.message
        if (!LIVE.includes(state.status)) state.busy = false
        showStatus()
        if (!LIVE.includes(state.status) && !got.events.length) return
        wait = got.events.length < 500
      } catch (error) {
        append(line('term__ln--err', errorText(error)))
        await new Promise(r => setTimeout(r, 5000))
      }
    }
  }

  // ---------- the prompt: Enter sends, Shift+Enter a new line, ↑/↓ earlier messages, Esc interrupts ----------
  const grow = () => {
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, 220)}px`
    input.style.overflowY = input.scrollHeight > 220 ? 'auto' : 'hidden'
  }
  let sending = false
  const submit = async () => {
    const text = input.value.trim()
    // A second Enter while the first is on its way (a phone keyboard, a double tap) would send the same text again.
    if (!text || sending) return
    sending = true
    input.readOnly = true
    try {
      await sendToSession(info.id, { type: 'prompt', text })
      state.history.unshift(text)
      state.back = -1
      input.value = ''
      grow()
    } catch (error) {
      if (error.message !== 'cancelled') append(line('term__ln--err', errorText(error)))
    } finally {
      sending = false
      input.readOnly = false
      input.focus({ preventScroll: true })
    }
  }
  const interrupt = () => state.busy && sendToSession(info.id, { type: 'interrupt' }).catch(() => {})
  input.addEventListener('input', grow)
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submit()
    } else if (event.key === 'Escape') interrupt()
    else if (event.key === 'ArrowUp' && input.selectionStart === 0 && state.history.length) {
      event.preventDefault()
      state.back = Math.min(state.back + 1, state.history.length - 1)
      input.value = state.history[state.back]
      grow()
    } else if (event.key === 'ArrowDown' && state.back >= 0 && input.selectionStart === input.value.length) {
      event.preventDefault()
      state.back -= 1
      input.value = state.back >= 0 ? state.history[state.back] : ''
      grow()
    }
  })
  root.querySelector('[data-form]').addEventListener('submit', event => (event.preventDefault(), submit()))
  root.querySelector('[data-interrupt]').addEventListener('click', interrupt)
  root.querySelector('[data-stop]').addEventListener('click', async event => {
    event.currentTarget.disabled = true
    try {
      await post(`/api/remote/${encodeURIComponent(info.id)}/stop`)
    } catch (error) {
      append(line('term__ln--err', errorText(error)))
    }
  })
  showStatus()
  followEvents()
  return root
}
