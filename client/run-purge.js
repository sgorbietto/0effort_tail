// Detached child of session start: workspaces deleted for good on the Tail Server lose their snapshots too. Only a
// device can do it (the server never has the key), with the purge grant the server made.
import { loadContext } from './context.js'
import { log } from './push.js'
import { createRestic, resticBin } from './restic.js'

try {
  const ctx = await loadContext()
  for (const purge of ctx ? (await ctx.api.me()).purges ?? [] : []) {
    try {
      const restic = createRestic({ bin: await resticBin(), device: ctx.device, key: ctx.key, path: `/restic-maint/${purge.grant}/` })
      await restic.forgetAll(`ws:${purge.workspace_id}`)
      await ctx.api.purgeDone(purge.id)
    } catch (error) {
      log(`purge ${purge.workspace_id}: ${error.message}`) // the others still go
    }
  }
} catch (error) {
  log(`purge: ${error.message}`)
}
