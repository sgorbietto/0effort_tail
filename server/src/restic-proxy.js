// restic talks to the Tail Server, which forwards to rest-server under the user's own path: devices never
// reach rest-server directly, and never another user's repository. Pruning goes to the rest-server that is not
// append-only, and only with a live maintenance grant.

import { request } from 'node:http'

import { repoSize } from './admin.js'
import { hashToken } from './auth.js'
import { HANDLED, HttpError } from './http.js'
import { limitOf } from './roles.js'

const REQUEST_HEADERS = ['content-type', 'content-length', 'range', 'accept']
const RESPONSE_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges']

function safeRest(segments) {
  for (let i = 0; i < segments.length; i++) {
    const raw = segments[i]
    if (raw === '' && i === segments.length - 1) continue
    let decoded
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      throw new HttpError(400, 'bad_path')
    }
    if (!decoded || decoded === '.' || decoded === '..' || /[/\\]/.test(decoded)) throw new HttpError(400, 'bad_path')
  }
  return '/' + segments.join('/')
}

const UPSTREAM_IDLE_MS = 5 * 60_000

/** Relays one restic request; a side that goes away (an aborted upload or download) closes the other one too. */
function forward(req, res, base, path, search, maxBody = Infinity) {
  return new Promise((resolve, reject) => {
    const headers = Object.fromEntries(REQUEST_HEADERS.filter(h => req.headers[h]).map(h => [h, req.headers[h]]))
    let up
    const upstream = request(base + path + search, { method: req.method, headers }, response => {
      up = response
      const out = Object.fromEntries(RESPONSE_HEADERS.filter(h => up.headers[h]).map(h => [h, up.headers[h]]))
      res.writeHead(up.statusCode, out)
      up.pipe(res).on('finish', resolve).on('error', reject)
    })
    upstream.setTimeout(UPSTREAM_IDLE_MS, () => upstream.destroy(new Error('rest-server timeout')))
    upstream.on('error', error => {
      if (!res.headersSent) reject(error)
      else res.destroy()
    })
    res.on('close', () => {
      if (res.writableFinished) return
      upstream.destroy()
      up?.destroy()
      resolve()
    })
    let seen = 0
    req.on('data', chunk => {
      seen += chunk.length
      if (seen > maxBody) {
        upstream.destroy()
        req.destroy()
        reject(new HttpError(413, 'too_large'))
      }
    })
    req.on('aborted', () => upstream.destroy())
    req.pipe(upstream)
  })
}

// What restic's REST protocol uses: the repository root, config, and one level of typed files. Anything deeper
// (a repository nested inside the user's one) is refused, so every write counts against the user's quota.
const TYPES = new Set(['config', 'keys', 'locks', 'data', 'index', 'snapshots'])
const SMALL = new Set(['config', 'keys', 'locks'])
const SMALL_MAX = 64 * 1024

function restShape(rest) {
  const [kind = '', name] = rest.map(seg => decodeURIComponent(seg))
  const ok = rest.length === 1 ? kind === '' || TYPES.has(kind) : rest.length === 2 && TYPES.has(kind) && kind !== 'config'
  if (!ok) throw new HttpError(400, 'bad_path')
  return { kind, name: name ?? '' }
}

export function registerResticProxy(r, { db, now, device, resticUrl, resticFullUrl, resticData }) {
  r.add('*', '/restic/*', async ({ req, res, url, params }) => {
    const { user_id } = device(req)
    const path = safeRest(params.rest)
    // Decoded, like rest-server reads it: "%64ata" is "data".
    const { kind } = restShape(params.rest)
    // Every write that makes the repository grow is refused when full; small files (locks, keys, config) stay
    // possible so a restore always works, but they are capped in size.
    const limit = limitOf(db, user_id, 'max_storage_bytes')
    const writes = req.method === 'POST' || req.method === 'PUT'
    if (writes && limit !== null && !SMALL.has(kind) && repoSize(resticData, user_id, now()) >= limit)
      throw new HttpError(507, 'storage_full')
    await forward(req, res, resticUrl, `/${user_id}${path}`, url.search, writes && SMALL.has(kind) ? SMALL_MAX : Infinity)
    return HANDLED
  })

  r.add('*', '/restic-maint/:grant/*', async ({ req, res, url, params }) => {
    const { user_id } = device(req)
    const live = db
      .prepare(`SELECT m.policy FROM maintenance m JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.grant_hash = ? AND m.done_at IS NULL AND m.expires_at > ? AND w.user_id = ?`)
      .get(hashToken(params.grant), now(), user_id)
    if (!live) throw new HttpError(403, 'no_grant')
    const path = safeRest(params.rest)
    const { kind, name } = restShape(params.rest)
    // A grant naming snapshots (expired safety copies) may read, lock, and delete exactly those snapshots: it never
    // opens the rest of the repository. Prunes and purges the owner asked for keep the whole repository.
    const named = JSON.parse(live.policy).snapshots
    if (Array.isArray(named)) {
      const read = req.method === 'GET' || req.method === 'HEAD'
      const lock = kind === 'locks' && ['POST', 'DELETE'].includes(req.method)
      const forget = kind === 'snapshots' && req.method === 'DELETE' && named.includes(name)
      if (!read && !lock && !forget) throw new HttpError(403, 'outside_grant')
    }
    await forward(req, res, resticFullUrl, `/${user_id}${path}`, url.search)
    return HANDLED
  })
}
