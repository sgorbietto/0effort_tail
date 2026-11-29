import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { PLUGIN_VERSION } from '../shared/protocol.js'
import { clearCredentials, configDir, readWorkspaces, writeAtomic, writeWorkspaces } from './config.js'
import { addNotice } from './notices.js'

/** A workspace removed from the dashboard: this PC forgets which folder it was; the folder itself is not touched. */
export function readForgotten() {
  try {
    return JSON.parse(readFileSync(join(configDir(), 'forgotten.json'), 'utf8'))
  } catch {
    return {}
  }
}

export function forgetWorkspace(id, name = 'this workspace', code) {
  const map = readWorkspaces()
  const folders = Object.entries(map).filter(([, e]) => e.id === id || e.code === id)
  if (folders.length === 0) return
  const forgotten = readForgotten()
  for (const [folder, entry] of folders) {
    delete map[folder]
    forgotten[folder] = entry // kept with its manifest: restored from the trash, `take --id` takes it back here
    addNotice(
      `tail: ${name} was removed from the Tail Server; ${folder} stays as it is — if it comes back from the trash, "/tail take --id ${code ?? 'ID'}" there takes it up again; "/tail add" makes it a new workspace`,
    )
  }
  writeWorkspaces(map)
  writeAtomic('forgotten.json', JSON.stringify(forgotten))
}

export class ApiError extends Error {
  constructor(status, body) {
    super(`Tail Server answered ${status}${body?.code ? ` (${body.code})` : ''}`)
    this.status = status
    this.code = body?.code
    this.body = body
  }
}

export class Unreachable extends Error {
  constructor(cause) {
    super('Tail Server unreachable')
    this.cause = cause
  }
}

const TIMEOUT_MS = 15_000

/** One method per Tail Server endpoint the device uses. A 401 means this device was removed: credentials go. */
export function createApi({ server, token, fetch = globalThis.fetch }) {
  async function call(method, path, body, headers = {}, timeout = TIMEOUT_MS) {
    let res
    try {
      res = await fetch(server + path, {
        method,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'x-tail-client': PLUGIN_VERSION,
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      })
    } catch (error) {
      throw new Unreachable(error)
    }
    // A proxy in front of a down server (Cloudflare: 502, 520-530) answers with an HTML page, not the API.
    if ([502, 503, 504].includes(res.status) || (res.status >= 520 && res.status <= 530)) throw new Unreachable(res.status)
    const text = await res.text()
    let data
    try {
      data = text ? JSON.parse(text) : undefined
    } catch (error) {
      throw new Unreachable(error)
    }
    if (res.status === 401 && token) clearCredentials({ keepKey: true })
    if (res.status === 410 && data?.code === 'workspace_deleted') {
      const id = /^\/api\/workspaces\/([^/]+)/.exec(path)?.[1]
      if (id) forgetWorkspace(decodeURIComponent(id), data.name, data.workspace)
    }
    if (res.status >= 400) throw new ApiError(res.status, data)
    return { status: res.status, data }
  }
  const data = async promise => (await promise).data
  const ws = id => `/api/workspaces/${encodeURIComponent(id)}`
  return {
    /** {status, data}: for answers where 200 and 202 differ (an SSH certificate signed, or waiting for approval). */
    raw: (method, path, body) => call(method, path, body),
    me: () => data(call('GET', '/api/me')),
    pair: body => data(call('POST', '/api/pair', body)),
    pollPair: (id, secret) => data(call('GET', `/api/pair/${encodeURIComponent(id)}`, undefined, { 'x-poll-secret': secret })),
    workspaces: () => data(call('GET', '/api/workspaces')),
    createWorkspace: body => data(call('POST', '/api/workspaces', body)),
    workspace: id => data(call('GET', ws(id))),
    lock: (id, force = false) => data(call('POST', `${ws(id)}/lock`, { force })),
    unlock: id => data(call('DELETE', `${ws(id)}/lock`)),
    addVersion: (id, body) => data(call('POST', `${ws(id)}/versions`, body)),
    version: (id, seq) => data(call('GET', `${ws(id)}/versions/${Number(seq)}`)),
    maintenanceDone: (id, mid) => data(call('POST', `${ws(id)}/maintenance/${encodeURIComponent(mid)}/done`)),
    purgeDone: mid => data(call('POST', `/api/purges/${encodeURIComponent(mid)}/done`)),
    // The server holds this request up to 50 s while no command comes.
    commands: workspaceId => data(call('GET', `/api/devices/me/commands?workspace=${encodeURIComponent(workspaceId)}`, undefined, {}, 65_000)),
    commandResult: (id, result) => data(call('POST', `/api/commands/${encodeURIComponent(id)}/result`, result)),
    ponytail: (id, rows) => data(call('POST', `/api/workspaces/${encodeURIComponent(id)}/ponytail`, { rows })),
    activity: (id, body) => data(call('POST', `/api/activity/${encodeURIComponent(id)}`, body, {}, 5_000)),
  }
}
