import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { test } from 'node:test'

// A remote session runs the suite inside its own container: no test may reach the session's real credentials.
test('the suite never writes into the real config or secret folders', () => {
  assert.equal(process.env.TAIL_SECRET_DIR, undefined)
  assert.ok(process.env.TAIL_CONFIG_DIR?.startsWith(tmpdir()), process.env.TAIL_CONFIG_DIR)
  assert.ok(process.env.CLAUDE_CONFIG_DIR?.startsWith(tmpdir()), process.env.CLAUDE_CONFIG_DIR)
})
