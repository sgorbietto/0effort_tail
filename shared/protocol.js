// Values both sides of the protocol must agree on (spec: docs/specs/2026-11-07-sync-design.md).

export const LOCK_TTL_MS = 15 * 60_000
export const PAIR_TTL_MS = 10 * 60_000
export const PAIR_POLL_MS = 2_000
export const CODE_LENGTH = 6
export const PBKDF2_ITERATIONS = 600_000
export const GRANT_TTL_MS = 60 * 60_000
/** A safety copy (local work saved before a restore, or a turn made while another PC had the workspace) lives a day. */
export const SAFETY_TTL_MS = 24 * 3600_000

/** Where a remote session's container keeps the workspace (the agent's ~/work, user node). */
export const REMOTE_WORKSPACE = '/home/node/work'

export const MODES = ['full', 'claude-untracked', 'claude']

/** A git remote the PCs may clone: https://, ssh:// or user@host:path, nothing git could read as an option or a local or exotic transport. */
// TAIL_TEST_FILE_REMOTES=1 also lets file:// through, for the tests' local repositories only.
export const safeRemote = remote =>
  typeof remote === 'string' && !remote.startsWith('-') &&
  ((globalThis.process?.env?.TAIL_TEST_FILE_REMOTES === '1' && remote.startsWith('file:///')) || /^(https:\/\/[^\s]+|ssh:\/\/[^\s]+|[\w.-]+@[\w.-]+:[^\s]+)$/.test(remote))
/** A branch name git could not read as an option. */
export const safeBranch = branch => typeof branch === 'string' && /^[\w./-]+$/.test(branch) && !branch.startsWith('-')

/** Never synced, whatever the workspace settings say. */
export const ALWAYS_EXCLUDED = [
  '.env*', '*.pem', '*.key', 'id_*', '*.p12', '*.pfx', 'credentials*', '.ssh/', '*.kdbx',
  // What the OS keeps about a folder (its icon and name, thumbnails): it belongs to that PC, never to another.
  'desktop.ini', 'Thumbs.db', 'ehthumbs.db', '.DS_Store', '$RECYCLE.BIN/', 'System Volume Information/',
]
/** The plugin version this client is, sent with every request so the dashboard can tell an outdated PC. */
export const PLUGIN_VERSION = '1.0.3'
/** Excluded unless the workspace settings say otherwise. */
export const DEFAULT_EXCLUDED = ['node_modules/', '.venv/', 'dist/', 'build/', '__pycache__/', '.cache/']

// 32 symbols without I, O, 0, 1: a byte & 31 picks one with no bias.
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function randomSymbols(n) {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(n)), b => CODE_ALPHABET[b & 31]).join('')
}

export const newCode = () => randomSymbols(CODE_LENGTH)

export const normalizeCode = s => s.toUpperCase().replace(/[\s-]/g, '')
