// The 0effort Tail extension: a shell around the same client the Claude Code plugin runs. It installs and updates the
// plugin, brings a workspace to its latest version as soon as the folder opens (before Claude does), shows the
// workspace in the status bar and offers the /tail commands in the palette. Claude's turns stay with the plugin's hooks.

const { spawn } = require('node:child_process')
const { existsSync, readFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { isAbsolute, join } = require('node:path')
const vscode = require('vscode')

const TAIL = join(__dirname, 'tail') // the client, copied in by build.mjs
const STATUS_MS = 2 * 60_000

let channel
let bar

/** Runs a client script with VS Code's own Node (Electron as Node); every line goes to the output channel. */
function run(script, args, cwd, onLine = () => {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [isAbsolute(script) ? script : join(TAIL, script), ...args], {
      cwd: cwd ?? TAIL,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
    })
    let out = ''
    const take = chunk => {
      const text = chunk.toString()
      out += text
      for (const line of text.split(/\r?\n/).filter(Boolean)) {
        channel.appendLine(line)
        onLine(line)
      }
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    child.on('error', error => resolve({ ok: false, out: `tail: ${error.message}` }))
    child.on('close', code => resolve({ ok: code === 0, out: out.trim() }))
  })
}

const folder = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
const configDir = () => process.env.TAIL_CONFIG_DIR ?? join(homedir(), '.config', '0effort-tail')
// The installed plugin's client, through the launcher /tail uses: the editor and Claude then run one version on one
// config (an older copy bundled here once wiped a restore the plugin was running). The bundled copy only installs and pairs.
const cli = (args, cwd = folder()) => {
  const launcher = join(configDir(), 'tail.mjs')
  return run(existsSync(launcher) ? launcher : 'client/cli.js', args, cwd)
}
const say = (result, quiet = false) => {
  const text = result.out.replace(/^tail: /gm, '')
  if (!result.ok) return vscode.window.showWarningMessage(`Tail: ${text}`)
  if (!quiet) vscode.window.showInformationMessage(`Tail: ${text}`)
}

function server() {
  try {
    return JSON.parse(readFileSync(join(configDir(), 'device.json'), 'utf8')).server
  } catch {
    return null
  }
}

/** "tail: name · v12 from PC 14/11 · lock: PC · queue: 0" → the bar; anything else: this folder is not linked. */
async function refresh() {
  if (!folder()) return bar.hide()
  bar.show()
  if (!server()) {
    bar.text = '$(debug-disconnect) Tail'
    bar.tooltip = 'Tail: this PC is not paired — click to pair it'
    return
  }
  const r = await cli(['status'])
  const m = /^tail: (.+?) · (v\d+)[^·]*· lock: ([^·]+?) · queue: (\d+)/.exec(r.out)
  if (!m) {
    bar.text = '$(cloud) Tail'
    bar.tooltip = r.out.replace(/^tail: /, 'Tail: ')
    return
  }
  const [, name, seq, lock, queue] = m
  bar.text = `$(cloud) ${seq}${lock === 'free' ? '' : ` · ${lock}`}${queue !== '0' ? ` · $(arrow-up)${queue}` : ''}`
  bar.tooltip = `Tail: ${name} · ${r.out.split(' · ').slice(1).join(' · ')}`
}

/** Installs or updates the plugin, ponytail and restic: once per version of this extension. */
async function ensureInstalled(context, force = false) {
  if (process.env.TAIL_NO_INSTALL === '1') return true // the e2e test, or a PC whose plugin is managed by hand
  const version = context.extension.packageJSON.version
  if (!force && context.globalState.get('installedFor') === version) return true
  // The first time, ask: it writes into this user's Claude Code setup. Updates after a yes need no new question;
  // a "not now" is remembered, and "Tail: Update" or pairing installs later.
  if (!force && !context.globalState.get('installedFor')) {
    if (context.globalState.get('installDeclined')) return false
    const yes = 'Install'
    const choice = await vscode.window.showInformationMessage(
      'Tail: install the 0effort-tail plugin for Claude Code, with ponytail (a token-saving plugin by another author) and restic (backups)? They go into your user folder (~/.claude and ~/.config/0effort-tail).',
      { modal: true },
      yes,
      'Not now',
    )
    if (choice !== yes) {
      await context.globalState.update('installDeclined', true)
      return false
    }
  }
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'Tail: installing the Claude Code plugin' },
    () => run('scripts/install.js', ['update']),
  )
  if (!result.ok) {
    vscode.window.showWarningMessage(`Tail: ${result.out.split('\n').pop().replace(/^tail: /, '')}`)
    return false
  }
  await context.globalState.update('installedFor', version)
  return true
}

/** On open: the latest version in, unless an editor holds unsaved changes the files on disk would be swapped under. */
async function syncOnOpen() {
  if (!folder() || !server()) return
  if (vscode.workspace.textDocuments.some(d => d.isDirty)) {
    channel.appendLine('tail: unsaved editors — the latest version is taken when Claude opens')
    return
  }
  const r = await cli(['sync'])
  if (r.ok ? /^tail: (took|newer|in use)/m.test(r.out) : !/not a workspace/.test(r.out)) say(r)
}

async function pair() {
  const url = await vscode.window.showInputBox({ title: 'Tail: pair this PC', prompt: 'Address of your Tail Server', placeHolder: 'https://tail.example.com', ignoreFocusOut: true })
  if (!url) return
  const code = await vscode.window.showInputBox({ title: 'Tail: pair this PC', prompt: 'Code from the dashboard (Link a PC), or leave empty to get one', ignoreFocusOut: true })
  if (code === undefined) return
  if (server() && (await vscode.window.showWarningMessage(`This PC is already paired with ${server()}. Pair again?`, { modal: true }, 'Pair again')) !== 'Pair again') return
  const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Tail: waiting for you to approve this PC in the browser', cancellable: false }, () =>
    run('scripts/install.js', ['pair', url.trim(), ...(code.trim() ? [code.trim()] : [])], undefined, line => {
      const open = /open (https?:\/\/\S+) to approve this PC \(code (\S+), fingerprint ([^)]+)\)/.exec(line)
      if (open)
        vscode.window.showInformationMessage(`Tail: approve this PC in the browser — the page must show the fingerprint ${open[3]}`, 'Open').then(choice => choice && vscode.env.openExternal(vscode.Uri.parse(open[1])))
      const check = /the approve page must show the fingerprint (.+)$/.exec(line)
      if (check) vscode.window.showInformationMessage(`Tail: the approve page must show the fingerprint ${check[1]}`)
    }),
  )
  say(r)
  refresh()
}

function activate(context) {
  channel = vscode.window.createOutputChannel('Tail')
  bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50)
  bar.command = 'tail.menu'
  const ask = (prompt, placeHolder) => vscode.window.showInputBox({ title: 'Tail', prompt, placeHolder, ignoreFocusOut: true })
  const commands = {
    'tail.status': async () => say(await cli(['status'])),
    'tail.list': async () => {
      const r = await cli(['list'])
      if (!r.ok) return say(r)
      const pick = await vscode.window.showQuickPick(r.out.split('\n').map(l => l.replace(/^tail: /, '')), { title: 'Tail: your workspaces' })
      if (pick) vscode.env.clipboard.writeText(pick.split(' · ')[0]).then(() => vscode.window.showInformationMessage(`Tail: ID ${pick.split(' · ')[0]} copied`))
    },
    'tail.take': async () => (say(await cli(['take'])), refresh()),
    'tail.restore': async () => {
      const seq = await ask('Version to restore (empty: the latest)', 'e.g. 12')
      if (seq === undefined) return
      say(await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Tail: restoring' }, () => cli(['restore', ...(seq.trim() ? [seq.trim()] : [])])))
      refresh()
    },
    'tail.point': async () => {
      const label = await ask('Name of the restore point', 'before the refactor')
      if (label !== undefined) say(await cli(['point', ...label.split(' ').filter(Boolean)]))
      refresh()
    },
    'tail.add': async () => (say(await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Tail: adding this folder' }, () => cli(['add']))), refresh()),
    'tail.release': async () => (say(await cli(['release'])), refresh()),
    'tail.pair': pair,
    'tail.update': async () => (await ensureInstalled(context, true)) && vscode.window.showInformationMessage('Tail: up to date — reload the window to use the new plugin in Claude'),
    'tail.dashboard': () => (server() ? vscode.env.openExternal(vscode.Uri.parse(server())) : pair()),
    'tail.menu': async () => {
      if (!server()) return pair()
      const items = [
        ['tail.status', 'Status'], ['tail.take', 'Take the lock'], ['tail.restore', 'Restore a version'], ['tail.point', 'Restore point'],
        ['tail.list', 'Workspaces'], ['tail.add', 'Add this folder'], ['tail.release', 'Release the lock'], ['tail.dashboard', 'Open the dashboard'], ['tail.update', 'Update'],
      ]
      const pick = await vscode.window.showQuickPick(items.map(([id, label]) => ({ id, label })), { title: 'Tail' })
      if (pick) vscode.commands.executeCommand(pick.id)
    },
  }
  for (const [id, fn] of Object.entries(commands)) context.subscriptions.push(vscode.commands.registerCommand(id, fn))
  const timer = setInterval(refresh, STATUS_MS)
  context.subscriptions.push(channel, bar, { dispose: () => clearInterval(timer) }, vscode.window.onDidChangeWindowState(s => s.focused && refresh()))
  refresh()
  // Install first (a new PC has no plugin yet), then the latest version in; neither holds up the editor.
  ;(async () => {
    await ensureInstalled(context)
    await syncOnOpen()
    await refresh()
  })().catch(error => channel.appendLine(`tail: ${error.message}`))
}

module.exports = { activate, deactivate() {} }
