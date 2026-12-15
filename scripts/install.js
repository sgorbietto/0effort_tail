#!/usr/bin/env node
// npx -y --allow-git=all github:sgorbietto/0effort_tail pair <server> [code]   (a new PC)
// npx -y --allow-git=all github:sgorbietto/0effort_tail update                  (a PC already linked)
// Installs what this PC is missing (the 0effort-tail plugin, ponytail, restic) and updates what is there, then
// (pair) links it to the Tail Server. Everything is per OS user: their ~/.claude and ~/.config/0effort-tail.

import { exec, execFile } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { writeTailCommand } from '../client/command.js'
import { writePointPermission } from '../client/permission.js'
import { readDevice } from '../client/config.js'
import { deviceName, pair } from '../client/pair.js'
import { resticBin } from '../client/restic.js'

const PLUGINS = [
  { id: '0effort-tail@0effort-tail', marketplace: '0effort-tail', source: () => (process.env.TAIL_MARKETPLACE ?? 'sgorbietto/0effort_tail').replace(/[/\\]+$/, '') },
  { id: 'ponytail@ponytail', marketplace: 'ponytail', source: () => 'dietrichgebert/ponytail', any: 'ponytail@' },
]
const USAGE = 'usage: npx -y --allow-git=all github:sgorbietto/0effort_tail pair <server> [code] | update'

export class InstallError extends Error {}

/** Runs the Claude Code CLI. On Windows `claude` may be a .cmd: one quoted command line through the shell. */
export function runClaude(args, { claude = 'claude' } = {}) {
  const options = { windowsHide: true, timeout: 300_000, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } }
  return new Promise((resolve, reject) => {
    const done = (error, stdout, stderr) =>
      error ? reject(Object.assign(error, { detail: (stderr || stdout || error.message).trim().split('\n').pop() })) : resolve(stdout)
    // An .exe (native install, editor extension) runs directly; a bare `claude` may be a .cmd that needs cmd.exe.
    if (process.platform !== 'win32' || claude.toLowerCase().endsWith('.exe')) return execFile(claude, args, options, done)
    // Through cmd.exe: only plain arguments (names, owner/repo, a folder) may reach it.
    const bad = args.find(a => !/^[\w@.:/\\ -]+$/.test(a))
    if (bad) return reject(Object.assign(new Error(`unsafe argument ${JSON.stringify(bad)}`), { detail: 'unsafe argument' }))
    exec([claude, ...args].map(a => `"${a}"`).join(' '), options, done)
  })
}

// Claude Code also comes inside editor extensions, with its own binary and no `claude` on the PATH.
const EDITORS = [
  ['VS Code', '.vscode'],
  ['VS Code Insiders', '.vscode-insiders'],
  ['VSCodium', '.vscode-oss'],
  ['Cursor', '.cursor'],
  ['Windsurf', '.windsurf'],
  ['VS Code remote', '.vscode-server'],
  ['Cursor remote', '.cursor-server'],
]
const EXE = process.platform === 'win32' ? 'claude.exe' : 'claude'
const versionOf = name => (name.match(/(\d+)\.(\d+)\.(\d+)/) ?? [0, 0, 0, 0]).slice(1).map(Number)
const byVersion = (a, b) => {
  const [x, y] = [versionOf(a), versionOf(b)]
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/** Every Claude Code binary on this PC besides `claude` on the PATH: the native install and editor extensions. */
export function findClaude({ home = homedir() } = {}) {
  const found = []
  const native = join(home, '.local', 'bin', EXE)
  if (existsSync(native)) found.push({ label: 'Claude Code (native install)', path: native })
  for (const [label, dir] of EDITORS) {
    let names = []
    try {
      names = readdirSync(join(home, dir, 'extensions')).filter(n => n.startsWith('anthropic.claude-code-'))
    } catch {
      continue
    }
    const latest = names.sort(byVersion).at(-1)
    const bin = latest && join(home, dir, 'extensions', latest, 'resources', 'native-binary', EXE)
    if (bin && existsSync(bin)) found.push({ label: `Claude Code in ${label}`, path: bin })
  }
  return found
}

/** The Claude Code to install with: `claude` on the PATH, or one found on the PC; null when there is none. */
async function locateClaude(log) {
  const candidates = []
  try {
    await runClaude(['--version'])
    candidates.push({ label: 'Claude Code (terminal)', path: 'claude' })
  } catch {}
  candidates.push(...findClaude().filter(c => !candidates.some(d => d.path === c.path)))
  if (candidates.length === 0) return null
  // Every Claude Code of this OS user shares ~/.claude/plugins: installing with one installs for all of them.
  const picked = candidates[0]
  log(`tail: using ${picked.label}`)
  return args => runClaude(args, { claude: picked.path })
}

const tooOld = version => {
  const [major, minor] = version.split('.').map(Number)
  return major < 22 || (major === 22 && minor < 13)
}

/** A yes/no question when someone is at the keyboard; without one, the command line already said what to do. */
async function ask(question) {
  if (!process.stdin.isTTY) return true
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise(resolve => rl.question(question, resolve))
  rl.close()
  return /^(y|yes|s|si|sì)$/i.test(answer.trim())
}

export async function install({
  argv,
  log = console.log,
  nodeVersion = process.versions.node,
  claude,
  pairPc = pair,
  restic = resticBin,
  exists = existsSync,
  confirm = ask,
  user = userInfo().username,
}) {
  const [command, server, code] = argv
  if (!(command === 'pair' && server) && command !== 'update') throw new InstallError(USAGE)
  if (tooOld(nodeVersion)) throw new InstallError(`Node ${nodeVersion} is too old: install Node 22.13 or newer from https://nodejs.org`)
  const missing = 'install Claude Code first, in a terminal or as the VS Code / Cursor / Windsurf extension: https://code.claude.com'
  claude ??= await locateClaude(log)
  if (!claude) throw new InstallError(missing)
  try {
    await claude(['--version'])
  } catch {
    throw new InstallError(missing)
  }
  const step = async (what, args) => {
    try {
      await claude(args)
    } catch (error) {
      throw new InstallError(`${what} failed: ${error.detail ?? error.message}`)
    }
  }
  log(`tail: installing for the user ${user} of this PC (${homedir()}): each user of a PC has a Tail of their own`)
  const list = async () => JSON.parse(await claude(['plugin', 'list', '--json']))
  const installed = (await list()).map(p => p.id)
  const markets = JSON.parse(await claude(['plugin', 'marketplace', 'list', '--json'])).map(m => m.name)
  for (const p of PLUGINS) {
    const have = installed.find(id => id === p.id || (p.any && id.startsWith(p.any)))
    if (have) {
      // Running this again is how a PC is updated: the marketplace first (it has the new version), then the plugin.
      const market = have.split('@')[1]
      await step(`updating the ${market} marketplace`, ['plugin', 'marketplace', 'update', market])
      await step(`updating ${have}`, ['plugin', 'update', have])
      log(`tail: ${have.split('@')[0]} up to date`)
      continue
    }
    if (!markets.includes(p.marketplace)) await step(`adding the ${p.marketplace} marketplace`, ['plugin', 'marketplace', 'add', p.source()])
    await step(`installing ${p.id}`, ['plugin', 'install', p.id])
    log(`tail: installed ${p.id.split('@')[0]}`)
  }
  let root = (await list()).find(p => p.id === PLUGINS[0].id)?.installPath
  // Claude Code can list a plugin whose folder is gone: none of its hooks run and /tail fails. It is put back.
  if (root && !exists(root)) {
    await step(`repairing ${PLUGINS[0].id}`, ['plugin', 'uninstall', PLUGINS[0].id])
    await step(`repairing ${PLUGINS[0].id}`, ['plugin', 'install', PLUGINS[0].id])
    root = (await list()).find(p => p.id === PLUGINS[0].id)?.installPath
    log('tail: repaired 0effort-tail (its folder was missing)')
  }
  if (root && writeTailCommand(root) === 'foreign') log('tail: you already have a /tail command of your own: use /0effort-tail:tail')
  if (root) writePointPermission(root)
  await restic()
  log('tail: restic ready')
  if (command === 'update') return log('tail: up to date — close and reopen Claude (or reload the editor window) to use it')
  const linked = readDevice()
  if (linked && !(await confirm(`tail: the user ${user} is already linked to ${linked.server} as ${linked.name}. Link again? [y/N] `)))
    return log('tail: the existing link is kept')
  if (code) log('tail: waiting for you to approve this PC in the browser')
  await pairPc({
    server,
    code,
    name: deviceName(),
    onCode: (shown, url, fingerprint) =>
      log(url ? `tail: open ${url} to approve this PC (code ${shown}, fingerprint ${fingerprint})` : `tail: the approve page must show the fingerprint ${fingerprint}`),
  })
  const device = readDevice()
  log(`tail: paired with ${device.server} as ${device.name} — open Claude in a folder and run /tail add`)
}

const isMain = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  try {
    await install({ argv: process.argv.slice(2) })
  } catch (error) {
    console.log(`tail: ${error.message}`)
    process.exitCode = 1
  }
}
