// Deleting a workspace from the dashboard: 7 days in a trash (its owner sees it only with `workspace.trash`, admins
// see everyone's), then it goes for good. Nothing on any PC is deleted. The snapshots are encrypted with a key the
// server never has, so their removal is left to the owner's next device (a purge grant, like a prune).

import { SAFETY_TTL_MS } from '../../shared/protocol.js'
import { hashToken, newId, newToken } from './auth.js'
import { HttpError, reply } from './http.js'
import { can, isAdmin, limitOf } from './roles.js'

export const TRASH_DAYS = 7
const TRASH_MS = TRASH_DAYS * 24 * 3600_000
const PURGE_GRANT_MS = 30 * 24 * 3600_000

/** A trashed workspace goes for good: `purging`, with a grant the owner's next device uses to remove its snapshots. */
function startPurge(db, id, now) {
  const grant = newToken()
  db.prepare("UPDATE workspaces SET status = 'purging' WHERE id = ?").run(id)
  db.prepare('INSERT INTO maintenance (id, workspace_id, grant_token, grant_hash, policy, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(newId(), id, grant, hashToken(grant), JSON.stringify({ all: true }), now + PURGE_GRANT_MS)
}

/** Hourly: trashed workspaces older than 7 days go for good. */
export function purgeTrash(db, now = Date.now()) {
  const old = db.prepare("SELECT id FROM workspaces WHERE status = 'trashed' AND deleted_at < ?").all(now - TRASH_MS)
  for (const { id } of old) startPurge(db, id, now)
  // A purge grant that expired (no device of the owner for 30 days): a new one, so a later device still purges.
  const stale = db
    .prepare(`SELECT w.id FROM workspaces w WHERE w.status = 'purging' AND NOT EXISTS
      (SELECT 1 FROM maintenance m WHERE m.workspace_id = w.id AND m.done_at IS NULL AND m.expires_at > ?)`)
    .all(now)
  for (const { id } of stale) {
    const grant = newToken()
    db.prepare('INSERT INTO maintenance (id, workspace_id, grant_token, grant_hash, policy, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(newId(), id, grant, hashToken(grant), JSON.stringify({ all: true }), now + PURGE_GRANT_MS)
  }
  return old.length
}

/**
 * Hourly: safety copies older than a day leave the history; their snapshots go with the owner's next device, which
 * has the key (a grant naming exactly those snapshots, like a prune).
 */
export function expireSafetyCopies(db, now = Date.now()) {
  // A device says which snapshot a safety copy is: one that a kept version also names is never offered for deletion.
  const old = db
    .prepare(`SELECT v.workspace_id, v.snapshot_id FROM versions v WHERE v.conflict = 1 AND v.created_at < ?
      AND NOT EXISTS (SELECT 1 FROM versions k JOIN workspaces w ON w.id = k.workspace_id
        WHERE k.snapshot_id = v.snapshot_id AND k.conflict = 0
        AND w.user_id = (SELECT user_id FROM workspaces WHERE id = v.workspace_id))`)
    .all(now - SAFETY_TTL_MS)
  for (const [id, rows] of Map.groupBy(old, r => r.workspace_id)) {
    const grant = newToken()
    db.prepare('INSERT INTO maintenance (id, workspace_id, grant_token, grant_hash, policy, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(newId(), id, grant, hashToken(grant), JSON.stringify({ snapshots: rows.map(r => r.snapshot_id) }), now + PURGE_GRANT_MS)
  }
  db.prepare('DELETE FROM versions WHERE conflict = 1 AND created_at < ?').run(now - SAFETY_TTL_MS)
  return old.length
}

/** The purges this user's devices should run: every snapshot of these workspaces goes. */
export const purgesOf = (db, userId, now) =>
  db
    .prepare(`SELECT m.id, m.workspace_id, m.grant_token AS grant FROM maintenance m JOIN workspaces w ON w.id = m.workspace_id
      WHERE w.user_id = ? AND w.status = 'purging' AND m.done_at IS NULL AND m.expires_at > ? AND m.policy = '{"all":true}'`)
    .all(userId, now)
    .map(p => ({ ...p }))

export function registerTrash(r, { db, now, device, browserRoute }) {
  const find = (userId, id) => {
    const ws = db.prepare('SELECT * FROM workspaces WHERE id = ? OR code = upper(?)').get(id, id)
    if (!ws || (ws.user_id !== userId && !isAdmin(db, userId))) throw new HttpError(404, 'not_found')
    return ws
  }

  browserRoute('DELETE', '/api/workspaces/:id', ({ params, userId }) => {
    const ws = find(userId, params.id)
    if (ws.status !== 'active') throw new HttpError(404, 'not_found')
    db.prepare("UPDATE workspaces SET status = 'trashed', deleted_at = ? WHERE id = ?").run(now(), ws.id)
    db.prepare('DELETE FROM locks WHERE workspace_id = ?').run(ws.id)
  })

  browserRoute('GET', '/api/trash', ({ userId }) => {
    const admin = isAdmin(db, userId)
    if (!admin && !can(db, userId, 'workspace.trash')) throw new HttpError(403, 'permission_denied')
    return db
      .prepare(`SELECT w.id, w.code, w.name, w.deleted_at AS deletedAt, u.name AS owner FROM workspaces w JOIN users u ON u.id = w.user_id
        WHERE w.status = 'trashed' AND (? OR w.user_id = ?) ORDER BY w.deleted_at DESC`)
      .all(admin ? 1 : 0, userId)
      .map(w => ({ ...w, purgeAt: w.deletedAt + TRASH_MS }))
  })

  browserRoute('POST', '/api/trash/:id/restore', ({ params, userId }) => {
    const ws = find(userId, params.id)
    if (!isAdmin(db, userId) && !can(db, userId, 'workspace.trash')) throw new HttpError(403, 'permission_denied')
    if (ws.status !== 'trashed') throw new HttpError(409, 'not_in_trash')
    const limit = limitOf(db, ws.user_id, 'max_workspaces')
    if (limit !== null && db.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE user_id = ? AND status = 'active'").get(ws.user_id).n >= limit)
      throw new HttpError(409, 'workspace_limit')
    db.prepare("UPDATE workspaces SET status = 'active', deleted_at = NULL WHERE id = ?").run(ws.id)
    return reply(200, { id: ws.id, code: ws.code })
  })

  // Deleting for good now instead of after 7 days: the owner or an admin, with the permission for it.
  browserRoute('POST', '/api/trash/:id/purge', ({ params, userId }) => {
    const ws = find(userId, params.id)
    if (!isAdmin(db, userId) && !can(db, userId, 'workspace.purge')) throw new HttpError(403, 'permission_denied')
    if (ws.status !== 'trashed') throw new HttpError(409, 'not_in_trash')
    startPurge(db, ws.id, now())
    return reply(200, { id: ws.id })
  })

  // A device removed every snapshot of a purging workspace: its rows go too.
  r.add('POST', '/api/purges/:mid/done', ({ req, params }) => {
    const dev = device(req)
    const row = db
      .prepare(`SELECT m.workspace_id FROM maintenance m JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.id = ? AND w.user_id = ? AND w.status = 'purging'`)
      .get(params.mid, dev.user_id)
    if (!row) throw new HttpError(404, 'not_found')
    for (const table of ['versions', 'locks', 'maintenance', 'commands', 'ponytail_sessions', 'ssh_workspace_grants']) db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(row.workspace_id)
    db.prepare('DELETE FROM workspaces WHERE id = ?').run(row.workspace_id)
  })
}
