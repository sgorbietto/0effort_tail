// Copies the client the Claude Code plugin runs into tail/, so the extension runs the very same code.
import { cpSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const repo = fileURLToPath(new URL('..', import.meta.url))
rmSync(`${here}tail`, { recursive: true, force: true })
for (const dir of ['client', 'shared', 'scripts']) cpSync(`${repo}${dir}`, `${here}tail/${dir}`, { recursive: true })
writeFileSync(`${here}tail/package.json`, JSON.stringify({ type: 'module', private: true }))
cpSync(`${repo}server/public/img/icon-192.png`, `${here}icon.png`)
cpSync(`${repo}LICENSE`, `${here}LICENSE`)
console.log('tail: client copied into vscode/tail')
