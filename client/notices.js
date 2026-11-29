// One-line messages for Claude, delivered at the next prompt or session start.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { configDir, writeAtomic } from './config.js'

function load() {
  try {
    return JSON.parse(readFileSync(join(configDir(), 'notices.json'), 'utf8'))
  } catch {
    return { pending: [], once: {} }
  }
}
const save = state => writeAtomic('notices.json', JSON.stringify(state))

/** Queues `text`; with `once`, only the first time until `clearOnce(once)` (e.g. "unreachable" until it is back). */
export function addNotice(text, once) {
  const state = load()
  if (once && state.once[once]) return
  if (once) state.once[once] = true
  if (!state.pending.includes(text)) state.pending.push(text)
  save(state)
}

export function clearOnce(once) {
  const state = load()
  if (!state.once[once]) return
  delete state.once[once]
  save(state)
}

export function takeNotices() {
  const state = load()
  if (state.pending.length === 0) return []
  const out = state.pending
  save({ ...state, pending: [] })
  return out
}
