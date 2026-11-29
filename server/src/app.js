import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { browserUser, deviceFromRequest, sessionUser } from './auth.js'
import { createListeners, registerCommands } from './commands.js'
import { announce, createEvents, registerEvents } from './events.js'
import { purgesOf, registerTrash } from './trash.js'
import { HANDLED, router } from './http.js'
import { registerPairing } from './pairing.js'
import { registerResticProxy } from './restic-proxy.js'
import { seedRoles } from './roles.js'
import { serverKey } from './secret.js'
import { getSettings } from './settings.js'
import { registerSetup } from './setup.js'
import { registerLogin } from './login.js'
import { registerProfile } from './profile.js'
import { registerInvites } from './invites.js'
import { registerAdmin } from './admin.js'
import { registerPasskeys } from './passkeys.js'
import { registerOidc } from './oidc.js'
import { registerOverview } from './overview.js'
import { registerStatic, securityHeaders } from './static.js'
import { registerWorkspaces } from './workspaces.js'
import { registerActivity } from './activity.js'
import { registerStats } from './stats.js'
import { registerRemote } from './remote.js'
import { registerSsh } from './ssh.js'

/** A write sent by a page of another site: its Origin is neither the public address nor this host. */
export function crossSite(req, publicUrl) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return false
  const origin = req.headers.origin
  if (!origin) return false
  if (origin === 'null') return true
  try {
    if (publicUrl) return new URL(origin).origin !== new URL(publicUrl).origin
    return new URL(origin).host !== req.headers.host
  } catch {
    return true
  }
}

/** The Tail Server request handler. */
export function createApp({ db, resticUrl, resticFullUrl, resticData, dataDir, ipHeader, providers, now = Date.now }) {
  const deps = { db, resticUrl, resticFullUrl, resticData, dataDir, ipHeader, providers, now, buckets: new Map(), serverKey: serverKey(dataDir) }
  deps.device = req => deviceFromRequest(db, req, now())
  deps.events = createEvents()
  deps.listeners = createListeners(now, userId => deps.events.publish({ userId, topic: 'workspaces' }))
  deps.session = req => sessionUser(db, req, now())
  deps.browser = req => browserUser(db, req, now())
  const r = router()
  seedRoles(db)
  // Every route a signed-in browser calls goes through here: session check, CSRF on writes, and the list the
  // CSRF test walks.
  deps.browserRoutes = []
  deps.browserRoute = (method, path, handler) => {
    deps.browserRoutes.push(`${method} ${path}`)
    r.add(method, path, ctx => handler({ ...ctx, userId: deps.browser(ctx.req) }))
  }

  r.add('GET', '/healthz', ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok')
    return HANDLED
  })
  r.add('GET', '/api/me', ({ req }) => {
    const device = deps.device(req)
    return {
      user_id: device.user_id,
      device: { id: device.id, name: device.name },
      repo_ready: existsSync(join(resticData, device.user_id, 'config')),
      purges: purgesOf(db, device.user_id, now()),
      actions: getSettings(db).actions,
    }
  })
  registerSetup(r, deps)
  registerActivity(r, deps)
  registerStats(r, deps)
  registerLogin(r, deps)
  registerProfile(r, deps)
  registerInvites(r, deps)
  registerAdmin(r, deps)
  registerPasskeys(r, deps)
  registerOidc(r, deps)
  registerOverview(r, deps)
  registerEvents(r, deps)
  registerPairing(r, deps)
  registerWorkspaces(r, deps)
  registerTrash(r, deps)
  registerCommands(r, deps)
  registerRemote(r, deps)
  registerSsh(r, deps)
  registerResticProxy(r, deps)
  const site = registerStatic(r, deps) // last: its catch-all serves the app

  const handler = (req, res) => {
    securityHeaders(res, site.https())
    if (crossSite(req, getSettings(db).publicUrl)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end('{"code":"cross_site"}')
      return
    }
    announce(db, deps.events, req, res)
    return r.handle(req, res, deps)
  }
  handler.browserRoutes = deps.browserRoutes
  return handler
}
