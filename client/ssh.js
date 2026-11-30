// /tail ssh <server> -- <command>: a throwaway key made here, a one-hour certificate from the Tail Server for it,
// then plain ssh. Nothing lasting stays on this PC: a certificate and its key go once their hour is over.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { join } from 'node:path'

import { ApiError, createApi } from './api.js'
import { configDir } from './config.js'

const NAME = /^[a-z0-9][a-z0-9_.-]{0,31}$/
const POLL_MS = 2000
const WAIT_MS = 100_000 // under the 2 minutes a Bash call of Claude gets by default

export const sshDir = server => join(configDir(), 'ssh', server)
/**
 * At a session's end: what has expired goes. A certificate still in its hour stays for the next chats on this PC (a
 * /clear or a new chat ends a session: dropping everything made each of them ask for a new approval), and so does a
 * request still waiting to be approved. Nothing is kept past its time.
 */
export function dropSshKeys(now = Date.now()) {
  const root = join(configDir(), 'ssh')
  let servers = []
  try {
    servers = readdirSync(root)
  } catch {
    return
  }
  const until = file => {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      return data.valid_before ?? data.expires_at ?? 0
    } catch {
      return 0
    }
  }
  for (const server of servers) {
    const dir = join(root, server)
    if (until(join(dir, 'cert.json')) > now || until(join(dir, 'pending.json')) > now) continue
    rmSync(dir, { recursive: true, force: true })
  }
}

/** fetch over IPv4 only: the certificate is bound to the address the SSH connection will come from. */
export function ipv4Fetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const req = (target.protocol === 'https:' ? https : http).request(target, { method, headers, family: 4, signal }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, text: async () => Buffer.concat(chunks).toString('utf8') }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

const readJson = file => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
const slashes = path => path.split(String.fromCharCode(92)).join('/')

/** What ssh said, as the server's log keeps it. */
export function problemOf(code, stderr) {
  if (code !== 255) return null
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) return 'host_key'
  if (/Permission denied/i.test(stderr)) return 'refused'
  return 'unreachable'
}

const runSsh = args => {
  const out = spawnSync('ssh', args, { stdio: ['inherit', 'inherit', 'pipe'], encoding: 'utf8', windowsHide: true })
  if (out.error) throw new Error(`ssh not found (${out.error.code}) — install OpenSSH`)
  return { code: out.status ?? 255, stderr: out.stderr ?? '' }
}

const keygen = file => {
  const out = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'tail', '-f', file], { encoding: 'utf8', windowsHide: true })
  if (out.error || out.status !== 0) throw new Error('ssh-keygen failed — install OpenSSH')
}

/**
 * Runs `command` on `server` as the unix user the admin gave. Returns {code, line}: the exit code to end with, and the
 * line to print (none when the command ran: its own output is what counts).
 */
export async function sshRun({ device, workspaceId, server, command, api, run = runSsh, makeKey = keygen, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  if (!NAME.test(server ?? '')) throw new Error('which server? — run "/tail ssh" for the list')
  if (!command) throw new Error(`what to run? — node cli.js ssh ${server} -- <command>`)
  api ??= createApi({ ...device, fetch: ipv4Fetch })
  const dir = sshDir(server)
  const files = { key: join(dir, 'key'), cert: join(dir, 'key-cert.pub'), state: join(dir, 'cert.json'), pending: join(dir, 'pending.json'), hosts: join(dir, 'known_hosts') }

  const save = cert => {
    writeFileSync(files.cert, cert.cert + '\n', { mode: 0o600 })
    const name = cert.port === 22 ? cert.host : `[${cert.host}]:${cert.port}`
    writeFileSync(files.hosts, `${name} ${cert.host_key}\n`, { mode: 0o600 })
    writeFileSync(files.state, JSON.stringify(cert), { mode: 0o600 })
    rmSync(files.pending, { force: true })
    return cert
  }

  /** A valid certificate here, one being approved, or a new request. */
  const certificate = async () => {
    const held = readJson(files.state)
    if (held && held.valid_before > now() + 60_000 && existsSync(files.key) && existsSync(files.cert)) return held
    const pending = readJson(files.pending)
    if (pending && pending.expires_at > now()) {
      for (const until = now() + WAIT_MS; now() < until; await sleep(POLL_MS)) {
        try {
          const { status, data } = await api.raw('GET', `/api/ssh/certs/${encodeURIComponent(pending.id)}`)
          if (status === 200) return save(data)
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 410) throw error
          rmSync(dir, { recursive: true, force: true })
          throw new Error(`the request was ${error.code === 'refused' ? 'refused' : 'not approved in time'} — run the same command again for a new one`)
        }
      }
      return { waiting: pending }
    }
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    makeKey(files.key)
    const pubkey = readFileSync(`${files.key}.pub`, 'utf8').trim()
    let answer
    try {
      answer = await api.raw('POST', '/api/ssh/certs', { server, workspace_id: workspaceId, pubkey })
    } catch (error) {
      rmSync(dir, { recursive: true, force: true })
      if (error instanceof ApiError && error.status === 404)
        throw new Error(`no SSH access to ${server} for this workspace — switch it on in the workspace page (Manage); "/tail ssh" lists what is on`)
      if (error instanceof ApiError && error.code === 'no_host_key') throw new Error(`the admin has not confirmed the host key of ${server} yet`)
      throw error
    }
    const { status, data } = answer
    if (status === 202) {
      writeFileSync(files.pending, JSON.stringify(data), { mode: 0o600 })
      return { asked: data }
    }
    return save(data)
  }

  const report = (id, ok, problem) => api.raw('POST', `/api/ssh/certs/${encodeURIComponent(id)}/result`, { ok, problem }).catch(() => {})

  for (let attempt = 0; ; attempt++) {
    const cert = await certificate()
    if (cert.asked) return { code: 1, line: `tail: approve SSH as ${cert.asked.unix_user} on ${server} for 1 hour → ${cert.asked.approve_url} — once approved, run the same command again` }
    if (cert.waiting) return { code: 1, line: `tail: not approved yet → ${cert.waiting.approve_url} — once approved, run the same command again` }
    // The server runs it, unless this certificate is known not to allow that: a certificate kept from before the
    // admin switched it on does not say, and the server's answer settles it (404: not here, the old way, remembered).
    if (cert.exec !== false) {
      let answer = null
      try {
        answer = await api.raw('POST', `/api/ssh/certs/${encodeURIComponent(cert.id)}/exec`, { command })
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error
        writeFileSync(files.state, JSON.stringify({ ...cert, exec: false }), { mode: 0o600 })
      }
      if (answer) {
        const { status, data } = answer
        if (status === 200) {
          process.stdout.write(data.stdout ?? '')
          process.stderr.write(data.stderr ?? '')
          if (data.truncated) process.stderr.write('tail: output cut at 1 MB\n')
          return { code: data.code }
        }
        return { code: 1, line: `tail: ${server} did not run the command (${status})` }
      }
    }
    if (cert.gate) {
      try {
        await api.raw('POST', `/api/ssh/certs/${encodeURIComponent(cert.id)}/open`)
      } catch (error) {
        if (error instanceof ApiError && [409, 410].includes(error.status) && attempt === 0) {
          rmSync(dir, { recursive: true, force: true }) // this PC's address changed: a certificate for the new one
          continue
        }
        if (error instanceof ApiError && error.status === 502) {
          await report(cert.id, false, 'gate')
          return { code: 1, line: `tail: the gate of ${server} did not open — the admin's SSH page shows the gate` }
        }
        throw error
      }
    }
    const { code, stderr } = run([
      '-i', files.key,
      '-o', 'IdentitiesOnly=yes',
      '-o', `UserKnownHostsFile="${slashes(files.hosts)}"`,
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=15',
      '-p', String(cert.port),
      `${cert.unix_user}@${cert.host}`,
      command,
    ])
    const problem = problemOf(code, stderr)
    // Refused with a certificate that should work: most often this PC's address changed. One new one, then report.
    if (problem === 'refused' && attempt === 0) {
      await report(cert.id, false, problem)
      rmSync(dir, { recursive: true, force: true })
      continue
    }
    if (stderr) process.stderr.write(stderr)
    await report(cert.id, !problem, problem)
    if (!problem) return { code }
    const why = {
      refused: `${server} refused the certificate — the admin's SSH page shows the steps (CA trusted, principal for ${cert.unix_user}, ${cert.unix_user} allowed by AllowUsers/AllowGroups if sshd uses them)`,
      host_key: `the host key of ${server} is not the one the admin confirmed — nothing was sent; tell the admin`,
      unreachable: `${server} is unreachable on port ${cert.port}`,
    }[problem]
    return { code, line: `tail: ${why}` }
  }
}

/** `/tail ssh` alone: the servers this workspace's Claude may reach. */
export const listLine = (accesses, command) =>
  accesses.length
    ? accesses.map(a => `tail: ${a.server} as ${a.unix_user}${a.approval === '2fa' ? ' (each hour approved with a second factor)' : ''}`).join('\n') + `\ntail: run ${command} <server> -- <command>`
    : 'tail: no SSH access for this workspace — an admin gives one, then switch it on in the workspace page (Manage)'
