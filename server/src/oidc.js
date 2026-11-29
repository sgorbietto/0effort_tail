// Signing in with GitHub (OAuth), Google and a generic OIDC provider (openid-client: discovery, PKCE, state,
// nonce, ID token checks). An identity only ever enters an account it was linked to from that account's profile.

import * as oidc from 'openid-client'

import { appendCookies, cookie, sessionUser } from './auth.js'
import { HANDLED, HttpError } from './http.js'
import { baseUrl } from './invites.js'
import { afterFirstFactor, methodAllowed } from './login.js'
import { seal, unseal } from './secret.js'
import { getSettings } from './settings.js'

const PROVIDERS = ['github', 'google', 'oidc']
const FLOW_MS = 10 * 60_000
const GITHUB = {
  authorize: 'https://github.com/login/oauth/authorize',
  token: 'https://github.com/login/oauth/access_token',
  user: 'https://api.github.com/user',
}

const redirect = (res, location) => {
  res.writeHead(302, { location }).end()
  return HANDLED
}

export function registerOidc(r, { db, now, browserRoute, serverKey, providers = {} }) {
  const configs = new Map()

  function settingsOf(provider) {
    if (!PROVIDERS.includes(provider)) throw new HttpError(404, 'not_found')
    const s = getSettings(db).methods[provider]
    if (!s) throw new HttpError(404, 'provider_off')
    return { ...s, sealed: s.clientSecret, clientSecret: unseal(serverKey, s.clientSecret) }
  }

  async function configOf(provider, s) {
    const issuer = provider === 'google' ? (providers.googleIssuer ?? 'https://accounts.google.com') : s.issuer
    // The secret is part of the key: a rotated secret must take effect at once.
    const key = `${provider} ${issuer} ${s.clientId} ${s.sealed}`
    if (!configs.has(key)) {
      const options = providers.insecure ? { execute: [oidc.allowInsecureRequests] } : undefined
      configs.set(key, await oidc.discovery(new URL(issuer), s.clientId, s.clientSecret, undefined, options))
    }
    return configs.get(key)
  }

  /** The provider's sign-in page for this flow; the flow's secrets travel sealed in an HttpOnly cookie. */
  async function begin(req, res, provider, mode, userId) {
    const s = settingsOf(provider)
    const callback = `${baseUrl(db, req)}/auth/${provider}/callback`
    const flow = { provider, mode, userId, state: oidc.randomState(), exp: now() + FLOW_MS }
    let url
    if (provider === 'github') {
      url = new URL(providers.github?.authorize ?? GITHUB.authorize)
      url.search = new URLSearchParams({ client_id: s.clientId, redirect_uri: callback, state: flow.state, scope: 'read:user' })
    } else {
      flow.nonce = oidc.randomNonce()
      flow.verifier = oidc.randomPKCECodeVerifier()
      url = oidc.buildAuthorizationUrl(await configOf(provider, s), {
        redirect_uri: callback,
        scope: 'openid',
        state: flow.state,
        nonce: flow.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier),
        code_challenge_method: 'S256',
      })
    }
    appendCookies(res, [`tail_oauth=${seal(serverKey, JSON.stringify(flow))}; HttpOnly; Path=/; SameSite=Lax; Max-Age=600`])
    return url.href
  }

  async function subjectOf(provider, req, flow) {
    const s = settingsOf(provider)
    const url = new URL(req.url, baseUrl(db, req))
    if (provider === 'github') {
      if (url.searchParams.get('state') !== flow.state) throw new Error('state')
      const token = await fetch(providers.github?.token ?? GITHUB.token, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: s.clientId, client_secret: s.clientSecret, code: url.searchParams.get('code') }),
      }).then(r => r.json())
      if (!token.access_token) throw new Error('token')
      const user = await fetch(providers.github?.user ?? GITHUB.user, {
        headers: { authorization: `Bearer ${token.access_token}`, accept: 'application/json', 'user-agent': 'tail-server' },
      }).then(r => r.json())
      if (!Number.isInteger(user.id)) throw new Error('user')
      return String(user.id)
    }
    const config = await configOf(provider, s)
    const tokens = await oidc.authorizationCodeGrant(config, url, {
      pkceCodeVerifier: flow.verifier,
      expectedState: flow.state,
      expectedNonce: flow.nonce,
    })
    const claims = tokens.claims()
    return `${claims.iss} ${claims.sub}`
  }

  r.add('GET', '/auth/:provider/start', async ({ req, res, params }) => redirect(res, await begin(req, res, params.provider, 'login')))

  browserRoute('POST', '/api/identities/:provider/link', async ({ req, res, params, userId }) => {
    if (!methodAllowed(db, userId, params.provider)) throw new HttpError(403, 'method_not_allowed')
    return { url: await begin(req, res, params.provider, 'link', userId) }
  })

  r.add('GET', '/auth/:provider/callback', async ({ req, res, params }) => {
    const provider = params.provider
    let flow
    try {
      flow = JSON.parse(unseal(serverKey, cookie(req, 'tail_oauth') ?? ''))
    } catch {
      throw new HttpError(400, 'bad_flow')
    }
    appendCookies(res, ['tail_oauth=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0'])
    if (flow.provider !== provider || flow.exp < now()) throw new HttpError(400, 'bad_flow')
    const back = flow.mode === 'link' ? '/profile' : '/login'
    let subject
    try {
      subject = await subjectOf(provider, req, flow)
    } catch {
      return redirect(res, `${back}?error=oauth_failed`)
    }
    const owner = db.prepare('SELECT user_id FROM identities WHERE provider = ? AND subject = ?').get(provider, subject)?.user_id

    if (flow.mode === 'link') {
      let current
      try {
        current = sessionUser(db, req, now())
      } catch {
        return redirect(res, '/login')
      }
      if (current !== flow.userId) return redirect(res, '/profile?error=oauth_failed')
      if (owner && owner !== current) return redirect(res, '/profile?error=identity_taken')
      db.prepare('INSERT OR IGNORE INTO identities (provider, subject, user_id) VALUES (?, ?, ?)').run(provider, subject, current)
      return redirect(res, `/profile?linked=${provider}`)
    }

    const user = owner && db.prepare("SELECT * FROM users WHERE id = ? AND status = 'active'").get(owner)
    if (!user) return redirect(res, '/login?error=account_not_found')
    if (!methodAllowed(db, user.id, provider)) return redirect(res, '/login?error=method_not_allowed')
    const { next } = afterFirstFactor(db, res, user, now(), { provider: true })
    return redirect(res, next === 'done' ? '/' : `/login?step=${next}`)
  })

  browserRoute('GET', '/api/identities', ({ userId }) =>
    db.prepare('SELECT provider FROM identities WHERE user_id = ? ORDER BY provider').all(userId).map(row => ({ ...row })))

  browserRoute('DELETE', '/api/identities/:provider', ({ params, userId }) => {
    db.prepare('DELETE FROM identities WHERE provider = ? AND user_id = ?').run(params.provider, userId)
  })
}
