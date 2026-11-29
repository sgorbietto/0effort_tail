// First run: until a Global admin exists, the server prints a one-time code to its log and only the person who can
// read that log can finish the setup. Also the instance settings, public and full.

import { MODES, randomSymbols } from '../../shared/protocol.js'
import { createSession, createUser, hashToken, rateLimit, setSessionCookies } from './auth.js'
import { HttpError, readJson, reply } from './http.js'
import { hashPassword, passwordProblem } from './passwords.js'
import { isAdmin } from './roles.js'
import { seal } from './secret.js'
import { getSettings, putSettings } from './settings.js'

const MASK = '••••'
const PROVIDERS = ['github', 'google', 'oidc']
export const USERNAME = /^[a-z0-9][a-z0-9._-]{2,31}$/

const adminExists = db => Boolean(db.prepare("SELECT 1 FROM users WHERE role_id = 'admin' AND status = 'active'").get())

/** A fresh first-run code while setup is needed (for the log), else null. */
export function ensureSetupCode(db, now = Date.now()) {
  if (adminExists(db)) return null
  const code = randomSymbols(12)
  db.exec('DELETE FROM setup')
  db.prepare('INSERT INTO setup (code_hash, created_at) VALUES (?, ?)').run(hashToken(code), now)
  return code
}

export const clientIp = (req, header) => (header && req.headers[header]) || req.socket.remoteAddress
export const isSecure = db => getSettings(db).publicUrl.startsWith('https:')

const bad = () => {
  throw new HttpError(422, 'bad_input')
}
const str = (v, max) => (typeof v === 'string' && v.length <= max ? v : bad())

/** Only known settings, in their expected shape; provider secrets sealed, a masked secret keeps the stored one. */
function cleanSettings(input, current, key) {
  const out = {}
  if (input == null || typeof input !== 'object') return out
  if ('siteName' in input) out.siteName = str(input.siteName, 64)
  if ('logo' in input) out.logo = str(input.logo, 256)
  if ('language' in input) out.language = ['en', 'it'].includes(input.language) ? input.language : bad()
  if ('entry' in input) out.entry = ['invite', 'invite+register'].includes(input.entry) ? input.entry : bad()
  if ('crafted' in input) {
    const c = input.crafted ?? bad()
    out.crafted = {}
    for (const f of ['text', 'name', 'logo', 'link']) if (f in c) out.crafted[f] = str(c[f], 256)
    if (out.crafted.link && !/^https:\/\//.test(out.crafted.link)) bad()
  }
  if ('publicUrl' in input) {
    const url = str(input.publicUrl, 256)
    if (url && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(url)) bad()
    out.publicUrl = url.replace(/\/+$/, '')
  }
  if ('actions' in input) out.actions = ['copy', 'remote'].includes(input.actions) ? input.actions : bad()
  if ('remote' in input) out.remote = { enabled: typeof input.remote?.enabled === 'boolean' ? input.remote.enabled : bad() }
  if ('sync' in input) {
    const s = input.sync ?? bad()
    out.sync = {}
    if ('mode' in s) out.sync.mode = MODES.includes(s.mode) ? s.mode : bad()
    if ('excludes' in s) out.sync.excludes = Array.isArray(s.excludes) ? s.excludes.map(e => str(e, 128)) : bad()
  }
  if ('methods' in input) {
    const m = input.methods ?? bad()
    out.methods = {}
    for (const f of ['password', 'passkey']) if (f in m) out.methods[f] = m[f] === true
    for (const p of PROVIDERS) {
      if (!(p in m)) continue
      if (m[p] === null) {
        out.methods[p] = null
        continue
      }
      const given = m[p] ?? bad()
      const secret = str(given.clientSecret ?? '', 512)
      out.methods[p] = {
        clientId: str(given.clientId, 256),
        clientSecret: secret === MASK ? (current.methods[p]?.clientSecret ?? bad()) : seal(key, secret),
        ...(p === 'oidc' ? { issuer: str(given.issuer, 256) } : {}),
      }
    }
  }
  return out
}

function masked(settings) {
  const methods = { ...settings.methods }
  for (const p of PROVIDERS) if (methods[p]) methods[p] = { ...methods[p], clientSecret: MASK }
  return { ...settings, methods }
}

export function registerSetup(r, deps) {
  const { db, now, browserRoute, ipHeader, buckets, serverKey } = deps

  r.add('GET', '/api/setup', () => ({ needed: !adminExists(db) }))

  r.add('POST', '/api/setup', async ({ req, res }) => {
    rateLimit(`setup:${clientIp(req, ipHeader)}`, 10, 60_000, now(), buckets)
    if (adminExists(db)) throw new HttpError(409, 'already_set_up')
    const body = await readJson(req)
    const stored = db.prepare('SELECT code_hash FROM setup').get()
    if (!stored || typeof body.code !== 'string' || hashToken(body.code.toUpperCase()) !== stored.code_hash)
      throw new HttpError(403, 'bad_code')
    const admin = body.admin ?? {}
    if (typeof admin.username !== 'string' || !USERNAME.test(admin.username)) throw new HttpError(422, 'bad_username')
    const problem = passwordProblem(admin.password)
    if (problem) throw new HttpError(422, problem)
    const settings = cleanSettings(body.settings, getSettings(db), serverKey)
    const userId = createUser(db, admin.username, { roleId: 'admin', passwordHash: await hashPassword(admin.password) })
    if (['en', 'it'].includes(admin.language)) db.prepare('UPDATE users SET language = ? WHERE id = ?').run(admin.language, userId)
    putSettings(db, settings)
    db.exec('DELETE FROM setup')
    setSessionCookies(res, createSession(db, userId, now()), isSecure(db))
    return reply(201, { ok: true })
  })

  r.add('GET', '/api/public', () => {
    const s = getSettings(db)
    return {
      siteName: s.siteName,
      logo: s.logo,
      crafted: s.crafted,
      languages: ['en', 'it'],
      language: s.language,
      entry: s.entry,
      methods: Object.fromEntries(Object.entries(s.methods).map(([k, v]) => [k, Boolean(v)])),
      publicUrl: s.publicUrl,
    }
  })

  const adminOnly = userId => {
    if (!isAdmin(db, userId)) throw new HttpError(403, 'forbidden')
  }
  browserRoute('GET', '/api/settings', ({ userId }) => {
    adminOnly(userId)
    return masked(getSettings(db))
  })
  browserRoute('PUT', '/api/settings', async ({ req, userId }) => {
    adminOnly(userId)
    const current = getSettings(db)
    return masked(putSettings(db, cleanSettings(await readJson(req), current, serverKey)))
  })
}
