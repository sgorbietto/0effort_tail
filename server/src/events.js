// Live dashboard: open pages hold a Server-Sent Events stream; after any successful change the server tells them the
// topic ("workspaces", "devices", "invites", …) and each page reloads what it shows. The message carries no data,
// only the topic: the page fetches what its session may see. A person gets their own topics; admins get all.

import { cookie, hashToken } from './auth.js'
import { HANDLED } from './http.js'
import { isAdmin } from './roles.js'

const HEARTBEAT_MS = 25_000 // Cloudflare closes a stream that is silent for 100 s
const MAX_STREAMS = 10 // per person: the oldest goes when an 11th opens
const QUIET = new Set(['login', 'logout', 'session', 'setup', 'public', 'events', 'password-reset', 'remote-relay', 'runner'])

export function createEvents() {
  const subscribers = new Set()
  return {
    subscribe(sub) {
      const theirs = [...subscribers].filter(s => s.userId === sub.userId)
      if (theirs.length >= MAX_STREAMS) theirs[0].end()
      subscribers.add(sub)
      return () => subscribers.delete(sub)
    },
    publish({ userId, topic }) {
      for (const sub of subscribers) if ((userId && sub.userId === userId) || sub.admin) sub.send(topic)
    },
    get size() {
      return subscribers.size
    },
  }
}

/** Whose change a request was: the signed-in person, or the owner of the device that made it. */
function actorOf(db, req) {
  const session = cookie(req, 'tail_session')
  if (session) return db.prepare('SELECT user_id FROM sessions WHERE token_hash = ?').get(hashToken(session))?.user_id
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
  if (bearer) return db.prepare('SELECT user_id FROM devices WHERE token_hash = ?').get(hashToken(bearer))?.user_id
  return null
}

/** Called for every request: once a write under /api/ has succeeded, its topic goes to the pages that care. */
export function announce(db, events, req, res) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return
  const topic = /^\/api\/([^/?]+)/.exec(req.url ?? '')?.[1]
  if (!topic || QUIET.has(topic)) return
  const userId = actorOf(db, req) // read before the handler runs: a sign-out or a reset would remove the session
  res.on('finish', () => {
    // No one signed in (an invite accepted, a registration): only admins hear of it.
    if (res.statusCode < 400) events.publish({ userId: userId ?? null, topic })
  })
}

export function registerEvents(r, { db, events, browserRoute, now }) {
  browserRoute('GET', '/api/events', ({ req, res, userId }) => {
    const tokenHash = hashToken(cookie(req, 'tail_session'))
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    })
    res.write('retry: 3000\n\n')
    const sub = { userId, admin: isAdmin(db, userId), send: topic => res.write(`data: ${JSON.stringify({ topic })}\n\n`), end: () => res.end() }
    const stop = events.subscribe(sub)
    // Each beat also checks the session: signed out, expired or disabled ends the stream; a role change applies.
    const beat = setInterval(() => {
      const alive = db
        .prepare(`SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'`)
        .get(tokenHash, now())
      if (!alive) return res.end()
      sub.admin = isAdmin(db, userId)
      res.write(': ping\n\n')
    }, HEARTBEAT_MS)
    res.on('close', () => {
      clearInterval(beat)
      stop()
    })
    return HANDLED
  })
}
