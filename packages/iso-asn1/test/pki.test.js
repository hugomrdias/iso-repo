import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  Asn1Error,
  asn1BitString,
  asn1Boolean,
  asn1Context,
  asn1Ia5String,
  asn1Integer,
  asn1Null,
  asn1OctetString,
  asn1Oid,
  asn1PrintableString,
  asn1Sequence,
  asn1Set,
  asn1UtcTime,
  asn1Utf8String,
  berDecodeOptions,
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
  parseCsr,
} from '../src/pki.js'

const subtle = globalThis.crypto.subtle

/**
 * Build a DER DistinguishedName (`SEQUENCE OF SET OF SEQUENCE { OID, value }`).
 *
 * @param {[string, string][]} entries
 */
function buildDn(entries) {
  return asn1Sequence(
    entries.map(([oid, val]) =>
      asn1Set([
        asn1Sequence([
          asn1Oid(oid),
          oid === Oid.C ? asn1PrintableString(val) : asn1Utf8String(val),
        ]),
      ])
    )
  )
}

describe('iso-asn1/pki — WebCrypto SPKI, PKCS#8, and ECDSA interop', () => {
  it('roundtrips SPKI and PKCS#8 with WebCrypto ECDSA P-256, P-384, and P-521', async () => {
    /** @type {readonly [string, string, number][]} */
    const curves = [
      ['P-256', Oid.P256, 32],
      ['P-384', Oid.P384, 48],
      ['P-521', Oid.P521, 66],
    ]

    for (const [namedCurve, curveOid, coordSize] of curves) {
      const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve }, true, [
        'sign',
        'verify',
      ])

      const spkiDer = new Uint8Array(
        await subtle.exportKey('spki', kp.publicKey)
      )
      const spki = decodeSpki(spkiDer)
      assert.equal(spki.algorithm.algorithm, Oid.EC_PUBLIC_KEY)
      assert.equal(spki.namedCurve, curveOid)
      // Uncompressed EC point: 0x04 || X || Y
      assert.equal(spki.publicKey[0], 0x04)
      assert.equal(spki.publicKey.length, 1 + coordSize * 2)

      const reEncodedSpki = encodeSpki({
        algorithm: Oid.EC_PUBLIC_KEY,
        namedCurve: curveOid,
        publicKey: spki.publicKey,
      })
      assert.deepEqual(reEncodedSpki, spkiDer)

      // Re-import into WebCrypto to verify strict acceptance
      const importedPub = await subtle.importKey(
        'spki',
        reEncodedSpki,
        { name: 'ECDSA', namedCurve },
        true,
        ['verify']
      )
      assert.equal(importedPub.type, 'public')

      // PKCS#8 roundtrip
      const pkcs8Der = new Uint8Array(
        await subtle.exportKey('pkcs8', kp.privateKey)
      )
      const pkcs8 = decodePkcs8(pkcs8Der)
      assert.equal(pkcs8.version, 0)
      assert.equal(pkcs8.algorithm.algorithm, Oid.EC_PUBLIC_KEY)
      assert.equal(pkcs8.namedCurve, curveOid)

      const reEncodedPkcs8 = encodePkcs8({
        algorithm: Oid.EC_PUBLIC_KEY,
        namedCurve: curveOid,
        privateKey: pkcs8.privateKey,
      })
      assert.deepEqual(reEncodedPkcs8, pkcs8Der)

      // ECDSA raw P1363 <-> DER signature roundtrip + WebCrypto verify
      const msg = new TextEncoder().encode(
        `iso-asn1 test message ${namedCurve}`
      )
      const rawSig = new Uint8Array(
        await subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          kp.privateKey,
          msg
        )
      )
      assert.equal(rawSig.length, coordSize * 2)

      const derSig = ecdsaRawToDer(rawSig, coordSize)
      const roundtrippedRaw = ecdsaDerToRaw(derSig, coordSize)
      assert.deepEqual(roundtrippedRaw, rawSig)

      const ok = await subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        importedPub,
        roundtrippedRaw,
        msg
      )
      assert.equal(ok, true)
    }
  })

  it('roundtrips SPKI and PKCS#8 with WebCrypto RSA-2048', async () => {
    const kp = await subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    )

    const spkiDer = new Uint8Array(await subtle.exportKey('spki', kp.publicKey))
    const spki = decodeSpki(spkiDer)
    assert.equal(spki.algorithm.algorithm, Oid.RSA_ENCRYPTION)
    assert.equal(spki.namedCurve, undefined)
    assert.deepEqual(
      encodeSpki({ algorithm: Oid.RSA_ENCRYPTION, publicKey: spki.publicKey }),
      spkiDer
    )

    const pkcs8Der = new Uint8Array(
      await subtle.exportKey('pkcs8', kp.privateKey)
    )
    const pkcs8 = decodePkcs8(pkcs8Der)
    assert.equal(pkcs8.version, 0)
    assert.equal(pkcs8.algorithm.algorithm, Oid.RSA_ENCRYPTION)
    assert.deepEqual(
      encodePkcs8({
        algorithm: Oid.RSA_ENCRYPTION,
        privateKey: pkcs8.privateKey,
      }),
      pkcs8Der
    )
  })

  it('roundtrips RFC 8410 Ed25519 SPKI & RFC 5958 PKCS#8 v1/v2', () => {
    const pub32 = new Uint8Array(32).fill(0x11)
    const priv34 = encode(asn1OctetString(new Uint8Array(32).fill(0x22)))

    // Ed25519 SPKI has NO parameters field (RFC 8410 §3)
    const spkiDer = encodeSpki({ algorithm: Oid.ED25519, publicKey: pub32 })
    const spki = decodeSpki(spkiDer)
    assert.equal(spki.algorithm.algorithm, Oid.ED25519)
    assert.equal(spki.algorithm.parameters, undefined)
    assert.deepEqual(spki.publicKey, pub32)

    // RFC 5958 OneAsymmetricKey v2 with embedded [1] publicKey
    const pkcs8v2Der = encodePkcs8({
      algorithm: Oid.ED25519,
      privateKey: priv34,
      publicKey: pub32,
    })
    const pkcs8v2 = decodePkcs8(pkcs8v2Der)
    assert.equal(pkcs8v2.version, 1)
    assert.deepEqual(pkcs8v2.privateKey, priv34)
    assert.deepEqual(pkcs8v2.publicKey, pub32)

    // Version 0 with publicKey must be rejected
    assert.throws(
      () =>
        encodePkcs8({
          version: 0,
          algorithm: Oid.ED25519,
          privateKey: priv34,
          publicKey: pub32,
        }),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_PKCS8'
    )
  })

  it('handles ECDSA leading-zero and MSB-padding edge cases', () => {
    // r has leading zeros (29-byte magnitude), s has MSB >= 0x80 (needs 0x00 sign pad)
    const raw = new Uint8Array(64)
    raw.fill(0x55, 3, 32)
    raw.fill(0x99, 32, 64)

    const der = ecdsaRawToDer(raw, 32)
    const back = ecdsaDerToRaw(der, 32)
    assert.deepEqual(back, raw)

    // All-zero r or s rejected
    assert.throws(
      () => ecdsaRawToDer(new Uint8Array(64), 32),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_SIGNATURE'
    )
  })
})

describe('iso-asn1/pki — X.509 Certificate & PKCS#10 CSR parsing + WebCrypto verification', () => {
  it('parses a real WebCrypto-signed X.509 v3 Certificate with extensions and verifies its signature', async () => {
    const kp = await subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    )
    const spkiDer = new Uint8Array(await subtle.exportKey('spki', kp.publicKey))
    const spkiNode = decode(spkiDer)

    const notBefore = new Date('2026-01-01T00:00:00Z')
    const notAfter = new Date('2027-01-01T00:00:00Z')
    const sigAlgNode = asn1Sequence([asn1Oid(Oid.ECDSA_WITH_SHA256)])

    // Build X.509v3 extensions: BasicConstraints, KeyUsage, EKU, SAN, SKI
    const basicConstraintsVal = encode(
      asn1Sequence([asn1Boolean(true), asn1Integer(1)])
    )
    // KeyUsage: digitalSignature (bit 0) + keyCertSign (bit 5) = 0x84, 2 unused bits
    const keyUsageVal = encode(asn1BitString(new Uint8Array([0x84]), 2))
    const ekuVal = encode(asn1Sequence([asn1Oid('1.3.6.1.5.5.7.3.1')]))
    const sanVal = encode(
      asn1Sequence([
        asn1Context(2, new TextEncoder().encode('example.com')),
        asn1Context(2, new TextEncoder().encode('*.example.com')),
        asn1Context(1, new TextEncoder().encode('admin@example.com')),
        asn1Context(6, new TextEncoder().encode('https://example.com/id')),
        asn1Context(7, new Uint8Array([192, 0, 2, 1])),
        asn1Context(
          7,
          new Uint8Array([
            0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
          ])
        ),
        asn1Context(8, asn1Oid('1.2.3.4').value),
      ])
    )
    const skiBytes = new Uint8Array(20).fill(0xcd)
    const skiVal = encode(asn1OctetString(skiBytes))

    const extensionsNode = asn1Context(
      3,
      [
        asn1Sequence([
          asn1Sequence([
            asn1Oid(Oid.BASIC_CONSTRAINTS),
            asn1Boolean(true),
            asn1OctetString(basicConstraintsVal),
          ]),
          asn1Sequence([
            asn1Oid(Oid.KEY_USAGE),
            asn1Boolean(true),
            asn1OctetString(keyUsageVal),
          ]),
          asn1Sequence([asn1Oid(Oid.EXT_KEY_USAGE), asn1OctetString(ekuVal)]),
          asn1Sequence([
            asn1Oid(Oid.SUBJECT_ALT_NAME),
            asn1OctetString(sanVal),
          ]),
          asn1Sequence([
            asn1Oid(Oid.SUBJECT_KEY_IDENTIFIER),
            asn1OctetString(skiVal),
          ]),
        ]),
      ],
      true
    )

    const tbsNode = asn1Sequence([
      asn1Context(0, [asn1Integer(2)], true), // v3
      asn1Integer(0x0102030405060708n),
      sigAlgNode,
      buildDn([
        [Oid.C, 'PT'],
        [Oid.O, 'Iso Repo CA'],
        [Oid.CN, 'Iso Test Root'],
      ]),
      asn1Sequence([asn1UtcTime(notBefore), asn1UtcTime(notAfter)]),
      buildDn([
        [Oid.C, 'PT'],
        [Oid.O, 'Iso Repo'],
        [Oid.OU, 'Engineering'],
        [Oid.CN, 'example.com'],
      ]),
      spkiNode,
      extensionsNode,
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

    const certDer = encode(
      asn1Sequence([tbsNode, sigAlgNode, asn1BitString(derSig, 0)])
    )

    // Roundtrip through PEM -> DER -> parseCertificate
    const certPem = encodePem('CERTIFICATE', certDer)
    const cert = parseCertificate(
      decodePem(certPem, { expectedLabel: 'CERTIFICATE' }).bytes
    )

    assert.equal(cert.version, 3)
    assert.equal(cert.serialNumberHex, '0102030405060708')
    assert.equal(cert.signatureAlgorithm.algorithm, Oid.ECDSA_WITH_SHA256)
    assert.equal(cert.issuer.country, 'PT')
    assert.equal(cert.issuer.organization, 'Iso Repo CA')
    assert.equal(cert.issuer.commonName, 'Iso Test Root')
    assert.equal(cert.issuer.text, 'C=PT, O=Iso Repo CA, CN=Iso Test Root')
    assert.equal(cert.subject.commonName, 'example.com')
    assert.equal(cert.subject.organizationalUnit, 'Engineering')
    assert.equal(cert.validity.notBefore.toISOString(), notBefore.toISOString())
    assert.equal(cert.validity.notAfter.toISOString(), notAfter.toISOString())
    assert.equal(cert.subjectPublicKeyInfo.namedCurve, Oid.P256)
    assert.deepEqual(cert.subjectPublicKeyInfo.raw, spkiDer)
    assert.deepEqual(cert.tbsBytes, tbsBytes)
    assert.deepEqual(cert.signature, derSig)
    assert.deepEqual(cert.basicConstraints, { ca: true, pathLenConstraint: 1 })
    assert.deepEqual(cert.keyUsage, ['digitalSignature', 'keyCertSign'])
    assert.deepEqual(cert.extKeyUsage, ['1.3.6.1.5.5.7.3.1'])
    assert.deepEqual(cert.subjectKeyIdentifier, skiBytes)
    assert.equal(cert.extensions.length, 5)
    assert.equal(cert.extensions[0].critical, true)
    assert.equal(cert.extensions[3].critical, false)
    assert.deepEqual(
      cert.subjectAltNames.map((s) => ({ type: s.type, value: s.value })),
      [
        { type: 'dns', value: 'example.com' },
        { type: 'dns', value: '*.example.com' },
        { type: 'email', value: 'admin@example.com' },
        { type: 'uri', value: 'https://example.com/id' },
        { type: 'ip', value: '192.0.2.1' },
        { type: 'ip', value: '2001:db8:0:0:0:0:0:1' },
        { type: 'rid', value: '1.2.3.4' },
      ]
    )

    // End-to-end WebCrypto verification directly from parsed tbsBytes & SPKI (zero BufferSource casts!)
    const verifyKey = await subtle.importKey(
      'spki',
      cert.subjectPublicKeyInfo.raw,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    )
    const verified = await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      ecdsaDerToRaw(cert.signature, 32),
      cert.tbsBytes
    )
    assert.equal(verified, true)
  })

  it('parses a real WebCrypto-signed PKCS#10 CSR with extensionRequest and verifies its self-signature', async () => {
    const kp = await subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    )
    const spkiDer = new Uint8Array(await subtle.exportKey('spki', kp.publicKey))
    const spkiNode = decode(spkiDer)

    const sanVal = encode(
      asn1Sequence([
        asn1Context(2, new TextEncoder().encode('csr.example.com')),
      ])
    )
    const csrSkiBytes = new Uint8Array(20).fill(0x55)
    const extReqAttr = asn1Sequence([
      asn1Oid(Oid.EXTENSION_REQUEST),
      asn1Set([
        asn1Sequence([
          asn1Sequence([
            asn1Oid(Oid.SUBJECT_ALT_NAME),
            asn1OctetString(sanVal),
          ]),
          asn1Sequence([
            asn1Oid(Oid.SUBJECT_KEY_IDENTIFIER),
            asn1OctetString(encode(asn1OctetString(csrSkiBytes))),
          ]),
        ]),
      ]),
    ])

    const criNode = asn1Sequence([
      asn1Integer(0),
      buildDn([
        [Oid.O, 'Iso CSR Org'],
        [Oid.CN, 'csr.example.com'],
      ]),
      spkiNode,
      asn1Context(0, [extReqAttr], true),
    ])

    const criBytes = encode(criNode)
    const rawSig = new Uint8Array(
      await subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        kp.privateKey,
        criBytes
      )
    )
    const derSig = ecdsaRawToDer(rawSig, 32)

    const csrDer = encode(
      asn1Sequence([
        criNode,
        asn1Sequence([asn1Oid(Oid.ECDSA_WITH_SHA256)]),
        asn1BitString(derSig, 0),
      ])
    )

    const csr = parseCsr(csrDer)
    assert.equal(csr.version, 0)
    assert.equal(csr.subject.commonName, 'csr.example.com')
    assert.equal(csr.subject.organization, 'Iso CSR Org')
    assert.equal(csr.subjectPublicKeyInfo.namedCurve, Oid.P256)
    assert.equal(csr.attributes.length, 1)
    assert.equal(csr.extensions.length, 2)
    assert.deepEqual(csr.subjectAltNames, [
      { type: 'dns', value: 'csr.example.com' },
    ])
    assert.deepEqual(csr.subjectKeyIdentifier, csrSkiBytes)
    assert.deepEqual(csr.tbsBytes, criBytes)

    // Verify CSR self-signature with WebCrypto (zero BufferSource casts!)
    const verifyKey = await subtle.importKey(
      'spki',
      csr.subjectPublicKeyInfo.raw,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    )
    const verified = await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      ecdsaDerToRaw(csr.signature, 32),
      csr.tbsBytes
    )
    assert.equal(verified, true)
  })

  it('rejects malformed certificates (alg mismatch, duplicate extensions, explicit defaults)', () => {
    const spkiNode = decode(
      encodeSpki({
        algorithm: Oid.ED25519,
        publicKey: new Uint8Array(32).fill(1),
      })
    )
    const dn = buildDn([[Oid.CN, 'bad.example']])
    const validity = asn1Sequence([
      asn1UtcTime(new Date('2026-01-01T00:00:00Z')),
      asn1UtcTime(new Date('2027-01-01T00:00:00Z')),
    ])

    // 1. Mismatched TBS signatureAlgorithm vs outer signatureAlgorithm
    const mismatchCert = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Integer(1),
          asn1Sequence([asn1Oid(Oid.ED25519)]),
          dn,
          validity,
          dn,
          spkiNode,
        ]),
        asn1Sequence([asn1Oid(Oid.SHA256_WITH_RSA), asn1Null()]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCertificate(mismatchCert),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_CERTIFICATE'
    )

    // 2. Duplicate extension OID
    const ext = asn1Sequence([
      asn1Oid(Oid.BASIC_CONSTRAINTS),
      asn1OctetString(encode(asn1Sequence([]))),
    ])
    const dupExtCert = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Context(0, [asn1Integer(2)], true),
          asn1Integer(1),
          asn1Sequence([asn1Oid(Oid.ED25519)]),
          dn,
          validity,
          dn,
          spkiNode,
          asn1Context(3, [asn1Sequence([ext, ext])], true),
        ]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCertificate(dupExtCert),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_CERTIFICATE'
    )

    // 3. Explicit DEFAULT critical: false in strict DER
    const badCritCert = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Context(0, [asn1Integer(2)], true),
          asn1Integer(1),
          asn1Sequence([asn1Oid(Oid.ED25519)]),
          dn,
          validity,
          dn,
          spkiNode,
          asn1Context(
            3,
            [
              asn1Sequence([
                asn1Sequence([
                  asn1Oid(Oid.BASIC_CONSTRAINTS),
                  asn1Boolean(false),
                  asn1OctetString(encode(asn1Sequence([]))),
                ]),
              ]),
            ],
            true
          ),
        ]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCertificate(badCritCert),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_CERTIFICATE'
    )

    // 4. Valid v1 cert (no [0] version, no extensions)
    const v1Cert = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Integer(42),
          asn1Sequence([asn1Oid(Oid.ED25519)]),
          dn,
          validity,
          dn,
          spkiNode,
        ]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    const parsedV1 = parseCertificate(v1Cert)
    assert.equal(parsedV1.version, 1)
    assert.equal(parsedV1.extensions.length, 0)

    // 5. Invalid CSR version != 0
    const badCsr = encode(
      asn1Sequence([
        asn1Sequence([asn1Integer(1), dn, spkiNode, asn1Context(0, [], true)]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCsr(badCsr),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_CSR'
    )

    // 6. ENUMERATED (0x0a) must be rejected for PKCS#8, X.509 cert, and CSR version fields
    const enumZero = {
      tagClass: /** @type {const} */ (0),
      constructed: false,
      tagNumber: 0x0a,
      value: new Uint8Array([0]),
    }
    const enumTwo = {
      tagClass: /** @type {const} */ (0),
      constructed: false,
      tagNumber: 0x0a,
      value: new Uint8Array([2]),
    }
    const badEnumPkcs8 = encode(
      asn1Sequence([
        enumZero,
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1OctetString(new Uint8Array(32)),
      ])
    )
    assert.throws(
      () => decodePkcs8(badEnumPkcs8),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_PKCS8'
    )
    const badEnumCert = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Context(0, [enumTwo], true),
          asn1Integer(1),
          asn1Sequence([asn1Oid(Oid.ED25519)]),
          dn,
          validity,
          dn,
          spkiNode,
        ]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCertificate(badEnumCert),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_CERTIFICATE'
    )
    const badEnumCsr = encode(
      asn1Sequence([
        asn1Sequence([enumZero, dn, spkiNode, asn1Context(0, [], true)]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCsr(badEnumCsr),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_CSR'
    )

    // 7. Duplicate or multi-valued CSR extensionRequest attributes must be rejected
    const extSeq = asn1Sequence([
      asn1Sequence([
        asn1Oid(Oid.BASIC_CONSTRAINTS),
        asn1OctetString(encode(asn1Sequence([]))),
      ]),
    ])
    const extReqOne = asn1Sequence([
      asn1Oid(Oid.EXTENSION_REQUEST),
      asn1Set([extSeq]),
    ])
    const dupExtReqCsr = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Integer(0),
          dn,
          spkiNode,
          asn1Context(0, [extReqOne, extReqOne], true),
        ]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCsr(dupExtReqCsr),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_CSR'
    )

    const multiValExtReqCsr = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Integer(0),
          dn,
          spkiNode,
          asn1Context(
            0,
            [
              asn1Sequence([
                asn1Oid(Oid.EXTENSION_REQUEST),
                asn1Set([extSeq, asn1Sequence([])]),
              ]),
            ],
            true
          ),
        ]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCsr(multiValExtReqCsr),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_CSR'
    )

    // 8. PKCS#8 encodePkcs8 canonically sorts [0] IMPLICIT SET OF attributes,
    // and strict decodePkcs8 / parseCsr reject unsorted [0] attributes
    const attrA = asn1Sequence([asn1Oid('1.2.3.1'), asn1Set([asn1Integer(1)])])
    const attrB = asn1Sequence([asn1Oid('1.2.3.2'), asn1Set([asn1Integer(2)])])
    const sortedPkcs8 = encodePkcs8({
      algorithm: Oid.ED25519,
      privateKey: new Uint8Array(32).fill(7),
      attributes: [attrB, attrA],
    })
    const decSortedPkcs8 = decodePkcs8(sortedPkcs8)
    assert.equal(decSortedPkcs8.attributes?.length, 2)

    const unsortedPkcs8 = encode(
      asn1Sequence([
        asn1Integer(0),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1OctetString(new Uint8Array(32).fill(7)),
        asn1Context(0, [attrB, attrA], true),
      ])
    )
    assert.throws(
      () => decodePkcs8(unsortedPkcs8),
      (err) =>
        err instanceof Asn1Error &&
        err.code === 'ERR_ASN1_NON_CANONICAL_SET_ORDER'
    )

    const unsortedCsr = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Integer(0),
          dn,
          spkiNode,
          asn1Context(0, [attrB, attrA], true),
        ]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCsr(unsortedCsr),
      (err) =>
        err instanceof Asn1Error &&
        err.code === 'ERR_ASN1_NON_CANONICAL_SET_ORDER'
    )

    // 9. Constructed implicit SAN primitive tags ([7] IP, [2] DNS, etc.) must be rejected
    const spoofedIpSan = new Uint8Array([
      0x30, 0x06, 0xa7, 0x04, 0x04, 0x02, 0x01, 0x02,
    ])
    const spoofedSanCert = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Context(0, [asn1Integer(2)], true),
          asn1Integer(1),
          asn1Sequence([asn1Oid(Oid.ED25519)]),
          dn,
          validity,
          dn,
          spkiNode,
          asn1Context(
            3,
            [
              asn1Sequence([
                asn1Sequence([
                  asn1Oid(Oid.SUBJECT_ALT_NAME),
                  asn1OctetString(spoofedIpSan),
                ]),
              ]),
            ],
            true
          ),
        ]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCertificate(spoofedSanCert),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_CERTIFICATE'
    )

    // 10. CSR Attribute.values is SET OF — unsorted distinct-tag values (e.g. [0] constructed 0xa0 before [1] primitive 0x81) rejected in strict DER
    const unsortedAttrValuesCsr = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Integer(0),
          dn,
          spkiNode,
          asn1Context(
            0,
            [
              asn1Sequence([
                asn1Oid('1.2.3.99'),
                {
                  tagClass: 0,
                  constructed: true,
                  tagNumber: 17,
                  value: new Uint8Array([0xa0, 0x00, 0x81, 0x00]),
                },
              ]),
            ],
            true
          ),
        ]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    assert.throws(
      () => parseCsr(unsortedAttrValuesCsr),
      (err) =>
        err instanceof Asn1Error &&
        err.code === 'ERR_ASN1_NON_CANONICAL_SET_ORDER'
    )

    // 11. EC SPKI/PKCS#8 encoding without namedCurve or explicit parameters must throw
    assert.throws(
      () =>
        encodeSpki({
          algorithm: Oid.EC_PUBLIC_KEY,
          publicKey: new Uint8Array(65),
        }),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_SPKI'
    )
    assert.throws(
      () =>
        encodePkcs8({
          algorithm: Oid.EC_PUBLIC_KEY,
          privateKey: new Uint8Array(32),
        }),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_PKCS8'
    )

    // 12. Non-string X.500 DN AttributeValue (e.g. x500UniqueIdentifier BIT STRING) falls back to RFC 4514 #hex
    const dnWithBitString = asn1Sequence([
      asn1Set([
        asn1Sequence([asn1Oid(Oid.CN), asn1Utf8String('binary-dn.example')]),
      ]),
      asn1Set([
        asn1Sequence([
          asn1Oid('2.5.4.45'),
          asn1BitString(new Uint8Array([0xab, 0xcd]), 0),
        ]),
      ]),
    ])
    const binDnCert = encode(
      asn1Sequence([
        asn1Sequence([
          asn1Integer(1),
          asn1Sequence([asn1Oid(Oid.ED25519)]),
          dnWithBitString,
          validity,
          dnWithBitString,
          spkiNode,
        ]),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        asn1BitString(new Uint8Array(64), 0),
      ])
    )
    const parsedBinDn = parseCertificate(binDnCert)
    assert.equal(parsedBinDn.subject.commonName, 'binary-dn.example')
    assert.equal(parsedBinDn.subject.rdns[1][0].value, '#030300abcd')
    assert.equal(
      parsedBinDn.subject.text,
      'CN=binary-dn.example, 2.5.4.45=#030300abcd'
    )

    // 13. BER constructed OCTET STRING privateKey decodes cleanly under berDecodeOptions
    const berConstructedPkcs8 = encode(
      asn1Sequence([
        asn1Integer(0),
        asn1Sequence([asn1Oid(Oid.ED25519)]),
        {
          tagClass: 0,
          constructed: true,
          tagNumber: 4,
          children: [
            asn1OctetString(new Uint8Array([1, 2])),
            asn1OctetString(new Uint8Array([3, 4])),
          ],
        },
      ])
    )
    const berPkcs8 = decodePkcs8(berConstructedPkcs8, berDecodeOptions)
    assert.deepEqual(berPkcs8.privateKey, new Uint8Array([1, 2, 3, 4]))

    // Suppress unused helper warning
    assert.equal(asn1Ia5String('a').value[0], 97)
  })
})
