// Live updates: one event stream for the whole app. The server sends only a topic ("workspaces", "profile", …);
// whoever cares reloads what it shows. The browser reconnects by itself after a drop.

let source = null
const handlers = new Set()

export function startLive() {
  if (typeof EventSource === 'undefined') return
  // A stream the browser gave up on (a 401 after the session ended) is replaced, not kept.
  if (source && source.readyState !== EventSource.CLOSED) return
  source?.close()
  source = new EventSource('/api/events')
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

export function stopLive() {
  source?.close()
  source = null
}

/** Calls `fn` for the topics given, at most once per burst of changes; returns the function that stops it. */
export function onLive(topics, fn, wait = 300) {
  let timer = null
  const handler = topic => {
    if (!topics.includes(topic)) return
    clearTimeout(timer)
    timer = setTimeout(fn, wait)
  }
  handlers.add(handler)
  return () => {
    clearTimeout(timer)
    handlers.delete(handler)
  }
}
