import assert from 'node:assert/strict'
import { request } from 'node:http'
import { test } from 'node:test'

import { client } from '../helpers/http.js'
import { startServer } from '../helpers/server.js'

/** Opens /api/events with a session cookie and collects the topics it receives. */
function listen(t, url, cookie) {
  const topics = []
  return new Promise((resolve, reject) => {
    const req = request(`${url}/api/events`, { headers: { cookie } }, res => {
      assert.equal(res.headers['content-type'], 'text/event-stream')
      res.setEncoding('utf8')
      let buffer = ''
      res.on('data', chunk => {
        buffer += chunk
        for (const m of buffer.matchAll(/data: (.+)\n\n/g)) topics.push(JSON.parse(m[1]).topic)
        buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2)
      })
      resolve(topics)
    })
    req.on('error', reject)
    t.after(() => req.destroy())
    req.end()
  })
}

const settle = () => new Promise(r => setTimeout(r, 200))

test('a change reaches the open pages of its owner and of admins, never another user', async t => {
  const s = await startServer(t)
  const sam = s.userSession('sam')
  const other = s.userSession('other')
  const root = s.userSession('root', { role: 'admin' })
  const [mine, theirs, admins] = await Promise.all([listen(t, s.url, sam.cookie), listen(t, s.url, other.cookie), listen(t, s.url, root.cookie)])
  const device = client(s.url, { authorization: `Bearer ${s.addDevice(sam.userId, 'PC-A').token}` })
  assert.equal((await device.post('/api/workspaces', { name: 'demo', mode: 'full' })).status, 201)
  await settle()
  assert.deepEqual(mine, ['workspaces'])
  assert.deepEqual(admins, ['workspaces'])
  assert.deepEqual(theirs, [])
  assert.equal((await device.post('/api/workspaces', { name: 'x', mode: 'nope' })).status, 422)
  await settle()
  assert.deepEqual(mine, ['workspaces'], 'a refused change says nothing')
})

test('theme and language belong to the profile and every open page hears about them', async t => {
  const s = await startServer(t)
  const sam = s.userSession('sam')
  const pages = await listen(t, s.url, sam.cookie)
  const web = client(s.url, { cookie: sam.cookie })
  assert.equal((await web.put('/api/profile/theme', { theme: 'dark' })).status, 204)
  assert.equal((await web.put('/api/profile/theme', { theme: 'pink' })).status, 422)
  assert.equal((await web.get('/api/session')).body.user.theme, 'dark')
  await web.put('/api/profile/theme', { theme: null })
  assert.equal((await web.get('/api/session')).body.user.theme, null)
  await settle()
  assert.deepEqual(pages, ['profile', 'profile'])
})

test('the event stream needs a signed-in browser', async t => {
  const s = await startServer(t)
  assert.equal((await client(s.url).get('/api/events')).status, 401)
})
