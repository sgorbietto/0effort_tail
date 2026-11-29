// What a PC is doing on a workspace (a version uploading, one restoring), as a bar. The PC sends its steps to the
// server; pages ask for them when the "activity" topic changes, and again every 15 s while one runs, so a PC that
// went silent shows as interrupted.

import { get } from './api.js'
import { html } from './html.js'
import { t } from './i18n.js'

export const fetchActivity = () => get('/api/activity').catch(() => ({}))

/** The bar for one workspace, or nothing. */
export function activityBar(a) {
  if (!a) return null
  const what = t(`activity.${a.kind}`, { device: a.deviceName })
  const line =
    a.state === 'running' ? (a.percent === null ? what : `${what}: ${a.percent}%`)
    : a.state === 'done' ? t('activity.done', { what })
    : a.state === 'stalled' ? t('activity.stalled', { what })
    : t('activity.failed', { what, reason: a.message ?? '' })
  const bad = a.state === 'failed' || a.state === 'stalled'
  return html`<div class=${bad ? 'activity activity--bad' : 'activity'} role="status">
    <progress max="100" value=${a.state === 'done' ? 100 : (a.percent ?? 0)} aria-label=${what}></progress>
    <span class="small">${line}</span></div>`
}

/** Calls `show(all)` now, on each change, and every 15 s while something runs; stops when `alive()` is false. */
export function followActivity(ctx, alive, show) {
  let timer
  const refresh = async () => {
    clearTimeout(timer)
    if (!alive()) return
    const all = await fetchActivity()
    show(all)
    // While one runs, every 15 s; a finished or failed one goes when the server stops showing it (no event says so).
    const ends = Object.values(all).map(a => (a.state === 'running' ? 15_000 : a.hideIn)).filter(ms => ms != null)
    if (ends.length) timer = setTimeout(refresh, Math.max(500, Math.min(...ends) + 300))
  }
  ctx.live(['activity'], refresh)
  refresh()
}
