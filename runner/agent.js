// Inside a session container. The runner writes the job on stdin, once: the Tail Server, this session's device token,
// the workspace, the owner's key and tokens. Only the key and the token touch the disk, on a tmpfs (TAIL_SECRET_DIR).
// It takes the workspace into ~/work, sets up Claude as the owner has it on their PC (plugins, MCP servers,
// preferences: the version carries them in tail-session.json) and runs ONE Claude Code session through the Agent SDK for
// as long as the remote session lives: messages from the dashboard go in, everything Claude does comes out, and its
// questions and permission requests wait for the owner's answer in the dashboard. Every message is sealed with the
// workspace key both ways. After each turn a version is saved; when the owner stops it or nobody writes for the idle
// minutes, a last version gives the lock back and the container goes.

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { fromB64, openCommand, sealCommand } from '../shared/crypto.js'
import { ApiError, Unreachable, createApi } from '../client/api.js'
import { writeDevice, writeKey } from '../client/config.js'
import { SESSION_ENV } from '../client/environment.js'
import { claudeProjectDir } from '../client/paths.js'
import { pushNow } from '../client/push.js'

const CLI = fileURLToPath(new URL('../client/cli.js', import.meta.url))
const LOCK_EVERY_MS = 5 * 60_000
const LOGIN = /not logged in|run \/login|invalid api key|oauth (access )?token (is )?(invalid|expired)|authentication_error/i
const OFFICIAL = { source: 'github', repo: 'anthropics/claude-plugins-official' }
// How Claude works, as in Claude Code: chosen at the start, changed from the terminal while the session runs.
export const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const MODEL = /^[\w.[\]-]{1,64}$/ // an alias (opus, sonnet) or a model id, e.g. claude-opus-5-5[1m]
const sleep = ms => new Promise(r => setTimeout(r, ms))
const say = line => process.stdout.write(`tail-agent: ${line}\n`) // the runner's log: never a secret here
const short = (s, n) => (typeof s === 'string' ? (s.length > n ? `${s.slice(0, n)}…` : s) : '')
const readJson = file => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
const textOf = content => (typeof content === 'string' ? content : Array.isArray(content) ? content.map(c => c.text ?? '').join('\n') : '')

/** The one line that says what a tool call does: its command, file, pattern, address or description. */
export function toolDetail(name, input = {}) {
  if (name === 'Skill') return input.skill ?? input.command ?? ''
  return short(String(input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.query ?? input.path ?? input.description ?? input.prompt ?? ''), 400)
}

/**
 * Subscription usage from a rate_limit_event: the per-window utilization ("unifiedWindows", or the one window the
 * event is about). Utilization comes as a 0-1 fraction or as a percentage depending on the version: both read as %.
 */
export function usageOf(info) {
  if (!info || typeof info !== 'object') return null
  const pct = v => (typeof v === 'number' ? Math.round((v <= 1 ? v * 100 : v) * 10) / 10 : null)
  const windows = {}
  for (const [name, w] of Object.entries(info.unifiedWindows ?? {}))
    if (w && typeof w === 'object') windows[name] = { pct: pct(w.utilization ?? w.used_percentage), resets: w.resetsAt ?? w.resets_at ?? null }
  if (info.rateLimitType && !windows[info.rateLimitType] && typeof info.utilization === 'number')
    windows[info.rateLimitType] = { pct: pct(info.utilization), resets: info.resetsAt ?? null }
  return { status: info.status ?? null, windows }
}

/** What one SDK message means for the dashboard's terminal. */
export function eventsOf(m) {
  if (!m || typeof m !== 'object') return []
  if (m.type === 'system' && m.subtype === 'init')
    return [{
      t: 'init',
      model: m.model ?? null,
      mode: m.permissionMode ?? null,
      chat: m.session_id ?? null,
      plugins: (m.plugins ?? []).map(p => p.name),
      skills: (m.skills ?? []).length,
      mcp: (m.mcp_servers ?? []).map(s => ({ name: s.name, status: s.status })),
    }]
  if (m.type === 'assistant')
    return (m.message?.content ?? []).flatMap(c => {
      if (c.type === 'text' && c.text) return [{ t: 'text', text: c.text }]
      if (c.type === 'tool_use' && c.name === 'TodoWrite')
        return [{ t: 'todos', items: (c.input?.todos ?? []).map(x => ({ text: x.content, status: x.status, active: x.activeForm })) }]
      if (c.type === 'tool_use' && c.name !== 'AskUserQuestion') return [{ t: 'tool', id: c.id, name: c.name, detail: toolDetail(c.name, c.input) }]
      return []
    })
  if (m.type === 'user' && Array.isArray(m.message?.content))
    return m.message.content
      .filter(c => c.type === 'tool_result')
      .map(c => ({ t: 'tool_result', id: c.tool_use_id, ok: !c.is_error, text: short(textOf(c.content), 4000) }))
  if (m.type === 'result')
    return [{ t: 'result', ok: !m.is_error, text: m.is_error ? short(String(m.result ?? m.subtype ?? ''), 1000) : null, cost: m.total_cost_usd ?? null, ms: m.duration_ms ?? null, turns: m.num_turns ?? null }]
  if (m.type === 'rate_limit_event') {
    const usage = usageOf(m.rate_limit_info)
    return usage ? [{ t: 'usage', ...usage }] : []
  }
  return []
}

async function readJob() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return JSON.parse(text)
}

const run = (cmd, args, { cwd, env, timeout = 60 * 60_000 }) =>
  new Promise(resolve =>
    execFile(cmd, args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ ok: !error, out: (stdout.trim() || stderr.trim() || error?.message || '').slice(-1000) }),
    ),
  )

/**
 * Claude as the owner has it: their preferences (permissions, model, effort) as this container's user settings, the
 * plugins on for them and for this workspace installed from their marketplaces (the Tail plugin itself excepted: this
 * agent does its job), their MCP servers. A plugin whose marketplace cannot be reached from here (a folder on a PC, a
 * directory of the claude.ai account) is looked for in Anthropic's official marketplace, else reported as missing.
 */
async function setUpClaude(work, claudeDir, env) {
  const session = readJson(join(claudeDir, SESSION_ENV)) ?? {}
  const ws = { ...readJson(join(work, '.claude', 'settings.json')), ...readJson(join(work, '.claude', 'settings.local.json')) }
  const home = join(homedir(), '.claude')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ ...session.settings, enableAllProjectMcpServers: true }, null, 2))
  const sources = {}
  for (const p of session.plugins ?? []) if (p?.source) sources[p.id.split('@')[1]] = p.source
  for (const [market, m] of Object.entries(ws.extraKnownMarketplaces ?? {})) if (m?.source) sources[market] ??= m.source
  const ids = [...new Set([...(session.plugins ?? []).map(p => p.id), ...Object.entries(ws.enabledPlugins ?? {}).filter(([, on]) => on === true).map(([id]) => id)])]
    .filter(id => typeof id === 'string' && id.includes('@') && !id.startsWith('0effort-tail@'))
  const where = source => (source?.source === 'github' ? source.repo : source?.source === 'git' ? source.url : null)
  const added = new Set()
  const add = async (market, source) => {
    if (added.has(market)) return true
    const from = where(source)
    if (!from) return false
    const r = await run('claude', ['plugin', 'marketplace', 'add', from], { cwd: work, env, timeout: 5 * 60_000 })
    if (r.ok || /already/i.test(r.out)) added.add(market)
    return added.has(market)
  }
  const loaded = []
  const missing = []
  for (const id of ids) {
    const [name, market] = id.split('@')
    let target = null
    if (await add(market, sources[market])) target = id
    else if (await add('claude-plugins-official', OFFICIAL)) target = `${name}@claude-plugins-official`
    const r = target ? await run('claude', ['plugin', 'install', target], { cwd: work, env, timeout: 5 * 60_000 }) : { ok: false }
    ;(r.ok ? loaded : missing).push(r.ok ? target : id)
  }
  // Installed and on in the user settings: the SDK loads them through settingSources (checked in a container).
  return { mcpServers: session.mcpServers ?? {}, loaded, missing }
}

// The session's own files: what was made or changed since it started, listed in the terminal and sent on request.
const SKIP_DIRS = new Set(['.git', 'node_modules', '.claude', '.venv', '__pycache__'])
export const FILE_MAX = 10 * 1024 * 1024
export const PIECE = 24 * 1024 // raw bytes per sealed message: well under the relay's 64 KB per box once encoded

/** Every file under `dir` (not in the skipped folders) with its size and change time; at most `limit` of them. */
export function scanFiles(dir, limit = 20_000) {
  const out = new Map()
  const walk = sub => {
    let names
    try {
      names = readdirSync(join(dir, sub), { withFileTypes: true })
    } catch {
      return
    }
    for (const d of names) {
      if (out.size >= limit) return
      const rel = sub ? `${sub}/${d.name}` : d.name
      if (d.isDirectory()) {
        if (!SKIP_DIRS.has(d.name)) walk(rel)
      } else if (d.isFile()) {
        try {
          const st = statSync(join(dir, rel))
          out.set(rel, { size: st.size, at: st.mtimeMs })
        } catch {}
      }
    }
  }
  walk('')
  return out
}

/** The files new or changed against `before`, newest first. */
export function changedFiles(before, now, limit = 200) {
  return [...now]
    .filter(([path, f]) => !before.has(path) || before.get(path).at !== f.at || before.get(path).size !== f.size)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, limit)
    .map(([path, f]) => ({ path, size: f.size, at: f.at }))
}

/** A path asked for by the browser, only if it stays inside the work folder. */
export function insideWork(work, path) {
  if (typeof path !== 'string' || !path || path.includes('\0')) return null
  const full = resolve(work, path)
  const rel = relative(work, full)
  return rel && !rel.startsWith('..') && !rel.includes(`..${sep}`) && resolve(work, rel) === full ? full : null
}

/** The latest chat in the workspace's Claude dir (from a PC, maybe still open there): the session forks it. */
function latestChat(claudeDir) {
  try {
    return readdirSync(claudeDir)
      .filter(n => /^[0-9a-f-]{36}\.jsonl$/.test(n))
      .map(n => ({ id: n.slice(0, -6), at: statSync(join(claudeDir, n)).mtimeMs }))
      .sort((a, b) => b.at - a.at)[0]?.id ?? null
  } catch {
    return null
  }
}

async function main() {
  const job = await readJob()
  const key = fromB64(job.key)
  const sid = job.session_id
  const work = join(homedir(), 'work')
  mkdirSync(work, { recursive: true })
  writeDevice({ server: job.server, ...job.device })
  writeKey(key)
  const api = createApi({ server: job.server, token: job.device.token })
  const call = (method, path, body, timeout = 15_000) =>
    fetch(job.server + path, {
      method,
      headers: { authorization: `Bearer ${job.device.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    }).then(async res => {
      if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => ({})))
      return res.status === 204 ? null : res.json()
    })

  // Out: sealed and sent in small batches, so a long answer costs few requests.
  const outbox = []
  let flushing = null
  const flush = async () => {
    while (outbox.length) {
      // By size as well as count: the relay takes at most 1 MB a request, and a file's pieces are large.
      let n = 0
      for (let bytes = 0; n < outbox.length && n < 50; n++) {
        bytes += JSON.stringify(outbox[n]).length
        if (n && bytes > 800 * 1024) break
      }
      const batch = outbox.splice(0, n)
      for (let i = 0; ; i++)
        try {
          await call('POST', `/api/remote-relay/${encodeURIComponent(sid)}/outbox`, { boxes: batch })
          break
        } catch (error) {
          if (i >= 5) return say(`could not send: ${error.message}`)
          await sleep(1000 * (i + 1))
        }
    }
  }
  // Sealed one after the other: the page shows them in the order they happened.
  let sealing = Promise.resolve()
  const emit = event => {
    const at = Date.now()
    sealing = sealing.then(async () => {
      outbox.push(await sealCommand(key, { ...event, at }))
      flushing ??= sleep(150).then(flush).finally(() => (flushing = null))
    })
    return sealing
  }
  const emitNow = async event => {
    await emit(event)
    await flushing
    await flush()
  }

  // Claude's login and, when given, GitHub's for clones and pushes: only in the environment of what runs here.
  const env = { ...process.env }
  // A token copied from a terminal that wrapped it carries line breaks: tokens never hold whitespace.
  const claudeToken = String(job.claude?.token ?? '').replace(/\s+/g, '')
  const githubToken = String(job.github?.token ?? '').replace(/\s+/g, '')
  if (job.claude?.kind === 'api') env.ANTHROPIC_API_KEY = claudeToken
  else if (claudeToken) env.CLAUDE_CODE_OAUTH_TOKEN = claudeToken
  if (githubToken) {
    env.TAIL_GH_TOKEN = githubToken
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = 'credential.https://github.com.helper'
    env.GIT_CONFIG_VALUE_0 = '!f() { test "$1" = get && echo username=x-access-token && echo "password=$TAIL_GH_TOKEN"; }; f'
  }

  await emit({ t: 'status', state: 'taking' })
  const took = await run(process.execPath, [CLI, 'take', '--id', job.workspace.code], { cwd: work, env })
  if (!took.ok) {
    await emitNow({ t: 'error', text: took.out })
    throw new Error(`take failed: ${took.out}`)
  }
  const claudeDir = claudeProjectDir(work)
  await emit({ t: 'status', state: 'setup' })
  const setup = await setUpClaude(work, claudeDir, env)
  await emit({ t: 'setup', loaded: setup.loaded, missing: setup.missing, mcp: Object.keys(setup.mcpServers) })
  await emit({ t: 'status', state: 'ready' })
  await call('POST', `/api/remote-relay/${encodeURIComponent(sid)}/ready`)
  say('ready')
  // What was chosen at start, so the terminal shows it (the SDK does not report the effort, nor a mode not yet used).
  {
    const p = job.prefs ?? {}
    const chosen = { mode: MODES.includes(p.mode) ? p.mode : undefined, model: MODEL.test(p.model ?? '') ? p.model : undefined, effort: EFFORTS.includes(p.effort) ? p.effort : undefined }
    if (chosen.mode || chosen.model || chosen.effort) await emit({ t: 'prefs', ...chosen })
  }
  const filesAtStart = scanFiles(work)
  let filesSent = ''
  const reportFiles = async () => {
    const list = changedFiles(filesAtStart, scanFiles(work))
    const sig = JSON.stringify(list)
    if (sig === filesSent) return
    filesSent = sig
    await emit({ t: 'files', list })
  }
  // A file asked for from the terminal: sent in sealed pieces, like everything else (the server cannot read it).
  const sendFile = async (path, id) => {
    const full = insideWork(work, path)
    let st
    try {
      st = full && statSync(full)
    } catch {}
    if (!st?.isFile()) return emit({ t: 'file_error', id, path, code: 'missing' })
    if (st.size > FILE_MAX) return emit({ t: 'file_error', id, path, code: 'too_big' })
    const data = readFileSync(full)
    const pieces = Math.max(1, Math.ceil(data.length / PIECE))
    await emit({ t: 'file_start', id, path, size: data.length, pieces })
    for (let i = 0; i < pieces; i++) await emit({ t: 'file_piece', id, i, data: data.subarray(i * PIECE, (i + 1) * PIECE).toString('base64') })
    await emit({ t: 'file_end', id })
  }

  const job2push = release => ({ localDir: work, workspaceId: job.workspace.id, claudeDir, release })
  let lastActivity = Date.now()
  let stopping = false
  let busy = false
  let loginProblem = false
  const used = new Set()

  // Messages from the dashboard become the SDK's streaming input; the generator ends when the session does.
  const queue = []
  let wake = null
  const nudge = () => {
    wake?.()
    wake = null
  }
  async function* prompts() {
    while (!stopping) {
      if (!queue.length) await new Promise(r => (wake = r))
      while (queue.length && !stopping) {
        busy = true
        yield { type: 'user', message: { role: 'user', content: queue.shift() }, parent_tool_use_id: null, session_id: '' }
      }
    }
  }

  // Questions and permission requests wait here for the owner's answer from the dashboard.
  const pending = new Map()
  const ask = (event, extra = {}) =>
    new Promise(resolve => {
      const id = randomUUID()
      pending.set(id, { resolve, ...extra })
      emit({ ...event, id })
    })
  const canUseTool = async (toolName, input, options = {}) => {
    if (stopping) return { behavior: 'deny', message: 'The session is ending.' }
    if (toolName === 'AskUserQuestion') {
      const answer = await ask({ t: 'question', questions: input.questions ?? [] })
      if (!answer) return { behavior: 'deny', message: 'The session ended before an answer.' }
      return { behavior: 'allow', updatedInput: { ...input, answers: answer.answers ?? {}, ...(answer.response ? { response: answer.response } : {}) } }
    }
    const suggestions = options.suggestions ?? []
    const answer = await ask({ t: 'permission', tool: toolName, detail: toolDetail(toolName, input), canRemember: suggestions.length > 0 })
    if (!answer?.allow) return { behavior: 'deny', message: answer?.message || 'The user declined this.' }
    return { behavior: 'allow', updatedInput: input, ...(answer.always && suggestions.length ? { updatedPermissions: suggestions } : {}) }
  }

  const engine = await import(process.env.TAIL_ENGINE ? pathToFileURL(process.env.TAIL_ENGINE).href : '@anthropic-ai/claude-agent-sdk')
  const prefs = job.prefs ?? {}
  // Only when asked: the whole earlier chat goes back to Claude with every message, and a long one costs a lot.
  // A new chat still has the workspace (CLAUDE.md, docs, memory).
  const fork = prefs.resume === true ? latestChat(claudeDir) : null
  let stderr = ''
  const q = engine.query({
    prompt: prompts(),
    options: {
      cwd: work,
      env,
      settingSources: ['user', 'project', 'local'],
      // Unset ones keep what the workspace and the owner's preferences say. Every mode may be chosen later too.
      ...(MODES.includes(prefs.mode) ? { permissionMode: prefs.mode } : {}),
      ...(MODEL.test(prefs.model ?? '') ? { model: prefs.model } : {}),
      ...(EFFORTS.includes(prefs.effort) ? { effort: prefs.effort } : {}),
      allowDangerouslySkipPermissions: true,
      mcpServers: setup.mcpServers,
      // The latest chat's history, in a file of its own: a PC may still have that chat open (two writers lose lines).
      ...(fork ? { resume: fork, forkSession: true } : {}),
      canUseTool,
      stderr: line => (stderr = (stderr + line).slice(-4000)),
    },
  })

  const conversation = (async () => {
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init')
        // The models this account may use, for the terminal's picker.
        q.supportedModels?.().then(list => emit({ t: 'models', list: list.map(x => ({ value: x.value, name: x.displayName ?? x.value })) }), () => {})
      for (const e of eventsOf(m)) {
        if (LOGIN.test(e.text ?? '')) loginProblem = true
        emit(e)
      }
      if (m.type !== 'result') continue
      busy = false
      // Claude asking for /login: the token in the profile was not accepted. /login cannot work here, say what to do.
      if (loginProblem) await emit({ t: 'login' })
      loginProblem = false
      await reportFiles().catch(() => {})
      try {
        const version = await pushNow(job2push(false))
        if (version) await emit({ t: 'saved', seq: version.seq })
      } catch (error) {
        await emit({ t: 'error', text: `version not saved: ${error.message}` })
      }
      lastActivity = Date.now()
    }
  })().catch(async error => {
    if (stopping) return
    if (LOGIN.test(`${error.message} ${stderr}`)) await emit({ t: 'login' })
    await emit({ t: 'error', text: short(`${error.message}${stderr ? `\n${stderr.trim()}` : ''}`, 2000) })
    stopping = true
  })

  // Keeps the lock while the session lives; a PC that took it meanwhile is said once.
  let lockLost = false
  const lockTimer = setInterval(() => {
    api.lock(job.workspace.id, false).then(
      () => (lockLost = false),
      error => {
        if (error instanceof ApiError && error.status === 409 && !lockLost) {
          lockLost = true
          emit({ t: 'status', state: 'lock_lost', text: error.body?.lock?.device_name ?? null })
        }
      },
    )
  }, LOCK_EVERY_MS)

  // The inbox: messages from the owner's browser, checked like the PC's commands (sealed with the key, for this
  // session, not expired, used once).
  let after = 0
  ;(async () => {
    while (!stopping) {
      let got
      try {
        got = await call('GET', `/api/remote-relay/${encodeURIComponent(sid)}/inbox?after=${after}`, undefined, 65_000)
      } catch (error) {
        if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status)) stopping = true
        else await sleep(3000)
        continue
      }
      for (const { seq, box } of got.messages) {
        after = Math.max(after, seq)
        let m
        try {
          m = await openCommand(key, box)
        } catch {
          continue
        }
        if (m.session !== sid || !(m.exp > Date.now()) || typeof m.nonce !== 'string' || used.has(m.nonce)) continue
        used.add(m.nonce)
        lastActivity = Date.now()
        if (m.type === 'prompt' && typeof m.text === 'string' && m.text.trim()) {
          await emit({ t: 'user', text: m.text.slice(0, 100_000) })
          queue.push(m.text.slice(0, 100_000))
          nudge()
        }
        if (m.type === 'interrupt') q.interrupt?.().catch(() => {})
        if (m.type === 'file' && typeof m.id === 'string') sendFile(m.path, m.id.slice(0, 64)).catch(error => emit({ t: 'file_error', id: m.id, path: m.path, code: 'failed', text: error.message }))
        if (m.type === 'set') {
          try {
            if (MODES.includes(m.mode)) await q.setPermissionMode(m.mode)
            if (MODEL.test(m.model ?? '')) await q.setModel(m.model)
            if (EFFORTS.includes(m.effort)) await q.applyFlagSettings({ effortLevel: m.effort })
            await emit({ t: 'set', mode: MODES.includes(m.mode) ? m.mode : undefined, model: MODEL.test(m.model ?? '') ? m.model : undefined, effort: EFFORTS.includes(m.effort) ? m.effort : undefined })
          } catch (error) {
            await emit({ t: 'error', text: `could not change it: ${error.message}` })
          }
        }
        if (m.type === 'answer' && pending.has(m.id)) {
          const p = pending.get(m.id)
          pending.delete(m.id)
          emit({ t: 'answered', id: m.id, allow: m.allow ?? null, answers: m.answers ?? null })
          p.resolve(m)
        }
      }
      if (got.stop) stopping = true
    }
  })()

  const idleMs = Math.max(1, job.idle_minutes ?? 30) * 60_000
  while (!stopping) {
    if (!busy && !queue.length && !pending.size && Date.now() - lastActivity > idleMs) {
      await emit({ t: 'status', state: 'idle' })
      stopping = true
    } else await sleep(500)
  }
  // Ending: what waits for an answer is declined, a turn in progress is interrupted, the input stream closes.
  for (const p of pending.values()) p.resolve(null)
  pending.clear()
  if (busy) await q.interrupt?.().catch(() => {})
  nudge()
  await Promise.race([conversation, sleep(30_000)])
  clearInterval(lockTimer)
  await emit({ t: 'status', state: 'saving' })
  try {
    const version = await pushNow(job2push(true))
    await emitNow({ t: 'status', state: 'ended', seq: version?.seq ?? null })
  } catch (error) {
    if (!(error instanceof Unreachable)) await emitNow({ t: 'error', text: `last version not saved: ${error.message}` }).catch(() => {})
    throw error
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().then(
    () => process.exit(0),
    error => {
      say(error.message)
      process.exit(1)
    },
  )
