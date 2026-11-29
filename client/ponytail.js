// Ponytail keeps a ledger per project folder (~/.config/ponytail/band/<folder>.csv, one row per session) and builds
// its board from them. The folder of a workspace differs between PCs, so each PC would only see its own sessions.
// At each push this PC's rows go into the Claude dir (synced with the version); at each restore every PC's rows come
// back into this PC's ledger, under this PC's folder. A session's row only grows, so the one with more turns wins.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SHARED = 'tail-ponytail.csv'
const bandDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'ponytail', 'band')

/** The fields of one CSV line ("quoted, with commas" and "" for a quote). */
export function fields(line) {
  const out = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') (cur += '"'), i++
      else if (c === '"') quoted = false
      else cur += c
    } else if (c === '"') quoted = true
    else if (c === ',') out.push(cur), (cur = '')
    else cur += c
  }
  out.push(cur)
  return out
}

const cell = v => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)

/** This folder's ledger: ponytail names it from the folder as Claude saw it, so any case of it ("c:" or "C:"). */
function ledgerOf(localDir) {
  const name = `${localDir.replace(/[^\w.-]/g, '_')}.csv`
  let found
  try {
    found = readdirSync(bandDir()).find(n => n.toLowerCase() === name.toLowerCase())
  } catch {}
  return join(bandDir(), found ?? name)
}

function read(file) {
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {}
  const [header, ...lines] = text.split(/\r?\n/).filter(Boolean)
  return { header: header?.startsWith('key,') ? header : null, rows: header?.startsWith('key,') ? lines : [] }
}

/** Rows by session key; for the same key the row with more turns. `project` rewrites the project column. */
export function merge(base, incoming, { project } = {}) {
  const turns = row => Number(fields(row)[5]) || 0
  const out = new Map(base.map(r => [fields(r)[0], r]))
  for (let row of incoming) {
    if (project) {
      const f = fields(row)
      f[2] = project
      row = f.map(cell).join(',')
    }
    const key = fields(row)[0]
    if (!out.has(key) || turns(row) > turns(out.get(key))) out.set(key, row)
  }
  return [...out.values()]
}

function write(file, header, rows, before) {
  const text = `${header}\n${rows.join('\n')}\n`
  if (text === before) return // unchanged: the Claude dir must not look modified
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}

const textOf = file => (existsSync(file) ? readFileSync(file, 'utf8') : null)

// The shared ledger signs every row with the PC that did the work: a session continued on another PC has a row
// per PC (ponytail counts what ran on its own PC).
const DEVICE = 'tail_device'

/** The shared ledger's rows as field lists, the signing PC last ('' for rows from before rows were signed). */
function sharedRows(file) {
  const { header, rows } = read(file)
  const signed = header?.endsWith(`,${DEVICE}`)
  return { header: signed ? header.slice(0, -DEVICE.length - 1) : header, rows: rows.map(r => (signed ? fields(r) : [...fields(r), ''])) }
}

const sameFolder = (a, b) => a.toLowerCase() === b.toLowerCase()
const sameRow = (a, b) => a.length === b.length && a.every((v, i) => i === 2 || v === b[i]) // all but the project column

/** Before a push: this PC's rows of the workspace, signed with `deviceId`, join those of the other PCs. */
export function shareLedger(localDir, claudeDir, deviceId) {
  const local = read(ledgerOf(localDir))
  if (!local.header) return
  const file = join(claudeDir, SHARED)
  const before = textOf(file)
  const { rows } = sharedRows(file)
  // Unsigned rows written in this PC's folder are its own.
  for (const r of rows) if (!r.at(-1) && sameFolder(r[2], localDir)) r[r.length - 1] = deviceId
  for (const line of local.rows) {
    const f = fields(line)
    // A row brought here from another PC and not touched since is that PC's, not this one's.
    if (rows.some(r => r[0] === f[0] && r.at(-1) !== deviceId && sameRow(r.slice(0, -1), f))) continue
    const i = rows.findIndex(r => r[0] === f[0] && r.at(-1) === deviceId)
    if (i < 0) rows.push([...f, deviceId])
    else rows[i] = [...f, deviceId]
  }
  write(file, `${local.header},${DEVICE}`, rows.map(r => r.map(cell).join(',')), before)
}

/** After a restore: every PC's rows of the workspace into this PC's ledger, under this PC's folder. */
export function takeLedger(localDir, claudeDir) {
  const shared = sharedRows(join(claudeDir, SHARED))
  if (!shared.header) return
  const file = ledgerOf(localDir)
  const before = textOf(file)
  const local = read(file)
  const project = local.rows.length ? fields(local.rows[0])[2] : localDir
  const incoming = shared.rows.map(r => r.slice(0, -1).map(cell).join(','))
  write(file, local.header ?? shared.header, merge(local.rows, incoming, { project }), before)
}

/** The workspace's ledger rows (every PC's, as merged in the Claude dir), as objects for the dashboard board. */
export function ledgerRows(claudeDir) {
  const { header, rows } = read(join(claudeDir, SHARED))
  if (!header) return []
  const names = fields(header)
  return rows.map(row => Object.fromEntries(fields(row).map((v, i) => [names[i], v])))
}
