// JSON calls to the Tail Server; writes carry the CSRF token read from its cookie.

const csrf = () => /(?:^|; )tail_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? ''

export class ApiError extends Error {
  constructor(status, data) {
    super(data?.code ?? `http_${status}`)
    this.status = status
    this.code = data?.code ?? `http_${status}`
    this.data = data
  }
}

export async function api(method, path, body, { raw = false, contentType } = {}) {
  const headers = {}
  if (method !== 'GET') headers['x-csrf-token'] = csrf()
  if (body !== undefined) headers['content-type'] = contentType ?? 'application/json'
  let res
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    })
  } catch {
    throw new ApiError(0, { code: 'offline' })
  }
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (!res.ok) throw new ApiError(res.status, data)
  return data
}

export const get = path => api('GET', path)
export const post = (path, body) => api('POST', path, body)
export const put = (path, body) => api('PUT', path, body)
export const del = (path, body) => api('DELETE', path, body)
