// Dashboard actions in "remote" mode. The browser seals a command for one PC; the server keeps the blob (it cannot
// read or forge it) and hands it to that PC's listener, which is the Claude session open on that workspace. The
// listener long-polls; the server knows which PCs are listening, so the dashboard offers only those.

import { newId } from './auth.js'
import { getSettings } from './settings.js'
import { HANDLED, HttpError, readJson, reply } from './http.js'

const LISTEN_MS = 50_000 // under Cloudflare's 100 s
const REACHABLE_MS = 70_000 // a listener polled this recently is there
const COMMAND_TTL_MS = 2 * 60_000

export function createListeners(now, onChange = () => {}) {
  const seen = new Map() // `${workspaceId} ${deviceId}` → {deviceId, name, at}
  const waiting = new Map() // same key → wake()
  return {
    heard(workspaceId, device) {
      const key = `${workspaceId} ${device.id}`
      const before = seen.get(key)
      seen.set(key, { deviceId: device.id, userId: device.user_id, name: device.name, at: now() })
      if (!before || now() - before.at >= REACHABLE_MS) onChange(device.user_id) // a PC began listening
    },
    reachable(workspaceId) {
      for (const [key, v] of seen) if (now() - v.at >= REACHABLE_MS) seen.delete(key)
      return [...seen.entries()]
        .filter(([key]) => key.startsWith(`${workspaceId} `))
        .map(([, v]) => ({ deviceId: v.deviceId, name: v.name }))
    },
    wait(key, wake) {
      waiting.set(key, wake)
      return () => waiting.get(key) === wake && waiting.delete(key)
    },
    wake(key) {
      waiting.get(key)?.()
    },
  }
}

export function registerCommands(r, { db, now, device, browserRoute, listeners }) {
  const pending = (deviceId, workspaceId) =>
    db
      .prepare(`SELECT id, blob FROM commands WHERE device_id = ? AND workspace_id = ? AND delivered_at IS NULL AND expires_at > ?
        ORDER BY created_at`)
      .all(deviceId, workspaceId, now())

  // The owner sends a sealed command to one of their PCs that is listening on this workspace.
  browserRoute('POST', '/api/workspaces/:id/commands', async ({ req, params, userId }) => {
    const ws = db.prepare("SELECT id FROM workspaces WHERE (id = ? OR code = upper(?)) AND user_id = ? AND status = 'active'").get(params.id, params.id, userId)
    if (!ws) throw new HttpError(404, 'not_found')
    const body = await readJson(req)
    const box = body.box
    if (!box || typeof box.iv !== 'string' || typeof box.ct !== 'string' || box.ct.length > 8192) throw new HttpError(422, 'bad_input')
    if (getSettings(db).actions !== 'remote') throw new HttpError(409, 'remote_off')
    if (!listeners.reachable(ws.id).some(l => l.deviceId === body.device_id)) throw new HttpError(409, 'pc_not_listening')
    const id = newId()
    db.prepare('INSERT INTO commands (id, user_id, workspace_id, device_id, blob, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, userId, ws.id, body.device_id, JSON.stringify({ iv: box.iv, ct: box.ct }), now(), now() + COMMAND_TTL_MS)
    listeners.wake(`${ws.id} ${body.device_id}`)
    return reply(201, { id })
  })

  browserRoute('GET', '/api/commands/:id', ({ params, userId }) => {
    const row = db.prepare('SELECT id, delivered_at, done_at, ok, result, expires_at FROM commands WHERE id = ? AND user_id = ?').get(params.id, userId)
    if (!row) throw new HttpError(404, 'not_found')
    // Delivered but never answered within 15 minutes (the PC went away mid-command): lost.
    const state = row.done_at ? (row.ok ? 'done' : 'failed') : row.delivered_at ? (now() - row.delivered_at < 15 * 60_000 ? 'running' : 'lost') : row.expires_at > now() ? 'waiting' : 'expired'
    return { id: row.id, state, result: row.result }
  })

  // The listener of a Claude session: waits up to 50 s for this PC's commands on that workspace.
  r.add('GET', '/api/devices/me/commands', async ({ req, res, url }) => {
    const dev = device(req)
    const workspaceId = url.searchParams.get('workspace') ?? ''
    const ws = db.prepare("SELECT id FROM workspaces WHERE id = ? AND user_id = ? AND status = 'active'").get(workspaceId, dev.user_id)
    if (!ws) throw new HttpError(404, 'not_found')
    listeners.heard(ws.id, dev)
    const deliver = () => {
      const list = pending(dev.id, ws.id)
      for (const c of list) db.prepare('UPDATE commands SET delivered_at = ? WHERE id = ?').run(now(), c.id)
      return list.map(c => ({ id: c.id, box: JSON.parse(c.blob) }))
    }
    const ready = deliver()
    if (ready.length) return ready
    const key = `${ws.id} ${dev.id}`
    const wait = Number(url.searchParams.get('wait') ?? LISTEN_MS)
    const list = await new Promise(resolve => {
      let stop = () => {}
      const timer = setTimeout(() => {
        stop()
        resolve([])
      }, Math.min(Math.max(wait, 0), LISTEN_MS))
      stop = listeners.wait(key, () => {
        clearTimeout(timer)
        stop()
        resolve(deliver())
      })
      req.on('close', () => {
        clearTimeout(timer)
        stop()
        resolve(HANDLED)
      })
    })
    listeners.heard(ws.id, dev)
    if (list === HANDLED || res.writableEnded || res.destroyed) return HANDLED
    return list
  })

  r.add('POST', '/api/commands/:id/result', async ({ req, params }) => {
    const dev = device(req)
    const body = await readJson(req)
    const row = db.prepare('SELECT id FROM commands WHERE id = ? AND device_id = ? AND done_at IS NULL').get(params.id, dev.id)
    if (!row) throw new HttpError(404, 'not_found')
    db.prepare('UPDATE commands SET done_at = ?, ok = ?, result = ? WHERE id = ?')
      .run(now(), body.ok === true ? 1 : 0, typeof body.message === 'string' ? body.message.slice(0, 1000) : null, row.id)
  })
}
