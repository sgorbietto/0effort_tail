// Detached child of "/tail pair": waits for the approval in the browser and leaves a notice for Claude.
// A newer "/tail pair" replaces pairing.json; this waiter then stops without writing anything.

import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { configDir } from './config.js'
import { addNotice } from './notices.js'
import { waitApproval } from './pair.js'
import { log } from './push.js'

const file = () => join(configDir(), 'pairing.json')
const current = () => {
  try {
    return JSON.parse(readFileSync(file(), 'utf8'))
  } catch {
    return null
  }
}

const id = process.argv[2]
const pending = current()
const stillWanted = () => current()?.id === id
if (pending?.id === id) {
  try {
    const done = await waitApproval(pending, { stillWanted, ttl: Number(process.env.TAIL_PAIR_TTL_MS) || undefined })
    if (done) addNotice(`tail: paired with ${done.server} as ${done.name}, account ${done.account ?? '?'}`)
  } catch (error) {
    log(`pair: ${error.message}`)
    if (stillWanted())
      addNotice(/expired/.test(error.message) ? 'tail: pairing expired, run /tail pair again' : `tail: pairing failed (${error.message}), run /tail pair again`)
  } finally {
    if (stillWanted()) rmSync(file(), { force: true })
  }
}
