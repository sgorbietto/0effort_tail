// Stop (end of a turn) and SessionEnd: queue the push and leave at once; a detached child does the work.
// At SessionEnd the push also releases the lock, so the next device can start right away.

import { readStdin, sessionWorkspace, spawnDetached } from '../context.js'
import { folderKey } from '../config.js'
import { longChatNotice } from '../long-chat.js'
import { claudeProjectDir } from '../paths.js'
import { enqueue, log } from '../push.js'
import { sessionClosed, sessionTouched, turnEnded } from '../session.js'
import { dropSshKeys } from '../ssh.js'

try {
  const input = await readStdin()
  const entry = sessionWorkspace(input, folderKey(input.cwd ?? process.cwd()))
  if (entry) {
    const claudeDir = claudeProjectDir(entry.localDir, { transcriptPath: input.transcript_path })
    const end = input.hook_event_name === 'SessionEnd'
    enqueue({ localDir: entry.localDir, workspaceId: entry.id, claudeDir, ...(end && { release: true, session: input.session_id, endedAt: Date.now() }) })
    spawnDetached('drain.js')
  }
  // The turn is over: commands from the dashboard may touch files again. At session end the listener stops.
  if (input.hook_event_name === 'SessionEnd') {
    sessionClosed(input.session_id)
    dropSshKeys() // the expired throwaway SSH keys go; one still in its hour serves the next chats here
  } else {
    turnEnded(input.session_id)
    sessionTouched(input.session_id)
    // Shown to the user, not to Claude: no tokens spent on it.
    const long = longChatNotice(input.session_id, input.transcript_path)
    if (long) process.stdout.write(JSON.stringify({ systemMessage: long }))
  }
} catch (error) {
  log(`stop: ${error.message}`)
}
