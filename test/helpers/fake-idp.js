// A fake OpenID provider (discovery, JWKS, authorize, token with an RS256 ID token) and a fake GitHub, for tests.

import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')

export async function fakeIdp(t) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }
  const codes = new Map()
  const state = { subject: 'sub-1', githubId: 42, clientId: 'cid' }
  let base

  const idToken = claims => {
    const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })
    const body = b64(claims)
    const signer = createSign('RSA-SHA256')
    signer.update(`${head}.${body}`)
    return `${head}.${body}.${signer.sign(privateKey).toString('base64url')}`
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, base)
    const json = body => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (url.pathname === '/.well-known/openid-configuration')
      return json({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        jwks_uri: `${base}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      })
    if (url.pathname === '/jwks') return json({ keys: [jwk] })
    if (url.pathname === '/authorize' || url.pathname === '/login/oauth/authorize') {
      const code = randomBytes(8).toString('hex')
      codes.set(code, { nonce: url.searchParams.get('nonce'), subject: state.subject })
      const back = new URL(url.searchParams.get('redirect_uri'))
      back.searchParams.set('code', code)
      back.searchParams.set('state', url.searchParams.get('state'))
      return res.writeHead(302, { location: back.href }).end()
    }
    if (url.pathname === '/token') {
      let body = ''
      for await (const chunk of req) body += chunk
      const code = new URLSearchParams(body).get('code')
      // When a secret is set, the client must send it (client_secret_basic or _post), like a real provider.
      if (state.clientSecret) {
        const basic = Buffer.from(String(req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString()
        const sent = decodeURIComponent(basic.split(':')[1] ?? '') || new URLSearchParams(body).get('client_secret')
        if (sent !== state.clientSecret) return res.writeHead(401).end('{"error":"invalid_client"}')
      }
      const grant = codes.get(code)
      if (!grant) return res.writeHead(400).end('{"error":"invalid_grant"}')
      const now = Math.floor(Date.now() / 1000)
      return json({
        access_token: 'at',
        token_type: 'Bearer',
        id_token: idToken({ iss: base, sub: grant.subject, aud: state.clientId, iat: now, exp: now + 300, nonce: grant.nonce }),
      })
    }
    if (url.pathname === '/login/oauth/access_token') return json({ access_token: 'gh-token', token_type: 'bearer' })
    if (url.pathname === '/user') return json({ id: state.githubId, login: 'octo' })
    res.writeHead(404).end()
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
  t.after(() => (server.closeAllConnections(), server.close()))
  return {
    url: base,
    state,
    github: { authorize: `${base}/login/oauth/authorize`, token: `${base}/login/oauth/access_token`, user: `${base}/user` },
  }
}
