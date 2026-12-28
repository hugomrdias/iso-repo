import assert from 'node:assert/strict'
import { generateKeyPairSync, X509Certificate } from 'node:crypto'
import { describe, it } from 'node:test'
import { rootCertificates } from 'node:tls'
import {
  asn1BitString,
  asn1Boolean,
  asn1Context,
  asn1Integer,
  asn1OctetString,
  asn1Oid,
  asn1PrintableString,
  asn1Sequence,
  asn1Set,
  asn1UtcTime,
  asn1Utf8String,
  decode,
  encode,
} from '../src/index.js'
import { decodePem, encodePem } from '../src/pem.js'
import {
  decodePkcs8,
  decodeSpki,
  ecdsaDerToRaw,
  ecdsaRawToDer,
  encodePkcs8,
  encodeSpki,
  Oid,
  parseCertificate,
} from '../src/pki.js'

describe('Node.js OpenSSL (node:crypto) interop', () => {
  it('cross-verifies SPKI & PKCS#8 with Node OpenSSL Ed25519, X25519, EC P-256, and RSA', () => {
    /** @type {readonly { type: string, opts?: object, expectedAlg: string, expectedCurve?: string }[]} */
    const configs = [
      { type: 'ed25519', expectedAlg: Oid.ED25519 },
      { type: 'x25519', expectedAlg: Oid.X25519 },
      {
        type: 'ec',
        opts: { namedCurve: 'prime256v1' },
        expectedAlg: Oid.EC_PUBLIC_KEY,
        expectedCurve: Oid.P256,
      },
      {
        type: 'rsa',
        opts: { modulusLength: 2048 },
        expectedAlg: Oid.RSA_ENCRYPTION,
      },
    ]

    for (const cfg of configs) {
      const pair =
        /** @type {{ publicKey: import('node:crypto').KeyObject, privateKey: import('node:crypto').KeyObject }} */ (
          generateKeyPairSync(
            /** @type {any} */ (cfg.type),
            /** @type {any} */ (cfg.opts)
          )
        )
      const { publicKey, privateKey } = pair

      const spkiPem = publicKey
        .export({ type: 'spki', format: 'pem' })
        .toString()
      const spkiDer = new Uint8Array(
        publicKey.export({ type: 'spki', format: 'der' })
      )
      const pemDecoded = decodePem(spkiPem, { expectedLabel: 'PUBLIC KEY' })
      assert.deepEqual(pemDecoded.bytes, spkiDer)

      const spki = decodeSpki(spkiDer)
      assert.equal(spki.algorithm.algorithm, cfg.expectedAlg)
      assert.equal(spki.namedCurve, cfg.expectedCurve)
      assert.deepEqual(
        encodeSpki({
          algorithm: spki.algorithm.algorithm,
          namedCurve: spki.namedCurve,
          publicKey: spki.publicKey,
        }),
        spkiDer
      )

      const pkcs8Pem = privateKey
        .export({ type: 'pkcs8', format: 'pem' })
        .toString()
      const pkcs8Der = new Uint8Array(
        privateKey.export({ type: 'pkcs8', format: 'der' })
      )
      assert.deepEqual(
        decodePem(pkcs8Pem, { expectedLabel: 'PRIVATE KEY' }).bytes,
        pkcs8Der
      )

      const pkcs8 = decodePkcs8(pkcs8Der)
      assert.equal(pkcs8.version, 0)
      assert.equal(pkcs8.algorithm.algorithm, cfg.expectedAlg)
      assert.equal(pkcs8.namedCurve, cfg.expectedCurve)
      assert.deepEqual(
        encodePkcs8({
          algorithm: pkcs8.algorithm.algorithm,
          namedCurve: pkcs8.namedCurve,
          privateKey: pkcs8.privateKey,
        }),
        pkcs8Der
      )
    }
  })

  it('cross-verifies parsed X.509 certificate against Node OpenSSL X509Certificate', async () => {
    const subtle = globalThis.crypto.subtle
    const kp = await subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    )
    const spkiDer = new Uint8Array(await subtle.exportKey('spki', kp.publicKey))
    const sigAlg = asn1Sequence([asn1Oid(Oid.ECDSA_WITH_SHA256)])
    const dn = asn1Sequence([
      asn1Set([asn1Sequence([asn1Oid(Oid.C), asn1PrintableString('PT')])]),
      asn1Set([
        asn1Sequence([
          asn1Oid(Oid.CN),
          asn1Utf8String('openssl-check.example'),
        ]),
      ]),
    ])
    const sanExt = asn1Sequence([
      asn1Oid(Oid.SUBJECT_ALT_NAME),
      asn1OctetString(
        encode(
          asn1Sequence([
            asn1Context(2, new TextEncoder().encode('openssl-check.example')),
            asn1Context(7, new Uint8Array([10, 0, 0, 1])),
          ])
        )
      ),
    ])
    const bcExt = asn1Sequence([
      asn1Oid(Oid.BASIC_CONSTRAINTS),
      asn1Boolean(true),
      asn1OctetString(encode(asn1Sequence([asn1Boolean(true)]))),
    ])

    const tbsNode = asn1Sequence([
      asn1Context(0, [asn1Integer(2)], true),
      asn1Integer(0x12345678n),
      sigAlg,
      dn,
      asn1Sequence([
        asn1UtcTime(new Date('2026-01-01T00:00:00Z')),
        asn1UtcTime(new Date('2028-01-01T00:00:00Z')),
      ]),
      dn,
      decode(spkiDer),
      asn1Context(3, [asn1Sequence([bcExt, sanExt])], true),
    ])
    const tbsBytes = encode(tbsNode)
    const rawSig = new Uint8Array(
      await subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        kp.privateKey,
        tbsBytes
      )
    )
    const derSig = ecdsaRawToDer(rawSig, 32)
    assert.deepEqual(ecdsaDerToRaw(derSig, 32), rawSig)

    const certDer = encode(
      asn1Sequence([tbsNode, sigAlg, asn1BitString(derSig, 0)])
    )
    const certPem = encodePem('CERTIFICATE', certDer)

    // Parse with BOTH OpenSSL (node:crypto) and iso-asn1
    const nodeCert = new X509Certificate(certPem)
    const isoCert = parseCertificate(certDer)

    assert.equal(nodeCert.ca, isoCert.basicConstraints?.ca)
    assert.equal(nodeCert.serialNumber.toLowerCase(), isoCert.serialNumberHex)
    assert.equal(
      new Date(nodeCert.validFrom).toISOString(),
      isoCert.validity.notBefore.toISOString()
    )
    assert.equal(
      new Date(nodeCert.validTo).toISOString(),
      isoCert.validity.notAfter.toISOString()
    )
    assert.equal(nodeCert.verify(nodeCert.publicKey), true)
    assert.equal(
      nodeCert.subjectAltName,
      'DNS:openssl-check.example, IP Address:10.0.0.1'
    )
    assert.deepEqual(
      isoCert.subjectAltNames.map((s) => `${s.type}:${s.value}`),
      ['dns:openssl-check.example', 'ip:10.0.0.1']
    )
  })

  it('parses every Mozilla/Node TLS root CA certificate without error', () => {
    assert.ok(rootCertificates.length > 50)
    for (const pem of rootCertificates) {
      const { bytes } = decodePem(pem, { expectedLabel: 'CERTIFICATE' })
      const cert = parseCertificate(bytes)
      assert.ok(cert.subject.rdns.length > 0)
      assert.ok(cert.tbsBytes.length > 0)
      assert.ok(cert.subjectPublicKeyInfo.raw.length > 0)
    }
  })
})
