// A long chat costs at every message: Claude reads all of it again. At the end of a turn the context the last answer
// used is read from the chat's own file (no Claude call, no tokens) and, past each 100k tokens, the user is told once.

import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { configDir, writeAtomic } from './config.js'

const FILE = 'long-chats.json'
const STEP = 100_000
const TAIL_BYTES = 512 * 1024 // the last answer is near the end; a chat file can be hundreds of MB

/** The context tokens of the last main-chat answer in a transcript, or 0. */
export function contextTokens(transcript) {
  let text
  try {
    const size = statSync(transcript).size
    const fd = openSync(transcript, 'r')
    try {
      const buf = Buffer.alloc(Math.min(size, TAIL_BYTES))
      readSync(fd, buf, 0, buf.length, size - buf.length)
      text = buf.toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return 0
  }
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue
    try {
      const e = JSON.parse(lines[i])
      const u = e.type === 'assistant' && !e.isSidechain ? e.message?.usage : null
      if (u) return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
    } catch {} // the first line of the slice is cut
  }
  return 0
}

/** The line for the user when this session just went past another 100k tokens, else null. */
export function longChatNotice(sessionId, transcript) {
  if (!sessionId || !transcript) return null
  const band = Math.floor(contextTokens(transcript) / STEP)
  if (band < 1) return null
  let seen = {}
  try {
    seen = JSON.parse(readFileSync(join(configDir(), FILE), 'utf8'))
  } catch {}
  if ((seen[sessionId] ?? 0) >= band) return null
  seen[sessionId] = band
  writeAtomic(FILE, JSON.stringify(seen))
  return `tail: this chat is over ${band * 100}k tokens, and every message sends all of it again. When this topic is done, write what matters into the docs or memory and start a new chat (/clear): it saves tokens.`
}
