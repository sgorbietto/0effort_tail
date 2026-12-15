// Claude Code prefixes plugin commands with the plugin name (/0effort-tail:tail). The short /tail is a user
// command; it runs a launcher in ~/.config/0effort-tail that finds the installed plugin each time, so an update
// (a new folder) never leaves it pointing at a version that is gone, and a broken install says how to repair it.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { configDir } from './config.js'
import { nodeCommand } from './permission.js'

const MARK = '<!-- written by the 0effort-tail plugin; delete it after uninstalling the plugin -->'
const fwd = path => path.split(String.fromCharCode(92)).join('/')

export const commandFile = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'commands', 'tail.md')
export const launcherFile = () => join(configDir(), 'tail.mjs')
export const REPAIR = 'npx -y --allow-git=all github:sgorbietto/0effort_tail update'

/** The launcher: the plugin Claude Code says is installed, else the one that wrote it, else how to repair. */
const launcher = fallback => `// ${MARK}
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const claude = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
let roots = []
try {
  const all = JSON.parse(readFileSync(join(claude, 'plugins', 'installed_plugins.json'), 'utf8')).plugins['0effort-tail@0effort-tail'] ?? []
  roots = all.map(p => p.installPath)
} catch {}
const cli = [...roots, ${JSON.stringify(fallback)}].map(r => r && join(r, 'client', 'cli.js')).find(f => f && existsSync(f))
if (cli) await import(pathToFileURL(cli).href)
else {
  console.log('tail: the 0effort-tail plugin is missing or broken on this PC — in a terminal run: ${REPAIR}, then restart Claude')
  process.exitCode = 1
}
`

const command = () => `---
description: Sync this workspace with your Tail Server (/tail help lists the commands)
argument-hint: help, or a command
allowed-tools: Bash(${nodeCommand()}:*)
disable-model-invocation: true
---
${MARK}

!\`${nodeCommand()} "${fwd(launcherFile())}" --detach $ARGUMENTS\`

Reply with exactly the line above and nothing else.
`

const writeIfChanged = (file, text) => {
  let now = null
  try {
    now = readFileSync(file, 'utf8')
  } catch {}
  if (now === text) return false
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return true
}

/** 'written', 'current', or 'foreign' (a /tail of the user's own, never touched; the launcher is written anyway). */
export function writeTailCommand(pluginRoot) {
  const wroteLauncher = writeIfChanged(launcherFile(), launcher(pluginRoot))
  let now = null
  try {
    now = readFileSync(commandFile(), 'utf8')
  } catch {}
  if (now !== null && !now.includes(MARK)) return 'foreign'
  return writeIfChanged(commandFile(), command()) || wroteLauncher ? 'written' : 'current'
}
