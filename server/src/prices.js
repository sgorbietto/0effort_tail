// What a turn cost, from the tokens Claude Code's transcripts recorded per model and Anthropic's list prices
// ($ per million tokens; cache write = 1.25 × input, cache read as listed or 0.1 × input).
// The table is only the fallback (checked 2026-11-19): the server refreshes the prices every day, below.

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const LIST = {
  'claude-fable-5-2': [8, 40, 0.2],
  'claude-fable-5-1': [10, 50],
  'claude-fable-5': [10, 50],
  'claude-opus-5-5': [4, 20, 0.2],
  'claude-opus-5': [5, 25],
  'claude-opus-4-8': [5, 25],
  'claude-opus-4-7': [5, 25],
  'claude-opus-4-6': [5, 25],
  'claude-sonnet-5-5': [2, 10, 0.1],
  'claude-sonnet-5': [2, 10],
  'claude-sonnet-4-6': [3, 15],
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-haiku-4-5': [1, 5],
}

// The prices kept up to date by themselves: once a day from LiteLLM's public price list (the one most tools read; it
// follows Anthropic's list), Anthropic models only, every value checked; saved next to the database so a restart or a
// day the list cannot be reached keeps the last good one. The table above is the fallback for what it lacks.
export const PRICES_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
let fetched = {} // model id → {input, output, write, read} in $ per million tokens

/** The Anthropic rows of a LiteLLM price list, in $ per million tokens; anything not a sane number is left out. */
export function parsePrices(json) {
  const out = {}
  const ok = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e-3 // under $1000 per million tokens
  for (const [id, m] of Object.entries(json ?? {})) {
    if (!/^claude-[a-z0-9.-]+$/.test(id) || m?.litellm_provider !== 'anthropic') continue
    if (!ok(m.input_cost_per_token) || !ok(m.output_cost_per_token)) continue
    const input = m.input_cost_per_token * 1e6
    out[id] = {
      input,
      output: m.output_cost_per_token * 1e6,
      write: ok(m.cache_creation_input_token_cost) ? m.cache_creation_input_token_cost * 1e6 : input * 1.25,
      read: ok(m.cache_read_input_token_cost) ? m.cache_read_input_token_cost * 1e6 : input / 10,
    }
  }
  return out
}

/** Loads the last saved list, then fetches a fresh one; `url` empty turns the fetching off (the table alone). */
export async function refreshPrices(dataDir, { url = PRICES_URL, fetch = globalThis.fetch, log = console.error } = {}) {
  const file = join(dataDir, 'prices.json')
  try {
    fetched = JSON.parse(readFileSync(file, 'utf8'))
  } catch {}
  if (!url) return fetched
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const parsed = parsePrices(await res.json())
    if (Object.keys(parsed).length < 5) throw new Error('too few Anthropic models in it') // a broken list never replaces a good one
    fetched = parsed
    writeFileSync(file, JSON.stringify(parsed))
  } catch (error) {
    log(`prices: kept the last list (${error.message})`)
  }
  return fetched
}

const longest = (keys, id) => keys.filter(k => id.startsWith(k)).sort((a, b) => b.length - a.length)[0]

/** The price row for a model id as transcripts write it ("claude-opus-5-5[1m]", dated ids): longest known prefix. */
export function priceOf(model) {
  const id = String(model ?? '').toLowerCase()
  const live = longest(Object.keys(fetched), id)
  const key = longest(Object.keys(LIST), id)
  // The fresh list wins, unless the table knows the model more precisely (a list without that exact model yet).
  if (live && (!key || live.length >= key.length)) return fetched[live]
  if (!key) return null
  const [input, output, read = input / 10] = LIST[key]
  return { input, output, write: input * 1.25, read }
}

/** Dollars for a version's usage ({models: {id: {input, output, cache_write, cache_read}}}); unknown models count 0. */
export function costOf(usage) {
  let total = 0
  for (const [model, t] of Object.entries(usage?.models ?? {})) {
    const p = priceOf(model)
    if (!p) continue
    total += ((t.input ?? 0) * p.input + (t.output ?? 0) * p.output + (t.cache_write ?? 0) * p.write + (t.cache_read ?? 0) * p.read) / 1e6
  }
  return total
}

/** Tokens of a version's usage, all kinds. */
export const tokensOf = usage =>
  Object.values(usage?.models ?? {}).reduce((n, t) => n + (t.input ?? 0) + (t.output ?? 0) + (t.cache_write ?? 0) + (t.cache_read ?? 0), 0)
