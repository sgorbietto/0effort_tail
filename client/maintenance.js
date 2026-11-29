// Pruning the history when the dashboard asked for it: only a device has the key, and only with the grant.

import { createRestic, resticBin } from './restic.js'

export async function runMaintenance(ctx, ws) {
  if (!ws.maintenance) return false
  const path = `/restic-maint/${ws.maintenance.grant}/`
  const restic = createRestic({ bin: await resticBin(), device: ctx.device, key: ctx.key, path })
  const { policy } = ws.maintenance
  // Exactly those snapshots (expired safety copies), or a keep policy over all of them (a prune).
  if (Array.isArray(policy.snapshots)) await restic.forgetSnapshots(`ws:${ws.id}`, policy.snapshots)
  else await restic.forget({ tags: [`ws:${ws.id}`], policy })
  await ctx.api.maintenanceDone(ws.id, ws.maintenance.id)
  return true
}
