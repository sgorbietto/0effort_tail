// UserPromptSubmit: hands Claude the one-line notices left by the background work (conflicts, offline), and answers
// the quick /tail commands itself, before the model: no turn, no tokens, an answer at once. take and restore can
// run for minutes, so they go on to the /tail command as usual.

import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { ensureListener, readStdin, sessionWorkspace } from '../context.js'
import { folderKey } from '../config.js'
import { takeNotices } from '../notices.js'
import { stopStaleChat } from '../stale-chat.js'
import { noteTakeChat } from '../take-chat.js'
import { sessionTouched, turnStarted } from '../session.js'
import { tailArgs } from '../tail-args.js'

// point is a full backup: it can take longer than a hook may wait, so it goes on to the /tail command.
const QUICK = new Set(['help', 'status', 'add', 'release', 'pair', 'list'])

const cli = fileURLToPath(new URL('../cli.js', import.meta.url))
const answer = (cwd, args) =>
  new Promise(resolve =>
    execFile(process.execPath, [cli, '--detach', ...args], { cwd, timeout: 12_000, windowsHide: true }, (error, stdout) =>
      resolve(stdout.trim() || `tail: ${error?.killed ? 'no answer in time, try again' : (error?.message ?? 'no answer')}`),
    ),
  )

try {
  const input = await readStdin()
  const args = tailArgs(input.prompt)
  const behind = args ? null : stopStaleChat(input.session_id)
  if (args && (args.length === 0 || QUICK.has(args[0]))) {
    process.stdout.write(JSON.stringify({ decision: 'block', reason: await answer(folderKey(input.cwd ?? process.cwd()), args) }))
  } else if (behind) {
    const reason = `tail: this chat went on on ${behind} after this window opened, and this window does not show those messages: writing here would split the chat in two. Your message was not sent. Open the chat again for real: in VS Code, Ctrl+Shift+P → "Developer: Reload Window", then pick this chat (clicking it in the history while it is open here does not reload it); in a terminal, quit and run "claude --resume".`
    process.stdout.write(JSON.stringify({ decision: 'block', reason }))
  } else {
    turnStarted(input.session_id) // a turn runs: remote commands that touch files wait for its end
    sessionTouched(input.session_id)
    const entry = sessionWorkspace(input, folderKey(input.cwd ?? process.cwd()))
    if (entry && input.session_id) await ensureListener(input.session_id, entry)
    // The first take on this PC: its chat only holds the command, it goes once Claude moves on to the real chats.
    if (!entry && args?.[0] === 'take' && args.includes('--id')) noteTakeChat(input.session_id, input.transcript_path)
    const notices = takeNotices()
    if (notices.length)
      process.stdout.write(
        JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: notices.join('\n') } }),
      )
  }
} catch {}
