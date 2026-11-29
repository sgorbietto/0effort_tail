// A chat open in a window on this PC can go on on another PC: a restore then brings its new messages into the file,
// but the window still shows (and answers from) what it had. A prompt written there would hang off the old last
// message and split the chat in two. Chats a restore made longer are noted; the next prompt in a window that has not
// opened the chat again since is stopped until it does (a resume loads the newest branch: tested), with the way out.

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { configDir, writeAtomic } from './config.js'

const FILE = 'stale-chats.json'

const read = () => {
  try {
    return JSON.parse(readFileSync(join(configDir(), FILE), 'utf8'))
  } catch {
    return {}
  }
}

/** The size of each chat in Claude's project folder, by session id. */
export function chatSizes(claudeDir) {
  const out = {}
  try {
    for (const name of readdirSync(claudeDir))
      if (name.endsWith('.jsonl')) out[name.slice(0, -'.jsonl'.length)] = statSync(join(claudeDir, name)).size
  } catch {}
  return out
}

/** After a restore: chats that were here before and came back longer went on on `device`. New chats are not. */
export function noteGrownChats(claudeDir, before, device) {
  const now = chatSizes(claudeDir)
  const grown = Object.keys(now).filter(id => id in before && now[id] > before[id])
  if (!grown.length) return
  const map = read()
  for (const id of grown) map[id] = { device: device ?? 'another PC', stopped: 0 }
  writeAtomic(FILE, JSON.stringify(map))
}

/** The chat was (re)opened (a session start): its window shows the whole file. */
export function chatOpened(sessionId) {
  const map = read()
  if (!(sessionId in map)) return
  delete map[sessionId]
  writeAtomic(FILE, JSON.stringify(map))
}

const MAX_STOPS = 3 // never a trap: a window that cannot reopen the chat writes on after this many

/** The PC the chat went on on while this window is behind and its prompt is to be stopped, else null. */
export function stopStaleChat(sessionId) {
  const map = read()
  if (typeof map[sessionId] === 'string') map[sessionId] = { device: map[sessionId], stopped: 0 } // noted by 0.9.21
  const mark = map[sessionId]
  if (!mark) return null
  if (++mark.stopped > MAX_STOPS) delete map[sessionId]
  writeAtomic(FILE, JSON.stringify(map))
  return map[sessionId] ? mark.device : null
}
