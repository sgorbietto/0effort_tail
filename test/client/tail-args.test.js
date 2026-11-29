import assert from 'node:assert/strict'
import { test } from 'node:test'

import { splitArgs, tailArgs } from '../../client/tail-args.js'
import { run } from '../helpers/run.js'
import { tmp } from '../helpers/tmp.js'

test('a typed /tail is read with its quoted Windows paths; anything else is not /tail', () => {
  assert.deepEqual(tailArgs('/tail restore --ws "Client Website" 7 "C:\Users\f\Desktop\TEST"'), ['restore', '--ws', 'Client Website', '7', 'C:\Users\f\Desktop\TEST'])
  assert.deepEqual(tailArgs('/0effort-tail:tail status'), ['status'])
  assert.deepEqual(tailArgs('/tail'), [])
  assert.equal(tailArgs('/tailor the plan'), null)
  assert.equal(tailArgs('please run /tail status'), null)
  assert.deepEqual(splitArgs("a 'b c' \"d e\""), ['a', 'b c', 'd e'])
})

test('quick /tail commands are answered by the prompt hook, take and restore go on to Claude', async t => {
  const env = { TAIL_CONFIG_DIR: tmp(t) }
  const quick = await run('hooks/prompt.js', { cwd: tmp(t), env, stdin: JSON.stringify({ prompt: '/tail status' }) })
  const out = JSON.parse(quick.out)
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /^tail: this PC is not paired/)
  const slow = await run('hooks/prompt.js', { cwd: tmp(t), env, stdin: JSON.stringify({ prompt: '/tail take' }) })
  assert.equal(slow.out, '')
})

test('/tail help, and /tail alone, list the commands from the hook, with no turn of Claude', async t => {
  const env = { TAIL_CONFIG_DIR: tmp(t) }
  for (const prompt of ['/tail help', '/tail']) {
    const out = JSON.parse((await run('hooks/prompt.js', { cwd: tmp(t), env, stdin: JSON.stringify({ prompt }) })).out)
    assert.equal(out.decision, 'block')
    assert.match(out.reason, /^tail: commands\n\/tail list — /)
    assert.match(out.reason, /\/tail help — this list$/)
  }
})
