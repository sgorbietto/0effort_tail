import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { dropTakeChats, noteTakeChat } from '../../client/take-chat.js'
import { tmp } from '../helpers/tmp.js'

const jsonl = lines => lines.map(l => JSON.stringify(l)).join('\n') + '\n'
const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra })
const said = text => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })
const TAKE = [
  { type: 'queue-operation' },
  user('<local-command-caveat>run directly</local-command-caveat>', { isMeta: true }),
  user('<command-name>/tail</command-name> <command-args>take --id ABC</command-args>'),
  user([{ type: 'text', text: 'tail: you have the lock\n\nReply with exactly the line above and nothing else.' }], { isMeta: true }),
  said('tail: you have the lock · v57 from PC'),
]

test('a take chat goes once Claude has moved on, only while it holds nothing but /tail', t => {
  process.env.TAIL_CONFIG_DIR = tmp(t)
  const dir = tmp(t)
  const take = join(dir, 'take.jsonl')
  const worked = join(dir, 'worked.jsonl')
  writeFileSync(take, jsonl(TAKE))
  mkdirSync(join(dir, 'take'))
  writeFileSync(worked, jsonl([...TAKE, user('now fix the login page'), said('Done.')]))
  noteTakeChat('take', take)
  noteTakeChat('worked', worked)

  dropTakeChats('take') // still in the take chat: nothing goes
  assert.ok(existsSync(take))
  dropTakeChats('other') // moved on (/resume)
  assert.ok(!existsSync(take) && !existsSync(join(dir, 'take')))
  assert.ok(existsSync(worked)) // real work in it: kept
})
