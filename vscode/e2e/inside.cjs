// Runs inside the VS Code started by run.mjs: waits for the extension to bring the folder to the latest
// version, then writes what it saw for the test to check.
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const vscode = require('vscode')

exports.run = async () => {
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath
  const file = join(root, 'src', 'app.js')
  for (let i = 0; i < 300 && !(existsSync(file) && readFileSync(file, 'utf8') === 'v1'); i++) await new Promise(r => setTimeout(r, 200))
  const commands = (await vscode.commands.getCommands(true)).filter(c => c.startsWith('tail.'))
  writeFileSync(process.env.TAIL_E2E_OUT, JSON.stringify({ synced: existsSync(file) && readFileSync(file, 'utf8'), commands }))
}
