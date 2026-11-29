// The history of a workspace as people read it.

const GAP_MS = 30 * 60_000

/**
 * A version is saved at every turn, so a work session is many versions in a row: turns from the same PC less than
 * 30 minutes apart make one group. A restore point or a safety copy always stands alone.
 */
export function groups(list) {
  const out = []
  for (const v of list) {
    const g = out.at(-1)
    const plain = !v.label && !v.conflict
    const last = g?.items.at(-1)
    if (g?.plain && plain && last.deviceName === v.deviceName && last.createdAt - v.createdAt < GAP_MS) g.items.push(v)
    else out.push({ plain, items: [v] })
  }
  return out
}

/** A version's name: v1.14 for the 114th, v0.07 for the 7th, v10.54 for the 1054th (the hundreds before the dot). */
export const vname = seq => `v${Math.floor(seq / 100)}.${String(seq % 100).padStart(2, '0')}`
