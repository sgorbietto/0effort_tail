import assert from 'node:assert/strict'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { contextTokens, longChatNotice } from '../../client/long-chat.js'
import { tmp } from '../helpers/tmp.js'

const answer = (tokens, extra = {}) =>
  `${JSON.stringify({ type: 'assistant', ...extra, message: { usage: { input_tokens: 10, cache_read_input_tokens: tokens - 10, cache_creation_input_tokens: 0 } } })}\n`

test('a chat past each 100k tokens of context is said once per step; side chats and short chats are not', t => {
  process.env.TAIL_CONFIG_DIR = tmp(t, 'tail-long-')
  const chat = join(tmp(t, 'tail-chat-'), 's.jsonl')
  writeFileSync(chat, answer(40_000))
  assert.equal(longChatNotice('s', chat), null, 'short')
  appendFileSync(chat, answer(150_000))
  appendFileSync(chat, answer(900_000, { isSidechain: true }) + '{"type":"last-prompt"}\n')
  assert.equal(contextTokens(chat), 150_000, 'the last answer of the main chat, not a subagent')
  assert.match(longChatNotice('s', chat), /over 100k tokens/)
  appendFileSync(chat, answer(180_000))
  assert.equal(longChatNotice('s', chat), null, 'once per step')
  appendFileSync(chat, answer(230_000))
  assert.match(longChatNotice('s', chat), /over 200k tokens/)
  assert.equal(longChatNotice('s', join(chat, '..', 'missing.jsonl')), null)
})
