import { createVault, openVault, sealFor } from '../../shared/crypto.js'
import { client } from './http.js'

/** Plays the browser of part 2: a logged-in user with a vault, who approves PCs. */
export async function browserFor(s, name = 'sam', passphrase = 'frase') {
  const session = s.userSession(name)
  const web = client(s.url, { cookie: session.cookie })
  let key
  const stored = await web.get('/api/vault')
  if (stored.status === 404) {
    const created = await createVault(passphrase)
    await web.put('/api/vault', created.vault)
    key = created.key
  } else key = await openVault(stored.body, passphrase, 'passphrase')
  return {
    ...session,
    key,
    web,
    newCode: async () => (await web.post('/api/pairings')).body.code,
    /** Waits for the PC to present itself with `code`, then approves it. */
    async approve(code) {
      for (let i = 0; i < 200; i++) {
        const seen = await web.get(`/api/pairings/${code}`)
        if (seen.status === 200) {
          await web.post(`/api/pair/${seen.body.pair_id}/approve`, { sealed_key: await sealFor(seen.body.public_key, key) })
          return
        }
        await new Promise(r => setTimeout(r, 25))
      }
      throw new Error('the PC never presented itself')
    },
  }
}
