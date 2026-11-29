import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createApi } from '../../client/api.js'
import { readDevice } from '../../client/config.js'
import { pair } from '../../client/pair.js'
import { BIN } from './server.js'
import { tmp } from './tmp.js'

/** Pairs a device in its own config dir (made current) and returns {configDir, api, use()}. */
export async function pairedDevice(t, s, browser, name) {
  const configDir = tmp(t, `tail-${name}-`)
  process.env.TAIL_CONFIG_DIR = configDir
  process.env.TAIL_BIN_DIR = BIN
  const code = await browser.newCode()
  await Promise.all([pair({ server: s.url, code, name, sleep: () => new Promise(r => setTimeout(r, 20)) }), browser.approve(code)])
  const device = readDevice()
  return {
    configDir,
    device,
    api: createApi(device),
    use: () => (process.env.TAIL_CONFIG_DIR = configDir),
  }
}

/** A workspace folder with a secret, a dependency folder and a note, plus a Claude project dir. */
export function workspaceFiles(t, files = {}) {
  const base = tmp(t, 'tail-ws-')
  const root = join(base, 'ws dir è')
  const claudeDir = join(base, 'claude', 'C--ws-dir--')
  const all = { '.env': 'SECRET=1', 'node_modules/x.js': 'x', 'notes.md': 'hello', ...files }
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  mkdirSync(join(claudeDir, 'memory'), { recursive: true })
  writeFileSync(join(claudeDir, 'memory', 'MEMORY.md'), '- note')
  writeFileSync(join(claudeDir, 'session.jsonl'), '{}\n')
  return { root, claudeDir }
}
