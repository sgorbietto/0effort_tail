import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { applyEnvironment, readEnvironment } from '../../client/environment.js'
import { takeNotices } from '../../client/notices.js'
import { tmp } from '../helpers/tmp.js'

function claude(t, { enabled = {}, markets = {}, mcp = {}, projects = {} }) {
  const dir = tmp(t, 'tail-claude-')
  const before = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.TAIL_CONFIG_DIR = tmp(t)
  t.after(() => (process.env.CLAUDE_CONFIG_DIR = before))
  mkdirSync(join(dir, 'plugins'), { recursive: true })
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ enabledPlugins: enabled }))
  writeFileSync(join(dir, 'plugins', 'known_marketplaces.json'), JSON.stringify(markets))
  writeFileSync(join(dir, '.claude.json'), JSON.stringify({ mcpServers: mcp, projects }))
  return dir
}

test('the environment records plugins with their marketplace source and MCP servers by name only', t => {
  const ws = tmp(t)
  claude(t, {
    enabled: { 'ponytail@ponytail': true, 'mine@local': true, 'off@ponytail': false },
    markets: { ponytail: { source: { source: 'github', repo: 'dietrichgebert/ponytail' } }, local: { source: { source: 'directory', path: 'C:/x' } } },
    mcp: { github: { command: 'npx', env: { GITHUB_TOKEN: 'ghp_secret' } } },
    projects: { [ws.split(String.fromCharCode(92)).join('/')]: { mcpServers: { db: { url: 'https://user:pw@db' } } } },
  })
  const env = readEnvironment(ws)
  assert.deepEqual(env, {
    plugins: [{ id: 'ponytail@ponytail', source: { source: 'github', repo: 'dietrichgebert/ponytail' } }, { id: 'mine@local' }],
    mcp: ['db', 'github'],
  })
  assert.ok(!JSON.stringify(env).includes('secret') && !JSON.stringify(env).includes('pw@'), 'no secret ever recorded')
})

test('on another PC, missing plugins are proposed through settings.local.json and missing MCP named once', t => {
  const ws = tmp(t)
  mkdirSync(join(ws, '.claude'))
  writeFileSync(join(ws, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }))
  claude(t, { enabled: { 'ponytail@ponytail': true }, markets: { ponytail: { source: { source: 'github', repo: 'dietrichgebert/ponytail' } } } })
  const env = {
    plugins: [{ id: 'ponytail@ponytail' }, { id: 'superpowers@sp', source: { source: 'github', repo: 'obra/superpowers' } }],
    mcp: ['github'],
  }
  assert.deepEqual(applyEnvironment(ws, env, 'PC-W'), ['superpowers@sp'])
  assert.deepEqual(JSON.parse(readFileSync(join(ws, '.claude', 'settings.local.json'), 'utf8')), {
    permissions: { allow: ['Bash(ls)'] },
    enabledPlugins: { 'superpowers@sp': true },
    extraKnownMarketplaces: { sp: { source: { source: 'github', repo: 'obra/superpowers' } } },
  })
  assert.deepEqual(takeNotices(), ['tail: MCP servers used on PC-W are not set up on this PC: github — add them with "claude mcp add" (tail never copies their tokens)'])
  applyEnvironment(ws, env, 'PC-W')
  assert.deepEqual(takeNotices(), [], 'said once')
})

test('a version from an older plugin, with no environment, changes nothing', t => {
  const ws = tmp(t)
  claude(t, {})
  assert.deepEqual(applyEnvironment(ws, null), [])
  assert.deepEqual(applyEnvironment(ws, { plugins: [], mcp: [] }), [])
})
