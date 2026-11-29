import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = name => fileURLToPath(new URL(`../../client/${name}`, import.meta.url))

/** Runs a client script like Claude Code would: JSON on stdin, cwd set, our config dir. */
export function run(name, { cwd, args = [], stdin = '', env = {} }) {
  return new Promise(resolve => {
    const started = Date.now()
    const child = spawn(process.execPath, [script(name), ...args], { cwd, env: { ...process.env, ...env } })
    let out = ''
    let err = ''
    child.stdout.on('data', d => (out += d))
    child.stderr.on('data', d => (err += d))
    child.on('close', code => resolve({ code, out: out.trim(), err, ms: Date.now() - started }))
    child.stdin.end(stdin)
  })
}

/** Polls `check` every `every` ms until it returns a truthy value (default 20 s). */
export async function waitFor(check, ms = 20_000, every = 200) {
  const until = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value || Date.now() > until) return value
    await new Promise(r => setTimeout(r, every))
  }
}
