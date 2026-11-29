// The Claude environment a workspace was used with: plugins (and where their marketplace comes from) and the names
// of the MCP servers. Recorded with each version; on a restore, missing plugins are proposed by Claude Code itself
// (project settings) and missing MCP servers are named in one notice. MCP commands, variables, headers and URLs are
// never read: they can hold tokens.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { addNotice } from './notices.js'

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
// ~/.claude.json sits next to ~/.claude, or inside CLAUDE_CONFIG_DIR when that is set.
const claudeJson = () => (process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json'))

const readJson = file => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const samePath = (a, b) => {
  const norm = p => p.split(String.fromCharCode(92)).join('/').replace(/\/+$/, '')
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b)
}

function localState(localDir) {
  const settings = readJson(join(claudeDir(), 'settings.json')) ?? {}
  const enabled = Object.entries(settings.enabledPlugins ?? {}).filter(([, on]) => on === true).map(([id]) => id)
  const known = Object.keys(settings.enabledPlugins ?? {}) // on or off: a choice this PC already made
  const markets = readJson(join(claudeDir(), 'plugins', 'known_marketplaces.json')) ?? {}
  const global = readJson(claudeJson()) ?? {}
  const project = Object.entries(global.projects ?? {}).find(([path]) => samePath(path, localDir))?.[1] ?? {}
  const mcp = [...new Set([...Object.keys(global.mcpServers ?? {}), ...Object.keys(project.mcpServers ?? {})])]
  return { enabled, known, markets, mcp }
}

/**
 * Only what reproduces a marketplace and cannot hold a secret: github owner/repo, or a git address without user,
 * password or query. Anything else (a folder on this PC, an URL with headers or a token) names the plugin only.
 */
function safeSource(source) {
  if (!source || typeof source !== 'object') return null
  const pick = (...keys) => Object.fromEntries(keys.filter(k => typeof source[k] === 'string').map(k => [k, source[k]]))
  if (source.source === 'github' && typeof source.repo === 'string') return { source: 'github', ...pick('repo', 'ref', 'path') }
  if (source.source === 'git' && typeof source.url === 'string') {
    try {
      const u = new URL(source.url)
      if (u.username || u.password || u.search) return null
    } catch {
      if (!/^[\w.-]+@[\w.-]+:[\w./-]+$/.test(source.url)) return null // scp-like git@host:owner/repo.git
    }
    return { source: 'git', ...pick('url', 'ref', 'path') }
  }
  return null
}

/** What this PC's Claude uses for `localDir`: {plugins: [{id, source?}], mcp: [names]}. */
export function readEnvironment(localDir) {
  const { enabled, markets, mcp } = localState(localDir)
  const plugins = enabled.map(id => {
    const source = safeSource(markets[id.split('@')[1]]?.source)
    return source ? { id, source } : { id }
  })
  return { plugins, mcp: mcp.sort() }
}

/**
 * Brings the recorded environment to this PC for `localDir`: missing plugins into .claude/settings.local.json
 * (Claude Code offers to install them when the folder opens; never committed), missing MCP servers in one notice.
 * Returns the ids of the plugins proposed.
 */
export function applyEnvironment(localDir, env, from = 'another PC') {
  if (!env || typeof env !== 'object') return []
  const { known, markets, mcp } = localState(localDir)
  const missing = (env.plugins ?? []).filter(p => typeof p?.id === 'string' && !known.includes(p.id))
  if (missing.length) {
    const file = join(localDir, '.claude', 'settings.local.json')
    const local = readJson(file) ?? {}
    local.enabledPlugins = { ...local.enabledPlugins }
    local.extraKnownMarketplaces = { ...local.extraKnownMarketplaces }
    for (const p of missing) {
      local.enabledPlugins[p.id] = true
      const market = p.id.split('@')[1]
      const source = safeSource(p.source)
      if (source && market && !markets[market]) local.extraKnownMarketplaces[market] = { source }
    }
    if (Object.keys(local.extraKnownMarketplaces).length === 0) delete local.extraKnownMarketplaces
    mkdirSync(join(localDir, '.claude'), { recursive: true })
    writeFileSync(file, JSON.stringify(local, null, 2) + '\n')
  }
  const lacking = (env.mcp ?? []).filter(name => typeof name === 'string' && !mcp.includes(name))
  if (lacking.length)
    addNotice(`tail: MCP servers used on ${from} are not set up on this PC: ${lacking.join(', ')} — add them with "claude mcp add" (tail never copies their tokens)`, `mcp:${localDir}:${lacking.join(',')}`)
  return missing.map(p => p.id)
}

export const SESSION_ENV = 'tail-session.json'

/**
 * What a remote session needs to work as on this PC: the plugins this user has on (with their marketplace), the MCP
 * servers of this user and of this folder, in full, and Claude's preferences (permissions, model, effort). It holds the
 * MCP servers' tokens, so it lives only in this workspace's Claude dir, travelling inside the encrypted version; a
 * remote session reads it and is destroyed at the end. The workspace's own settings and .mcp.json are its files already.
 */
export function writeSessionEnv(localDir, workspaceClaudeDir) {
  if (process.env.TAIL_REMOTE_SESSION === '1') return // the remote session keeps the PC's, never its own
  const settings = readJson(join(claudeDir(), 'settings.json')) ?? {}
  const markets = readJson(join(claudeDir(), 'plugins', 'known_marketplaces.json')) ?? {}
  const global = readJson(claudeJson()) ?? {}
  const project = Object.entries(global.projects ?? {}).find(([path]) => samePath(path, localDir))?.[1] ?? {}
  const plugins = Object.entries(settings.enabledPlugins ?? {})
    .filter(([, on]) => on === true)
    .map(([id]) => ({ id, source: markets[id.split('@')[1]]?.source ?? null }))
  const keep = Object.fromEntries(['permissions', 'model', 'effortLevel'].filter(k => k in settings).map(k => [k, settings[k]]))
  const text = JSON.stringify({ plugins, mcpServers: { ...global.mcpServers, ...project.mcpServers }, settings: keep }, null, 2)
  const file = join(workspaceClaudeDir, SESSION_ENV)
  let before = null
  try {
    before = readFileSync(file, 'utf8')
  } catch {}
  if (before === text) return // unchanged: no new file in the next version
  mkdirSync(workspaceClaudeDir, { recursive: true })
  writeFileSync(file, text, { mode: 0o600 })
}
