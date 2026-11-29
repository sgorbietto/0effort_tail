export class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

const REPLY = Symbol('reply')
/** A handler returns a body (200), `reply(status, body)`, `undefined` (204), or `HANDLED` after writing itself. */
export const reply = (status, body) => ({ [REPLY]: true, status, body })
export const HANDLED = Symbol('handled')
const AUTH_FAILURES = new Set([401, 423, 429]) // wrong credentials or code, a locked account, a rate limit

export function send(res, status, body) {
  if (body === undefined) {
    res.writeHead(status).end()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
}

export async function readJson(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, 'too_large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  let value
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'bad_json')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'bad_json')
  return value
}

function match(route, parts) {
  const want = route.prefix ? route.parts.slice(0, -1) : route.parts
  if (route.prefix ? parts.length < want.length : parts.length !== want.length) return null
  const params = {}
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(':')) {
      if (!parts[i]) return null
      params[want[i].slice(1)] = decodeURIComponent(parts[i])
    } else if (want[i] !== parts[i]) return null
  }
  if (route.prefix) params.rest = parts.slice(want.length)
  return params
}

/** Routes like `/api/workspaces/:id/lock`; a trailing `/*` matches any deeper path (in `params.rest`, raw segments). */
export function router() {
  const routes = []
  return {
    add(method, pattern, handler) {
      routes.push({ method, parts: pattern.split('/'), prefix: pattern.endsWith('/*'), handler })
    },
    async handle(req, res, ctx) {
      let url
      try {
        url = new URL(req.url, 'http://local')
      } catch {
        return send(res, 400, { code: 'bad_path' })
      }
      // The raw path, not url.pathname: URL parsing resolves dot segments, which must be seen to be refused.
      const parts = req.url.split('?')[0].split('/')
      try {
        for (const route of routes) {
          if (route.method !== req.method && route.method !== '*') continue
          const params = match(route, parts)
          if (!params) continue
          const out = await route.handler({ ...ctx, req, res, url, params })
          if (out === HANDLED) return
          if (out === undefined) send(res, 204)
          else if (out[REPLY]) send(res, out.status, out.body)
          else send(res, 200, out)
          return
        }
        throw new HttpError(404, 'not_found')
      } catch (error) {
        if (res.headersSent) return res.destroy()
        if (error instanceof HttpError) {
          // A failed sign-in (or a limit hit) on the ways in leaves a line with the visitor's address: fail2ban reads
          // it from the journal and blocks the address at Cloudflare.
          if (AUTH_FAILURES.has(error.status) && /^\/api\/(login|register|join|reset)\b/.test(url.pathname)) {
            const ip = (ctx?.ipHeader && req.headers[ctx.ipHeader]) || req.socket.remoteAddress
            console.warn(`auth-failure ip=${ip} ${req.method} ${url.pathname} ${error.status}`)
          }
          return send(res, error.status, { code: error.code, ...error.extra })
        }
        console.error(`${req.method} ${url.pathname}: ${error?.stack ?? error}`)
        send(res, 500, { code: 'internal' })
      }
    },
  }
}
