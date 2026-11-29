// What the signed-in person sees on their home page, and what they do to their own devices.

import { PLUGIN_VERSION } from '../../shared/protocol.js'
import { HttpError, readJson } from './http.js'
import { isAdmin } from './roles.js'
import { getSettings } from './settings.js'

const usageOf = text => {
  try {
    const u = text ? JSON.parse(text) : null
    if (!u) return null
    const tokens = Object.values(u.models ?? {}).reduce((sum, m) => sum + (m.input ?? 0) + (m.output ?? 0) + (m.cache_write ?? 0) + (m.cache_read ?? 0), 0)
    return { turns: u.turns ?? 0, tokens, activeMs: u.active_ms ?? 0 }
  } catch {
    return null
  }
}

export function registerOverview(r, { db, now, browserRoute, listeners }) {
  // One workspace for its page: its history (newest first), the PCs that used it, and how actions reach a PC.
  // The owner sees it; so does the Global admin, who sees every detail of every user.
  browserRoute('GET', '/api/me/workspaces/:id', ({ params, userId }) => {
    const ws = db.prepare("SELECT w.*, u.name AS owner FROM workspaces w JOIN users u ON u.id = w.user_id WHERE (w.id = ? OR w.code = upper(?)) AND w.status = 'active'").get(params.id, params.id)
    if (!ws || (ws.user_id !== userId && !isAdmin(db, userId))) throw new HttpError(404, 'not_found')
    const versions = db
      .prepare(`SELECT v.seq, v.created_at AS createdAt, d.name AS deviceName, v.conflict, v.files_changed AS filesChanged, v.size, v.label, v.usage
        FROM versions v JOIN devices d ON d.id = v.device_id WHERE v.workspace_id = ? ORDER BY v.seq DESC LIMIT 1000`)
      .all(ws.id)
      .map(v => ({ ...v, conflict: v.conflict === 1, usage: usageOf(v.usage) }))
    const devices = db
      // A remote session is a new device each time: the sessions of one runner count as one row, like a PC.
      .prepare(`SELECT MIN(d.id) AS id, d.name, COUNT(*) AS versions, MAX(v.created_at) AS lastAt FROM versions v JOIN devices d ON d.id = v.device_id
        WHERE v.workspace_id = ? GROUP BY CASE WHEN d.kind = 'remote' THEN 'remote ' || d.name ELSE d.id END ORDER BY lastAt DESC`)
      .all(ws.id)
      .map(d => ({ ...d }))
    const lock = db
      .prepare(`SELECT d.name AS deviceName, l.expires_at AS expiresAt FROM locks l JOIN devices d ON d.id = l.device_id
        WHERE l.workspace_id = ? AND l.expires_at > ?`)
      .get(ws.id, now())
    return {
      id: ws.id,
      code: ws.code,
      name: ws.name,
      mode: ws.mode,
      owner: ws.owner,
      mine: ws.user_id === userId,
      createdAt: ws.created_at,
      lock: lock ? { ...lock } : null,
      versions,
      devices,
      actions: getSettings(db).actions,
      reachable: listeners ? listeners.reachable(ws.id) : [],
    }
  })

  browserRoute('GET', '/api/me/overview', ({ userId }) => {
    const workspaces = db
      .prepare("SELECT id, code, name, mode FROM workspaces WHERE user_id = ? AND status = 'active' ORDER BY name")
      .all(userId)
      .map(ws => {
        const latest = db
          .prepare(`SELECT v.seq, v.created_at AS createdAt, d.name AS deviceName FROM versions v JOIN devices d ON d.id = v.device_id
            WHERE v.workspace_id = ? AND v.conflict = 0 ORDER BY v.seq DESC LIMIT 1`)
          .get(ws.id)
        const lock = db
          .prepare(`SELECT d.name AS deviceName, l.expires_at AS expiresAt FROM locks l JOIN devices d ON d.id = l.device_id
            WHERE l.workspace_id = ? AND l.expires_at > ?`)
          .get(ws.id, now())
        return { ...ws, latest: latest ? { ...latest } : null, lock: lock ? { ...lock } : null }
      })
    const devices = db
      .prepare(`SELECT id, name, created_at AS createdAt, last_seen AS lastSeen, client_version AS clientVersion FROM devices WHERE user_id = ? AND revoked_at IS NULL AND kind = 'pc' ORDER BY name`)
      .all(userId)
      .map(d => ({ ...d }))
    return { workspaces, devices, pluginVersion: PLUGIN_VERSION }
  })

  const own = (userId, id) => {
    const row = db.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL').get(id, userId)
    if (!row) throw new HttpError(404, 'not_found')
    return row
  }

  browserRoute('PUT', '/api/devices/:id', async ({ req, params, userId }) => {
    own(userId, params.id)
    const { name } = await readJson(req)
    if (typeof name !== 'string' || !name.trim() || name.length > 64) throw new HttpError(422, 'bad_input')
    db.prepare('UPDATE devices SET name = ? WHERE id = ?').run(name.trim(), params.id)
  })

  browserRoute('DELETE', '/api/devices/:id', ({ params, userId }) => {
    own(userId, params.id)
    db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').run(now(), params.id)
  })
}
