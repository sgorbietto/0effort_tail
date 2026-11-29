// restic, always through the Tail Server and always with the secrets in the environment only.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { toB64 } from '../shared/crypto.js'
import { ensureBinary } from './binaries.js'
import { configDir } from './config.js'
import { repoUrl } from './pair.js'
import { resticPath } from './paths.js'

export const resticBin = () => ensureBinary('restic', { dir: process.env.TAIL_BIN_DIR ?? join(configDir(), 'bin') })

const policyArgs = policy => [
  ...(policy.keep_last ? ['--keep-last', String(policy.keep_last)] : []),
  ...(policy.keep_within ? ['--keep-within', policy.keep_within] : []),
]

const snapshotIdOf = id => snapshotId(id)

/** A restic snapshot id as restic prints it; anything else (from server metadata) is refused before restic runs. */
export function snapshotId(id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{8,64}$/.test(id)) throw new Error('not a restic snapshot id')
  return id
}

/** `path` is "/restic/" or, for pruning, "/restic-maint/<grant>/". */
export function createRestic({ bin, device, key, path = '/restic/' }) {
  const env = {
    ...process.env,
    RESTIC_REPOSITORY: repoUrl(device, path),
    RESTIC_PASSWORD: toB64(key),
    RESTIC_CACHE_DIR: join(configDir(), 'cache'),
    RESTIC_PROGRESS_FPS: '0.01',
  }
  const redact = text => String(text).replaceAll(device.token, '***').replaceAll(env.RESTIC_PASSWORD, '***')

  // Another device may hold the repository lock (a backup, a prune): wait for it instead of failing at once.
  // With onProgress, restic's JSON status lines (a few a second) give the share done, 0 to 1.
  const run = (args, onProgress) =>
    new Promise((resolve, reject) => {
      const childEnv = onProgress ? { ...env, RESTIC_PROGRESS_FPS: '2' } : env
      const child = execFile(bin, args[0] === 'init' ? args : [...args, '--retry-lock', '2m'], { env: childEnv, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        // Exit 3: the snapshot was written but some files could not be read; it still is a version.
        if (!error || (error.code === 3 && args[0] === 'backup')) return resolve(stdout)
        reject(new Error(`restic ${args[0]}: ${redact(stderr || error.message).trim()}`))
      })
      if (!onProgress) return
      let rest = ''
      child.stdout.on('data', chunk => {
        const lines = (rest + chunk).split('\n')
        rest = lines.pop()
        for (const line of lines)
          try {
            const status = JSON.parse(line)
            if (status.message_type === 'status' && typeof status.percent_done === 'number') onProgress(status.percent_done)
          } catch {}
      })
    })
  const json = async args => JSON.parse(await run([...args, '--json']))

  return {
    init: () => run(['init']),
    async backup({ paths, filesFrom, excludes = [], iexcludes = [], tags, host = device.name, onProgress }) {
      const args = [
        'backup', '--json', '--host', host, ...tags.flatMap(t => ['--tag', t]),
        ...iexcludes.flatMap(e => ['--iexclude', e]), ...excludes.flatMap(e => ['--exclude', e]),
      ]
      let list
      if (filesFrom) {
        list = join(tmpdir(), `tail-files-${randomBytes(6).toString('hex')}`)
        writeFileSync(list, filesFrom.map(f => f + '\0').join('')) // restic wants every name NUL-terminated
        args.push('--files-from-raw', list)
      } else args.push(...paths)
      try {
        const lines = (await run(args, onProgress)).trim().split('\n').map(line => JSON.parse(line))
        const summary = lines.find(l => l.message_type === 'summary')
        if (!summary?.snapshot_id) throw new Error('restic backup: no snapshot written')
        return {
          snapshot_id: summary.snapshot_id,
          size: summary.total_bytes_processed,
          files_changed: summary.files_new + summary.files_changed,
        }
      } finally {
        if (list) rmSync(list, { force: true })
      }
    },
    restore: (snapshotId, subpath, target, onProgress) =>
      run(['restore', `${snapshotIdOf(snapshotId)}:${resticPath(subpath)}`, '--target', target, ...(onProgress ? ['--json'] : [])], onProgress),
    forget: ({ tags, policy }) => run(['forget', '--prune', '--tag', tags.join(','), '--group-by', '', ...policyArgs(policy)]),
    snapshots: () => json(['snapshots']),
    /** These snapshots of the workspace go (expired safety copies); one already gone is skipped. */
    async forgetSnapshots(tag, ids) {
      const there = new Set((await json(['snapshots', '--tag', tag])).flatMap(s => [s.id, s.short_id]))
      const gone = ids.filter(id => there.has(id))
      if (gone.length) await run(['forget', ...gone]) // no prune: that grant may delete only these snapshots
    },
    /** Every snapshot with `tag` goes (a workspace deleted for good), then the data no snapshot uses. */
    async forgetAll(tag) {
      const ids = (await json(['snapshots', '--tag', tag])).map(s => s.id)
      if (ids.length) await run(['forget', '--prune', ...ids])
    },
    async ls(snapshotId) {
      const lines = (await run(['ls', '--json', snapshotIdOf(snapshotId)])).trim().split('\n').map(line => JSON.parse(line))
      return lines.filter(l => l.struct_type === 'node').map(l => l.path)
    },
    async tagsOf(snapshotId) {
      const found = (await json(['snapshots'])).find(sn => sn.id === snapshotId || sn.short_id === snapshotId)
      return (found?.tags ?? []).sort()
    },
  }
}
