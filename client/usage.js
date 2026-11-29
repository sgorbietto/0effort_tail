// What a turn cost, read from Claude's own transcripts (*.jsonl under the project dir) from where the last read
// stopped. Tokens per model, turns and active time; prices are applied by the Tail Server, never here.

import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

import { configDir, writeAtomic } from './config.js'

const STATE = 'usage.json'
// When the dir was last read: a transcript new since then that holds older lines is a copy (a resumed or forked
// session repeats the whole chat), and those lines are not this turn's work. Never a file name (those end in .jsonl).
const SINCE = '.since'

function loadState() {
  try {
    return JSON.parse(readFileSync(join(configDir(), STATE), 'utf8'))
  } catch {
    return {}
  }
}

function transcripts(dir) {
  const out = []
  const walk = d => {
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const path = join(d, e.name)
      if (e.isDirectory()) walk(path)
      else if (e.name.endsWith('.jsonl')) out.push(path)
    }
  }
  walk(dir)
  return out.map(path => ({ path, rel: relative(dir, path).split(sep).join('/') }))
}

// One key per folder however it is written (hooks get it from the transcript path, commands from the cwd).
const keyOf = dir => (process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir))

/** Just past the last complete line: a line still being written is read later, whole. */
function endOfLastLine(path) {
  const size = statSync(path).size
  const fd = openSync(path, 'r')
  try {
    for (let end = size; end > 0; ) {
      const from = Math.max(0, end - (1 << 20))
      const buf = Buffer.alloc(end - from)
      readSync(fd, buf, 0, buf.length, from)
      const last = buf.lastIndexOf(0x0a)
      if (last !== -1) return from + last + 1
      end = from
    }
    return 0
  } finally {
    closeSync(fd)
  }
}

/** The positions of every transcript are set to their end: what is there now is not this device's work. */
export function markRead(claudeDir) {
  const state = loadState()
  state[keyOf(claudeDir)] = {
    ...Object.fromEntries(transcripts(claudeDir).map(({ path, rel }) => [rel, { bytes: endOfLastLine(path), lastId: null }])),
    [SINCE]: Date.now(),
  }
  writeAtomic(STATE, JSON.stringify(state))
}

function readFrom(path, from) {
  const size = statSync(path).size
  if (size <= from) return { text: '', end: Math.min(from, size) }
  const buf = Buffer.alloc(size - from)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, buf, 0, buf.length, from)
  } finally {
    closeSync(fd)
  }
  const last = buf.lastIndexOf(0x0a)
  // An incomplete last line is still being written: it waits for the next read.
  return last === -1 ? { text: '', end: from } : { text: buf.subarray(0, last).toString('utf8'), end: from + last + 1 }
}

const isPrompt = e => {
  if (e.type !== 'user' || e.isMeta || e.isSidechain || e.isCompactSummary) return false
  const c = e.message?.content
  return typeof c === 'string' || (Array.isArray(c) && c.length > 0 && !c.some(x => x?.type === 'tool_result'))
}

/**
 * Usage written since the last read: `usage` (null when nothing new) and `commit()`, which moves the positions past
 * it once the version that carries it is stored. The first read of a project dir only sets the starting point (old
 * sessions are not this turn's).
 */
export function readUsage(claudeDir) {
  const state = loadState()
  const key = keyOf(claudeDir)
  const known = state[key]
  if (!known) {
    markRead(claudeDir)
    return { usage: null, commit() {} }
  }
  const since = known[SINCE] ?? 0
  const readAt = Date.now()
  const models = {}
  let turns = 0
  let activeMs = 0
  let assistantLines = 0
  for (const { path, rel } of transcripts(claudeDir)) {
    const fresh = !known[rel]
    const pos = known[rel] ?? { bytes: 0, lastId: null }
    const { text, end } = readFrom(path, pos.bytes)
    const topLevel = !rel.includes('/')
    const seen = new Set(pos.lastId ? [pos.lastId] : [])
    const prompts = new Set()
    // A prompt is a turn only once a model reply follows it: local commands and interruptions get none.
    let pending = pos.pending ?? null
    let start = null
    let last = null
    const closeTurn = () => {
      if (start !== null && last !== null && last > start) activeMs += last - start
    }
    for (const line of text.split('\n')) {
      let e
      try {
        e = JSON.parse(line)
      } catch {
        continue
      }
      const at = Date.parse(e?.timestamp)
      if (fresh && at < since) continue
      if (topLevel && isPrompt(e)) {
        const id = e.promptId ?? e.uuid
        if (!prompts.has(id) && pending?.id !== id) pending = { id, at }
        continue
      }
      if (e?.type !== 'assistant' || !e.message?.usage) continue
      if (topLevel && pending) {
        closeTurn()
        prompts.add(pending.id)
        turns++
        start = pending.at
        last = null
        pending = null
      }
      if (topLevel && !Number.isNaN(at)) {
        if (start === null || Number.isNaN(start)) start = at
        last = at
      }
      const id = e.message.id
      pos.lastId = id ?? pos.lastId
      if (id && seen.has(id)) continue
      if (id) seen.add(id)
      const u = e.message.usage
      const m = (models[e.message.model ?? 'unknown'] ??= { input: 0, output: 0, cache_write: 0, cache_read: 0 })
      m.input += u.input_tokens ?? 0
      m.output += u.output_tokens ?? 0
      m.cache_write += u.cache_creation_input_tokens ?? 0
      m.cache_read += u.cache_read_input_tokens ?? 0
      assistantLines++
    }
    closeTurn()
    known[rel] = { bytes: end, lastId: pos.lastId, ...(pending ? { pending } : {}) }
  }
  known[SINCE] = readAt
  return {
    usage: assistantLines || turns ? { models, turns, active_ms: activeMs } : null,
    commit() {
      // A mark made meanwhile (a restore) may be farther on: never move a position back.
      const now = loadState()
      const merged = { ...known }
      for (const [rel, pos] of Object.entries(now[key] ?? {}))
        if (rel === SINCE) merged[SINCE] = Math.max(pos, merged[SINCE])
        else if (!merged[rel] || pos.bytes > merged[rel].bytes) merged[rel] = pos
      now[key] = merged
      writeAtomic(STATE, JSON.stringify(now))
    },
  }
}
