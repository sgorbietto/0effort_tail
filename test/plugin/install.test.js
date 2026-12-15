import assert from 'node:assert/strict'
import { test } from 'node:test'

import { readFileSync } from 'node:fs'

import { commandFile } from '../../client/command.js'
import { writeDevice } from '../../client/config.js'
import { install } from '../../scripts/install.js'
import { tmp } from '../helpers/tmp.js'

function fakeClaude({ plugins = [], markets = [], fail } = {}) {
  const calls = []
  const claude = async args => {
    calls.push(args.join(' '))
    if (fail && args.join(' ').startsWith(fail)) throw Object.assign(new Error('x'), { detail: 'network down' })
    if (args.join(' ') === 'plugin list --json') return JSON.stringify([...plugins, ...(calls.includes('plugin install 0effort-tail@0effort-tail') ? ['0effort-tail@0effort-tail'] : [])].map(id => ({ id, installPath: `/cache/${id}` })))
    if (args.join(' ') === 'plugin marketplace list --json') return JSON.stringify(markets.map(name => ({ name })))
    return ''
  }
  return { calls, claude }
}

function run(t, fake, extra = {}) {
  process.env.TAIL_CONFIG_DIR = tmp(t)
  process.env.CLAUDE_CONFIG_DIR = tmp(t)
  t.after(() => (process.env.CLAUDE_CONFIG_DIR = process.env.TAIL_TEST_CLAUDE))
  const lines = []
  const paired = []
  const pairPc = async args => {
    paired.push(args)
    writeDevice({ server: 'https://tail.example.com', name: 'PC-A' })
  }
  const done = install({ argv: ['pair', 'https://tail.example.com', 'AB12CD'], log: l => lines.push(l), claude: fake.claude, pairPc, restic: async () => {}, exists: () => true, user: 'sam', ...extra })
  return { done, lines, paired }
}

test('on a new PC both plugins are installed in order, then the PC is paired', async t => {
  const fake = fakeClaude()
  const { done, lines, paired } = run(t, fake)
  await done
  assert.deepEqual(fake.calls.slice(3), [
    'plugin marketplace add sgorbietto/0effort_tail',
    'plugin install 0effort-tail@0effort-tail',
    'plugin marketplace add dietrichgebert/ponytail',
    'plugin install ponytail@ponytail',
    'plugin list --json',
  ])
  assert.ok(readFileSync(commandFile(), 'utf8').includes('tail.mjs'))
  assert.match(lines[0], /installing for the user sam of this PC/)
  assert.match(paired[0].name, / · /) // the PC and its OS user
  assert.equal(paired[0].code, 'AB12CD')
  assert.equal(lines.at(-1), 'tail: paired with https://tail.example.com as PC-A — open Claude in a folder and run /tail add')
})

test('run again with everything there, both plugins are updated, then it pairs', async t => {
  const fake = fakeClaude({ plugins: ['0effort-tail@0effort-tail', 'ponytail@other-market'], markets: ['0effort-tail'] })
  const { done, paired } = run(t, fake)
  await done
  assert.deepEqual(fake.calls, [
    '--version', 'plugin list --json', 'plugin marketplace list --json',
    'plugin marketplace update 0effort-tail', 'plugin update 0effort-tail@0effort-tail',
    'plugin marketplace update other-market', 'plugin update ponytail@other-market',
    'plugin list --json',
  ])
  assert.equal(paired.length, 1)
})

test('update brings the plugins up to date and never pairs', async t => {
  const fake = fakeClaude({ plugins: ['0effort-tail@0effort-tail', 'ponytail@ponytail'], markets: ['0effort-tail', 'ponytail'] })
  const { done, lines, paired } = run(t, fake, { argv: ['update'] })
  await done
  assert.ok(fake.calls.includes('plugin update 0effort-tail@0effort-tail'))
  assert.equal(paired.length, 0)
  assert.match(lines.at(-1), /up to date — close and reopen Claude/)
})

test('a plugin Claude Code lists but whose folder is gone is reinstalled', async t => {
  const fake = fakeClaude({ plugins: ['0effort-tail@0effort-tail', 'ponytail@ponytail'], markets: ['0effort-tail', 'ponytail'] })
  const { done, lines } = run(t, fake, { argv: ['update'], exists: () => false })
  await done
  assert.deepEqual(fake.calls.slice(-3), ['plugin uninstall 0effort-tail@0effort-tail', 'plugin install 0effort-tail@0effort-tail', 'plugin list --json'])
  assert.ok(lines.includes('tail: repaired 0effort-tail (its folder was missing)'))
})

test('a user already linked is asked before linking again', async t => {
  const fake = fakeClaude({ plugins: ['0effort-tail@0effort-tail', 'ponytail@ponytail'], markets: ['0effort-tail', 'ponytail'] })
  const asked = []
  const { done, lines, paired } = run(t, fake, { confirm: async q => (asked.push(q), false) })
  writeDevice({ server: 'https://tail.example.com', name: 'PC-A · sam' })
  await done
  assert.ok(asked[0].includes('the user sam is already linked to https://tail.example.com as PC-A · sam'))
  assert.equal(paired.length, 0)
  assert.equal(lines.at(-1), 'tail: the existing link is kept')
})

test('a known marketplace is not added twice', async t => {
  const fake = fakeClaude({ plugins: ['ponytail@ponytail'], markets: ['0effort-tail'] })
  await run(t, fake).done
  assert.deepEqual(fake.calls.slice(3), ['plugin install 0effort-tail@0effort-tail', 'plugin marketplace update ponytail', 'plugin update ponytail@ponytail', 'plugin list --json'])
})

test('a failing step stops with its reason and nothing is paired', async t => {
  const fake = fakeClaude({ fail: 'plugin install 0effort-tail' })
  const { done, paired } = run(t, fake)
  await assert.rejects(done, /installing 0effort-tail@0effort-tail failed: network down/)
  assert.equal(paired.length, 0)
})

test('an old Node, a missing Claude or a wrong command each say what to do', async t => {
  await assert.rejects(run(t, fakeClaude(), { nodeVersion: '22.12.0' }).done, /Node 22\.12\.0 is too old/)
  await assert.rejects(run(t, fakeClaude({ fail: '--version' })).done, /install Claude Code first/)
  await assert.rejects(run(t, fakeClaude(), { argv: ['status'] }).done, /usage: npx -y --allow-git=all github:sgorbietto\/0effort_tail pair <server> \[code\] \| update/)
})

test('Claude Code inside editor extensions is found, the newest version of each', async t => {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { findClaude } = await import('../../scripts/install.js')
  const home = tmp(t)
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude'
  for (const [dir, version] of [['.vscode', '2.1.9'], ['.vscode', '2.1.10'], ['.cursor', '2.0.1']]) {
    const bin = join(home, dir, 'extensions', `anthropic.claude-code-${version}-x`, 'resources', 'native-binary')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, exe), '')
  }
  mkdirSync(join(home, '.windsurf', 'extensions', 'other.extension'), { recursive: true })
  assert.deepEqual(
    findClaude({ home }).map(c => [c.label, c.path.includes('2.1.10') || c.path.includes('2.0.1')]),
    [['Claude Code in VS Code', true], ['Claude Code in Cursor', true]],
  )
})
