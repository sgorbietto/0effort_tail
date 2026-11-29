#!/usr/bin/env node
// The Tail runner: a machine with Docker that runs remote sessions. It connects out to the Tail Server (no open
// port), so it works behind NAT. Commands:
//   node runner/main.js register <server> <code>   once: makes its key, registers with the admin's code, waits for
//                                                  the admin to approve it (the fingerprint must match)
//   node runner/main.js run                        the service: builds the session image, then starts and watches
//                                                  the session containers the server hands it
// Its key and token are in ~/.config/0effort-tail-runner/runner.json (mode 600), or TAIL_RUNNER_DIR.

import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { cpus, homedir, hostname, totalmem } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { keyFingerprint, newDeviceKeys, openSealed } from '../shared/crypto.js'
import { PLUGIN_VERSION } from '../shared/protocol.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const IMAGE = `0effort-tail-session:${PLUGIN_VERSION}`
const NETWORK = 'tailrun'
const LABEL = '0effort-tail.session'
const EXIT_REMOVED = 3 // the server no longer knows this runner: systemd must not restart it (RestartPreventExitStatus)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const log = line => console.log(`tail-runner: ${line}`)

const dir = () => process.env.TAIL_RUNNER_DIR ?? join(homedir(), '.config', '0effort-tail-runner')
const file = () => join(dir(), 'runner.json')
function save(config) {
  mkdirSync(dir(), { recursive: true, mode: 0o700 })
  const temp = `${file()}.tmp`
  writeFileSync(temp, JSON.stringify(config, null, 2), { mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, file())
}
const load = () => (existsSync(file()) ? JSON.parse(readFileSync(file(), 'utf8')) : null)

const docker = (args, { input } = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile('docker', args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(`docker ${args[0]}: ${(stderr || error.message).trim().split('\n').pop()}`)) : resolve(stdout.trim()),
    )
    if (input !== undefined) child.stdin.end(input)
  })

async function request(config, method, path, body, timeout = 15_000) {
  const res = await fetch(config.server + path, {
    method,
    headers: { ...(config.token ? { authorization: `Bearer ${config.token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  })
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    // A proxy in front of a server that is restarting answers with an HTML page.
    throw Object.assign(new Error(`Tail Server not answering (${res.status})`), { status: res.status })
  }
  if (!res.ok) throw Object.assign(new Error(`Tail Server answered ${res.status}${data?.code ? ` (${data.code})` : ''}`), { status: res.status, code: data?.code })
  return data
}

async function register(server, code) {
  if (!server || !code) throw new Error('usage: node runner/main.js register <server> <code>')
  server = server.replace(/\/+$/, '')
  if (!/^https:\/\//.test(server) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(server))
    throw new Error('the Tail Server address must be https:// (or http://127.0.0.1 on this machine)')
  const dockerVersion = await docker(['version', '--format', '{{.Server.Version}}']).catch(() => {
    throw new Error('Docker is not reachable: install it and run this as a user in the "docker" group')
  })
  const keys = await newDeviceKeys()
  const host = { cpus: cpus().length, ram_mb: Math.round(totalmem() / 1024 ** 2), docker: dockerVersion, name: hostname() }
  const reg = await request({ server }, 'POST', '/api/runner/register', { code, public_key: keys.publicKey, host })
  const config = { server, runner_id: reg.runner_id, name: reg.name, token: reg.token, ...keys }
  save(config)
  log(`registered as "${reg.name}" — in the Tail Server (Settings → Remote sessions) approve it only if it shows the fingerprint ${await keyFingerprint(keys.publicKey)}`)
  for (;;) {
    const { status } = await request(config, 'GET', '/api/runner/jobs?wait=0')
    if (status === 'active') break
    await sleep(3000)
  }
  log('approved — now start the service: node runner/main.js run (or the systemd unit in deploy/tail-runner.service)')
}

// Built on the host's network: Docker's default bridge may have no way out (a firewall that only lets tailrun0 out).
async function ensureImage() {
  if (await docker(['image', 'inspect', IMAGE]).then(() => true, () => false)) return
  log(`building ${IMAGE} (a few minutes, once per version)`)
  await new Promise((resolve, reject) => {
    const child = spawn('docker', ['build', '--network', 'host', '-t', IMAGE, '-f', join(REPO, 'runner', 'Dockerfile'), REPO], { stdio: 'inherit' })
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(`docker build failed (${code})`))))
  })
}

/** The containers' own network: out to the Internet, no traffic between containers (see the README for the host firewall). */
async function ensureNetwork() {
  if (await docker(['network', 'inspect', NETWORK]).then(() => true, () => false)) return
  await docker(['network', 'create', '--driver', 'bridge', '-o', 'com.docker.network.bridge.name=tailrun0', '-o', 'com.docker.network.bridge.enable_icc=false', NETWORK])
}

/** The sealed part of a job, checked: made for this workspace, recently, never seen before. */
export async function openJob(privateKey, job, seen, now = Date.now()) {
  const secret = JSON.parse(new TextDecoder().decode(await openSealed(privateKey, job.sealed)))
  if (secret.workspace !== job.workspace.id) throw new Error('sealed for another workspace')
  if (!(secret.exp > now)) throw new Error('sealed too long ago')
  if (typeof secret.nonce !== 'string' || seen.has(secret.nonce)) throw new Error('sealed blob used twice')
  seen.add(secret.nonce)
  if (typeof secret.key !== 'string' || !secret.claude?.token) throw new Error('no key or no Claude token')
  return secret
}

const containerName = sid => `tail-${sid.replace(/[^A-Za-z0-9_.-]/g, '')}`

async function run() {
  const config = load()
  if (!config) throw new Error('not registered: node runner/main.js register <server> <code>')
  await ensureImage()
  // Images of earlier versions: about 1 GB each, never used again.
  const tags = (await docker(['images', IMAGE.split(':')[0], '--format', '{{.Repository}}:{{.Tag}}'])).split(/\r?\n/).filter(tag => tag && tag !== IMAGE)
  if (tags.length) await docker(['image', 'rm', ...tags]).catch(error => log(`old images left: ${error.message}`))
  await ensureNetwork()
  // Containers of a runner that stopped: they have nobody to report to; the server ends their sessions.
  const left = await docker(['ps', '-aq', '--filter', `label=${LABEL}`])
  if (left) await docker(['rm', '-f', ...left.split('\n')])
  const children = new Map() // session id → child
  const seen = new Set()
  const report = (sid, ok, message) =>
    request(config, 'POST', `/api/runner/sessions/${encodeURIComponent(sid)}`, { ok, message }).catch(error => log(`report ${sid}: ${error.message}`))

  async function start(job) {
    let secret
    try {
      secret = await openJob(config.privateKey, job, seen)
    } catch (error) {
      log(`session ${job.session_id} refused: ${error.message}`)
      return report(job.session_id, false, `refused: ${error.message}`)
    }
    const fake = process.env.TAIL_RUNNER_FAKE_ENGINE // tests only: a stand-in for the Agent SDK, mounted read-only
    const args = [
      'run', '-i', '--rm', '--name', containerName(job.session_id), '--label', `${LABEL}=${job.session_id}`,
      '--network', NETWORK, '--cpus', String(job.vcpu), '--memory', `${job.ram_mb}m`, '--memory-swap', `${job.ram_mb}m`,
      '--pids-limit', '2048', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--tmpfs', '/run/tail:rw,size=4m,mode=0700,uid=1000,gid=1000',
      ...(fake ? ['-v', `${fake}:/opt/tail/fake-engine.js:ro`, '-e', 'TAIL_ENGINE=/opt/tail/fake-engine.js'] : []),
      IMAGE,
    ]
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    children.set(job.session_id, child)
    let tail = ''
    const keep = chunk => {
      tail = (tail + chunk).slice(-2000)
      for (const line of String(chunk).split('\n').filter(Boolean)) log(`[${job.session_id.slice(0, 6)}] ${line}`)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.stdin.end(
      JSON.stringify({
        server: config.server,
        session_id: job.session_id,
        device: job.device,
        workspace: job.workspace,
        key: secret.key,
        claude: secret.claude,
        github: secret.github ?? null,
        prefs: secret.prefs ?? null,
        idle_minutes: job.idle_minutes,
      }),
    )
    log(`session ${job.session_id} started (${job.workspace.code}, ${job.vcpu} vCPU, ${job.ram_mb} MB)`)
    child.on('close', code => {
      children.delete(job.session_id)
      const last = tail.trim().split('\n').pop()?.replace(/^tail-agent: /, '') ?? ''
      log(`session ${job.session_id} ended (${code})`)
      report(job.session_id, code === 0, code === 0 ? null : last.slice(0, 500) || `exit ${code}`)
    })
  }

  log(`running for ${config.server}`)
  for (;;) {
    let answer
    try {
      answer = await request(config, 'GET', `/api/runner/jobs?running=${[...children.keys()].map(encodeURIComponent).join(',')}`, undefined, 65_000)
    } catch (error) {
      if (error.status === 401) {
        log('this runner was removed from the Tail Server: stopping its sessions')
        await Promise.all([...children.keys()].map(sid => docker(['kill', containerName(sid)]).catch(() => {})))
        process.exit(EXIT_REMOVED)
      }
      log(error.message)
      await sleep(5000)
      continue
    }
    if (answer.status !== 'active') {
      await sleep(5000)
      continue
    }
    for (const job of answer.jobs) await start(job)
    for (const sid of answer.kill) await docker(['kill', containerName(sid)]).catch(() => {})
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2)
  const commands = { register: () => register(...args), run }
  if (!commands[command]) {
    console.error('usage: node runner/main.js register <server> <code> | run')
    process.exit(2)
  }
  commands[command]().catch(error => {
    console.error(`tail-runner: ${error.message}`)
    process.exit(1)
  })
}

