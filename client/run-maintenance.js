// Detached child of session start: prune the workspace history the dashboard asked to prune.
import { findWorkspace, loadContext } from './context.js'
import { runMaintenance } from './maintenance.js'
import { log } from './push.js'

try {
  const entry = findWorkspace(process.argv[2])
  const ctx = entry && (await loadContext())
  if (ctx) await runMaintenance(ctx, await ctx.api.workspace(entry.id))
} catch (error) {
  log(`maintenance: ${error.message}`)
}
