// What this device keeps: the Tail Server it belongs to, its token, the workspace key, and which local folder
// is which workspace. Only in ~/.config/0effort-tail, never inside a workspace (it could end up in a commit).

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { fromB64, toB64 } from '../shared/crypto.js'

export const configDir = () => process.env.TAIL_CONFIG_DIR ?? join(homedir(), '.config', '0effort-tail')
// The token and the key only: a remote session's container keeps them in memory (a small tmpfs), the rest on its disk.
const secretDir = () => process.env.TAIL_SECRET_DIR ?? configDir()

export function writeAtomic(name, data, dir = configDir()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, name)
  const temp = `${target}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temp, data, { mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, target)
}

function readText(name, dir = configDir()) {
  try {
    return readFileSync(join(dir, name), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

const readJsonFile = name => {
  const text = readText(name)
  return text === null ? null : JSON.parse(text)
}

/** @returns {{server: string, device_id: string, name: string, token: string, user_id: string} | null} */
export const readDevice = () => {
  const text = readText('device.json', secretDir())
  return text === null ? null : JSON.parse(text)
}
export const writeDevice = device => writeAtomic('device.json', JSON.stringify(device, null, 2), secretDir())

export function readKey() {
  const text = readText('key', secretDir())
  return text === null ? null : fromB64(text.trim())
}
export const writeKey = key => writeAtomic('key', toB64(key), secretDir())

/**
 * A folder as this device keys it. VS Code says "c:\x", a terminal "C:\x": one folder, so one key, or the same
 * workspace ends up twice in the map with diverging state.
 */
export const folderKey = dir => {
  const abs = resolve(dir)
  return process.platform === 'win32' ? abs.replace(/^[a-z]:/, d => d.toUpperCase()) : abs
}

/** Entries written under another spelling of the same folder are merged, the later one winning. */
const byFolder = map => {
  const out = {}
  for (const [dir, entry] of Object.entries(map)) out[folderKey(dir)] = { ...out[folderKey(dir)], ...entry }
  return out
}

/** Local folder → {id, lastSeq}. */
export const readWorkspaces = () => byFolder(readJsonFile('workspaces.json') ?? {})
export const writeWorkspaces = map => writeAtomic('workspaces.json', JSON.stringify(byFolder(map), null, 2))

export function clearCredentials({ keepKey = false } = {}) {
  for (const name of keepKey ? ['device.json'] : ['device.json', 'key']) rmSync(join(secretDir(), name), { force: true })
}
