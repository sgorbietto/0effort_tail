// Claude creates restore points itself before risky changes: it may run exactly one command without asking,
// `node "<plugin>/client/cli.js" point …` (Node by its full path on Windows). Only that entry of ~/.claude/settings.json is ours; nothing else is touched.

import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const settingsFile = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json')

const slashes = path => path.split(String.fromCharCode(92)).join('/')

/** How Tail's commands start Node. On Windows the absolute path: Claude Code opened before Node was installed keeps
 * a PATH without it, and nothing of Tail would run until every editor window is closed. */
export const nodeCommand = () => (process.platform === 'win32' ? `"${slashes(process.execPath)}"` : 'node')

/** The exact command Claude runs for a restore point, with forward slashes (Git Bash and PowerShell both take them). */
export const pointCommand = (pluginRoot = fileURLToPath(new URL('..', import.meta.url))) =>
  `${nodeCommand()} "${slashes(pluginRoot).replace(/\/+$/, '')}/client/cli.js" point`

const OURS = /^Bash\((node|"[^"]+") ".*\/client\/cli\.js" point:\*\)$/

/** Keeps one allow rule for the restore point command and, on Windows, TAIL_NODE (the hooks start Node with it: Claude
 * Code applies `env` even to sessions already open): 'written', 'current', or 'unreadable' (left alone). */
export function writePointPermission(pluginRoot) {
  const file = settingsFile()
  let settings = {}
  try {
    const text = readFileSync(file, 'utf8')
    settings = text.trim() ? JSON.parse(text) : {}
  } catch (error) {
    if (error.code !== 'ENOENT') return 'unreadable' // a file we cannot read is never rewritten
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 'unreadable'
  const rule = `Bash(${pointCommand(pluginRoot)}:*)`
  const allow = Array.isArray(settings.permissions?.allow) ? settings.permissions.allow : []
  const node = process.platform === 'win32' ? slashes(process.execPath) : undefined
  if (allow.includes(rule) && allow.filter(r => OURS.test(r)).length === 1 && settings.env?.TAIL_NODE === node) return 'current'
  settings.permissions = { ...settings.permissions, allow: [...allow.filter(r => !OURS.test(r)), rule] }
  if (node) settings.env = { ...settings.env, TAIL_NODE: node }
  mkdirSync(dirname(file), { recursive: true })
  // Claude Code reads this file at any moment: a whole new file replaces it, never a half-written one.
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temp, JSON.stringify(settings, null, 2) + '\n')
  renameSync(temp, file)
  return 'written'
}

/** The line Claude reads at the start of a session in a workspace. */
export const pointRule = pluginRoot =>
  `tail: before a risky change in this workspace (database migrations, wide refactors, mass deletions, rewriting git history, major dependency upgrades) create a restore point first: ${pointCommand(pluginRoot)} "<short reason>"`
