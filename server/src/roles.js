// Roles: a set of permissions and limits the Global admin assigns. The fixed "admin" role can do everything.

export const PERMISSIONS = [
  'history.restore_old',
  'history.prune',
  'history.retention',
  'workspace.trash',
  'workspace.purge',
  'login.password',
  'login.passkey',
  'login.github',
  'login.google',
  'login.oidc',
  'login.require_2fa',
  'remote.sessions',
  'ssh.access',
]
export const LIMITS = ['max_workspaces', 'max_devices', 'max_storage_bytes', 'remote_max_sessions', 'remote_max_vcpu', 'remote_max_ram_mb', 'remote_idle_minutes']

const DEFAULT_ROLES = [
  { id: 'admin', name: 'Global admin', fixed: 1, permissions: PERMISSIONS.filter(p => p !== 'login.require_2fa'), limits: {} },
  {
    id: 'user',
    name: 'User',
    fixed: 0,
    // The trash is the admin's to manage unless a role allows it.
    // Remote sessions use the server's machines, SSH reaches other servers: off unless a role allows them.
    permissions: PERMISSIONS.filter(p => !['login.require_2fa', 'workspace.trash', 'workspace.purge', 'remote.sessions', 'ssh.access'].includes(p)),
    limits: { max_workspaces: 5, max_devices: 3, max_storage_bytes: 10 * 1024 ** 3 },
  },
]

export function seedRoles(db) {
  const insert = db.prepare('INSERT OR IGNORE INTO roles (id, name, fixed, permissions, limits) VALUES (?, ?, ?, ?, ?)')
  for (const r of DEFAULT_ROLES) insert.run(r.id, r.name, r.fixed, JSON.stringify(r.permissions), JSON.stringify(r.limits))
}

export function roleOf(db, userId) {
  const row = db
    .prepare('SELECT r.* FROM users u JOIN roles r ON r.id = COALESCE(u.role_id, ?) WHERE u.id = ?')
    .get('user', userId)
  return row ? { ...row, permissions: JSON.parse(row.permissions), limits: JSON.parse(row.limits) } : null
}

export const isAdmin = (db, userId) => roleOf(db, userId)?.id === 'admin'

export function can(db, userId, permission) {
  const role = roleOf(db, userId)
  if (!role) return false
  if (role.id === 'admin') return permission !== 'login.require_2fa' || role.permissions.includes(permission)
  return role.permissions.includes(permission)
}

/** The role's limit, or null for none (always none for the Global admin). */
export function limitOf(db, userId, name) {
  const role = roleOf(db, userId)
  if (!role || role.id === 'admin') return null
  return role.limits[name] ?? null
}
