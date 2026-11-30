import { DatabaseSync } from 'node:sqlite'

import { randomSymbols } from '../../shared/protocol.js'

/** A workspace ID: 8 symbols from the code alphabet (no 0/O/1/I), never one already taken. */
export function newWorkspaceCode(db) {
  for (;;) {
    const code = randomSymbols(8)
    if (!db.prepare('SELECT 1 FROM workspaces WHERE code = ?').get(code)) return code
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS vaults (user_id TEXT PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pairings (
  id TEXT PRIMARY KEY, user_id TEXT, code TEXT NOT NULL UNIQUE, poll_secret_hash TEXT, device_name TEXT,
  device_pubkey TEXT, sealed TEXT, device_id TEXT, expires_at INTEGER NOT NULL, approved_at INTEGER,
  delivered_at INTEGER);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, pubkey TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL, last_seen INTEGER, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, mode TEXT NOT NULL, excludes TEXT NOT NULL,
  retention TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS locks (workspace_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, seq INTEGER NOT NULL, snapshot_id TEXT NOT NULL,
  device_id TEXT NOT NULL, conflict INTEGER NOT NULL, size INTEGER, files_changed INTEGER, roots TEXT, usage TEXT,
  created_at INTEGER NOT NULL, UNIQUE (workspace_id, seq));
CREATE TABLE IF NOT EXISTS maintenance (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, grant_token TEXT NOT NULL, grant_hash TEXT NOT NULL,
  policy TEXT NOT NULL, expires_at INTEGER NOT NULL, done_at INTEGER);
`

const ACCOUNTS = `
CREATE TABLE IF NOT EXISTS roles (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, fixed INTEGER NOT NULL DEFAULT 0,
  permissions TEXT NOT NULL, limits TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL,
  PRIMARY KEY (provider, subject));
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, public_key TEXT NOT NULL,
  counter INTEGER NOT NULL, transports TEXT, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, role_id TEXT NOT NULL,
  created_by TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS password_resets (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
  used_at INTEGER);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS setup (code_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, workspace_id TEXT NOT NULL, device_id TEXT NOT NULL,
  blob TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, delivered_at INTEGER, done_at INTEGER, ok INTEGER,
  result TEXT);
CREATE TABLE IF NOT EXISTS runners (id TEXT PRIMARY KEY, name TEXT NOT NULL, code_hash TEXT, code_expires_at INTEGER, pubkey TEXT,
  token_hash TEXT UNIQUE, status TEXT NOT NULL, vcpu REAL NOT NULL, ram_mb INTEGER NOT NULL, max_sessions INTEGER NOT NULL,
  host TEXT, created_at INTEGER NOT NULL, last_seen INTEGER);
CREATE TABLE IF NOT EXISTS remote_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, workspace_id TEXT NOT NULL, runner_id TEXT NOT NULL,
  device_id TEXT, vcpu REAL NOT NULL, ram_mb INTEGER NOT NULL, idle_minutes INTEGER NOT NULL, force INTEGER NOT NULL, sealed TEXT,
  status TEXT NOT NULL, message TEXT, created_at INTEGER NOT NULL, delivered_at INTEGER, ready_at INTEGER, stop_at INTEGER,
  ended_at INTEGER);
CREATE TABLE IF NOT EXISTS remote_messages (session_id TEXT NOT NULL, seq INTEGER NOT NULL, direction TEXT NOT NULL, blob TEXT NOT NULL,
  created_at INTEGER NOT NULL, delivered_at INTEGER, PRIMARY KEY (session_id, direction, seq));
DROP TABLE IF EXISTS ponytail_rows;
CREATE TABLE IF NOT EXISTS ponytail_sessions (workspace_id TEXT NOT NULL, key TEXT NOT NULL, device_id TEXT NOT NULL, started TEXT,
  name TEXT, cost REAL, turns INTEGER, agent_minutes REAL, tokens INTEGER, tokens_output INTEGER, reuse_pct REAL, tests TEXT,
  level TEXT, model TEXT, updated_at INTEGER, PRIMARY KEY (workspace_id, key, device_id));
CREATE TABLE IF NOT EXISTS ssh_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, host TEXT NOT NULL, port INTEGER NOT NULL,
  host_key TEXT, gate_url TEXT, gate_token TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ssh_grants (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, server_id TEXT NOT NULL, unix_user TEXT NOT NULL,
  approval TEXT NOT NULL, root INTEGER NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, last_result TEXT);
CREATE TABLE IF NOT EXISTS ssh_workspace_grants (workspace_id TEXT NOT NULL, grant_id TEXT NOT NULL, PRIMARY KEY (workspace_id, grant_id));
CREATE TABLE IF NOT EXISTS ssh_requests (id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, user_id TEXT NOT NULL, server_id TEXT NOT NULL,
  device_id TEXT NOT NULL, workspace_id TEXT NOT NULL, ip TEXT NOT NULL, pubkey TEXT NOT NULL, state TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, approved_by TEXT, signed_at INTEGER, valid_before INTEGER, cert TEXT,
  result TEXT);
CREATE TABLE IF NOT EXISTS ssh_commands (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, at INTEGER NOT NULL, command TEXT NOT NULL, code INTEGER);
`

// Columns added after part 1: ALTER only when missing, so an existing database upgrades in place.
const COLUMNS = {
  users: [
    ['claude_token', 'TEXT'],
    ['password_hash', 'TEXT'], ['totp_secret', 'TEXT'], ['backup_codes', 'TEXT'], ['role_id', 'TEXT'],
    ['status', "TEXT NOT NULL DEFAULT 'active'"], ['deleted_at', 'INTEGER'], ['language', 'TEXT'], ['last_login', 'INTEGER'],
    ['failed_logins', 'INTEGER NOT NULL DEFAULT 0'], ['locked_until', 'INTEGER'], ['message', 'TEXT'], ['theme', 'TEXT'],
  ],
  sessions: [['csrf', 'TEXT'], ['pending_2fa', 'INTEGER NOT NULL DEFAULT 0'], ['last_seen', 'INTEGER'], ['challenge', 'TEXT']],
  vaults: [['version', 'INTEGER NOT NULL DEFAULT 1']],
  workspaces: [['code', 'TEXT'], ['status', "TEXT NOT NULL DEFAULT 'active'"], ['deleted_at', 'INTEGER']],
  versions: [['label', 'TEXT'], ['env', 'TEXT']],
  devices: [['client_version', 'TEXT'], ['kind', "TEXT NOT NULL DEFAULT 'pc'"]],
  runners: [['place', 'TEXT']],
  ssh_servers: [['exec_host', 'TEXT']],
}

export function openDb(path) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec(SCHEMA)
  db.exec(ACCOUNTS)
  for (const [table, columns] of Object.entries(COLUMNS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name))
    for (const [name, type] of columns) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
  }
  // Workspaces made before IDs existed get one.
  for (const { id } of db.prepare('SELECT id FROM workspaces WHERE code IS NULL').all())
    db.prepare('UPDATE workspaces SET code = ? WHERE id = ?').run(newWorkspaceCode(db), id)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS workspaces_code ON workspaces (code)')
  return db
}
