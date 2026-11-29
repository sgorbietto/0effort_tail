// A progress bar on the dashboard for what this PC does on a workspace (a version uploaded, one restored). A step
// at most once a second; reporting never slows or fails the work itself.

const EVERY_MS = 1000

/** Steps for one job: `step(share)` with 0 to 1, then `done()` or `failed(error)`. */
export function reporter(api, workspaceId, kind) {
  let last = 0
  let pending = null
  const send = body => api.activity?.(workspaceId, { kind, ...body }).catch(() => {})
  send({ state: 'running', percent: 0 })
  return {
    step(share) {
      const percent = Math.round(share * 100)
      if (Date.now() - last < EVERY_MS) return void (pending = percent)
      last = Date.now()
      pending = null
      send({ state: 'running', percent })
    },
    /** Part of a job: shares of `from` to `to` of the whole. */
    part(from, to) {
      return share => this.step(from + share * (to - from))
    },
    done: () => send({ state: 'done', percent: 100 }),
    failed: error => send({ state: 'failed', percent: pending, message: String(error?.message ?? error).slice(0, 300) }),
  }
}
