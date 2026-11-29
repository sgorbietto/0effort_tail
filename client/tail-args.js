// Reading a typed /tail command: the prompt hook answers the quick ones itself.

/** The words of a command line; "double" or 'single' quotes keep spaces (and backslashes, as Windows paths need). */
export function splitArgs(text) {
  const out = []
  for (const m of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

/** The arguments of a typed /tail (or /0effort-tail:tail) prompt, or null for any other prompt. */
export function tailArgs(prompt) {
  const m = /^\s*\/(?:0effort-tail:)?tail(?:\s+([\s\S]*))?$/.exec(prompt ?? '')
  return m ? splitArgs((m[1] ?? '').trim()) : null
}
