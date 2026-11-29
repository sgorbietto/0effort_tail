import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { markRead, readUsage as pending } from '../../client/usage.js'
import { tmp } from '../helpers/tmp.js'

const T = Date.now() + 60_000 // the work of each test happens after its reads start
const at = ms => new Date(T + ms).toISOString()
const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 100 }
const prompt = (ms, extra = {}) => JSON.stringify({ type: 'user', timestamp: at(ms), uuid: `u${ms}`, message: { role: 'user', content: 'do it' }, ...extra })
const reply = (ms, id, model = 'claude-opus-5-5') => JSON.stringify({ type: 'assistant', timestamp: at(ms), message: { id, model, usage } })
const lines = (...l) => l.join('\n') + '\n'
const readUsage = dir => {
  const { usage, commit } = pending(dir)
  commit()
  return usage
}

function setup(t) {
  process.env.TAIL_CONFIG_DIR = tmp(t, 'tail-cfg-')
  const dir = join(tmp(t, 'tail-proj-'), 'C--work')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 's1.jsonl')
  writeFileSync(file, lines(prompt(0), reply(1000, 'old')))
  return { dir, file }
}

test('the first read sets the starting point and counts nothing old', t => {
  const { dir, file } = setup(t)
  assert.equal(readUsage(dir), null)
  appendFileSync(file, lines(prompt(10_000), reply(12_000, 'm1'), reply(14_000, 'm1')))
  assert.deepEqual(readUsage(dir), {
    models: { 'claude-opus-5-5': { input: 10, output: 5, cache_write: 2, cache_read: 100 } },
    turns: 1,
    active_ms: 4000,
  })
  assert.equal(readUsage(dir), null, 'nothing new')
})

test('the same message across two reads is counted once', t => {
  const { dir, file } = setup(t)
  markRead(dir)
  appendFileSync(file, lines(prompt(0), reply(1000, 'm1')))
  assert.equal(readUsage(dir).models['claude-opus-5-5'].output, 5)
  appendFileSync(file, lines(reply(2000, 'm1'), reply(3000, 'm2')))
  const second = readUsage(dir)
  assert.equal(second.models['claude-opus-5-5'].output, 5, 'only m2')
  assert.equal(second.turns, 0)
})

test('an incomplete last line waits for the next read and a malformed line is skipped', t => {
  const { dir, file } = setup(t)
  markRead(dir)
  appendFileSync(file, lines(prompt(0), 'not json {') + reply(1000, 'm1').slice(0, 30))
  assert.equal(readUsage(dir), null, 'a prompt with no reply yet is not a turn yet')
  appendFileSync(file, reply(1000, 'm1').slice(30) + '\n')
  const u = readUsage(dir)
  assert.equal(u.models['claude-opus-5-5'].input, 10)
  assert.equal(u.turns, 1, 'the prompt of the last read counts once its reply arrives')
})

test('tool results and meta lines are not turns', t => {
  const { dir, file } = setup(t)
  markRead(dir)
  appendFileSync(
    file,
    lines(
      prompt(0),
      reply(1000, 'm1'),
      prompt(2000, { message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }),
      prompt(2500, { isMeta: true }),
      reply(5000, 'm2'),
    ),
  )
  const u = readUsage(dir)
  assert.equal(u.turns, 1)
  assert.equal(u.active_ms, 5000)
  assert.equal(u.models['claude-opus-5-5'].input, 20)
})

test('subagent transcripts count tokens but not turns', t => {
  const { dir } = setup(t)
  markRead(dir)
  const sub = join(dir, 's1', 'subagents')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'a1.jsonl'), lines(prompt(0), reply(1000, 'x1', 'claude-haiku-5-5')))
  const u = readUsage(dir)
  assert.equal(u.turns, 0)
  assert.equal(u.models['claude-haiku-5-5'].output, 5)
})

test('markRead skips what is already there, a new session file counts from its start', t => {
  const { dir } = setup(t)
  readUsage(dir)
  writeFileSync(join(dir, 's2.jsonl'), lines(prompt(0), reply(1000, 'n1')))
  markRead(dir)
  assert.equal(readUsage(dir), null)
  writeFileSync(join(dir, 's3.jsonl'), lines(prompt(0), reply(3000, 'n2')))
  assert.equal(readUsage(dir).turns, 1)
})

test('usage not committed is read again (the version did not reach the server)', t => {
  const { dir, file } = setup(t)
  markRead(dir)
  appendFileSync(file, lines(prompt(0), reply(1000, 'm1')))
  assert.equal(pending(dir).usage.turns, 1)
  assert.equal(readUsage(dir).turns, 1)
})

test('a line no reply follows is not a turn: local commands, interruptions, the compact summary', t => {
  const { dir, file } = setup(t)
  markRead(dir)
  appendFileSync(
    file,
    lines(
      prompt(0, { message: { content: '<command-name>/model</command-name>' } }),
      prompt(100, { message: { content: '<local-command-stdout>Set model</local-command-stdout>' } }),
      prompt(200, { isCompactSummary: true }),
      prompt(1000),
      reply(4000, 'm1'),
      prompt(5000, { message: { content: '[Request interrupted by user]' } }),
    ),
  )
  const u = readUsage(dir)
  assert.equal(u.turns, 1)
  assert.equal(u.active_ms, 3000)
})

test('markRead stops at the last complete line, so a line being written is counted later', t => {
  const { dir, file } = setup(t)
  appendFileSync(file, prompt(0) + '\n' + reply(1000, 'm1').slice(0, 25))
  markRead(dir)
  appendFileSync(file, reply(1000, 'm1').slice(25) + '\n')
  assert.equal(readUsage(dir).models['claude-opus-5-5'].output, 5)
})

test('the same folder written another way is the same starting point', t => {
  const { dir, file } = setup(t)
  markRead(dir + '/')
  appendFileSync(file, lines(prompt(0), reply(1000, 'm1')))
  assert.equal(readUsage(dir).turns, 1)
})

test('a late commit never moves a position back behind a newer mark', t => {
  const { dir, file } = setup(t)
  markRead(dir)
  appendFileSync(file, lines(prompt(0), reply(1000, 'm1')))
  const late = pending(dir)
  appendFileSync(file, lines(prompt(2000), reply(3000, 'restored')))
  markRead(dir)
  late.commit()
  assert.equal(readUsage(dir), null)
})

test('a resumed or forked session repeats the whole chat in a new file: only what happens after the last read counts', t => {
  const { dir } = setup(t)
  markRead(dir)
  const copied = lines(prompt(-5 * 86_400_000 - T + Date.now()), reply(-4 * 86_400_000 - T + Date.now(), 'h1'))
  writeFileSync(join(dir, 'fork.jsonl'), copied + lines(prompt(0), reply(2000, 'n1')))
  const u = readUsage(dir)
  assert.equal(u.turns, 1)
  assert.equal(u.active_ms, 2000, 'not days, from the first copied line')
  assert.equal(u.models['claude-opus-5-5'].output, 5, 'the copied replies are not counted again')
})
