import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { setup } from 'iso-web/msw'
import { http } from 'msw'
import { parse, Resolver, resolve } from '../src/index.js'
import { createPlcResolver } from '../src/plc.js'

const server = setup()
const plc = createPlcResolver()
const resolver = new Resolver({ plc })

const did = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz'
const missingDid = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const didDocument = {
  '@context': [
    'https://www.w3.org/ns/did/v1',
    'https://w3id.org/security/multikey/v1',
    'https://w3id.org/security/suites/secp256k1-2019/v1',
    'https://w3id.org/security/suites/ecdsa-2019/v1',
  ],
  id: did,
  alsoKnownAs: ['at://atproto.com'],
  verificationMethod: [
    {
      id: `${did}#atproto`,
      type: 'Multikey',
      controller: did,
      publicKeyMultibase: 'zQ3shunBKsXixLxKtC5qeSG9E4J5RkGN57im31pcTzbNQnm5w',
    },
    {
      id: `${did}#atproto_kem`,
      type: 'Multikey',
      controller: did,
      publicKeyMultibase: 'zDnaej28VnfLR54y1x1HgS3zLK2Q8YdbwcSuoYKxR3G8peE5L',
    },
  ],
  service: [
    {
      id: '#atproto_pds',
      type: 'AtprotoPersonalDataServer',
      serviceEndpoint: 'https://enoki.us-east.host.bsky.network',
    },
  ],
}

describe('did plc', () => {
  before(async () => {
    await server.start()
    server.use(
      http.get(`https://plc.directory/${encodeURIComponent(did)}`, () =>
        Response.json(didDocument)
      ),
      http.get(`https://plc.directory/${encodeURIComponent(missingDid)}`, () =>
        Response.json({ error: 'Not Found' }, { status: 404 })
      )
    )
  })

  after(() => server.stop())

  it('should return notFound for a missing DID', async () => {
    const out = await plc(missingDid, parse(missingDid), resolver, {})

    assert.strictEqual(out.didDocument, null)
    assert.strictEqual(out.didResolutionMetadata.error, 'notFound')
  })

  it('should preserve all verification methods and contexts', async () => {
    const result = await plc(did, parse(did), resolver, {})

    assert.deepStrictEqual(result.didDocument, didDocument)
    assert.strictEqual(
      result.didResolutionMetadata.contentType,
      'application/did+ld+json'
    )
  })

  it('should resolve through the registered PLC resolver', async () => {
    const doc = await resolve(did, resolver)
    assert.deepStrictEqual(doc, didDocument)
  })
})
