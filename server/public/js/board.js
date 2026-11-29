// Ponytail's board, in the dashboard: the same elements (period, four figures with their trend, the stacked chart per
// day with its metric and legend, the sessions table with search, the 12-week activity map with active days, streak
// and facts, the share card), drawn from the rows PCs send. Grouped by PC inside a workspace, by workspace overall.

import { html, render } from './html.js'
import { language, t } from './i18n.js'

const DAY = 86_400_000
const NS = 'http://www.w3.org/2000/svg'
const SLOTS = 8 // categorical hues in fixed order (--series-1..8); a ninth group folds into "Other"

const two = n => String(n).padStart(2, '0')
const dayKey = ms => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}
const days = (n, now) => Array.from({ length: n }, (_, i) => dayKey(now - (n - 1 - i) * DAY))
const shortDate = key => new Date(`${key}T12:00:00`).toLocaleDateString(language(), { day: 'numeric', month: 'short' })
const dur = min => (min < 60 ? `${Math.round(min)}m` : `${Math.floor(min / 60)}h ${Math.round(min % 60)}m`)
const time = ms => {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : dur(s / 60)
}
const tok = n => (n < 1000 ? String(Math.round(n)) : n < 1e6 ? `${+(n / 1e3).toFixed(1)}k` : `${+(n / 1e6).toFixed(1)}M`)
const money = n => n.toLocaleString(language(), { style: 'currency', currency: 'USD' })
const modelName = m => {
  const p = (m || '').replace(/^claude-/, '').split('-')
  return p[0] ? `${p[0][0].toUpperCase()}${p[0].slice(1)} ${p.slice(1).filter(x => x.length < 3).join('.')}`.trim() : ''
}
const sum = (list, pick) => list.reduce((a, r) => a + pick(r), 0)

const METRICS = {
  sessions: { pick: () => 1, fmt: String },
  time: { pick: r => r.agentMinutes * 60_000, fmt: time },
  cost: { pick: r => r.cost, fmt: money },
  tokens: { pick: r => r.tokens, fmt: tok },
}

function svg(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v)
  parent?.append(e)
  return e
}

/** A smooth path through points (monotone cubic), so a stacked area never overshoots between days. */
function smooth(p) {
  if (p.length < 3) return p.map((q, i) => `${i ? 'L' : 'M'}${q[0]},${q[1]}`).join('')
  const d = p.slice(0, -1).map((q, i) => (p[i + 1][1] - q[1]) / (p[i + 1][0] - q[0]))
  const m = p.map((_, i) => (i === 0 ? d[0] : i === p.length - 1 ? d[i - 1] : d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2))
  // Fritsch–Carlson: flat segments stay flat, steep tangents are scaled down, so the curve never dips below zero.
  d.forEach((di, i) => {
    if (di === 0) return void (m[i] = m[i + 1] = 0)
    const a = m[i] / di, b = m[i + 1] / di, s = a * a + b * b
    if (s > 9) {
      const k = 3 / Math.sqrt(s)
      m[i] = k * a * di
      m[i + 1] = k * b * di
    }
  })
  let out = `M${p[0][0]},${p[0][1]}`
  for (let i = 0; i < p.length - 1; i++) {
    const dx = (p[i + 1][0] - p[i][0]) / 3
    out += `C${p[i][0] + dx},${p[i][1] + m[i] * dx} ${p[i + 1][0] - dx},${p[i + 1][1] - m[i + 1] * dx} ${p[i + 1][0]},${p[i + 1][1]}`
  }
  return out
}

/**
 * Draws the board into `root`. `rows`: sessions from /api/me/stats. `group`: 'device' or 'workspace'.
 * State (period, metric, search, hidden groups) lives in `state` so live redraws keep it.
 */
export function drawBoard(root, rows, { group = 'device', state = {}, turns = null } = {}) {
  Object.assign(state, { period: state.period ?? 30, metric: state.metric ?? 'time', q: state.q ?? '', hidden: state.hidden ?? {} }, state)
  const now = Date.now()
  const groupOf = r => (group === 'device' ? r.deviceName || t('board.unknownPc') : r.workspaceName)
  // Time, cost and tokens day by day: from each saved turn when given (ponytail dates a whole session on the day it
  // started, so a session over several days would all land on its first one). Sessions stay ponytail's.
  const daily = turns ? turns.map(r => ({ ...r, started: `${dayKey(r.at)} ${new Date(r.at).toTimeString().slice(0, 5)}` })) : rows
  const latest = new Map()
  for (const r of [...rows, ...daily]) latest.set(groupOf(r), (latest.get(groupOf(r)) ?? '') > r.started ? latest.get(groupOf(r)) : r.started)
  const names = [...latest.keys()].sort((a, b) => latest.get(b).localeCompare(latest.get(a)))
  // Color follows the group, never its rank in a filtered view; past eight, the rest share "Other".
  const slotOf = name => {
    const i = names.indexOf(name)
    return i < SLOTS - 1 || names.length <= SLOTS ? i + 1 : SLOTS
  }
  const colorOf = name => `var(--series-${slotOf(name)})`
  const slotName = name => (names.indexOf(name) < SLOTS - 1 || names.length <= SLOTS ? name : t('board.other'))
  const first = [...rows, ...daily].reduce((m, r) => (!m || r.started < m ? r.started : m), '')
  const span = () => state.period || Math.max(1, Math.ceil((now - new Date(`${(first || dayKey(now)).slice(0, 10)}T00:00:00`)) / DAY) + 1)
  const inDays = (list, keys) => list.filter(r => keys.includes(r.started.slice(0, 10)))
  const perDay = (list, keys, pick) => keys.map(k => sum(list.filter(r => r.started.slice(0, 10) === k), pick))

  const redraw = () => drawBoard(root, rows, { group, state, turns })
  const seg = (options, key) =>
    html`<div class="segmented" role="group">${options.map(([v, label]) => html`<button type="button" aria-pressed=${String(state[key] === v)} @click=${() => {
      state[key] = v
      redraw()
    }}>${label}</button>`)}</div>`

  const n = span()
  const keys = days(n, now)
  const cur = inDays(rows, keys)
  const prev = state.period ? inDays(rows, days(2 * n, now).slice(0, n)) : []
  const curD = inDays(daily, keys)
  const prevD = state.period ? inDays(daily, days(2 * n, now).slice(0, n)) : []

  // Four figures, each with the change from the period before (the trend is the chart below).
  const kpis = html`<div class="kpis">${['sessions', 'time', 'cost', 'tokens'].map(k => {
    const M = METRICS[k]
    const [c, pr] = k === 'sessions' ? [cur, prev] : [curD, prevD]
    const v = sum(c, M.pick)
    const p = sum(pr, M.pick)
    const change = state.period && p > 0 ? Math.round(((v - p) / p) * 100) : null
    const note = !state.period ? t('board.allTime') : change === null ? t('board.lastDays', { n }) : t('board.vsPrev', { change: `${change > 0 ? '+' : ''}${change}%`, n })
    return html`<div class="kpi"><span class="label small">${t(`board.${k}`)}</span><span class="kpi__value num">${M.fmt(v)}</span><span class="small muted">${note}</span></div>`.firstElementChild
  })}</div>`

  // The stacked chart: the chosen metric per day, one layer per group, the hidden ones left out.
  const M = METRICS[state.metric]
  const shown = names.filter(g => curD.some(r => groupOf(r) === g))
  const visible = shown.filter(g => !state.hidden[g])
  const chart = svg('svg', { viewBox: '0 0 1000 260', role: 'img', 'aria-label': t('board.chartLabel'), class: 'stream' })
  const W = 1000
  const top = 16
  const base = 226
  const x = i => (n > 1 ? (i * W) / (n - 1) : W / 2)
  const layers = visible.map(g => perDay(curD.filter(r => groupOf(r) === g), keys, M.pick))
  const totals = keys.map((_, i) => layers.reduce((a, l) => a + l[i], 0))
  const max = Math.max(...totals, 0)
  svg('line', { x1: 0, x2: W, y1: base, y2: base, class: 'stream__base' }, chart)
  for (let w = 0, step = Math.max(1, Math.ceil(n / 6)); w < n; w += step)
    svg('text', { x: x(w), y: 252, class: 'stream__axis', 'text-anchor': w ? 'middle' : 'start' }, chart).textContent = shortDate(keys[w])
  if (max > 0) {
    const y = v => base - (v / max) * (base - top)
    let acc = keys.map(() => 0)
    layers.forEach((l, li) => {
      const upper = acc.map((a, i) => a + l[i])
      const up = smooth(upper.map((v, i) => [x(i), y(v)]))
      const low = smooth(acc.map((v, i) => [x(i), y(v)]).reverse()).replace(/^M/, 'L')
      svg('path', { d: `${up}${low}Z`, class: `stream__layer s${slotOf(visible[li])}` }, chart)
      acc = upper
    })
  } else svg('text', { x: W / 2, y: 120, 'text-anchor': 'middle', class: 'stream__axis' }, chart).textContent = t('board.noneInPeriod')
  const cross = svg('line', { y1: top, y2: base, class: 'stream__cross', visibility: 'hidden' }, chart)
  const tip = html`<div class="board-tip" hidden></div>`.firstElementChild
  chart.addEventListener('pointermove', event => {
    const box = chart.getBoundingClientRect()
    const i = Math.max(0, Math.min(n - 1, Math.round(((event.clientX - box.left) / box.width) * (n - 1))))
    cross.setAttribute('x1', x(i))
    cross.setAttribute('x2', x(i))
    cross.setAttribute('visibility', 'visible')
    render(tip, html`<strong>${shortDate(keys[i])}</strong><span class="num">${M.fmt(totals[i])}</span>${visible.map((g, li) => (layers[li][i] ? html`<span class="board-tip__row"><i class=${`s${slotOf(g)}`}></i>${slotName(g)}<span class="num">${M.fmt(layers[li][i])}</span></span>` : null))}`)
    tip.hidden = false
    tip.style.left = `${Math.min(box.width - 180, Math.max(0, event.clientX - box.left + 12))}px`
  })
  chart.addEventListener('pointerleave', () => {
    cross.setAttribute('visibility', 'hidden')
    tip.hidden = true
  })
  const legend = html`<div class="legend">${shown.map(g => html`<button type="button" class="legend__item" aria-pressed=${String(!state.hidden[g])} @click=${() => {
    state.hidden[g] = !state.hidden[g]
    redraw()
  }}><i class=${`s${slotOf(g)}`}></i>${slotName(g)}</button>`)}</div>`

  // Sessions of the period, newest first, with search.
  const q = state.q.trim().toLowerCase()
  const listed = cur
    .filter(r => !q || `${r.name} ${groupOf(r)} ${modelName(r.model)}`.toLowerCase().includes(q))
    .sort((a, b) => b.started.localeCompare(a.started))
  const longest = Math.max(...listed.map(r => r.agentMinutes), 0) || 1
  const search = html`<input class="input board-search" type="search" placeholder=${t('board.search')} aria-label=${t('board.search')} value=${state.q}>`.firstElementChild
  search.addEventListener('input', () => {
    state.q = search.value
    clearTimeout(state.searching)
    state.searching = setTimeout(() => {
      redraw()
      root.querySelector('.board-search')?.focus()
    }, 250)
  })
  const table = listed.length
    ? html`<div class="table-wrap"><table class="table">
        <thead><tr><th scope="col">${t('board.session')}</th><th scope="col">${t(group === 'device' ? 'board.startedOn' : 'board.workspace')}</th>
          <th scope="col" class="num">${t('board.time')}</th><th scope="col" class="num">${t('board.cost')}</th><th scope="col" class="num">${t('board.tokens')}</th>
          <th scope="col" class="num">${t('board.turns')}</th><th scope="col">${t('board.tests')}</th></tr></thead>
        <tbody>${listed.map(r => html`<tr>
          <td><span class="board-name" title=${r.name}>${r.name || t('board.untitled')}</span>
            <span class="small muted">${shortDate(r.started.slice(0, 10))}, ${r.started.slice(11)}${r.model ? `, ${modelName(r.model)}` : ''}</span>
            <span class=${`board-bar s${slotOf(groupOf(r))}`} data-width=${Math.max(4, (r.agentMinutes / longest) * 100)}></span></td>
          <td data-label=${t(group === 'device' ? 'board.startedOn' : 'board.workspace')}>${groupOf(r)}</td>
          <td data-label=${t('board.time')} class="num">${time(r.agentMinutes * 60_000)}</td>
          <td data-label=${t('board.cost')} class="num">${money(r.cost)}</td>
          <td data-label=${t('board.tokens')} class="num">${tok(r.tokens)}</td>
          <td data-label=${t('board.turns')} class="num">${r.turns}</td>
          <td data-label=${t('board.tests')}>${r.tests && r.level !== 'import' ? html`<span class="chip">${r.tests}</span>` : '–'}</td></tr>`)}</tbody></table></div>`
    : html`<div class="empty"><p>${q ? t('board.noMatch') : rows.length ? t('board.noneInPeriod') : t('board.none')}</p></div>`

  // Activity: agent time per day over the last 12 weeks, active days, the current and longest streak, facts.
  const heatKeys = days(84, now)
  const heatVals = perDay(rows, heatKeys, METRICS.time.pick)
  const heatMax = Math.max(...heatVals, 0) || 1
  const firstDow = (new Date(`${heatKeys[0]}T12:00:00`).getDay() + 6) % 7 // weeks start on Monday
  const cols = Math.ceil((84 + firstDow) / 7)
  const heat = svg('svg', { viewBox: `0 0 ${36 + cols * 16} ${7 * 16 + 4}`, role: 'img', 'aria-label': t('board.activityLabel'), class: 'heat' })
  ;[0, 2, 4].forEach(d => (svg('text', { x: 0, y: d * 16 + 12, class: 'stream__axis' }, heat).textContent = new Date(2024, 0, 1 + d).toLocaleDateString(language(), { weekday: 'short' })))
  heatKeys.forEach((k, i) => {
    const pos = i + firstDow
    const a = heatVals[i] / heatMax
    const cell = svg('rect', { x: 36 + Math.floor(pos / 7) * 16, y: (pos % 7) * 16, width: 13, height: 13, rx: 3, class: a ? 'heat__cell' : 'heat__cell heat__cell--empty', ...(a ? { 'fill-opacity': (0.2 + a * 0.8).toFixed(2) } : {}) }, heat)
    svg('title', {}, cell).textContent = `${shortDate(k)}: ${time(heatVals[i])}`
  })
  const active = heatVals.filter(v => v > 0).length
  let run = 0
  let best = 0
  heatVals.forEach(v => {
    run = v > 0 ? run + 1 : 0
    best = Math.max(best, run)
  })
  let streak = 0
  for (let j = heatVals[83] > 0 ? 83 : 82; j >= 0 && heatVals[j] > 0; j--) streak++
  const byDay = {}
  for (const r of cur) byDay[r.started.slice(0, 10)] = (byDay[r.started.slice(0, 10)] ?? 0) + r.agentMinutes
  const busiest = Object.keys(byDay).sort((a, b) => byDay[b] - byDay[a])[0]
  const longestSession = cur.reduce((m, r) => (!m || r.agentMinutes > m.agentMinutes ? r : m), null)
  const facts = [
    [t('board.busiest'), busiest ? `${shortDate(busiest)}, ${time(byDay[busiest] * 60_000)}` : '–'],
    [t('board.longest'), longestSession ? time(longestSession.agentMinutes * 60_000) : '–'],
    [t('board.avgTime'), cur.length ? time(sum(cur, METRICS.time.pick) / cur.length) : '–'],
    [t('board.avgCost'), cur.length ? money(sum(cur, r => r.cost) / cur.length) : '–'],
  ]

  const period = [[7, t('board.days', { n: 7 })], [30, t('board.days', { n: 30 })], [90, t('board.days', { n: 90 })], [0, t('board.all')]]
  render(
    root,
    html`<div class="stack board">
      <div class="cluster cluster--between">${seg(period, 'period')}
        <button class="btn" type="button" @click=${() => shareCard({ figures: { sessions: cur.length, time: sum(curD, METRICS.time.pick), cost: sum(curD, r => r.cost), tokens: sum(curD, r => r.tokens) }, layers: visible.map(g => perDay(curD.filter(r => groupOf(r) === g), keys, METRICS.time.pick)), names: visible, colorOf, keys, n, allTime: !state.period, label: root.dataset.label ?? '' })}>${t('board.share')}</button></div>
      ${kpis}
      <section class="card" aria-labelledby="board-chart">
        <div class="panel__head"><h2 id="board-chart">${t('board.trend')}</h2>${seg([['time', t('board.time')], ['cost', t('board.cost')], ['tokens', t('board.tokens')]], 'metric')}</div>
        <p class="cluster"><span class="kpi__value num">${M.fmt(totals.reduce((a, b) => a + b, 0))}</span><span class="small muted">${state.period ? t('board.lastDays', { n }) : t('board.allTime')}</span></p>
        <div class="stream-wrap"></div>
        ${legend}
      </section>
      <section class="card card--table" aria-labelledby="board-sessions">
        <div class="panel__head"><h2 id="board-sessions">${t('board.sessions')} <span class="chip">${listed.length}</span></h2></div>
        <div class="board-searchbar"></div>
        ${table}
      </section>
      <section class="card" aria-labelledby="board-activity">
        <div class="panel__head"><h2 id="board-activity">${t('board.activity')}</h2><span class="small muted">${t('board.activitySub')}</span></div>
        <div class="heat-wrap"></div>
        <dl class="rows">
          <dt>${t('board.activeDays')}</dt><dd><strong class="num">${active}</strong><span class="small muted">${t('board.activeShare', { p: Math.round((active / 84) * 100) })}</span></dd>
          <dt>${t('board.streak')}</dt><dd><strong class="num">${t('board.daysN', { n: streak })}</strong><span class="small muted">${t('board.longestStreak', { n: best })}</span></dd>
          ${facts.map(([k, v]) => html`<dt>${k}</dt><dd class="num">${v}</dd>`)}
        </dl>
      </section>
    </div>`,
  )
  const wrap = root.querySelector('.stream-wrap')
  wrap.append(chart, tip)
  root.querySelector('.heat-wrap').append(heat)
  root.querySelector('.board-searchbar').append(search)
  for (const bar of root.querySelectorAll('.board-bar')) bar.style.width = `${bar.dataset.width}%`
}

/**
 * The share card: the period's figures and stream as a 1200 x 630 picture, saved as SVG or PNG. It gets the very
 * figures and per-day layers the board shows (time, cost and tokens per turn, groups as the legend has them).
 */
function shareCard({ figures, layers, names, colorOf, keys, n, allTime, label }) {
  const style = getComputedStyle(document.documentElement)
  const color = v => style.getPropertyValue(v.replace(/^var\((.*)\)$/, '$1')).trim() || v
  const c = svg('svg', { xmlns: NS, viewBox: '0 0 1200 630', width: 1200, height: 630 })
  svg('rect', { width: 1200, height: 630, rx: 32, fill: color('var(--color-paper)') }, c)
  const text = (x, y, size, value, fill = 'var(--color-ink)', anchor = 'start', weight = 600) =>
    (svg('text', { x, y, 'font-size': size, 'font-weight': weight, fill: color(fill), 'text-anchor': anchor, 'font-family': 'Inter, sans-serif' }, c).textContent = value)
  text(72, 110, 30, label)
  text(1128, 110, 22, allTime ? t('board.allTime') : t('board.lastDays', { n }), 'var(--color-muted)', 'end', 500)
  text(72, 200, 22, t('board.time'), 'var(--color-muted)', 'start', 500)
  text(72, 290, 96, time(figures.time))
  ;[['board.sessions', String(figures.sessions)], ['board.cost', money(figures.cost)], ['board.tokens', tok(figures.tokens)]].forEach(([k, v], i) => {
    text(760, 190 + i * 52, 20, t(k), 'var(--color-muted)', 'start', 500)
    text(1128, 190 + i * 52, 28, v, 'var(--color-ink)', 'end')
  })
  const per = layers
  const totals = keys.map((_, i) => per.reduce((a, l) => a + l[i], 0))
  const max = Math.max(...totals, 0)
  if (max > 0) {
    const x = i => (n > 1 ? 72 + (i * 1056) / (n - 1) : 600)
    const y = v => 580 - (v / max) * 200
    let acc = keys.map(() => 0)
    per.forEach((l, li) => {
      const upper = acc.map((a, i) => a + l[i])
      const d = `${smooth(upper.map((v, i) => [x(i), y(v)]))}${smooth(acc.map((v, i) => [x(i), y(v)]).reverse()).replace(/^M/, 'L')}Z`
      svg('path', { d, fill: color(colorOf(names[li])), 'fill-opacity': 0.85 }, c)
      acc = upper
    })
  }
  const source = new XMLSerializer().serializeToString(c)
  const save = (blob, name) => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  const saveSvg = () => save(new Blob([source], { type: 'image/svg+xml' }), 'tail-stats.svg')
  const savePng = () => {
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = 1200
      canvas.height = 630
      canvas.getContext('2d').drawImage(img, 0, 0)
      canvas.toBlob(b => (b ? save(b, 'tail-stats.png') : saveSvg()))
    }
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`
  }
  const box = html`<dialog class="share"><div class="stack"><h2>${t('board.share')}</h2><div class="share__preview"></div>
    <div class="cluster"><button class="btn btn--primary" type="button" data-png>${t('board.savePng')}</button><button class="btn" type="button" data-svg>${t('board.saveSvg')}</button>
    <button class="btn" type="button" data-close>${t('admin.close')}</button></div></div></dialog>`.firstElementChild
  box.querySelector('.share__preview').append(c)
  box.querySelector('[data-png]').addEventListener('click', savePng)
  box.querySelector('[data-svg]').addEventListener('click', saveSvg)
  box.querySelector('[data-close]').addEventListener('click', () => box.close())
  box.addEventListener('close', () => box.remove())
  document.body.append(box)
  box.showModal()
}
