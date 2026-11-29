// tail <command>: one line of output each, so it costs Claude almost nothing to read.

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

import { LOCK_TTL_MS } from '../shared/protocol.js'
import { ApiError, Unreachable, createApi, readForgotten } from './api.js'
import { configDir, folderKey, readDevice, readWorkspaces, writeAtomic, writeWorkspaces } from './config.js'
import { findWorkspace, hhmm, loadContext, spawnDetached } from './context.js'
import { pair, present } from './pair.js'
import { claudeProjectDir } from './paths.js'
import { catchUp, pull, restoreVersion, saveLocalWork } from './pull.js'
import { drainQueue, enqueue, lockTakenByCommand, manifestName, pushNow, readManifest, versionSelection } from './push.js'
import { takeNotices } from './notices.js'
import { isGit } from './select.js'
import { markRead } from './usage.js'
import { pointCommand } from './permission.js'
import { listLine, sshRun } from './ssh.js'

/** /tail help: one line per command, answered by the prompt hook without a turn of Claude. */
const HELP = [
  'tail: commands',
  '/tail list — your workspaces: ID, name, latest version, which PC has it',
  '/tail status — this workspace: latest version, lock, queue',
  '/tail add [--mode full|claude-untracked|claude] — makes this folder a workspace',
  '/tail take [--id ID] — continue here: the lock and the latest version (with --id: into this folder when empty, else a subfolder)',
  '/tail release — gives the lock back',
  '/tail restore [--id ID] [version] [folder] — a version back into a folder',
  '/tail point "why" — a restore point, now',
  '/tail pair <server> [code] — links this PC to a Tail Server',
  '/tail ssh [server -- command] — runs a command on a server the admin gave this workspace (a one-hour certificate)',
  '/tail help — this list',
].join('\n')
const USAGE = 'tail: unknown command — /tail help lists them'

function option(args, name) {
  const i = args.indexOf(name)
  if (i === -1) return undefined
  const [, value] = args.splice(i, 2)
  return value
}

async function context() {
  const ctx = await loadContext()
  if (!ctx) throw new Error('this PC is not paired — run "/tail pair <server> [code]"')
  return ctx
}

async function mapped(cwd) {
  const entry = findWorkspace(cwd)
  if (entry) return entry
  // Claude often works from a subfolder (it cd's into a project): the workspace is the mapped folder holding it.
  const holder = Object.keys(readWorkspaces())
    .filter(dir => cwd.toLowerCase().startsWith(dir.toLowerCase() + sep))
    .sort((a, b) => b.length - a.length)[0]
  if (holder) return findWorkspace(holder)
  // The usual slip: a take --id put it in a subfolder of this one, and Claude is still open here.
  const sub = Object.keys(readWorkspaces()).find(dir => dirname(dir).toLowerCase() === cwd.toLowerCase())
  if (sub) throw new Error(`this folder is not a workspace, ${sub} is — open Claude in that folder`)
  throw new Error('this folder is not a workspace — run "/tail add", or "/tail take --id <ID>" for a saved one (IDs: /tail list)')
}

/** A workspace by its ID (or internal id), with a message people can act on when there is none. */
async function workspaceById(ctx, id) {
  try {
    return await ctx.api.workspace(id)
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) throw new Error(`no workspace with ID ${id.toUpperCase()} — /tail list shows them`)
    throw error
  }
}

const queueSize = () => {
  try {
    return readdirSync(join(configDir(), 'queue')).filter(n => n.endsWith('.json')).length
  } catch {
    return 0
  }
}

/** take --id in a folder that is no workspace: it becomes that workspace on this PC, at its latest version. */
async function continueHere(ctx, cwd, ws) {
  // The folder this workspace was in before it went to the trash: it takes it up again, local work kept first.
  const before = readForgotten()[cwd]
  if (before?.id === ws.id) {
    const map = readWorkspaces()
    map[cwd] = before
    writeWorkspaces(map)
    const forgotten = readForgotten()
    delete forgotten[cwd]
    writeAtomic('forgotten.json', JSON.stringify(forgotten))
    return COMMANDS.take(cwd, [])
  }
  const [elsewhere, old] = Object.entries(readWorkspaces()).find(([, e]) => e.id === ws.id) ?? []
  if (elsewhere && existsSync(elsewhere))
    throw new Error(`this workspace already is on this PC in ${elsewhere} — open Claude there, or "/tail restore --id ${ws.code}" here for a copy`)
  if (elsewhere) {
    // Its folder is gone: moved here (its files and chats come along), or deleted (a fresh take, its chats stay put).
    if (movedHere(cwd, elsewhere, ws.id)) {
      adopt(cwd, elsewhere, old)
      return COMMANDS.take(cwd, [])
    }
    const map = readWorkspaces()
    delete map[elsewhere]
    writeWorkspaces(map)
  }
  // Into this folder when it is empty (made for it, Claude already open here); else into a subfolder named after it,
  // so nothing here is touched.
  const here = emptyish(cwd)
  const dir = here ? cwd : workspaceFolder(cwd, ws)
  if (!here && existsSync(dir) && readdirSync(dir).length > 0)
    throw new Error(`${dir} already exists and is not empty — move it away, or "/tail restore --id ${ws.code}" adds a copy of the files into it`)
  await ctx.api.lock(ws.id, true)
  mkdirSync(dir, { recursive: true })
  const claudeDir = claudeProjectDir(dir)
  mkdirSync(claudeDir, { recursive: true })
  const map = readWorkspaces()
  map[dir] = { id: ws.id, lastSeq: 0, claudeDir }
  writeWorkspaces(map)
  markRead(claudeDir)
  const note = ws.latest ? await restoreVersion({ localDir: dir, ws, claudeDir, deps: ctx, deletions: here ? false : undefined }) : ''
  const next = here
    ? 'type /resume and pick its latest chat (this one goes away by itself)'
    : 'open Claude in that folder and /resume its latest chat'
  return `tail: ${ws.name} (${ws.code}) is now in ${dir} · v${ws.latest?.seq ?? 0} · you have the lock — ${next}${note}`
}

/** What an empty folder may still hold: Windows' and Claude's own files. */
const LEFTOVERS = ['.claude', 'desktop.ini', 'thumbs.db', '.ds_store']
const emptyish = dir => readdirSync(dir).every(name => LEFTOVERS.includes(name.toLowerCase()))

const under = (path, dir) => path.toLowerCase().startsWith(dir.toLowerCase() + sep)
const rebase = (path, from, to) => (under(path, from) ? to + path.slice(from.length) : path)

/** The workspace's gone folder `from` was moved to `cwd`: at least half of what this PC last synced from it is here. */
function movedHere(cwd, from, id) {
  const files = Object.keys(readManifest(id) ?? {}).filter(path => under(path, from))
  return files.length > 0 && files.filter(path => existsSync(rebase(path, from, cwd))).length * 2 >= files.length
}

/** A moved workspace folder: its entry, its sync manifest and its Claude chats and memory follow it to `cwd`. */
function adopt(cwd, from, entry) {
  const oldClaude = entry.claudeDir ?? claudeProjectDir(from)
  const claudeDir = claudeProjectDir(cwd)
  moveInto(oldClaude, claudeDir)
  const map = readWorkspaces()
  delete map[from]
  map[cwd] = { ...entry, claudeDir }
  writeWorkspaces(map)
  const manifest = readManifest(entry.id)
  if (manifest) {
    const moved = Object.entries(manifest).map(([path, v]) => [rebase(rebase(path, from, cwd), oldClaude, claudeDir), v])
    writeAtomic(manifestName(entry.id), JSON.stringify(Object.fromEntries(moved)))
  }
}

/** Moves what `from` holds into `to`; a name already in `to` stays as it is there. */
function moveInto(from, to) {
  if (!existsSync(from) || from.toLowerCase() === to.toLowerCase()) return
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    const [src, dst] = [join(from, name), join(to, name)]
    if (!existsSync(dst)) renameSync(src, dst)
    else if (statSync(src).isDirectory() && statSync(dst).isDirectory()) moveInto(src, dst)
  }
  try {
    rmdirSync(from) // only when all of it moved
  } catch {}
}

/** The subfolder a workspace comes into: its name, with what Windows refuses in a folder name made a "-". */
export function workspaceFolder(parent, ws) {
  const name = ws.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '').trim()
  return folderKey(join(parent, name || ws.code))
}

const COMMANDS = {
  help: async () => HELP,

  async list(cwd) {
    const ctx = await context()
    const here = findWorkspace(cwd)?.id
    const all = await ctx.api.workspaces()
    if (all.length === 0) return 'tail: no workspaces yet — /tail add in a folder makes one'
    return all
      .map(w => `tail: ${w.code} · ${w.name} · v${w.latest_seq} · ${w.lock ? `in use on ${w.lock.device_name}` : 'free'}${w.id === here ? ' · this folder' : ''}`)
      .join('\n')
  },

  async status(cwd) {
    const ctx = await context()
    const entry = await mapped(cwd)
    const ws = await ctx.api.workspace(entry.id)
    const latest = ws.latest ? `v${ws.latest.seq} from ${ws.latest.device_name} ${new Date(ws.latest.created_at).toLocaleString()}` : 'v0'
    return `tail: ${ws.name} · ${latest} · lock: ${ws.lock?.device_name ?? 'free'} · queue: ${queueSize()}`
  },

  async add(cwd, args, { detach }) {
    const ctx = await context()
    const mapped = findWorkspace(cwd)
    if (mapped) {
      // Still a workspace on the server? One deleted for good (past the trash) answers 404 and is forgotten here.
      try {
        await ctx.api.workspace(mapped.id)
        throw new Error('this folder already is a workspace')
      } catch (error) {
        if (!(error instanceof ApiError) || ![404, 410].includes(error.status)) throw error
        const map = readWorkspaces()
        delete map[mapped.localDir]
        writeWorkspaces(map)
      }
    }
    const mode = option(args, '--mode') ?? (isGit(cwd) ? 'claude-untracked' : 'full')
    const ws = await ctx.api.createWorkspace({ name: option(args, '--name') ?? basename(cwd), mode })
    const claudeDir = claudeProjectDir(cwd)
    mkdirSync(claudeDir, { recursive: true })
    markRead(claudeDir)
    const map = readWorkspaces()
    map[cwd] = { id: ws.id, lastSeq: 0, claudeDir }
    writeWorkspaces(map)
    await ctx.api.lock(ws.id)
    enqueue({ localDir: cwd, workspaceId: ws.id, claudeDir })
    if (detach) {
      spawnDetached('drain.js')
      return `tail: added ${ws.name} (${mode}) · first version uploading`
    }
    await drainQueue()
    return `tail: added ${ws.name} (${mode}) · v${(await ctx.api.workspace(ws.id)).latest?.seq ?? 0}`
  },

  async take(cwd, args) {
    const ctx = await context()
    const id = option(args, '--id')
    const here = findWorkspace(cwd)
    if (!here && id) return continueHere(ctx, cwd, await workspaceById(ctx, id))
    const entry = await mapped(cwd)
    if (id && (await workspaceById(ctx, id)).id !== entry.id) throw new Error('this folder already is another workspace')
    await ctx.api.lock(entry.id, true)
    lockTakenByCommand(entry.id)
    const ws = await ctx.api.workspace(entry.id)
    const claudeDir = entry.claudeDir ?? claudeProjectDir(cwd)
    const { saved, note } = await catchUp({ localDir: entry.localDir, ws, claudeDir, deps: ctx })
    return `tail: you have the lock · v${ws.latest?.seq ?? 0} from ${ws.latest?.device_name ?? '—'}${saved}${note}`
  },

  /** The latest version into this folder, as when Claude opens, but without taking the lock (the editor extension). */
  async sync(cwd) {
    const ctx = await context()
    const entry = await mapped(cwd)
    const ws = await ctx.api.workspace(entry.id)
    const result = await pull({ localDir: entry.localDir, ws, claudeDir: entry.claudeDir ?? claudeProjectDir(cwd), deps: ctx })
    const notes = takeNotices()
    if (result === 'locked') return `tail: in use on ${ws.lock.device_name} — nothing taken`
    if (notes.length) return notes.join('\n')
    return result === 'restored' ? `tail: took v${ws.latest.seq} from ${ws.latest.device_name}` : `tail: up to date · v${ws.latest?.seq ?? 0}`
  },

  /** A restore point: a version now, with a name; Claude makes one itself before a risky change. */
  async point(cwd, args) {
    await context()
    const entry = await mapped(cwd)
    const label = args.join(' ').trim().slice(0, 120) || 'restore point'
    const claudeDir = entry.claudeDir ?? claudeProjectDir(cwd)
    const version = await pushNow({ localDir: entry.localDir, workspaceId: entry.id, claudeDir }, { label })
    return version.conflict
      ? `tail: restore point saved as safety copy v${version.seq} "${label}" (kept 24 hours: another PC has newer work)`
      : `tail: restore point v${version.seq} "${label}"`
  },

  async release(cwd) {
    const ctx = await context()
    await ctx.api.unlock((await mapped(cwd)).id)
    return 'tail: lock released'
  },

  async restore(cwd, args) {
    const ctx = await context()
    const given = option(args, '--id')
    // [version] [folder] in any order: a number is the version, anything else the folder (default: here when this
    // folder is that workspace, else a subfolder named after it).
    const isVersion = a => /^v?\d+$/i.test(a) // "12" or "v12", as list and status print it
    const seq = args.find(isVersion)?.replace(/^v/i, '')
    const folder = args.find(a => !isVersion(a))
    const here = findWorkspace(cwd)
    const known = (folder && findWorkspace(folderKey(resolve(cwd, folder)))) || here
    if (!given && !known) throw new Error('which workspace? — run "/tail restore --id <ID> [version] [folder]" (IDs: /tail list)')
    const ws = given ? await workspaceById(ctx, given) : await ctx.api.workspace(known.id)
    const target = folder ? folderKey(resolve(cwd, folder)) : here?.id === ws.id ? cwd : workspaceFolder(cwd, ws)
    const entry = findWorkspace(target)
    const id = ws.id
    const version = seq ? await ctx.api.version(id, seq) : ws.latest
    if (!version) throw new Error('this workspace has no version yet')
    const claudeDir = entry?.claudeDir ?? claudeProjectDir(target)
    // A folder of this workspace: its local work is saved first. Any other folder: files are added, none deleted.
    const saved = entry?.id === id ? await saveLocalWork(target, ws, claudeDir) : ''
    const foreign = entry?.id !== id && existsSync(target) && readdirSync(target).length > 0
    const note = await restoreVersion({ localDir: target, ws, claudeDir, version, deps: ctx, deletions: foreign ? false : undefined })
    return `tail: restored v${version.seq} into ${target}${saved}${note}`
  },

  /** Claude reaches a server: a one-hour certificate for a key made here. Exit code: the remote command's. */
  async ssh(cwd, args) {
    const device = readDevice()
    if (!device) throw new Error('this PC is not paired — run "/tail pair <server> [code]"')
    const entry = await mapped(cwd)
    const [server, ...rest] = args
    if (!server) {
      const api = createApi(device) // the list needs only the device token, not the workspace key
      return listLine((await api.workspace(entry.id)).ssh ?? [], pointCommand().replace(/ point$/, ' ssh'))
    }
    const command = (rest[0] === '--' ? rest.slice(1) : rest).join(' ')
    const { code, line } = await sshRun({ device, workspaceId: entry.id, server: server.toLowerCase(), command })
    process.exitCode = code
    return line
  },

  async pair(_cwd, [server, code], { detach }) {
    if (!server) throw new Error('which Tail Server? — run "/tail pair <server> [code]"')
    if (detach) {
      // Inside Claude a command may not wait for the browser: a detached child does, and leaves a notice.
      const pending = await present({ server, code })
      const id = randomBytes(8).toString('hex')
      writeAtomic('pairing.json', JSON.stringify({ id, ...pending }))
      spawnDetached('pair-wait.js', [id])
      return code
        ? `tail: approve ${pending.name} in the browser page that gave you the code — the page must show the fingerprint ${pending.fingerprint}`
        : `tail: open ${pending.base}/pair?code=${pending.presented.code} to approve this PC (code ${pending.presented.code}, fingerprint ${pending.fingerprint})`
    }
    await pair({
      server,
      code,
      onCode: (shown, url, fingerprint) =>
        console.log(url ? `tail: open ${url} to approve this PC (code ${shown}, fingerprint ${fingerprint})` : `tail: the approve page must show the fingerprint ${fingerprint}`),
    })
    return `tail: paired with ${readDevice().server} as ${readDevice().name}, account ${readDevice().account ?? '?'}`
  },
}

// --detach: run from Claude (/tail), where a command must not wait for a person.
const detach = process.argv.includes('--detach')
const [command = 'help', ...args] = process.argv.slice(2).filter(a => a !== '--detach')
try {
  if (!COMMANDS[command]) throw new Error(USAGE.slice('tail: '.length))
  const out = await COMMANDS[command](folderKey(process.cwd()), args, { detach })
  if (out !== undefined) console.log(out)
} catch (error) {
  const reason =
    error instanceof Unreachable
      ? 'Tail Server unreachable'
      : error instanceof ApiError && error.status === 410
        ? `${takeNotices().join(' ').replace(/^tail: /, '') || 'this workspace was removed from the Tail Server'}`
      : error instanceof ApiError && error.status === 409
        ? `in use on ${error.body.lock.device_name} since ${hhmm(error.body.lock.expires_at - LOCK_TTL_MS)}`
        : error.message
  console.log(`tail: ${reason}`)
  process.exitCode = 1
}
