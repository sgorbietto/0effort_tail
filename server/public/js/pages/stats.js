// Ponytail's board over every workspace of the signed-in person; one workspace at a time groups by PC.

import { get } from '../api.js'
import { html, render } from '../html.js'
import { t } from '../i18n.js'
import { alertBox } from '../icons.js'
import { errorText } from '../ui.js'
import { drawBoard } from '../board.js'

const state = { workspace: '', board: {} }

export default function stats(ctx) {
  const root = html`<div class="page">
    <div class="page-head"><div><h1>${t('stats.title')}</h1><p>${t('stats.subtitle')}</p></div></div>
    <div data-body><div class="skeleton"></div></div></div>`.firstElementChild
  const load = async () => {
    let rows, turns
    try {
      ;[rows, turns] = await Promise.all([get('/api/me/stats'), get('/api/me/turns').catch(() => null)])
    } catch (error) {
      return render(root.querySelector('[data-body]'), alertBox(errorText(error)))
    }
    const draw = () => {
      const names = [...new Map([...rows, ...(turns ?? [])].map(r => [r.workspace, r.workspaceName])).entries()]
      const shown = state.workspace ? rows.filter(r => r.workspace === state.workspace) : rows
      const body = html`<div class="stack"><div class="segmented" role="group" aria-label=${t('board.workspace')}>
        ${[['', t('stats.all')], ...names].map(([code, name]) => html`<button type="button" aria-pressed=${String(state.workspace === code)} @click=${() => {
          state.workspace = code
          state.board = {}
          draw()
        }}>${name}</button>`)}</div><div data-board></div></div>`
      render(root.querySelector('[data-body]'), body)
      const box = root.querySelector('[data-board]')
      box.dataset.label = state.workspace ? names.find(([c]) => c === state.workspace)?.[1] ?? '' : t('stats.all')
      const days = turns && (state.workspace ? turns.filter(r => r.workspace === state.workspace) : turns)
      drawBoard(box, shown, { group: state.workspace ? 'device' : 'workspace', state: state.board, turns: days })
    }
    draw()
  }
  load()
  ctx.live(['workspaces'], load)
  return root
}
