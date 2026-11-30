// Live updates: one event stream for the whole app. The server sends only a topic ("workspaces", "profile", …);
// whoever cares reloads what it shows.
// The browser reconnects by itself after a network drop, but gives up for good when the server answers with an error
// (a restart behind Cloudflare answers 502 for a few seconds): a page left open then never heard of anything again
// (an SSH approval waiting showed only after a reload). So a closed stream is opened again here, a little later each
// time (up to 30 s), and at once when the tab comes back; and after any break the page reloads everything it shows,
// since what happened meanwhile was not heard.

let source = null
let retry = 0, timer = null, broken = false
const handlers = new Set()
const EVERYTHING = '*'

function open() {
  clearTimeout(timer)
  timer = null
  source?.close()
  source = new EventSource('/api/events')
  source.onopen = () => {
    retry = 0
    if (broken) {
      broken = false
      for (const handler of [...handlers]) handler(EVERYTHING) // what happened during the break was not heard
    }
  }
  source.onerror = () => {
    broken = true
    if (source.readyState !== EventSource.CLOSED) return // the browser is reconnecting by itself
    timer = setTimeout(open, Math.min(30_000, 2_000 * 2 ** retry++))
  }
  source.onmessage = event => {
    let topic
    try {
      topic = JSON.parse(event.data).topic
    } catch {
      return
    }
    for (const handler of [...handlers]) handler(topic)
  }
}

export function startLive() {
  if (typeof EventSource === 'undefined') return
  if (source && source.readyState !== EventSource.CLOSED) return
  retry = 0
  open()
}

export function stopLive() {
  clearTimeout(timer)
  timer = null
  source?.close()
  source = null
}

// a tab coming back (a laptop waking up): a closed stream is opened now, not at its next retry
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && source && source.readyState === EventSource.CLOSED) {
      retry = 0
      open()
    }
  })

/** Calls `fn` for the topics given, at most once per burst of changes; returns the function that stops it. */
export function onLive(topics, fn, wait = 300) {
  let t = null
  const handler = topic => {
    if (topic !== EVERYTHING && !topics.includes(topic)) return
    clearTimeout(t)
    t = setTimeout(fn, wait)
  }
  handlers.add(handler)
  return () => {
    clearTimeout(t)
    handlers.delete(handler)
  }
}
