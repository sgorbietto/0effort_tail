// Instance settings chosen at setup and changed later by the Global admin: one JSON value per top-level key.

import { DEFAULT_EXCLUDED } from '../../shared/protocol.js'

export const DEFAULT_SETTINGS = Object.freeze({
  siteName: 'tail',
  logo: '/img/tail.svg',
  crafted: { text: 'crafted with', name: '0effort', logo: '/img/0effort.png', link: '' },
  language: 'en',
  entry: 'invite',
  methods: { password: true, passkey: true, github: null, google: null, oidc: null },
  sync: { mode: 'claude-untracked', excludes: DEFAULT_EXCLUDED },
  publicUrl: '',
  // How the dashboard acts on a PC: 'copy' (a /tail command to paste) or 'remote' (sent to a PC with Claude open).
  actions: 'copy',
  // Remote sessions: Claude in a container on a runner, driven from the dashboard. Off until the admin turns it on.
  remote: { enabled: false },
})

const isObject = v => v && typeof v === 'object' && !Array.isArray(v)

export function getSettings(db) {
  const out = structuredClone(DEFAULT_SETTINGS)
  for (const { key, value } of db.prepare('SELECT key, value FROM settings').all())
    if (key in out) out[key] = JSON.parse(value)
  return out
}

/** Merges `partial` one level deep (an object setting keeps the fields not given) and stores the result. */
export function putSettings(db, partial) {
  const current = getSettings(db)
  const write = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
  for (const [key, value] of Object.entries(partial)) {
    if (!(key in DEFAULT_SETTINGS)) continue
    const merged = isObject(value) && isObject(current[key]) ? { ...current[key], ...value } : value
    write.run(key, JSON.stringify(merged))
  }
  return getSettings(db)
}
