// SSH access for Claude: one Ed25519 certificate authority per Tail Server signs one-hour OpenSSH user certificates
// for throwaway keys the PCs make on the spot. No lasting key on any PC; every certificate is asked, logged and bound
// to the IP that asked. Design: docs/specs/2026-11-26-ssh-access-design.md.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { verifyAuthenticationResponse, generateAuthenticationOptions } from '@simplewebauthn/server'

import { newId, rateLimit, sessionFromRequest } from './auth.js'
import { HttpError, readJson, reply } from './http.js'
import { requireAdmin, baseUrl } from './invites.js'
import { recordFailure } from './login.js'
import { party } from './passkeys.js'
import { can } from './roles.js'
import { seal, unseal } from './secret.js'
import { clientIp } from './setup.js'
import { verifyTotp } from './totp.js'

const CERT_TYPE = 'ssh-ed25519-cert-v01@openssh.com'
const CERT_MS = 3600_000
const PENDING_MS = 5 * 60_000
const KEEP_MS = 90 * 24 * 3600_000
export const UNIX_USER = /^[a-z_][a-z0-9_-]{0,31}$/
const NAME = /^[a-z0-9][a-z0-9_.-]{0,31}$/
const HOST = /^[A-Za-z0-9.:-]{1,253}$/
const HOST_KEY = /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/

// ---------- OpenSSH wire format (RFC 4251 strings, PROTOCOL.certkeys) ----------
const u32 = n => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const u64 = n => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64BE(BigInt(n))
  return b
}
const str = bytes => Buffer.concat([u32(bytes.length), bytes])
const s = text => str(Buffer.from(text))
const ed25519Blob = raw => Buffer.concat([s('ssh-ed25519'), str(raw)])

function readStrings(blob) {
  const out = []
  for (let at = 0; at < blob.length; ) {
    if (at + 4 > blob.length) throw new Error('short')
    const len = blob.readUInt32BE(at)
    if (at + 4 + len > blob.length) throw new Error('short')
    out.push(blob.subarray(at + 4, at + 4 + len))
    at += 4 + len
  }
  return out
}

/** The 32 raw bytes of an `ssh-ed25519 AAAA… [comment]` public key line, or 422. */
export function ed25519Key(line) {
  try {
    const [type, b64] = String(line).trim().split(/\s+/)
    const parts = readStrings(Buffer.from(b64, 'base64'))
    if (type !== 'ssh-ed25519' || parts.length !== 2 || parts[0].toString() !== type || parts[1].length !== 32) throw new Error('type')
    return parts[1]
  } catch {
    throw new HttpError(422, 'bad_pubkey')
  }
}

export const fingerprint = blob => `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`
const lineFingerprint = line => fingerprint(Buffer.from(line.split(' ')[1], 'base64'))

/** An OpenSSH user certificate line for `pubkey`, signed by the CA. */
export function signCertificate(ca, { pubkey, principal, keyId, ip, from, to }) {
  const options = Buffer.concat([s('source-address'), str(s(`${ip}/32`))])
  const extensions = Buffer.concat([s('permit-pty'), str(Buffer.alloc(0))])
  const body = Buffer.concat([
    s(CERT_TYPE),
    str(randomBytes(32)),
    str(ed25519Key(pubkey)),
    randomBytes(8),
    u32(1), // a user certificate
    s(keyId),
    str(s(principal)),
    u64(Math.floor(from / 1000)),
    u64(Math.floor(to / 1000)),
    str(options),
    str(extensions),
    str(Buffer.alloc(0)),
    str(ed25519Blob(ca.raw)),
  ])
  const signature = Buffer.concat([s('ssh-ed25519'), str(sign(null, body, ca.privateKey))])
  return `${CERT_TYPE} ${Buffer.concat([body, str(signature)]).toString('base64')} ${keyId}`
}

// ---------- the certificate authority ----------
function newCa(db, key, now) {
  const { privateKey } = generateKeyPairSync('ed25519')
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  db.prepare(`INSERT INTO settings (key, value) VALUES ('ssh_ca', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({ sealed: seal(key, pem), created_at: now }))
}

/** The CA, made on first use; its private half is kept sealed with server.key. */
export function certificateAuthority(db, key, now = Date.now()) {
  let row = db.prepare("SELECT value FROM settings WHERE key = 'ssh_ca'").get()
  if (!row) {
    newCa(db, key, now)
    row = db.prepare("SELECT value FROM settings WHERE key = 'ssh_ca'").get()
  }
  const { sealed, created_at } = JSON.parse(row.value)
  const privateKey = createPrivateKey(unseal(key, sealed))
  const raw = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url')
  const blob = ed25519Blob(raw)
  return { privateKey, raw, publicKey: `ssh-ed25519 ${blob.toString('base64')} tail-ca`, fingerprint: fingerprint(blob), createdAt: created_at }
}

/** What the host runs once, as root: trust the CA, read principals per user, check sshd before reloading it. */
export function installCommand(caLine) {
  const conf = 'TrustedUserCAKeys /etc/ssh/tail_ca.pub\\nAuthorizedPrincipalsFile /etc/ssh/tail_principals/%%u\\n'
  return [
    "sudo sh -c 'set -e",
    `printf \"%s\\n\" \"${caLine}\" > /etc/ssh/tail_ca.pub`,
    'mkdir -p /etc/ssh/tail_principals && chmod 755 /etc/ssh/tail_principals',
    `printf \"${conf}\" > /etc/ssh/sshd_config.d/50-tail.conf`,
    'if ! sshd -t; then rm -f /etc/ssh/sshd_config.d/50-tail.conf; echo \"tail: sshd refused the config, nothing changed\"; exit 1; fi',
    'sshd -T | grep -qi \"^trustedusercakeys /etc/ssh/tail_ca.pub\" || { rm -f /etc/ssh/sshd_config.d/50-tail.conf; echo \"tail: sshd_config does not include sshd_config.d, nothing changed\"; exit 1; }',
    'systemctl reload ssh 2>/dev/null || systemctl reload sshd',
    "echo \"tail: done, host key:\"; cat /etc/ssh/ssh_host_ed25519_key.pub'",
  ].join('; ')
}

/** The commands that make `unix` reachable with the access's principal (guided: the admin runs them as root). */
export const grantCommand = (unix, principal) =>
  `id -u ${unix} >/dev/null 2>&1 || { sudo useradd --create-home --shell /bin/bash ${unix} && sudo chmod 700 /home/${unix}; }; echo ${principal} | sudo tee -a /etc/ssh/tail_principals/${unix} >/dev/null; ` +
  // sshd may let in only some users, whatever the key or certificate: then this access is refused until it is added.
  `{ sudo sshd -T | grep -qi "^allowgroups " || { sudo sshd -T | grep -qi "^allowusers " && ! sudo sshd -T | grep -qix "allowusers ${unix}"; }; } && echo "tail: sshd lets in only the users in AllowUsers/AllowGroups: add ${unix} there, or this access is refused"; true`
export const revokeCommand = (unix, principal) => `sudo sed -i '/^${principal}$/d' /etc/ssh/tail_principals/${unix}`

/** Does an sshd answer at host:port? Its banner, or why not. */
export function probe(host, port, timeout = 5000) {
  return new Promise(resolve => {
    const socket = connect({ host, port, timeout })
    let done = false
    const end = result => {
      if (done) return
      done = true
      socket.destroy()
      resolve(result)
    }
    socket.once('data', data => {
      const banner = data.toString('utf8').split(/\r?\n/)[0].slice(0, 100)
      end(banner.startsWith('SSH-') ? { ok: true, banner } : { ok: false, problem: 'not_ssh' })
    })
    socket.once('timeout', () => end({ ok: false, problem: 'unreachable' }))
    socket.once('error', error => end({ ok: false, problem: error.code === 'ECONNREFUSED' ? 'closed' : 'unreachable' }))
  })
}

const ipv4 = ip => {
  const v = String(ip ?? '').replace(/^::ffff:/, '')
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(v) && v.split('.').every(n => Number(n) <= 255) ? v : null
}
const needs2fa = g => g.approval === '2fa' || g.root === 1 || g.unix_user === 'root'

/** The accesses a workspace's Claude may use: what session start tells Claude, and `/tail ssh` lists. */
export function workspaceAccesses(db, userId, workspaceId) {
  if (!can(db, userId, 'ssh.access')) return []
  return db
    .prepare(`SELECT s.name AS server, g.unix_user, g.approval, g.root FROM ssh_workspace_grants wg
      JOIN ssh_grants g ON g.id = wg.grant_id JOIN ssh_servers s ON s.id = g.server_id
      WHERE wg.workspace_id = ? AND g.user_id = ? ORDER BY s.name`)
    .all(workspaceId, userId)
    .map(g => ({ server: g.server, unix_user: g.unix_user, approval: needs2fa(g) ? '2fa' : 'auto' }))
}

export function purgeSshRequests(db, now = Date.now()) {
  return Number(db.prepare('DELETE FROM ssh_requests WHERE created_at < ?').run(now - KEEP_MS).changes)
}

const stateOf = (row, now) => (row.state === 'pending' && row.expires_at <= now ? 'expired' : row.state)

export function registerSsh(r, { db, now, device, browserRoute, serverKey, ipHeader, buckets }) {
  const ca = () => certificateAuthority(db, serverKey, now())
  const allowed = userId => {
    if (!can(db, userId, 'ssh.access')) throw new HttpError(404, 'not_found')
  }
  const bad = (code = 'bad_input') => {
    throw new HttpError(422, code)
  }
  const usedCodes = new Map() // `${user}:${code}` → expiry: a TOTP code approves once

  const requestRows = (where, ...args) =>
    db
      .prepare(`SELECT q.id, q.state, q.ip, q.created_at, q.expires_at, q.signed_at, q.valid_before, q.result,
          s.name AS server, g.unix_user, u.name AS username, d.name AS device, d.kind AS device_kind, w.name AS workspace,
          a.name AS approved_by FROM ssh_requests q
        LEFT JOIN ssh_servers s ON s.id = q.server_id LEFT JOIN ssh_grants g ON g.id = q.grant_id
        LEFT JOIN users u ON u.id = q.user_id LEFT JOIN devices d ON d.id = q.device_id
        LEFT JOIN workspaces w ON w.id = q.workspace_id LEFT JOIN users a ON a.id = q.approved_by
        WHERE ${where} ORDER BY q.created_at DESC LIMIT 50`)
      .all(...args)
      .map(row => ({ ...row, state: stateOf(row, now()) }))

  const serverRow = s => ({
    id: s.id,
    name: s.name,
    host: s.host,
    port: s.port,
    hostKey: s.host_key,
    hostKeyFingerprint: s.host_key ? lineFingerprint(s.host_key) : null,
    execHost: s.exec_host,
    gateUrl: s.gate_url,
    gate: Boolean(s.gate_url),
    createdAt: s.created_at,
  })

  // ---------- a fresh second factor (approving a certificate, rotating the CA) ----------
  const factorOptions = async (req, userId, purpose) => {
    const passkeys = db.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?').all(userId)
    const totp = Boolean(db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(userId).totp_secret)
    if (!passkeys.length) return { totp, passkey: null }
    const options = await generateAuthenticationOptions({
      rpID: party(db, req).rpID,
      userVerification: 'required',
      allowCredentials: passkeys.map(p => ({ id: p.id, transports: JSON.parse(p.transports ?? '[]') })),
    })
    db.prepare('UPDATE sessions SET challenge = ? WHERE token_hash = ?')
      .run(seal(serverKey, `ssh:${purpose}:${options.challenge}`), sessionFromRequest(db, req, now()).tokenHash)
    return { totp, passkey: options }
  }

  const freshFactor = async (req, userId, body, purpose) => {
    rateLimit(`ssh-factor:${userId}`, 10, 60_000, now(), buckets)
    const user = db.prepare('SELECT totp_secret, locked_until FROM users WHERE id = ?').get(userId)
    if (user.locked_until > now()) throw new HttpError(423, 'locked', { until: user.locked_until })
    if (body.passkey) {
      const session = sessionFromRequest(db, req, now())
      const stored = db.prepare('SELECT challenge FROM sessions WHERE token_hash = ?').get(session.tokenHash)?.challenge
      const challenge = stored ? unseal(serverKey, stored) : ''
      const prefix = `ssh:${purpose}:`
      if (!challenge.startsWith(prefix)) throw new HttpError(409, 'not_started')
      db.prepare('UPDATE sessions SET challenge = NULL WHERE token_hash = ?').run(session.tokenHash)
      const response = body.passkey
      const passkey = typeof response?.id === 'string' && db.prepare('SELECT * FROM passkeys WHERE id = ? AND user_id = ?').get(response.id, userId)
      if (!passkey) throw new HttpError(401, 'bad_code')
      const { origin, rpID } = party(db, req)
      let result
      try {
        result = await verifyAuthenticationResponse({
          response,
          expectedChallenge: challenge.slice(prefix.length),
          expectedOrigin: origin,
          expectedRPID: rpID,
          requireUserVerification: true,
          credential: { id: passkey.id, publicKey: Buffer.from(passkey.public_key, 'base64url'), counter: passkey.counter, transports: JSON.parse(passkey.transports ?? '[]') },
        })
      } catch {
        throw new HttpError(401, 'bad_code')
      }
      if (!result.verified) throw new HttpError(401, 'bad_code')
      db.prepare('UPDATE passkeys SET counter = ? WHERE id = ?').run(result.authenticationInfo.newCounter, passkey.id)
      return
    }
    // A TOTP code only: a backup code is for getting in, not for handing out root.
    const code = String(body.code ?? '').trim()
    if (!user.totp_secret) throw new HttpError(409, 'no_second_factor')
    for (const [k, until] of usedCodes) if (until < now()) usedCodes.delete(k)
    const key = `${userId}:${code}`
    if (!usedCodes.has(key) && verifyTotp(unseal(serverKey, user.totp_secret), code, now())) {
      usedCodes.set(key, now() + 90_000)
      return
    }
    const lock = recordFailure(db, userId, now())
    if (lock) throw new HttpError(423, 'locked', { until: lock })
    throw new HttpError(401, 'bad_code')
  }

  /** Everything that must still hold when a certificate is signed: permission, access, its switch for the workspace. */
  const liveGrant = row => {
    if (!can(db, row.user_id, 'ssh.access')) throw new HttpError(404, 'not_found')
    const grant = db
      .prepare(`SELECT g.*, s.name AS server_name, s.host, s.port, s.host_key, s.gate_url, s.exec_host FROM ssh_grants g
        JOIN ssh_servers s ON s.id = g.server_id
        JOIN ssh_workspace_grants wg ON wg.grant_id = g.id AND wg.workspace_id = ?
        JOIN workspaces w ON w.id = wg.workspace_id AND w.user_id = g.user_id AND w.status = 'active'
        WHERE g.id = ? AND g.user_id = ?`)
      .get(row.workspace_id, row.grant_id, row.user_id)
    if (!grant) throw new HttpError(404, 'not_found')
    return grant
  }

  const signRequest = (row, grant, approvedBy = null) => {
    const user = db.prepare('SELECT name FROM users WHERE id = ?').get(row.user_id)
    const at = now()
    const cert = signCertificate(ca(), {
      pubkey: row.pubkey,
      principal: `tail-${grant.id}`,
      keyId: `tail:${user.name}:${row.device_id}:${row.id}`,
      ip: row.ip,
      from: at - 60_000,
      to: at + CERT_MS,
    })
    db.prepare("UPDATE ssh_requests SET state = 'signed', cert = ?, signed_at = ?, valid_before = ?, approved_by = ? WHERE id = ?")
      .run(cert, at, at + CERT_MS, approvedBy, row.id)
    db.prepare('UPDATE ssh_grants SET last_used_at = ? WHERE id = ?').run(at, grant.id)
  }

  const certAnswer = (row, grant) => ({
    id: row.id,
    state: 'signed',
    ...db.prepare('SELECT cert, valid_before FROM ssh_requests WHERE id = ?').get(row.id),
    unix_user: grant.unix_user,
    host: grant.host,
    port: grant.port,
    host_key: grant.host_key,
    gate: Boolean(grant.gate_url),
    exec: Boolean(grant.exec_host),
  })

  // ---------- admin: the CA, servers, accesses, the log ----------
  browserRoute('GET', '/api/ssh', ({ userId }) => {
    requireAdmin(db, userId)
    const authority = ca()
    const servers = db.prepare('SELECT * FROM ssh_servers ORDER BY name').all()
    const grants = db
      .prepare(`SELECT g.id, g.server_id, g.user_id, u.name AS username, g.unix_user, g.approval, g.root, g.created_at,
          g.last_used_at, g.last_result, (SELECT COUNT(*) FROM ssh_workspace_grants w WHERE w.grant_id = g.id) AS workspaces,
          (SELECT COUNT(*) FROM ssh_requests q WHERE q.grant_id = g.id AND q.state = 'pending' AND q.expires_at > ?) AS pending
        FROM ssh_grants g JOIN users u ON u.id = g.user_id ORDER BY u.name, g.unix_user`)
      .all(now())
    const users = db
      .prepare("SELECT id, name AS username FROM users WHERE status = 'active' ORDER BY name")
      .all()
      .filter(u => can(db, u.id, 'ssh.access'))
      .map(u => ({ ...u }))
    return {
      ca: { publicKey: authority.publicKey, fingerprint: authority.fingerprint, createdAt: authority.createdAt, install: installCommand(authority.publicKey) },
      users,
      servers: servers.map(s => ({
        ...serverRow(s),
        grants: grants
          .filter(g => g.server_id === s.id)
          .map(g => ({
            id: g.id,
            userId: g.user_id,
            username: g.username,
            unixUser: g.unix_user,
            approval: needs2fa(g) ? '2fa' : 'auto',
            root: g.root === 1,
            principal: `tail-${g.id}`,
            createdAt: g.created_at,
            lastUsedAt: g.last_used_at,
            lastResult: g.last_result,
            workspaces: g.workspaces,
            pending: g.pending > 0,
            command: grantCommand(g.unix_user, `tail-${g.id}`),
            revoke: revokeCommand(g.unix_user, `tail-${g.id}`),
          })),
        requests: requestRows('q.server_id = ?', s.id),
      })),
    }
  })

  const serverBody = (body, old = {}) => {
    const name = typeof body.name === 'string' ? body.name.trim().toLowerCase() : old.name
    const host = typeof body.host === 'string' ? body.host.trim() : old.host
    const port = body.port === undefined ? old.port ?? 22 : body.port
    if (!NAME.test(name ?? '')) bad('bad_name')
    if (!HOST.test(host ?? '')) bad('bad_host')
    if (!Number.isInteger(port) || port < 1 || port > 65535) bad()
    let hostKey = old.host_key ?? null
    if (body.host_key !== undefined) {
      const line = String(body.host_key ?? '').trim().split(/\s+/).slice(0, 2).join(' ')
      if (line && !HOST_KEY.test(line)) bad('bad_host_key')
      hostKey = line || null
    }
    let gateUrl = old.gate_url ?? null
    let gateToken = old.gate_token ?? null
    if (body.gate_url !== undefined) {
      gateUrl = String(body.gate_url ?? '').trim() || null
      if (gateUrl) {
        let url
        try {
          url = new URL(gateUrl)
        } catch {
          bad('bad_gate')
        }
        // HTTPS only: the token goes with every call. Plain http only to this machine.
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) bad('bad_gate')
      } else gateToken = null
    }
    if (typeof body.gate_token === 'string' && body.gate_token) gateToken = seal(serverKey, body.gate_token)
    if (gateUrl && !gateToken) bad('bad_gate')
    // The address this machine itself reaches the server at (127.0.0.1 when Tail runs on it): setting it switches on
    // "the server runs the command", so the client's address stops mattering and the gate stays shut.
    let execHost = old.exec_host ?? null
    if (body.exec_host !== undefined) {
      execHost = String(body.exec_host ?? '').trim() || null
      if (execHost && !ipv4(execHost)) bad('bad_exec_host')
    }
    return { name, host, port, hostKey, gateUrl, gateToken, execHost }
  }

  browserRoute('POST', '/api/ssh/servers', async ({ req, userId }) => {
    requireAdmin(db, userId)
    const v = serverBody(await readJson(req))
    if (db.prepare('SELECT 1 FROM ssh_servers WHERE name = ?').get(v.name)) throw new HttpError(409, 'name_taken')
    const id = newId()
    db.prepare('INSERT INTO ssh_servers (id, name, host, port, host_key, gate_url, gate_token, exec_host, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, v.name, v.host, v.port, v.hostKey, v.gateUrl, v.gateToken, v.execHost, now())
    return reply(201, { id })
  })

  const server = id => {
    const row = db.prepare('SELECT * FROM ssh_servers WHERE id = ?').get(id)
    if (!row) throw new HttpError(404, 'not_found')
    return row
  }

  browserRoute('PUT', '/api/ssh/servers/:id', async ({ req, params, userId }) => {
    requireAdmin(db, userId)
    const old = server(params.id)
    const v = serverBody(await readJson(req), old)
    if (db.prepare('SELECT 1 FROM ssh_servers WHERE name = ? AND id != ?').get(v.name, old.id)) throw new HttpError(409, 'name_taken')
    db.prepare('UPDATE ssh_servers SET name = ?, host = ?, port = ?, host_key = ?, gate_url = ?, gate_token = ?, exec_host = ? WHERE id = ?')
      .run(v.name, v.host, v.port, v.hostKey, v.gateUrl, v.gateToken, v.execHost, old.id)
  })

  browserRoute('DELETE', '/api/ssh/servers/:id', ({ params, userId }) => {
    requireAdmin(db, userId)
    const s = server(params.id)
    db.prepare('DELETE FROM ssh_workspace_grants WHERE grant_id IN (SELECT id FROM ssh_grants WHERE server_id = ?)').run(s.id)
    db.prepare('DELETE FROM ssh_grants WHERE server_id = ?').run(s.id)
    db.prepare('DELETE FROM ssh_servers WHERE id = ?').run(s.id)
  })

  browserRoute('POST', '/api/ssh/servers/:id/check', async ({ params, userId }) => {
    requireAdmin(db, userId)
    const s = server(params.id)
    return { ...(await probe(s.host, s.port)), hostKey: Boolean(s.host_key), gate: Boolean(s.gate_url) }
  })

  browserRoute('POST', '/api/ssh/grants', async ({ req, userId }) => {
    requireAdmin(db, userId)
    const body = await readJson(req)
    const s = server(body.server_id)
    const user = db.prepare("SELECT id FROM users WHERE id = ? AND status = 'active'").get(body.user_id)
    if (!user || !can(db, user.id, 'ssh.access')) bad('no_ssh_permission')
    const unix = String(body.unix_user ?? '').trim()
    if (!UNIX_USER.test(unix)) bad('bad_unix_user')
    if (!['auto', '2fa'].includes(body.approval)) bad()
    const root = body.root === true || unix === 'root'
    if (db.prepare('SELECT 1 FROM ssh_grants WHERE user_id = ? AND server_id = ? AND unix_user = ?').get(user.id, s.id, unix))
      throw new HttpError(409, 'grant_exists')
    const id = newId()
    db.prepare('INSERT INTO ssh_grants (id, user_id, server_id, unix_user, approval, root, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, user.id, s.id, unix, root ? '2fa' : body.approval, root ? 1 : 0, now())
    return reply(201, { id, principal: `tail-${id}`, command: grantCommand(unix, `tail-${id}`) })
  })

  browserRoute('DELETE', '/api/ssh/grants/:id', ({ params, userId }) => {
    requireAdmin(db, userId)
    db.prepare('DELETE FROM ssh_workspace_grants WHERE grant_id = ?').run(params.id)
    db.prepare('DELETE FROM ssh_grants WHERE id = ?').run(params.id)
  })

  browserRoute('POST', '/api/ssh/ca/options', async ({ req, userId }) => {
    requireAdmin(db, userId)
    return factorOptions(req, userId, 'rotate')
  })

  browserRoute('POST', '/api/ssh/ca/rotate', async ({ req, userId }) => {
    requireAdmin(db, userId)
    await freshFactor(req, userId, await readJson(req), 'rotate')
    newCa(db, serverKey, now())
    // Each server must trust the new CA before anything works again: their test results no longer say anything.
    db.prepare('UPDATE ssh_grants SET last_result = NULL').run()
  })

  // ---------- a person: their accesses, the switch per workspace, the log ----------
  browserRoute('GET', '/api/me/ssh', ({ userId }) => {
    allowed(userId)
    const grants = db
      .prepare(`SELECT g.id, s.name AS server, g.unix_user, g.approval, g.root, g.last_used_at FROM ssh_grants g
        JOIN ssh_servers s ON s.id = g.server_id WHERE g.user_id = ? ORDER BY s.name, g.unix_user`)
      .all(userId)
    const on = db.prepare(`SELECT wg.grant_id, w.code FROM ssh_workspace_grants wg JOIN workspaces w ON w.id = wg.workspace_id
      WHERE w.user_id = ?`).all(userId)
    return {
      grants: grants.map(g => ({
        id: g.id,
        server: g.server,
        unixUser: g.unix_user,
        approval: needs2fa(g) ? '2fa' : 'auto',
        lastUsedAt: g.last_used_at,
        workspaces: on.filter(o => o.grant_id === g.id).map(o => o.code),
      })),
      requests: requestRows('q.user_id = ?', userId),
    }
  })

  // What the bar on every dashboard page shows: my certificates waiting for approval (none without the permission).
  browserRoute('GET', '/api/me/ssh/pending', ({ userId }) =>
    can(db, userId, 'ssh.access') ? requestRows("q.user_id = ? AND q.state = 'pending' AND q.expires_at > ?", userId, now()) : [])

  browserRoute('PUT', '/api/me/ssh/:grant', async ({ req, params, userId }) => {
    allowed(userId)
    const { workspace, on } = await readJson(req)
    const grant = db.prepare('SELECT id FROM ssh_grants WHERE id = ? AND user_id = ?').get(params.grant, userId)
    const ws = db.prepare("SELECT id FROM workspaces WHERE code = upper(?) AND user_id = ? AND status = 'active'").get(String(workspace ?? ''), userId)
    if (!grant || !ws) throw new HttpError(404, 'not_found')
    if (on === true) db.prepare('INSERT OR IGNORE INTO ssh_workspace_grants (workspace_id, grant_id) VALUES (?, ?)').run(ws.id, grant.id)
    else db.prepare('DELETE FROM ssh_workspace_grants WHERE workspace_id = ? AND grant_id = ?').run(ws.id, grant.id)
  })

  // ---------- approving a request ----------
  const ownRequest = (userId, id) => {
    allowed(userId)
    const row = db.prepare('SELECT * FROM ssh_requests WHERE id = ? AND user_id = ?').get(id, userId)
    if (!row) throw new HttpError(404, 'not_found')
    return row
  }

  browserRoute('GET', '/api/ssh/requests/:id', ({ params, userId }) => {
    const row = ownRequest(userId, params.id)
    return { ...requestRows('q.id = ?', row.id)[0], valid_minutes: CERT_MS / 60_000 }
  })

  browserRoute('POST', '/api/ssh/requests/:id/options', async ({ req, params, userId }) => {
    ownRequest(userId, params.id)
    return factorOptions(req, userId, params.id)
  })

  browserRoute('POST', '/api/ssh/requests/:id/approve', async ({ req, params, userId }) => {
    const row = ownRequest(userId, params.id)
    if (stateOf(row, now()) !== 'pending') throw new HttpError(409, 'request_gone')
    await freshFactor(req, userId, await readJson(req), row.id)
    const grant = liveGrant(row)
    // Signed once: two approvals at the same moment must not both sign.
    if (db.prepare("UPDATE ssh_requests SET state = 'approving' WHERE id = ? AND state = 'pending'").run(row.id).changes !== 1)
      throw new HttpError(409, 'request_gone')
    signRequest(row, grant, userId)
  })

  browserRoute('POST', '/api/ssh/requests/:id/refuse', ({ params, userId }) => {
    const row = ownRequest(userId, params.id)
    db.prepare("UPDATE ssh_requests SET state = 'refused' WHERE id = ? AND state = 'pending'").run(row.id)
  })

  // ---------- a device asks ----------
  r.add('POST', '/api/ssh/certs', async ({ req }) => {
    const dev = device(req)
    allowed(dev.user_id)
    const body = await readJson(req)
    const pubkey = String(body.pubkey ?? '').trim()
    ed25519Key(pubkey)
    const ip = ipv4(clientIp(req, ipHeader))
    if (!ip) throw new HttpError(422, 'ipv4_required')
    const ws = db.prepare("SELECT id FROM workspaces WHERE (id = ? OR code = upper(?)) AND user_id = ? AND status = 'active'")
      .get(String(body.workspace_id ?? ''), String(body.workspace_id ?? ''), dev.user_id)
    const found = ws && db
      .prepare(`SELECT g.id FROM ssh_grants g JOIN ssh_servers s ON s.id = g.server_id
        JOIN ssh_workspace_grants wg ON wg.grant_id = g.id AND wg.workspace_id = ? WHERE s.name = ? AND g.user_id = ?`)
      .get(ws.id, String(body.server ?? '').toLowerCase(), dev.user_id)
    if (!found) throw new HttpError(404, 'no_access')
    rateLimit(`ssh:${found.id}`, 10, 3600_000, now(), buckets)
    const row = { id: newId(), grant_id: found.id, user_id: dev.user_id, device_id: dev.id, workspace_id: ws.id, ip, pubkey }
    const grant = liveGrant(row)
    if (!grant.host_key) throw new HttpError(409, 'no_host_key')
    db.prepare(`INSERT INTO ssh_requests (id, grant_id, user_id, server_id, device_id, workspace_id, ip, pubkey, state, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(row.id, row.grant_id, row.user_id, grant.server_id, row.device_id, row.workspace_id, ip, pubkey, now(), now() + PENDING_MS)
    if (needs2fa(grant))
      return reply(202, { id: row.id, state: 'pending', approve_url: `${baseUrl(db, req)}/ssh/approve/${row.id}`, unix_user: grant.unix_user, expires_at: now() + PENDING_MS })
    signRequest(row, grant)
    return certAnswer(row, grant)
  })

  const deviceRequest = (req, id) => {
    const dev = device(req)
    const row = db.prepare('SELECT * FROM ssh_requests WHERE id = ? AND device_id = ?').get(id, dev.id)
    if (!row) throw new HttpError(404, 'not_found')
    return row
  }

  r.add('GET', '/api/ssh/certs/:id', ({ req, params }) => {
    const row = deviceRequest(req, params.id)
    const state = stateOf(row, now())
    if (state === 'pending' || state === 'approving') return reply(202, { id: row.id, state: 'pending' })
    if (state !== 'signed') throw new HttpError(410, state)
    return certAnswer(row, liveGrant(row))
  })

  // Opens the server's gate for the IP the certificate is bound to (the gate's token never leaves the Tail Server).
  r.add('POST', '/api/ssh/certs/:id/open', async ({ req, params }) => {
    const row = deviceRequest(req, params.id)
    if (row.state !== 'signed' || row.valid_before <= now()) throw new HttpError(410, 'expired')
    if (ipv4(clientIp(req, ipHeader)) !== row.ip) throw new HttpError(409, 'ip_changed')
    const grant = liveGrant(row)
    if (!grant.gate_url) return
    const token = unseal(serverKey, db.prepare('SELECT gate_token FROM ssh_servers WHERE id = ?').get(grant.server_id).gate_token)
    let res
    try {
      res = await fetch(grant.gate_url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        // Open until the certificate expires (an hour at most): the person approved that hour, not more.
        body: JSON.stringify({ ip: row.ip, minutes: Math.ceil((row.valid_before - now()) / 60_000) }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      throw new HttpError(502, 'gate_failed')
    }
    if (!res.ok) throw new HttpError(502, 'gate_failed', { status: res.status })
  })

  // The server runs the command itself (ssh to exec_host, a two-minute certificate for a throwaway key): the approved
  // request is the permission, the client's address does not matter. Output is text, capped; every command is logged.
  const running = new Set()
  r.add('POST', '/api/ssh/certs/:id/exec', async ({ req, params }) => {
    const row = deviceRequest(req, params.id)
    if (row.state !== 'signed' || row.valid_before <= now()) throw new HttpError(410, 'expired')
    const grant = liveGrant(row)
    if (!grant.exec_host || !grant.host_key) throw new HttpError(404, 'no_exec')
    const command = (await readJson(req)).command
    if (typeof command !== 'string' || !command || command.length > 8000 || command.includes('\0')) bad('bad_command')
    rateLimit(`ssh-exec:${row.id}`, 120, 60_000, now(), buckets)
    if (running.size >= 4) throw new HttpError(429, 'busy')
    const dir = mkdtempSync(join(tmpdir(), 'tail-exec-'))
    running.add(dir)
    const logId = newId()
    db.prepare('INSERT INTO ssh_commands (id, request_id, at, command) VALUES (?, ?, ?, ?)').run(logId, row.id, now(), command.slice(0, 1000))
    try {
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'tail', '-f', join(dir, 'k')])
      const at = now()
      writeFileSync(join(dir, 'k-cert.pub'), signCertificate(ca(), {
        pubkey: readFileSync(join(dir, 'k.pub'), 'utf8'), principal: `tail-${grant.id}`, keyId: `tail-exec:${row.id}`,
        ip: grant.exec_host, from: at - 60_000, to: at + 120_000,
      }) + '\n')
      writeFileSync(join(dir, 'hosts'), `${grant.exec_host} ${grant.host_key}\n`)
      const out = await new Promise(resolve =>
        execFile('ssh', ['-i', join(dir, 'k'), '-o', 'IdentitiesOnly=yes', '-o', `UserKnownHostsFile=${join(dir, 'hosts')}`,
          '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', String(grant.port),
          `${grant.unix_user}@${grant.exec_host}`, command], { timeout: 100_000, maxBuffer: 1_000_000 }, (error, stdout, stderr) =>
          resolve({ code: error ? (typeof error.code === 'number' ? error.code : 255) : 0, stdout, stderr, truncated: error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })))
      db.prepare('UPDATE ssh_commands SET code = ? WHERE id = ?').run(out.code, logId)
      db.prepare('UPDATE ssh_grants SET last_used_at = ? WHERE id = ?').run(now(), grant.id)
      return out
    } finally {
      running.delete(dir)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // What happened with the certificate: the admin's page shows whether each access works.
  r.add('POST', '/api/ssh/certs/:id/result', async ({ req, params }) => {
    const row = deviceRequest(req, params.id)
    const { ok, problem } = await readJson(req)
    const result = ok === true ? 'ok' : ['refused', 'unreachable', 'host_key', 'gate', 'error'].includes(problem) ? problem : 'error'
    db.prepare('UPDATE ssh_requests SET result = ? WHERE id = ?').run(result, row.id)
    db.prepare('UPDATE ssh_grants SET last_result = ?, last_used_at = ? WHERE id = ?').run(result, now(), row.grant_id)
  })
}
