import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resetLink } from '../../server/src/cli.js'
import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

test('the server command prints a reset link that clears the lock and the second factor', async t => {
  const s = await startServer(t)
  const { userId } = s.userSession('root', { role: 'admin' })
  s.db.prepare("UPDATE users SET locked_until = ?, totp_secret = 'x' WHERE id = ?").run(Date.now() + 3600_000, userId)
  assert.throws(() => resetLink(s.db, 'nobody'), /no user/)
  const url = resetLink(s.db, 'root', { clear2fa: true })
  assert.match(url, /\/reset\/[\w-]{43}$/)
  assert.equal(s.db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(userId).totp_secret, null)
  const token = url.split('/').pop()
  assert.equal((await client(s.url).post(`/api/password-reset/${token}`, { password: 'a brand new password' })).status, 204)
  assert.equal((await client(s.url).post('/api/login', { username: 'root', password: 'a brand new password' })).status, 200)
})
