import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { fields, ledgerRows, shareLedger, takeLedger } from '../../client/ponytail.js'
import { tmp } from '../helpers/tmp.js'

const HEADER = 'key,started,project,name,cost_usd,turns,agent_minutes,tokens_total,tokens_output,reuse_pct,reused,new,callers_open,tests,level,model'
const row = (key, project, turns, name = 'a task') => `${key},2026-11-10 13:56,${project},"${name}",0.5,${turns},1,10,1,,0,0,0,not run,full,`

test('a CSV line splits with quoted commas and quotes', () => {
  assert.deepEqual(fields('a,"b, c","say ""hi""",'), ['a', 'b, c', 'say "hi"', ''])
})

test('two PCs with the workspace in different folders each end up with every session, under their own folder', t => {
  const claude = tmp(t)
  const [bandA, bandB] = [tmp(t), tmp(t)]
  const A = 'C:\\Users\\sam\\my workspace'
  const B = 'c:\\Users\\alex\\Desktop\\PROJECT'
  const ledger = (band, dir) => join(band, 'ponytail', 'band', `${dir.replace(/[^\w.-]/g, '_')}.csv`)
  const as = band => {
    process.env.XDG_CONFIG_HOME = band
  }
  t.after(() => delete process.env.XDG_CONFIG_HOME)
  for (const [band, dir, rows] of [
    [bandA, A, [row('aaaa1111-1', A, 3, 'on, PC A')]],
    [bandB, B, [row('bbbb2222-1', B, 5)]],
  ]) {
    mkdirSync(join(band, 'ponytail', 'band'), { recursive: true })
    writeFileSync(ledger(band, dir), `${HEADER}\n${rows.join('\n')}\n`)
  }

  as(bandA)
  shareLedger(A, claude, 'devA') // PC A pushes
  as(bandB)
  takeLedger('C:\\Users\\alex\\Desktop\\PROJECT', claude) // PC B restores; its ledger is spelled "c:"
  const onB = readFileSync(ledger(bandB, B), 'utf8').trim().split('\n')
  assert.equal(onB.length, 3)
  assert.equal(fields(onB.find(l => l.startsWith('aaaa'))) [2], B) // A's session, under B's folder
  assert.equal(fields(onB.find(l => l.startsWith('aaaa')))[3], 'on, PC A')

  // A's session went on for more turns: the longer row replaces the shorter one everywhere.
  writeFileSync(ledger(bandA, A), `${HEADER}\n${row('aaaa1111-1', A, 9)}\n`)
  as(bandB)
  shareLedger(B, claude, 'devB')
  as(bandA)
  shareLedger(A, claude, 'devA')
  takeLedger(A, claude)
  const onA = readFileSync(ledger(bandA, A), 'utf8').trim().split('\n')
  assert.equal(onA.length, 3)
  assert.equal(fields(onA.find(l => l.startsWith('aaaa')))[5], '9')
  assert.equal(fields(onA.find(l => l.startsWith('bbbb')))[2], A)
})

test('no ponytail on the PC: nothing is written', t => {
  process.env.XDG_CONFIG_HOME = tmp(t)
  t.after(() => delete process.env.XDG_CONFIG_HOME)
  const claude = tmp(t)
  shareLedger('C:\\x', claude, 'devA')
  takeLedger('C:\\x', claude)
  assert.throws(() => readFileSync(join(claude, 'tail-ponytail.csv')))
})

test('each row is signed by the PC that did the work; a session continued elsewhere gets a row per PC', t => {
  const claude = tmp(t)
  const [bandA, bandB] = [tmp(t), tmp(t)]
  const [A, B] = [join(tmp(t), 'a'), join(tmp(t), 'b')]
  const ledger = (band, dir) => join(band, 'ponytail', 'band', `${dir.replace(/[^\w.-]/g, '_')}.csv`)
  t.after(() => delete process.env.XDG_CONFIG_HOME)
  const put = (band, dir, rows) => {
    mkdirSync(join(band, 'ponytail', 'band'), { recursive: true })
    writeFileSync(ledger(band, dir), `${HEADER}\n${rows.join('\n')}\n`)
  }
  // A shared ledger from before rows were signed: the row written in A's folder (any case) is A's.
  writeFileSync(join(claude, 'tail-ponytail.csv'), `${HEADER}\n${row('old-1', A.toUpperCase(), 4)}\n`)
  put(bandA, A, [row('old-1', A, 4), row('s-1', A, 10)])
  process.env.XDG_CONFIG_HOME = bandA
  shareLedger(A, claude, 'devA')
  process.env.XDG_CONFIG_HOME = bandB
  put(bandB, B, [])
  takeLedger(B, claude)
  shareLedger(B, claude, 'devB') // only rows brought from A: nothing of B's
  assert.deepEqual(ledgerRows(claude).map(r => [r.key, r.tail_device]), [['old-1', 'devA'], ['s-1', 'devA']])
  // Ponytail on B counts the turns that ran on B for the same session.
  put(bandB, B, [row('old-1', B, 4), row('s-1', B, 2)])
  shareLedger(B, claude, 'devB')
  assert.deepEqual(ledgerRows(claude).map(r => [r.key, r.turns, r.tail_device]), [['old-1', '4', 'devA'], ['s-1', '10', 'devA'], ['s-1', '2', 'devB']])
})
