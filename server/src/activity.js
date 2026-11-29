// What a PC is doing on a workspace right now (uploading a version, restoring one), so the dashboard can show a
// progress bar. The PC sends a step at most once a second; every step is announced as the "activity" topic. Kept in
// memory only: a restart forgets it, and a PC that stops sending shows as interrupted.

import { HttpError, readJson } from './http.js'
import { text } from './pairing.js'
import { isAdmin } from './roles.js'

const KINDS = new Set(['upload', 'restore', 'point', 'safety'])
const STATES = new Set(['running', 'done', 'failed'])
export const STALL_MS = 60_000 // no step for a minute: the PC went away mid-way
const SHOW_DONE_MS = 5_000 // a finished one stays a few seconds, then the bar goes
const SHOW_FAILED_MS = 30_000 // a failure stays long enough to be read

export function registerActivity(r, { db, now, device, browserRoute }) {
  const current = new Map() // workspace id → {userId, deviceName, kind, percent, state, message, at}

  r.add('POST', '/api/activity/:id', async ({ req, params }) => {
    const dev = device(req)
    const ws = db.prepare("SELECT id FROM workspaces WHERE id = ? AND user_id = ? AND status = 'active'").get(params.id, dev.user_id)
    if (!ws) throw new HttpError(404, 'not_found')
    const body = await readJson(req)
    if (!KINDS.has(body.kind) || !STATES.has(body.state)) throw new HttpError(422, 'bad_input')
    const percent = Number(body.percent)
    current.set(ws.id, {
      userId: dev.user_id,
      deviceName: dev.name,
      kind: body.kind,
      state: body.state,
      percent: Number.isFinite(percent) ? Math.min(100, Math.max(0, Math.round(percent))) : null,
      message: typeof body.message === 'string' ? text(body.message, 300) : null,
      at: now(),
    })
  })

  // The signed-in person's workspaces only; an admin sees everyone's, as for the rest of the dashboard.
  browserRoute('GET', '/api/activity', ({ userId }) => {
    const admin = isAdmin(db, userId)
    const out = {}
    for (const [id, a] of current) {
      const age = now() - a.at
      const show = a.state === 'done' ? SHOW_DONE_MS : SHOW_FAILED_MS
      if (a.state !== 'running' && age > show) {
        current.delete(id)
        continue
      }
      if (a.userId !== userId && !admin) continue
      out[id] = { deviceName: a.deviceName, kind: a.kind, percent: a.percent, message: a.message, at: a.at, state: a.state === 'running' && age > STALL_MS ? 'stalled' : a.state, hideIn: a.state === 'running' ? null : show - age }
    }
    return out
  })
}
