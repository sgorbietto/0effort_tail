// The Global admin's view of people and roles: list, change role or status, reset 2FA, delete (purged after 7 days
// together with the whole encrypted archive), and the roles editor. The last active admin is always protected.

import { readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { newId } from './auth.js'
import { HttpError, readJson, reply } from './http.js'
import { requireAdmin } from './invites.js'
import { LIMITS, PERMISSIONS } from './roles.js'

const PURGE_AFTER_MS = 7 * 24 * 3600_000
const sizes = new Map()

function dirSize(dir) {
  let total = 0
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const e of entries) total += e.isDirectory() ? dirSize(join(dir, e.name)) : statSync(join(dir, e.name)).size
  return total
}

/** Bytes used by a user's restic repository, recomputed at most once a minute. */
export function repoSize(resticData, userId, now = Date.now()) {
  const hit = sizes.get(userId)
  if (hit && now - hit.at < 60_000) return hit.bytes
  const bytes = dirSize(join(resticData, userId))
  sizes.set(userId, { at: now, bytes })
  return bytes
}

const activeAdmins = db => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role_id = 'admin' AND status = 'active'").get().n

function guardLastAdmin(db, target, { role, status, deleting }) {
  const removesAdmin = deleting || (role && role !== 'admin') || (status && status !== 'active')
  if (target.role_id === 'admin' && target.status === 'active' && removesAdmin && activeAdmins(db) <= 1)
    throw new HttpError(409, 'last_admin')
}

/** Into the trash: signed out at once, everything kept 7 days (an admin can restore it), then purged. */
export function deleteUser(db, target, now) {
  guardLastAdmin(db, target, { deleting: true })
  db.prepare("UPDATE users SET status = 'deleted', deleted_at = ? WHERE id = ?").run(now, target.id)
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id)
  db.prepare('DELETE FROM locks WHERE workspace_id IN (SELECT id FROM workspaces WHERE user_id = ?)').run(target.id)
}

export function purgeDeleted(db, resticData, now = Date.now()) {
  const gone = db.prepare("SELECT id FROM users WHERE status = 'deleted' AND deleted_at < ?").all(now - PURGE_AFTER_MS)
  for (const { id } of gone) {
    const workspaces = db.prepare('SELECT id FROM workspaces WHERE user_id = ?').all(id).map(w => w.id)
    for (const ws of workspaces)
      for (const table of ['versions', 'locks', 'maintenance', 'ponytail_sessions', 'ssh_workspace_grants']) db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(ws)
    for (const table of ['workspaces', 'sessions', 'devices', 'identities', 'passkeys', 'vaults', 'pairings', 'password_resets', 'ssh_grants', 'ssh_requests'])
      db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id)
    db.prepare('DELETE FROM users WHERE id = ?').run(id)
    rmSync(join(resticData, id), { recursive: true, force: true })
    sizes.delete(id)
  }
  return gone.length
}

function cleanRole(body) {
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 64) throw new HttpError(422, 'bad_input')
  const permissions = Array.isArray(body.permissions) ? body.permissions : []
  if (permissions.some(p => !PERMISSIONS.includes(p))) throw new HttpError(422, 'bad_permission')
  const limits = {}
  for (const [key, value] of Object.entries(body.limits ?? {})) {
    if (!LIMITS.includes(key)) throw new HttpError(422, 'bad_limit')
    if (value === null) continue
    if (!Number.isInteger(value) || value < 0) throw new HttpError(422, 'bad_limit')
    limits[key] = value
  }
  return { name, permissions: [...new Set(permissions)], limits }
}

export function registerAdmin(r, { db, now, browserRoute, resticData }) {
  const user = id => {
    const row = db.prepare("SELECT * FROM users WHERE id = ? AND status != 'deleted'").get(id)
    if (!row) throw new HttpError(404, 'not_found')
    return row
  }

  browserRoute('GET', '/api/users', ({ userId }) => {
    requireAdmin(db, userId)
    return db
      .prepare(`SELECT u.id, u.name AS username, COALESCE(u.role_id, '') AS role, u.status, u.last_login AS lastLogin,
          (SELECT COUNT(*) FROM workspaces w WHERE w.user_id = u.id) AS workspaces,
          (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.revoked_at IS NULL AND d.kind = 'pc') AS devices
        FROM users u WHERE u.status != 'deleted' ORDER BY u.name`)
      .all()
      .map(row => ({ ...row, storageBytes: repoSize(resticData, row.id, now()) }))
  })

  browserRoute('PUT', '/api/users/:id', async ({ req, params, userId }) => {
    requireAdmin(db, userId)
    const target = user(params.id)
    const { role, status } = await readJson(req)
    if (role !== undefined && !db.prepare('SELECT 1 FROM roles WHERE id = ?').get(role)) throw new HttpError(422, 'bad_role')
    if (status !== undefined && !['active', 'disabled'].includes(status)) throw new HttpError(422, 'bad_input')
    guardLastAdmin(db, target, { role, status })
    if (role !== undefined) db.prepare('UPDATE users SET role_id = ? WHERE id = ?').run(role, target.id)
    if (status !== undefined) db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, target.id)
    if (status === 'disabled') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id)
  })

  browserRoute('POST', '/api/users/:id/reset-2fa', ({ params, userId }) => {
    requireAdmin(db, userId)
    db.prepare('UPDATE users SET totp_secret = NULL, backup_codes = NULL WHERE id = ?').run(user(params.id).id)
  })

  browserRoute('DELETE', '/api/users/:id', ({ params, userId }) => {
    requireAdmin(db, userId)
    deleteUser(db, user(params.id), now())
  })

  // Deleted accounts still in the trash, with what goes with them.
  browserRoute('GET', '/api/users/deleted', ({ userId }) => {
    requireAdmin(db, userId)
    return db
      .prepare(`SELECT u.id, u.name AS username, u.deleted_at AS deletedAt,
          (SELECT COUNT(*) FROM workspaces w WHERE w.user_id = u.id AND w.status = 'active') AS workspaces
        FROM users u WHERE u.status = 'deleted' ORDER BY u.deleted_at DESC`)
      .all()
      .map(row => ({ ...row, purgeAt: row.deletedAt + PURGE_AFTER_MS }))
  })

  browserRoute('POST', '/api/users/:id/restore', ({ params, userId }) => {
    requireAdmin(db, userId)
    const target = db.prepare("SELECT id FROM users WHERE id = ? AND status = 'deleted'").get(params.id)
    if (!target) throw new HttpError(404, 'not_found')
    db.prepare("UPDATE users SET status = 'active', deleted_at = NULL WHERE id = ?").run(target.id)
  })

  browserRoute('GET', '/api/roles', ({ userId }) => {
    requireAdmin(db, userId)
    return db
      .prepare(`SELECT r.*, (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id AND u.status != 'deleted') AS users
        FROM roles r ORDER BY r.fixed DESC, r.name`)
      .all()
      .map(row => ({ ...row, fixed: row.fixed === 1, permissions: JSON.parse(row.permissions), limits: JSON.parse(row.limits) }))
  })

  browserRoute('POST', '/api/roles', async ({ req, userId }) => {
    requireAdmin(db, userId)
    const role = cleanRole(await readJson(req))
    const id = newId()
    db.prepare('INSERT INTO roles (id, name, fixed, permissions, limits) VALUES (?, ?, 0, ?, ?)')
      .run(id, role.name, JSON.stringify(role.permissions), JSON.stringify(role.limits))
    return reply(201, { id })
  })

  const editable = id => {
    const row = db.prepare('SELECT fixed FROM roles WHERE id = ?').get(id)
    if (!row) throw new HttpError(404, 'not_found')
    if (row.fixed) throw new HttpError(409, 'fixed_role')
  }

  browserRoute('PUT', '/api/roles/:id', async ({ req, params, userId }) => {
    requireAdmin(db, userId)
    editable(params.id)
    const role = cleanRole(await readJson(req))
    db.prepare('UPDATE roles SET name = ?, permissions = ?, limits = ? WHERE id = ?')
      .run(role.name, JSON.stringify(role.permissions), JSON.stringify(role.limits), params.id)
  })

  browserRoute('DELETE', '/api/roles/:id', ({ params, userId }) => {
    requireAdmin(db, userId)
    editable(params.id)
    if (db.prepare("SELECT 1 FROM users WHERE role_id = ? AND status != 'deleted'").get(params.id)) throw new HttpError(409, 'role_in_use')
    db.prepare('DELETE FROM roles WHERE id = ?').run(params.id)
  })
}
