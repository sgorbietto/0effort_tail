// A software WebAuthn authenticator for tests: a P-256 key, "none" attestation, user verification always on.

import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'

function head(major, length) {
  if (length < 24) return Buffer.from([(major << 5) | length])
  if (length < 256) return Buffer.from([(major << 5) | 24, length])
  return Buffer.from([(major << 5) | 25, length >> 8, length & 255])
}

/** Minimal CBOR: unsigned and negative integers, byte strings, text strings and maps. */
export function cbor(value) {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value)
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value])
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)])
  const entries = value instanceof Map ? [...value] : Object.entries(value)
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])])
}

const b64 = buf => Buffer.from(buf).toString('base64url')
const sha256 = data => createHash('sha256').update(data).digest()

export function softAuthenticator(origin, rpId = new URL(origin).hostname) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' })
  const credentialId = randomBytes(16)
  let counter = 0
  let userHandle
  const counterBytes = n => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  const clientData = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))

  return {
    id: b64(credentialId),
    /** Answers registration options the way navigator.credentials.create() would. */
    create(options) {
      userHandle = options.user.id
      const coseKey = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]))
      const idLength = Buffer.from([credentialId.length >> 8, credentialId.length & 255])
      const authData = Buffer.concat([sha256(rpId), Buffer.from([0x45]), counterBytes(0), Buffer.alloc(16), idLength, credentialId, coseKey])
      return {
        id: b64(credentialId),
        rawId: b64(credentialId),
        type: 'public-key',
        response: {
          clientDataJSON: b64(clientData('webauthn.create', options.challenge)),
          attestationObject: b64(cbor({ fmt: 'none', attStmt: {}, authData })),
          transports: ['internal'],
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      }
    },
    /** Answers authentication options; `useCounter` replays a given counter (to test replays). */
    get(options, { useCounter } = {}) {
      counter = useCounter ?? counter + 1
      const authData = Buffer.concat([sha256(rpId), Buffer.from([0x05]), counterBytes(counter)])
      const data = clientData('webauthn.get', options.challenge)
      const signature = sign('sha256', Buffer.concat([authData, sha256(data)]), privateKey)
      return {
        id: b64(credentialId),
        rawId: b64(credentialId),
        type: 'public-key',
        response: { authenticatorData: b64(authData), clientDataJSON: b64(data), signature: b64(signature), userHandle },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      }
    },
  }
}
