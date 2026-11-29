// Workspaces of a user: settings, the lock that says which device is working on it, the versions (restic
// snapshots) devices report, and the short-lived grants that let a device prune the history.

import { DEFAULT_EXCLUDED, GRANT_TTL_MS, LOCK_TTL_MS, MODES, safeBranch, safeRemote } from '../../shared/protocol.js'
import { hashToken, newId, newToken } from './auth.js'
import { HttpError, readJson, reply } from './http.js'
import { text } from './pairing.js'
import { newWorkspaceCode } from './db.js'
import { can, limitOf } from './roles.js'
import { workspaceAccesses } from './ssh.js'

const count = (value, max = Number.MAX_SAFE_INTEGER) =>
  value === undefined || value === null ? null : Number.isInteger(value) && value >= 0 && value <= max ? value : bad()
const bad = () => {
  throw new HttpError(422, 'bad_input')
}

function policyOf(body) {
  const policy = {}
  if (body?.keep_last !== undefined) policy.keep_last = count(body.keep_last, 100_000) || bad()
  if (body?.keep_within !== undefined) {
    if (typeof body.keep_within !== 'string' || !/^(\d+[ymdh])+$/.test(body.keep_within)) bad()
    policy.keep_within = body.keep_within
  }
  return Object.keys(policy).length ? policy : bad()
}

// The Claude environment of a version: kept whole or not at all (a cut JSON could never be read back).
const envText = env => {
  if (!env || typeof env !== 'object') return null
  const text = JSON.stringify(env)
  return text.length <= 16_384 ? text : null
}
const envOf = text => {
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}


export function registerWorkspaces(r, { db, now, device, browserRoute }) {
  const own = (userId, id) => {
    // The internal id, or the 8-character ID people see (any case).
    const ws = db.prepare('SELECT * FROM workspaces WHERE (id = ? OR code = upper(?)) AND user_id = ?').get(id, id, userId)
    if (!ws) throw new HttpError(404, 'not_found')
    // Removed from the dashboard (in the trash, or going): the PC forgets the folder, which stays as it is.
    if (ws.status !== 'active') throw new HttpError(410, 'workspace_deleted', { name: ws.name, workspace: ws.code })
    return ws
  }
  const lockOf = id => {
    const row = db
      .prepare(`SELECT l.device_id, d.name AS device_name, l.expires_at FROM locks l JOIN devices d ON d.id = l.device_id
        WHERE l.workspace_id = ? AND l.expires_at > ?`)
      .get(id, now())
    return row ? { ...row } : null
  }
  const takeLock = (id, deviceId) =>
    db.prepare(`INSERT INTO locks (workspace_id, device_id, expires_at) VALUES (?, ?, ?)
      ON CONFLICT (workspace_id) DO UPDATE SET device_id = excluded.device_id, expires_at = excluded.expires_at`)
      .run(id, deviceId, now() + LOCK_TTL_MS)
  const latestSeq = id =>
    db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM versions WHERE workspace_id = ?').get(id).seq

  r.add('GET', '/api/workspaces', ({ req }) => {
    const { user_id } = device(req)
    return db
      .prepare("SELECT id, code, name, mode FROM workspaces WHERE user_id = ? AND status = 'active' ORDER BY created_at")
      .all(user_id)
      .map(ws => ({ ...ws, latest_seq: latestSeq(ws.id), lock: lockOf(ws.id) }))
  })

  r.add('POST', '/api/workspaces', async ({ req }) => {
    const { user_id } = device(req)
    const body = await readJson(req)
    const name = text(body.name, 128)
    const limit = limitOf(db, user_id, 'max_workspaces')
    if (limit !== null && db.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE user_id = ? AND status = 'active'").get(user_id).n >= limit)
      throw new HttpError(409, 'workspace_limit')
    if (!MODES.includes(body.mode)) throw new HttpError(422, 'bad_mode')
    const ws = { id: newId(), code: newWorkspaceCode(db), name, mode: body.mode, excludes: DEFAULT_EXCLUDED, retention: { keep: 'all' } }
    db.prepare('INSERT INTO workspaces (id, code, user_id, name, mode, excludes, retention, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ws.id, ws.code, user_id, name, ws.mode, JSON.stringify(ws.excludes), JSON.stringify(ws.retention), now())
    return reply(201, ws)
  })

  r.add('GET', '/api/workspaces/:id', ({ req, params }) => {
    const ws = own(device(req).user_id, params.id)
    const latest = db
      .prepare(`SELECT v.seq, v.snapshot_id, v.device_id, d.name AS device_name, v.created_at, v.roots, v.label, v.env
        FROM versions v JOIN devices d ON d.id = v.device_id
        WHERE v.workspace_id = ? AND v.conflict = 0 ORDER BY v.seq DESC LIMIT 1`)
      .get(ws.id)
    const m = db
      .prepare(`SELECT id, grant_token, policy FROM maintenance
        WHERE workspace_id = ? AND done_at IS NULL AND expires_at > ? ORDER BY expires_at DESC LIMIT 1`)
      .get(ws.id, now())
    return {
      id: ws.id,
      code: ws.code,
      name: ws.name,
      mode: ws.mode,
      excludes: JSON.parse(ws.excludes),
      retention: JSON.parse(ws.retention),
      latest: latest ? { ...latest, roots: JSON.parse(latest.roots), env: envOf(latest.env) } : null,
      lock: lockOf(ws.id),
      maintenance: m ? { id: m.id, grant: m.grant_token, policy: JSON.parse(m.policy) } : null,
      ssh: workspaceAccesses(db, ws.user_id, ws.id),
    }
  })

  r.add('POST', '/api/workspaces/:id/lock', async ({ req, params }) => {
    const dev = device(req)
    const ws = own(dev.user_id, params.id)
    const body = await readJson(req)
    const held = lockOf(ws.id)
    if (held && held.device_id !== dev.id && body.force !== true) throw new HttpError(409, 'locked', { lock: held })
    takeLock(ws.id, dev.id)
    return { lock: lockOf(ws.id) }
  })

  r.add('DELETE', '/api/workspaces/:id/lock', ({ req, params }) => {
    const dev = device(req)
    const ws = own(dev.user_id, params.id)
    db.prepare('DELETE FROM locks WHERE workspace_id = ? AND device_id = ?').run(ws.id, dev.id)
  })

  r.add('POST', '/api/workspaces/:id/versions', async ({ req, params }) => {
    const dev = device(req)
    const ws = own(dev.user_id, params.id)
    const body = await readJson(req)
    const roots = body.roots ?? bad()
    const baseSeq = count(body.base_seq) ?? bad()
    const record = [
      /^[A-Za-z0-9]{1,128}$/.test(body.snapshot_id ?? '') ? body.snapshot_id : bad(),
      count(body.size),
      count(body.files_changed),
      JSON.stringify({
        workspace: text(roots.workspace, 4096),
        claude: text(roots.claude, 4096),
        mirror: roots.mirror === true,
        ...(roots.git && typeof roots.git === 'object' && typeof roots.git.remote === 'string' && safeRemote(roots.git.remote)
          ? { git: { remote: text(roots.git.remote, 2048), commit: /^[0-9a-f]{40,64}$/.test(roots.git.commit ?? '') ? roots.git.commit : null, branch: typeof roots.git.branch === 'string' && safeBranch(roots.git.branch) ? text(roots.git.branch, 255) : null } }
          : {}),
      }),
      body.usage && typeof body.usage === 'object' ? JSON.stringify(body.usage).slice(0, 4096) : null,
      typeof body.label === 'string' && body.label.trim() ? text(body.label.trim(), 120) : null,
      envText(body.env),
    ]
    db.exec('BEGIN IMMEDIATE')
    try {
      const held = lockOf(ws.id)
      const current = db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM versions WHERE workspace_id = ? AND conflict = 0')
        .get(ws.id).seq
      // A conflict copy when someone else works on it, when it was built on an older version (a window left open
      // overnight: its lock lapsed, it never pulled), or when the device asks for one (saving before a restore).
      const conflict = Boolean((held && held.device_id !== dev.id) || baseSeq < current || body.conflict === true)
      if (!conflict) takeLock(ws.id, dev.id)
      const seq = latestSeq(ws.id) + 1
      db.prepare(`INSERT INTO versions (workspace_id, seq, snapshot_id, device_id, conflict, size, files_changed, roots, usage,
        label, env, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(ws.id, seq, record[0], dev.id, conflict ? 1 : 0, record[1], record[2], record[3], record[4], record[5], record[6], now())
      db.exec('COMMIT')
      return reply(201, { seq, conflict })
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  })

  r.add('GET', '/api/workspaces/:id/versions/:seq', ({ req, params }) => {
    const dev = device(req)
    const ws = own(dev.user_id, params.id)
    const latest = db.prepare('SELECT MAX(seq) AS seq FROM versions WHERE workspace_id = ? AND conflict = 0').get(ws.id).seq
    if (Number(params.seq) !== latest && !can(db, dev.user_id, 'history.restore_old')) throw new HttpError(403, 'permission_denied')
    const row = db
      .prepare(`SELECT v.seq, v.snapshot_id, v.device_id, d.name AS device_name, v.conflict, v.created_at, v.roots, v.label, v.env
        FROM versions v JOIN devices d ON d.id = v.device_id WHERE v.workspace_id = ? AND v.seq = ?`)
      .get(ws.id, Number(params.seq))
    if (!row) throw new HttpError(404, 'not_found')
    return { ...row, conflict: row.conflict === 1, roots: JSON.parse(row.roots), env: envOf(row.env) }
  })

  browserRoute('POST', '/api/workspaces/:id/maintenance', async ({ req, params, userId }) => {
    const ws = own(userId, params.id)
    if (!can(db, userId, 'history.prune')) throw new HttpError(403, 'permission_denied')
    const policy = policyOf((await readJson(req)).policy)
    const id = newId()
    const grant = newToken()
    db.prepare('INSERT INTO maintenance (id, workspace_id, grant_token, grant_hash, policy, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, ws.id, grant, hashToken(grant), JSON.stringify(policy), now() + GRANT_TTL_MS)
    return reply(201, { id })
  })

  r.add('POST', '/api/workspaces/:id/maintenance/:mid/done', ({ req, params }) => {
    const ws = own(device(req).user_id, params.id)
    db.prepare('UPDATE maintenance SET done_at = ? WHERE id = ? AND workspace_id = ?').run(now(), params.mid, ws.id)
  })
}
