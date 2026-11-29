import assert from 'node:assert/strict'
import { test } from 'node:test'

import { escapeText, safeUrl } from '../../server/public/js/html.js'

test('text is escaped for both text and attribute positions', () => {
  assert.equal(escapeText('<b>"x"</b>'), '&lt;b&gt;&quot;x&quot;&lt;/b&gt;')
  assert.equal(escapeText("it's & more"), 'it&#39;s &amp; more')
  assert.equal(escapeText(42), '42')
})

test('script URLs never reach an href or src', () => {
  assert.equal(safeUrl('javascript:alert(1)'), '#')
  assert.equal(safeUrl(' JavaScript:x'), '#')
  assert.equal(safeUrl('java\tscript:x'), '#')
  assert.equal(safeUrl('data:text/html,<b>'), '#')
  assert.equal(safeUrl('/profile'), '/profile')
  assert.equal(safeUrl('https://github.com/x'), 'https://github.com/x')
})
