// The browser app (server/public), the browser half of the crypto (shared/), uploaded brand images, and the
// security headers every response carries.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { HANDLED, HttpError } from './http.js'
import { requireAdmin } from './invites.js'
import { DEFAULT_SETTINGS, getSettings, putSettings } from './settings.js'

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url))
const SHARED = fileURLToPath(new URL('../../shared/', import.meta.url))
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}
const UPLOADS = { 'image/png': 'png', 'image/svg+xml': 'svg', 'image/webp': 'webp' }
const MAX_LOGO = 512 * 1024
const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

export function securityHeaders(res, https) {
  res.setHeader('content-security-policy', CSP)
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'same-origin')
  if (https) res.setHeader('strict-transport-security', 'max-age=31536000')
}

/** The file under `root` for raw URL segments, or null; any "..", encoded slash or backslash is refused. */
function inside(root, segments) {
  let decoded
  try {
    decoded = segments.map(s => decodeURIComponent(s))
  } catch {
    throw new HttpError(400, 'bad_path')
  }
  if (decoded.some(s => s === '..' || s === '.' || /[/\\\0]/.test(s))) throw new HttpError(400, 'bad_path')
  const file = resolve(root, ...decoded)
  if (!file.startsWith(resolve(root) + sep)) throw new HttpError(400, 'bad_path')
  return existsSync(file) && statSync(file).isFile() ? file : null
}

function serve(res, file, extra = {}) {
  const ext = extname(file)
  const cache = ['.woff2', '.png', '.svg', '.webp'].includes(ext) ? 'public, max-age=604800' : 'no-cache'
  res.writeHead(200, { 'content-type': TYPES[ext] ?? 'application/octet-stream', 'cache-control': cache, ...extra })
  res.end(readFileSync(file))
  return HANDLED
}

async function readRaw(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, 'too_large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function registerStatic(r, { db, browserRoute, dataDir }) {
  const brandDir = join(dataDir, 'brand')
  const slotOf = url => {
    const slot = url.searchParams.get('slot')
    if (!['site', 'crafted'].includes(slot)) throw new HttpError(422, 'bad_slot')
    return slot
  }
  const setLogo = (slot, path) => putSettings(db, slot === 'site' ? { logo: path } : { crafted: { logo: path } })

  browserRoute('PUT', '/api/settings/logo', async ({ req, url, userId }) => {
    requireAdmin(db, userId)
    const slot = slotOf(url)
    const ext = UPLOADS[String(req.headers['content-type'] ?? '').split(';')[0].trim()]
    if (!ext) throw new HttpError(415, 'bad_type')
    const body = await readRaw(req, MAX_LOGO)
    mkdirSync(brandDir, { recursive: true })
    for (const other of Object.values(UPLOADS)) rmSync(join(brandDir, `${slot}.${other}`), { force: true })
    writeFileSync(join(brandDir, `${slot}.${ext}`), body)
    const path = `/brand/${slot}.${ext}?v=${Date.now()}`
    setLogo(slot, path)
    return { logo: path }
  })

  browserRoute('DELETE', '/api/settings/logo', ({ url, userId }) => {
    requireAdmin(db, userId)
    const slot = slotOf(url)
    for (const ext of Object.values(UPLOADS)) rmSync(join(brandDir, `${slot}.${ext}`), { force: true })
    setLogo(slot, slot === 'site' ? DEFAULT_SETTINGS.logo : DEFAULT_SETTINGS.crafted.logo)
  })

  r.add('GET', '/brand/:file', ({ res, params }) => {
    if (!/^(site|crafted)\.(png|svg|webp)$/.test(params.file)) throw new HttpError(404, 'not_found')
    const file = inside(brandDir, [params.file])
    if (!file) throw new HttpError(404, 'not_found')
    // An uploaded SVG may carry script: sandboxed, and only ever used as an image.
    return serve(res, file, params.file.endsWith('.svg') ? { 'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'" } : {})
  })

  r.add('GET', '/shared/*', ({ res, params }) => {
    const file = inside(SHARED, params.rest)
    if (!file || !file.endsWith('.js')) throw new HttpError(404, 'not_found')
    return serve(res, file)
  })

  // Last: anything else is a file of the app, or a page of its client-side router.
  r.add('GET', '/*', ({ res, params }) => {
    const first = params.rest[0]
    if (['api', 'auth', 'restic', 'restic-maint', 'brand', 'shared'].includes(first)) throw new HttpError(404, 'not_found')
    const segments = params.rest.filter(Boolean)
    const file = segments.length ? inside(PUBLIC, segments) : null
    if (file) return serve(res, file)
    if (params.rest.some(s => s.includes('.'))) throw new HttpError(404, 'not_found')
    return serve(res, join(PUBLIC, 'index.html'))
  })

  return { https: () => getSettings(db).publicUrl.startsWith('https:') }
}
