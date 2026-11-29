import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { test } from 'node:test'

import { DEFAULT_EXCLUDED } from '../../shared/protocol.js'
import { openDb } from '../../server/src/db.js'
import { seal, serverKey, unseal } from '../../server/src/secret.js'
import { DEFAULT_SETTINGS, getSettings, putSettings } from '../../server/src/settings.js'
import { tmp } from '../helpers/tmp.js'

test('a database made by part 1 is upgraded in place, and opening it again changes nothing', t => {
  const path = join(tmp(t), 'tail.db')
  const old = new DatabaseSync(path)
  old.exec('CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)')
  old.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)').run('u1', 'sam', 1)
  old.close()
  for (let i = 0; i < 2; i++) {
    const db = openDb(path)
    const user = db.prepare('SELECT name, status, role_id FROM users WHERE id = ?').get('u1')
    assert.deepEqual({ ...user }, { name: 'sam', status: 'active', role_id: null })
    const columns = db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name)
    assert.ok(columns.includes('csrf') && columns.includes('pending_2fa'))
    db.close()
  }
})

test('settings start from the defaults and a partial update keeps the rest', t => {
  const db = openDb(join(tmp(t), 'tail.db'))
  assert.deepEqual(getSettings(db), DEFAULT_SETTINGS)
  assert.equal(DEFAULT_SETTINGS.siteName, 'tail')
  assert.deepEqual(DEFAULT_SETTINGS.crafted, { text: 'crafted with', name: '0effort', logo: '/img/0effort.png', link: '' })
  assert.deepEqual(DEFAULT_SETTINGS.sync, { mode: 'claude-untracked', excludes: DEFAULT_EXCLUDED })
  putSettings(db, { siteName: 'x', crafted: { name: 'acme' } })
  const after = getSettings(db)
  assert.equal(after.siteName, 'x')
  assert.deepEqual(after.crafted, { ...DEFAULT_SETTINGS.crafted, name: 'acme' })
  assert.equal(after.entry, 'invite')
  db.close()
})

test('server secrets: sealed text opens with the same key and a tampered one throws', t => {
  const dir = tmp(t)
  const key = serverKey(dir)
  assert.equal(key.length, 32)
  assert.deepEqual(serverKey(dir), key, 'created once, then read back')
  const sealed = seal(key, 'JBSWY3DPEHPK3PXP')
  assert.equal(unseal(key, sealed), 'JBSWY3DPEHPK3PXP')
  assert.throws(() => unseal(key, sealed.slice(0, -2) + (sealed.endsWith('A') ? 'BB' : 'AA')))
})
