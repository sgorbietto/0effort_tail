// On Windows a detached process has no console: every program it starts without windowsHide opens a window.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'

const dir = new URL('../../client/', import.meta.url)
const files = [...readdirSync(dir).filter(n => n.endsWith('.js')), ...readdirSync(new URL('hooks/', dir)).map(n => `hooks/${n}`)]

test('every program the device side starts hides its console window', () => {
  for (const name of files) {
    const text = readFileSync(new URL(name, dir), 'utf8')
    // A regex's .exec() starts nothing: only calls not preceded by a dot.
    for (const m of text.matchAll(/(?<![.\w])(spawn|execFile|execFileSync|exec)\(/g)) {
      const call = text.slice(m.index, text.indexOf('\n\n', m.index) === -1 ? undefined : text.indexOf('\n\n', m.index))
      const end = call.indexOf(')\n') === -1 ? call.length : call.indexOf(')\n') + 1
      assert.match(call.slice(0, Math.max(end, 400)), /windowsHide: true/, `${name}: ${call.split('\n')[0]}`)
    }
  }
})
