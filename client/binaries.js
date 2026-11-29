// restic and rest-server, pinned: downloaded from the official GitHub releases and checked against hashes
// copied from each release's GPG-signed SHA256SUMS (key CF8F18F2844575973F79D4E191A6868BD3F7A907).

import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const R = 'https://github.com/restic/restic/releases/download/v0.19.1/restic_0.19.1_'
const S = 'https://github.com/restic/rest-server/releases/download/v0.14.0/rest-server_0.14.0_'

export const PINNED = {
  restic: {
    version: '0.19.1',
    assets: {
      'win32-x64': { url: `${R}windows_amd64.zip`, format: 'zip', sha256: 'da948ad707ed690426473aaba2046cd61f8f90f6f0e7dab6be0d5796531de67d' },
      'linux-x64': { url: `${R}linux_amd64.bz2`, format: 'bz2', sha256: 'f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c' },
      'linux-arm64': { url: `${R}linux_arm64.bz2`, format: 'bz2', sha256: 'a5f64aaab53d51e311fa3829124c5b703f2d14cf187d8640b6be3b2b49376465' },
      'darwin-x64': { url: `${R}darwin_amd64.bz2`, format: 'bz2', sha256: 'c38d579622cf602f665234c5a8c315030b6cf70656028fe6dc29a786b60e5f35' },
      'darwin-arm64': { url: `${R}darwin_arm64.bz2`, format: 'bz2', sha256: '7be0a144ccc377880f294204aa271d76e4b79554b42a751151d425ce6ebac143' },
    },
  },
  'rest-server': {
    version: '0.14.0',
    assets: {
      'win32-x64': { url: `${S}windows_amd64.zip`, format: 'zip', sha256: '98e31e33816861722e0f04c7f56811a3ff2f37e006def217ad6eda8e438c9d82' },
      'linux-x64': { url: `${S}linux_amd64.tar.gz`, format: 'tar.gz', sha256: '4c9c95bc079a0334e81fad379b19dc5c3353c71c2c88d652cafce2081c2b1c66' },
      'linux-arm64': { url: `${S}linux_arm64.tar.gz`, format: 'tar.gz', sha256: 'cef139cbe8b27b16bda731d17f093b0aa466b8c60b136c12d78b6f2bff3daf22' },
      'darwin-x64': { url: `${S}darwin_amd64.tar.gz`, format: 'tar.gz', sha256: 'ced47a785aec6a9fa3041cfa799dcc6c55527a12944d7a8147fc1595b5b0e945' },
      'darwin-arm64': { url: `${S}darwin_arm64.tar.gz`, format: 'tar.gz', sha256: '057004ce24ca9edfbe0e391eae87981ab03f2abb6b65cf8fdfcddf847ded8656' },
    },
  },
}

const EXE = process.platform === 'win32' ? '.exe' : ''
// Windows ships bsdtar (reads zip too); a GNU tar first on PATH (Git Bash) would not.
export const TAR = process.platform === 'win32' ? join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'tar.exe') : 'tar'

function findFile(dir, name) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) {
      const found = findFile(path, name)
      if (found) return found
    } else if (entry.startsWith(name) && entry.endsWith(EXE) && !/\.(zip|bz2|gz|tar)$/.test(entry)) return path
  }
  return null
}

function extract(archive, format, work, name) {
  if (format === 'bz2') {
    const out = join(work, name + EXE)
    writeFileSync(out, execFileSync('bunzip2', ['-c', archive], { maxBuffer: 256 * 1024 * 1024, windowsHide: true }))
    return out
  }
  execFileSync(TAR, ['-xf', archive, '-C', work], { windowsHide: true })
  return findFile(work, name)
}

/**
 * Path of the pinned executable in `dir`, downloading and verifying it first if missing.
 * `asset` replaces the platform asset (tests only).
 */
export async function ensureBinary(name, { dir, fetch = globalThis.fetch, asset } = {}) {
  const pin = PINNED[name]
  const chosen = asset ?? pin.assets[`${process.platform}-${process.arch}`]
  if (!chosen) throw new Error(`${name}: no build for ${process.platform}-${process.arch}`)
  const target = join(dir, `${name}-${chosen.version ?? pin.version}${EXE}`)
  if (existsSync(target)) return target

  mkdirSync(dir, { recursive: true })
  const work = join(dir, `.tmp-${randomBytes(6).toString('hex')}`)
  mkdirSync(work)
  try {
    const res = await fetch(chosen.url)
    if (!res.ok) throw new Error(`${name}: download failed (${res.status})`)
    const bytes = Buffer.from(await res.arrayBuffer())
    if (createHash('sha256').update(bytes).digest('hex') !== chosen.sha256) throw new Error(`${name}: checksum mismatch`)
    const archive = join(work, `download.${chosen.format}`)
    writeFileSync(archive, bytes)
    const found = extract(archive, chosen.format, work, name)
    if (!found) throw new Error(`${name}: executable not found in the archive`)
    chmodSync(found, 0o755)
    renameSync(found, target)
    return target
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
