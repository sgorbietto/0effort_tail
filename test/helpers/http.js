/** A tiny JSON client for tests: `call.get(path)`, `call.post(path, body)` → {status, body}. */
export function client(base, headers = {}) {
  const csrf = /tail_csrf=([^;]+)/.exec(headers.cookie ?? '')?.[1]
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(csrf ? { 'x-csrf-token': csrf } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : undefined }
  }
  return {
    get: p => call('GET', p),
    post: (p, b) => call('POST', p, b),
    put: (p, b) => call('PUT', p, b),
    del: (p, b) => call('DELETE', p, b),
  }
}
