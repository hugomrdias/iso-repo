import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Asn1Error } from 'iso-asn1'
import { decodeSpki, encodeSpki, Oid } from 'iso-asn1/pki'
import { webcrypto } from 'iso-base/crypto'
import { base64url } from 'iso-base/rfc4648'
import { concat, u8 } from 'iso-base/utils'
import {
  encodeBitString,
  encodeInt,
  encodeSequence,
  readInt,
  readSequenceWith,
} from '../src/asn1.js'
import { spki } from '../src/spki.js'

const RSA_ALGO_ID = new Uint8Array([
  48, 13, 6, 9, 42, 134, 72, 134, 247, 13, 1, 1, 1, 5, 0,
])

const RSA_VECTORS = [
  {
    name: 'RSA-2048',
    jwk: /** @type {import('iso-did/types').RSAJWK} */ ({
      kty: 'RSA',
      n: 'sbX82NTV6IylxCh7MfV4hlyvaniCajuP97GyOqSvTmoEdBOflFvZ06kR_9D6ctt45Fk6hskfnag2GG69NALVH2o4RCR6tQiLRpKcMRtDYE_thEmfBvDzm_VVkOIYfxu-Ipuo9J_S5XDNDjczx2v-3oDh5-CIHkU46hvFeCvpUS-L8TJSbgX0kjVk_m4eIb9wh63rtmD6Uz_KBtCo5mmR4TEtcLZKYdqMp3wCjN-TlgHiz_4oVXWbHUefCEe8rFnX1iQnpDHU49_SaXQoud1jCaexFn25n-Aa8f8bc5Vm-5SeRwidHa6ErvEhTvf1dz6GoNPp2iRvm-wJ1gxwWJEYPQ',
      e: 'AQAB',
    }),
  },
  {
    name: 'RSA-4096',
    jwk: /** @type {import('iso-did/types').RSAJWK} */ ({
      kty: 'RSA',
      n: 'qMCkFFRFWtzUyZeK8mgJdyM6SEQcXC5E6JwCRVDld-jlJs8sXNOE_vliexq34wZRQ4hk53-JPFlvZ_QjRgIxdUxSMiZ3S5hlNVvvRaue6SMakA9ugQhnfXaWORro0UbPuHLms-bg5StDP8-8tIezu9c1H1FjwPcdbV6rAvKhyhnsM10qP3v2CPbdE0q3FOsihoKuTelImtO110E7N6fLn4U3EYbC4OyViqlrP1o_1M-R-tiM1cb4pD7XKJnIs6ryZdfOQSPBJwjNqSdN6Py_tdrFgPDTyacSSdpTVADOM2IMAoYbhV1N5APhnjOHBRFyKkF1HffQKpmXQLBqvUNNjuhmpVKWBtrTdcCKrglFXiw0cKGHKxIirjmiOlB_HYHg5UdosyE3_1Txct2U7-WBB6QXak1UgxCzgKYBDI8UPA0RlkUuHHP_Zg0fVXrXIInHO04MYxUeSps5qqyP6dJBu_v_BDn3zUq6LYFwJ_-xsU7zbrKYB4jaRlHPoCj_eDC-rSA2uQ4KXHBB8_aAqNFC9ukWxc26Ifz9dF968DLuL30bi-ZAa2oUh492Pw1bg89J7i4qTsOOfpQvGyDV7TGhKuUG3Hbumfr2w16S-_3EI2RIyd1nYsflE6ZmCkZQMG_lwDAFXaqfyGKEDouJuja4XH8r4fGWeGTrozIoniXT1HU',
      e: 'AQAB',
    }),
  },
]

const ECDSA_VECTORS = [
  {
    name: 'P-256',
    curveOid: Oid.P256,
    jwk: /** @type {import('iso-did/types').ECJWK} */ ({
      kty: 'EC',
      crv: 'P-256',
      x: 'igrFmi0whuihKnj9R3Om1SoMph72wUGeFaBbzG2vzns',
      y: 'efsX5b10x8yjyrj4ny3pGfLcY7Xby1KzgqOdqnsrJIM',
    }),
  },
  {
    name: 'P-384',
    curveOid: Oid.P384,
    jwk: /** @type {import('iso-did/types').ECJWK} */ ({
      kty: 'EC',
      crv: 'P-384',
      x: 'lInTxl8fjLKp_UCrxI0WDklahi-7-_6JbtiHjiRvMvhedhKVdHBfi2HCY8t_QJyc',
      y: 'y6N1IC-2mXxHreETBW7K3mBcw0qGr3CWHCs-yl09yCQRLcyfGv7XhqAngHOu51Zv',
    }),
  },
  {
    name: 'P-521',
    curveOid: Oid.P521,
    jwk: /** @type {import('iso-did/types').ECJWK} */ ({
      kty: 'EC',
      crv: 'P-521',
      x: 'ASUHPMyichQ0QbHZ9ofNx_l4y7luncn5feKLo3OpJ2nSbZoC7mffolj5uy7s6KSKXFmnNWxGJ42IOrjZ47qqwqyS',
      y: 'AW9ziIC4ZQQVSNmLlp59yYKrjRY0_VqO-GOIYQ9tYpPraBKUloEId6cI_vynCzlZWZtWpgOM3HPhYEgawQ703RjC',
    }),
  },
]

describe('spki', () => {
  for (const { name, jwk } of RSA_VECTORS) {
    it(`preserves byte-for-byte parity on ${name} SPKI vectors`, async () => {
      const cryptoKey = await webcrypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        true,
        ['verify']
      )
      const exportedSpki = u8(
        await webcrypto.subtle.exportKey('spki', cryptoKey)
      )

      const n = base64url.decode(jwk.n)
      const e = base64url.decode(jwk.e)
      const expectedRsaPubKey = encodeSequence([encodeInt(n), encodeInt(e)])
      const expectedLegacySpki = encodeSequence([
        RSA_ALGO_ID,
        encodeBitString(expectedRsaPubKey),
      ])

      const decoded = spki.decode(exportedSpki)
      assert.deepStrictEqual(decoded, expectedRsaPubKey)
      assert.deepStrictEqual(readSequenceWith([readInt, readInt], decoded), [
        n,
        e,
      ])

      const reencoded = spki.encode(decoded)
      assert.deepStrictEqual(reencoded, exportedSpki)
      assert.deepStrictEqual(reencoded, expectedLegacySpki)

      // WebCrypto round-trip import/export parity
      const reimported = await webcrypto.subtle.importKey(
        'spki',
        reencoded,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        true,
        ['verify']
      )
      assert.deepStrictEqual(
        u8(await webcrypto.subtle.exportKey('spki', reimported)),
        exportedSpki
      )
    })
  }

  for (const { name, curveOid, jwk } of ECDSA_VECTORS) {
    it(`preserves byte-for-byte parity on ${name} ECDSA SPKI vectors`, async () => {
      const cryptoKey = await webcrypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'ECDSA', namedCurve: jwk.crv },
        true,
        ['verify']
      )
      const exportedSpki = u8(
        await webcrypto.subtle.exportKey('spki', cryptoKey)
      )
      const exportedRaw = u8(await webcrypto.subtle.exportKey('raw', cryptoKey))
      const expectedPoint = concat([
        new Uint8Array([0x04]),
        base64url.decode(jwk.x),
        base64url.decode(jwk.y),
      ])

      assert.deepStrictEqual(exportedRaw, expectedPoint)
      assert.deepStrictEqual(spki.decode(exportedSpki), exportedRaw)

      // Parity with iso-asn1/pki directly
      const parsed = decodeSpki(exportedSpki)
      assert.strictEqual(parsed.algorithm.algorithm, Oid.EC_PUBLIC_KEY)
      assert.strictEqual(parsed.namedCurve, curveOid)
      assert.deepStrictEqual(parsed.publicKey, exportedRaw)
      assert.deepStrictEqual(
        encodeSpki({
          algorithm: Oid.EC_PUBLIC_KEY,
          namedCurve: curveOid,
          publicKey: exportedRaw,
        }),
        exportedSpki
      )
    })
  }

  it('strictly rejects malformed and non-canonical DER SPKI inputs', () => {
    const validKey = new Uint8Array([0x01, 0x02, 0x03, 0x04])
    const validSpki = spki.encode(validKey)
    assert.deepStrictEqual(spki.decode(validSpki), validKey)

    // trailing bytes after SPKI SEQUENCE
    assert.throws(
      () => spki.decode(concat([validSpki, new Uint8Array([0x00])])),
      Asn1Error
    )

    // non-canonical long-form length on outer SEQUENCE (< 128 bytes)
    const body = validSpki.subarray(2)
    assert.throws(
      () =>
        spki.decode(concat([new Uint8Array([0x30, 0x81, body.length]), body])),
      Asn1Error
    )

    // indefinite-length outer SEQUENCE
    assert.throws(
      () =>
        spki.decode(
          concat([
            new Uint8Array([0x30, 0x80]),
            body,
            new Uint8Array([0x00, 0x00]),
          ])
        ),
      Asn1Error
    )

    // non-zero unused bits in subjectPublicKey BIT STRING
    const badBitStringSpki = encodeSequence([
      RSA_ALGO_ID,
      new Uint8Array([0x03, 0x03, 0x01, 0xaa, 0xfe]),
    ])
    assert.throws(() => spki.decode(badBitStringSpki), Asn1Error)

    // malformed AlgorithmIdentifier (empty sequence / non-OID first element)
    assert.throws(
      () =>
        spki.decode(
          encodeSequence([
            new Uint8Array([0x30, 0x00]),
            encodeBitString(validKey),
          ])
        ),
      Asn1Error
    )
    assert.throws(
      () =>
        spki.decode(
          encodeSequence([
            encodeSequence([encodeInt(new Uint8Array([0x01]))]),
            encodeBitString(validKey),
          ])
        ),
      Asn1Error
    )

    // extra 3rd element in SPKI SEQUENCE
    assert.throws(
      () =>
        spki.decode(
          encodeSequence([
            RSA_ALGO_ID,
            encodeBitString(validKey),
            new Uint8Array([0x05, 0x00]),
          ])
        ),
      Asn1Error
    )

    // truncated SPKI
    assert.throws(
      () => spki.decode(validSpki.subarray(0, validSpki.length - 1)),
      Asn1Error
    )

    // wrong top-level tag
    assert.throws(() => spki.decode(encodeBitString(validKey)), Asn1Error)
  })

  it('normalizes Uint8Array subclasses (e.g. Buffer) to plain Uint8Array in spki.decode', () => {
    class SubU8 extends Uint8Array {}

    const key = new Uint8Array([0x01, 0x02, 0x03, 0x04])
    const encoded = spki.encode(key)

    const fromSub = spki.decode(new SubU8(encoded))
    assert.strictEqual(fromSub.constructor, Uint8Array)
    assert.deepStrictEqual(fromSub, key)

    if (typeof globalThis.Buffer === 'function') {
      const fromBuf = spki.decode(globalThis.Buffer.from(encoded))
      assert.strictEqual(fromBuf.constructor, Uint8Array)
      assert.strictEqual(globalThis.Buffer.isBuffer(fromBuf), false)
      assert.deepStrictEqual(fromBuf, key)
    }
  })
})
