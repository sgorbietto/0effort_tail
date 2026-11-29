// The first "/tail take --id" on a PC runs in a new chat: the workspace's chats only arrive with it. That chat holds
// nothing but the command, yet it would stay in Claude's list next to the real ones. It is noted here and removed
// once Claude has moved on to another chat (the next session start: /resume, a new chat, a restart), only while it
// still holds nothing but /tail commands and their "tail:" lines.

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { configDir, writeAtomic } from './config.js'

const FILE = 'take-chats.json'

const read = () => {
  try {
    return JSON.parse(readFileSync(join(configDir(), FILE), 'utf8'))
  } catch {
    return []
  }
}

/** Notes the chat a take runs in. */
export function noteTakeChat(sessionId, transcript) {
  if (!sessionId || !transcript) return
  writeAtomic(FILE, JSON.stringify([...read().filter(c => c.session !== sessionId), { session: sessionId, transcript }]))
}

const text = content => (typeof content === 'string' ? content : Array.isArray(content) ? content.map(b => (b.type === 'text' ? b.text : `<${b.type}>`)).join('\n') : '')

/** True when a transcript holds only /tail commands, their expansion and "tail:" answers. */
export function onlyTail(file) {
  let lines
  try {
    lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  } catch {
    return false
  }
  return lines.every(l => {
    if (l.type === 'user') {
      const t = text(l.message?.content)
      return l.isMeta || t.includes('<command-name>/tail</command-name>') || t.startsWith('<local-command-stdout>')
    }
    if (l.type === 'assistant') return text(l.message?.content).split('\n').filter(s => s.trim()).every(s => s.trim().startsWith('tail:'))
    return true // bookkeeping lines: snapshots, attachments, queue, system
  })
}

/** At a session start: take chats Claude has left are removed while they hold nothing else. */
export function dropTakeChats(currentSession) {
  const chats = read()
  if (!chats.length) return
  const keep = []
  for (const c of chats) {
    if (c.session === currentSession) keep.push(c)
    else if (existsSync(c.transcript) && onlyTail(c.transcript)) {
      rmSync(c.transcript, { force: true })
      rmSync(join(dirname(c.transcript), basename(c.transcript, '.jsonl')), { recursive: true, force: true })
    }
  }
  writeAtomic(FILE, JSON.stringify(keep))
}
