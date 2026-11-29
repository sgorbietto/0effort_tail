import assert from 'node:assert/strict'
import { request } from 'node:http'
import { test } from 'node:test'

import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

const raw = (url, path) =>
  new Promise((resolve, reject) =>
    request(url, { path }, res => {
      let body = ''
      res.on('data', d => (body += d)).on('end', () => resolve({ status: res.statusCode, body }))
    }).on('error', reject).end())

test('app pages come back as index.html with the security headers', async t => {
  const s = await startServer(t)
  for (const path of ['/', '/profile', '/admin/users']) {
    const res = await fetch(s.url + path)
    assert.equal(res.status, 200, path)
    assert.match(res.headers.get('content-type'), /text\/html/)
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'.*frame-ancestors 'none'/)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('referrer-policy'), 'same-origin')
  }
  assert.match((await fetch(`${s.url}/api/public`)).headers.get('content-security-policy'), /default-src 'self'/)
  assert.equal((await fetch(`${s.url}/api/nope`)).status, 404, 'API paths never fall back to the page')
  assert.equal((await fetch(`${s.url}/shared/crypto.js`)).status, 200, 'the browser crypto is served')
})

test('no path escapes the public folder', async t => {
  const s = await startServer(t)
  for (const path of ['/js/../../package.json', '/%2e%2e/%2e%2e/package.json', '/shared/../server/src/db.js', '/..%5c..%5cpackage.json']) {
    const res = await raw(s.url, path)
    assert.ok([400, 404].includes(res.status), `${path} → ${res.status}`)
    assert.ok(!res.body.includes('"name"') && !res.body.includes('DatabaseSync'), path)
  }
})

test('brand logos: images only, at most 512 KB, SVG served sandboxed; reset goes back to the default', async t => {
  const s = await startServer(t)
  const { cookie, csrf } = s.userSession('root', { role: 'admin' })
  const upload = (type, body, slot = 'site') =>
    fetch(`${s.url}/api/settings/logo?slot=${slot}`, { method: 'PUT', headers: { cookie, 'x-csrf-token': csrf, 'content-type': type }, body })
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
  const done = await upload('image/svg+xml', svg)
  assert.equal(done.status, 200)
  const { logo } = await done.json()
  assert.match(logo, /^\/brand\/site\.svg\?v=\d+$/)
  const served = await fetch(s.url + logo)
  assert.equal(served.headers.get('content-type'), 'image/svg+xml')
  assert.match(served.headers.get('content-security-policy'), /sandbox/)
  assert.equal((await client(s.url).get('/api/public')).body.logo, logo)

  assert.equal((await upload('image/png', Buffer.alloc(600 * 1024))).status, 413)
  assert.equal((await upload('text/html', '<p>hi</p>')).status, 415)
  assert.equal((await upload('image/png', Buffer.from('x'), 'evil')).status, 422)
  const reset = await fetch(`${s.url}/api/settings/logo?slot=site`, { method: 'DELETE', headers: { cookie, 'x-csrf-token': csrf } })
  assert.equal(reset.status, 204)
  assert.equal((await client(s.url).get('/api/public')).body.logo, '/img/tail.svg')
  const user = s.userSession('sam')
  const refused = await fetch(`${s.url}/api/settings/logo?slot=site`, {
    method: 'PUT', headers: { cookie: user.cookie, 'x-csrf-token': user.csrf, 'content-type': 'image/png' }, body: 'x',
  })
  assert.equal(refused.status, 403)
})
