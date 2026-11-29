// Ponytail's session statistics, per workspace, for the dashboard board. Each PC sends the workspace's shared ledger
// at every push; every row carries the PC that did that work (a session continued on another PC has one row per PC).
// A row only replaces the stored one when it has more turns.
// The row names a session by the start of its first message: plaintext, like the usage figures.

import { costOf, tokensOf } from './prices.js'
import { HttpError, readJson } from './http.js'

const MAX_ROWS = 2000

const str = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '')
const num = value => {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

/** One ledger row as stored, or null when its key is not one ponytail writes. */
export function cleanRow(row) {
  if (!row || typeof row !== 'object' || typeof row.key !== 'string' || !/^[\w.-]{1,80}$/.test(row.key)) return null
  const reuse = row.reuse_pct === '' || row.reuse_pct == null ? null : num(row.reuse_pct)
  return {
    key: row.key,
    started: str(row.started, 20),
    name: str(row.name, 200),
    cost: num(row.cost_usd),
    turns: Math.round(num(row.turns)),
    agent_minutes: num(row.agent_minutes),
    tokens: Math.round(num(row.tokens_total)),
    tokens_output: Math.round(num(row.tokens_output)),
    reuse_pct: reuse,
    tests: str(row.tests, 40),
    level: str(row.level, 20),
    model: str(row.model, 60),
    device: str(row.tail_device, 80),
  }
}

export function registerStats(r, { db, now, device, browserRoute }) {
  r.add('POST', '/api/workspaces/:id/ponytail', async ({ req, params }) => {
    const dev = device(req)
    const ws = db.prepare("SELECT id FROM workspaces WHERE id = ? AND user_id = ? AND status = 'active'").get(params.id, dev.user_id)
    if (!ws) throw new HttpError(404, 'not_found')
    const body = await readJson(req, 1024 * 1024)
    if (!Array.isArray(body.rows) || body.rows.length > MAX_ROWS) throw new HttpError(422, 'bad_input')
    const upsert = db.prepare(`INSERT INTO ponytail_sessions (workspace_id, key, device_id, started, name, cost, turns, agent_minutes,
        tokens, tokens_output, reuse_pct, tests, level, model, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, key, device_id) DO UPDATE SET started = excluded.started, name = excluded.name, cost = excluded.cost,
        turns = excluded.turns, agent_minutes = excluded.agent_minutes, tokens = excluded.tokens, tokens_output = excluded.tokens_output,
        reuse_pct = excluded.reuse_pct, tests = excluded.tests, level = excluded.level, model = excluded.model, updated_at = excluded.updated_at
      WHERE excluded.turns > ponytail_sessions.turns OR (excluded.turns = ponytail_sessions.turns AND excluded.agent_minutes > ponytail_sessions.agent_minutes)`)
    const mine = new Set(db.prepare('SELECT id FROM devices WHERE user_id = ?').all(dev.user_id).map(d => d.id))
    let stored = 0
    db.exec('BEGIN')
    try {
      for (const raw of body.rows) {
        const row = cleanRow(raw)
        if (!row || !mine.has(row.device)) continue // rows not yet signed by their PC wait for its next push
        stored += Number(upsert.run(ws.id, row.key, row.device, row.started, row.name, row.cost, row.turns, row.agent_minutes, row.tokens,
          row.tokens_output, row.reuse_pct, row.tests, row.level, row.model, now()).changes)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return { stored }
  })

  // What each saved turn used, at the time it happened (ponytail dates a whole session on the day it started): the
  // board's day-by-day figures. A remote session's device is new each time; its runner's name keeps them together.
  browserRoute('GET', '/api/me/turns', ({ userId }) =>
    db
      .prepare(`SELECT v.created_at AS at, v.usage, w.code AS workspace, w.name AS workspaceName, d.name AS deviceName
        FROM versions v JOIN workspaces w ON w.id = v.workspace_id LEFT JOIN devices d ON d.id = v.device_id
        WHERE w.user_id = ? AND w.status = 'active' AND v.usage IS NOT NULL ORDER BY v.created_at DESC LIMIT 50000`)
      .all(userId)
      .map(row => {
        let usage = null
        try {
          usage = JSON.parse(row.usage)
        } catch {}
        return {
          at: row.at,
          workspace: row.workspace,
          workspaceName: row.workspaceName,
          deviceName: row.deviceName,
          turns: usage?.turns ?? 0,
          agentMinutes: (usage?.active_ms ?? 0) / 60_000,
          tokens: tokensOf(usage),
          cost: costOf(usage),
        }
      }),
  )

  // The signed-in person's sessions across their workspaces (the board filters by workspace and period itself).
  browserRoute('GET', '/api/me/stats', ({ userId }) =>
    db
      .prepare(`SELECT p.key, p.started, p.name, p.cost, p.turns, p.agent_minutes AS agentMinutes, p.tokens, p.reuse_pct AS reuse,
          p.tests, p.level, p.model, w.code AS workspace, w.name AS workspaceName, d.name AS deviceName
        FROM ponytail_sessions p JOIN workspaces w ON w.id = p.workspace_id LEFT JOIN devices d ON d.id = p.device_id
        WHERE w.user_id = ? AND w.status = 'active' ORDER BY p.started DESC LIMIT 20000`)
      .all(userId)
      .map(row => ({ ...row })),
  )
}
