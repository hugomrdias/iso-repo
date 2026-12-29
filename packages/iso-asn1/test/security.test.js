import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  Asn1Error,
  berDecodeOptions,
  decode,
  decodeOid,
  encode,
  encodeOid,
} from '../src/index.js'
import { decodePem } from '../src/pem.js'
import { decodePkcs8, ecdsaDerToRaw } from '../src/pki.js'

/**
 * @param {string} hex
 * @returns {Uint8Array}
 */
function fromHex(hex) {
  const clean = hex.replace(/\s+/g, '')
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

/**
 * @param {() => unknown} fn
 * @param {import('../src/types.js').Asn1ErrorCode} code
 */
function assertAsn1Error(fn, code) {
  assert.throws(
    fn,
    (err) => err instanceof Asn1Error && err.code === code,
    `Expected Asn1Error(${code})`
  )
}

describe('Strict DER security & canonicalization invariants', () => {
  it('rejects non-canonical lengths, reserved 0xff, and indefinite lengths in DER', () => {
    // Length < 128 in long form
    assertAsn1Error(
      () => decode(fromHex('048101aa')),
      'ERR_ASN1_NON_CANONICAL_LENGTH'
    )
    // Leading 0x00 in long-form length
    assertAsn1Error(
      () => decode(fromHex(`04820080${'aa'.repeat(128)}`)),
      'ERR_ASN1_NON_CANONICAL_LENGTH'
    )
    // Reserved 0xff length octet
    assertAsn1Error(() => decode(fromHex('04ff01')), 'ERR_ASN1_INVALID_LENGTH')
    // Indefinite length in DER
    assertAsn1Error(
      () => decode(fromHex('30800000')),
      'ERR_ASN1_INDEFINITE_LENGTH'
    )
    // Indefinite length on primitive even in BER
    assertAsn1Error(
      () => decode(fromHex('04800000'), berDecodeOptions),
      'ERR_ASN1_INVALID_CONSTRUCTED'
    )
    // Stray EOC outside indefinite container
    assertAsn1Error(
      () => decode(fromHex('30020000'), berDecodeOptions),
      'ERR_ASN1_UNEXPECTED_EOC'
    )
    // Unclosed indefinite container
    assertAsn1Error(
      () => decode(fromHex('30800500'), berDecodeOptions),
      'ERR_ASN1_TRUNCATED'
    )
    // Indefinite BER frame cannot escape outer definite SEQUENCE parent bounds
    assertAsn1Error(
      () => decode(fromHex('300230800000'), berDecodeOptions),
      'ERR_ASN1_TRUNCATED'
    )
    // Exact 2-byte EOC required: reject long-form EOC (00 81 00)
    assertAsn1Error(
      () => decode(fromHex('3080008100'), berDecodeOptions),
      'ERR_ASN1_INVALID_LENGTH'
    )
    // Constructed universal tag 0 (20 00) rejected in both DER and BER
    assertAsn1Error(
      () => decode(fromHex('2000')),
      'ERR_ASN1_INVALID_CONSTRUCTED'
    )
    assertAsn1Error(
      () => decode(fromHex('2000'), berDecodeOptions),
      'ERR_ASN1_INVALID_CONSTRUCTED'
    )
    // Mandatory structural checks on universal primitives enforced even in BER
    assertAsn1Error(
      () => decode(fromHex('0100'), berDecodeOptions),
      'ERR_ASN1_INVALID_BOOLEAN'
    )
    assertAsn1Error(
      () => decode(fromHex('0200'), berDecodeOptions),
      'ERR_ASN1_INVALID_INTEGER'
    )
    assertAsn1Error(
      () => decode(fromHex('0300'), berDecodeOptions),
      'ERR_ASN1_INVALID_BIT_STRING'
    )
    assertAsn1Error(
      () => decode(fromHex('030108'), berDecodeOptions),
      'ERR_ASN1_INVALID_BIT_STRING'
    )
    assertAsn1Error(
      () => decode(fromHex('050100'), berDecodeOptions),
      'ERR_ASN1_INVALID_NULL'
    )
  })

  it('bounds OID subidentifier length and validates decodeOid slice bounds', () => {
    // 64-byte OID subidentifier DoS bomb rejected fast
    const oidBomb = new Uint8Array(67)
    oidBomb[0] = 0x06
    oidBomb[1] = 65
    oidBomb[2] = 0x2a
    oidBomb.fill(0x81, 3, 66)
    oidBomb[66] = 0x01
    assertAsn1Error(() => decode(oidBomb), 'ERR_ASN1_INVALID_OID')
    assertAsn1Error(
      () => decode(oidBomb, berDecodeOptions),
      'ERR_ASN1_INVALID_OID'
    )
    assertAsn1Error(
      () => decodeOid(oidBomb.subarray(2)),
      'ERR_ASN1_INVALID_OID'
    )

    // Overlong OID arc string rejected by encodeOid (including exact 2^224 boundary & combined 80+arc1)
    assertAsn1Error(
      () => encodeOid(`2.25.${'9'.repeat(100)}`),
      'ERR_ASN1_INVALID_OID'
    )
    assertAsn1Error(
      () => encodeOid(`2.25.${(1n << 224n).toString()}`),
      'ERR_ASN1_INVALID_OID'
    )
    assertAsn1Error(
      () => encodeOid(`2.${((1n << 224n) - 80n).toString()}`),
      'ERR_ASN1_INVALID_OID'
    )
    // Max valid 224-bit subidentifier (32 base-128 bytes) roundtrips cleanly
    const maxArc = ((1n << 224n) - 1n).toString()
    assert.equal(decodeOid(encodeOid(`2.25.${maxArc}`)), `2.25.${maxArc}`)

    // Indefinite SET with checkSetOrder: true validates canonical order on EOC close
    assertAsn1Error(
      () =>
        decode(fromHex('31800201020201010000'), {
          ...berDecodeOptions,
          checkSetOrder: true,
        }),
      'ERR_ASN1_NON_CANONICAL_SET_ORDER'
    )

    // Out-of-range slice bounds in decodeOid rejected cleanly
    const validOid = fromHex('2a8648ce3d0201')
    assertAsn1Error(() => decodeOid(validOid, -1, 3), 'ERR_ASN1_INVALID_INPUT')
    assertAsn1Error(() => decodeOid(validOid, 0, 99), 'ERR_ASN1_INVALID_INPUT')
    assertAsn1Error(() => decodeOid(validOid, 1.5, 3), 'ERR_ASN1_INVALID_INPUT')
    assertAsn1Error(() => decodeOid(validOid, 3, 3), 'ERR_ASN1_INVALID_OID')
  })

  it('rejects non-canonical high-tag-number encodings and tag overflows', () => {
    // Tag < 31 encoded in high-tag-number form
    assertAsn1Error(
      () => decode(fromHex('1f020100')),
      'ERR_ASN1_NON_CANONICAL_TAG'
    )
    // Leading 0x80 continuation byte
    assertAsn1Error(
      () => decode(fromHex('1f801f00')),
      'ERR_ASN1_NON_CANONICAL_TAG'
    )
    // Tag number > 31-bit limit
    assertAsn1Error(
      () => decode(fromHex('1f888080800000')),
      'ERR_ASN1_TAG_OVERFLOW'
    )
    // Truncated high-tag-number
    assertAsn1Error(() => decode(fromHex('1f81')), 'ERR_ASN1_TRUNCATED')
  })

  it('blocks length bombs upfront without allocating', () => {
    // Declared length exceeds buffer
    assertAsn1Error(
      () => decode(fromHex('047f0102')),
      'ERR_ASN1_LENGTH_EXCEEDS_PARENT'
    )
    // Declared length exceeds parent container even though outer buffer has bytes
    assertAsn1Error(
      () => decode(fromHex('30040405aabbccdd')),
      'ERR_ASN1_LENGTH_EXCEEDS_PARENT'
    )
    // 8-byte huge length bomb (> 31-bit)
    assertAsn1Error(
      () => decode(fromHex('0488ffffffffffffffff')),
      'ERR_ASN1_LENGTH_OVERFLOW'
    )
    // 4-byte >= 2 GiB length bomb
    assertAsn1Error(
      () => decode(fromHex('048480000000')),
      'ERR_ASN1_LENGTH_OVERFLOW'
    )
  })

  it('blocks depth bombs iteratively without JS stack overflow', () => {
    // 2,000 nested SEQUENCEs — recursive decoders risk call-stack overflow
    const depth = 2000
    const bomb = new Uint8Array(depth * 2)
    // Build bottom-up valid short/long lengths or simple indefinite BER bomb
    for (let i = 0; i < depth; i++) {
      bomb[i * 2] = 0x30
      bomb[i * 2 + 1] = 0x80
    }
    assertAsn1Error(
      () => decode(bomb, { ...berDecodeOptions, maxDepth: 64 }),
      'ERR_ASN1_MAX_DEPTH_EXCEEDED'
    )

    // Definite-length DER nested 70 levels deep exceeds default maxDepth (64)
    let der = new Uint8Array([0x05, 0x00])
    for (let i = 0; i < 70; i++) {
      der = encode({
        tagClass: 0,
        constructed: true,
        tagNumber: 16,
        value: der,
      })
    }
    assertAsn1Error(() => decode(der), 'ERR_ASN1_MAX_DEPTH_EXCEEDED')
    // Succeeds when maxDepth explicitly raised
    assert.equal(decode(der, { maxDepth: 80 }).tagNumber, 16)
  })

  it('enforces maxNodes and maxBytes resource limits', () => {
    // 50 NULL elements inside a SEQUENCE = 51 nodes
    const body = new Uint8Array(100)
    for (let i = 0; i < 50; i++) {
      body[i * 2] = 0x05
      body[i * 2 + 1] = 0x00
    }
    const seq = new Uint8Array(102)
    seq[0] = 0x30
    seq[1] = 100
    seq.set(body, 2)

    assertAsn1Error(
      () => decode(seq, { maxNodes: 20 }),
      'ERR_ASN1_MAX_NODES_EXCEEDED'
    )
    assertAsn1Error(
      () => decode(seq, { maxBytes: 50 }),
      'ERR_ASN1_MAX_BYTES_EXCEEDED'
    )
  })

  it('enforces canonical DER universal values (Bleichenbacher / malleability protection)', () => {
    // BOOLEAN: non-0x00/0xff and wrong length
    assertAsn1Error(
      () => decode(fromHex('010101')),
      'ERR_ASN1_NON_CANONICAL_BOOLEAN'
    )
    assertAsn1Error(() => decode(fromHex('0100')), 'ERR_ASN1_INVALID_BOOLEAN')
    assertAsn1Error(
      () => decode(fromHex('0102ffff')),
      'ERR_ASN1_INVALID_BOOLEAN'
    )

    // INTEGER: empty, redundant leading 0x00, redundant leading 0xff
    assertAsn1Error(() => decode(fromHex('0200')), 'ERR_ASN1_INVALID_INTEGER')
    assertAsn1Error(
      () => decode(fromHex('02020001')),
      'ERR_ASN1_NON_CANONICAL_INTEGER'
    )
    assertAsn1Error(
      () => decode(fromHex('0202007f')),
      'ERR_ASN1_NON_CANONICAL_INTEGER'
    )
    assertAsn1Error(
      () => decode(fromHex('0202ff80')),
      'ERR_ASN1_NON_CANONICAL_INTEGER'
    )
    assertAsn1Error(
      () => decode(fromHex('0202ffff')),
      'ERR_ASN1_NON_CANONICAL_INTEGER'
    )

    // BIT STRING: empty, unused > 7, empty with unused > 0, non-zero trailing bits
    assertAsn1Error(
      () => decode(fromHex('0300')),
      'ERR_ASN1_INVALID_BIT_STRING'
    )
    assertAsn1Error(
      () => decode(fromHex('03020800')),
      'ERR_ASN1_INVALID_BIT_STRING'
    )
    assertAsn1Error(
      () => decode(fromHex('030101')),
      'ERR_ASN1_INVALID_BIT_STRING'
    )
    assertAsn1Error(
      () => decode(fromHex('03020101')),
      'ERR_ASN1_NON_CANONICAL_BIT_STRING'
    )
    assertAsn1Error(
      () => decode(fromHex('0302040f')),
      'ERR_ASN1_NON_CANONICAL_BIT_STRING'
    )

    // NULL: non-zero length
    assertAsn1Error(() => decode(fromHex('050100')), 'ERR_ASN1_INVALID_NULL')

    // OID: empty, unterminated, leading 0x80 subidentifier
    assertAsn1Error(() => decode(fromHex('0600')), 'ERR_ASN1_INVALID_OID')
    assertAsn1Error(() => decode(fromHex('06022a86')), 'ERR_ASN1_INVALID_OID')
    assertAsn1Error(
      () => decode(fromHex('06032a8001')),
      'ERR_ASN1_NON_CANONICAL_OID'
    )

    // UTF8String: invalid overlong / surrogate / truncated UTF-8
    assertAsn1Error(() => decode(fromHex('0c02c0af')), 'ERR_ASN1_INVALID_UTF8')
    assertAsn1Error(
      () => decode(fromHex('0c03eda080')),
      'ERR_ASN1_INVALID_UTF8'
    )
    assertAsn1Error(() => decode(fromHex('0c01e2')), 'ERR_ASN1_INVALID_UTF8')

    // UTCTime / GeneralizedTime: non-Z, invalid calendar date, trailing zero
    /**
     * @param {number} tag
     * @param {string} str
     */
    const enc = (tag, str) => {
      const b = new TextEncoder().encode(str)
      return new Uint8Array([tag, b.length, ...b])
    }
    assertAsn1Error(
      () => decode(enc(0x17, '2607201430Z')),
      'ERR_ASN1_NON_CANONICAL_TIME'
    )
    assertAsn1Error(
      () => decode(enc(0x17, '260720143000+0000')),
      'ERR_ASN1_NON_CANONICAL_TIME'
    )
    assertAsn1Error(
      () => decode(enc(0x17, '250229000000Z')),
      'ERR_ASN1_INVALID_TIME'
    ) // 2025 not leap
    assertAsn1Error(
      () => decode(enc(0x18, '20260720143000.50Z')),
      'ERR_ASN1_NON_CANONICAL_TIME'
    )
    assertAsn1Error(
      () => decode(enc(0x18, '20261301000000Z')),
      'ERR_ASN1_INVALID_TIME'
    )

    // Constructed string types forbidden in DER
    assertAsn1Error(
      () => decode(fromHex('24030401aa')),
      'ERR_ASN1_CONSTRUCTED_STRING_IN_DER'
    )
    assertAsn1Error(
      () => decode(fromHex('2304030200ff')),
      'ERR_ASN1_CONSTRUCTED_STRING_IN_DER'
    )

    // Primitive SEQUENCE/SET forbidden
    assertAsn1Error(
      () => decode(fromHex('1000')),
      'ERR_ASN1_INVALID_CONSTRUCTED'
    )
    assertAsn1Error(
      () => decode(fromHex('1100')),
      'ERR_ASN1_INVALID_CONSTRUCTED'
    )

    // Unsorted SET rejected in DER
    assertAsn1Error(
      () => decode(fromHex('3106020102020101')),
      'ERR_ASN1_NON_CANONICAL_SET_ORDER'
    )
    // Accepted when checkSetOrder: false
    assert.equal(
      decode(fromHex('3106020102020101'), { checkSetOrder: false }).children
        ?.length,
      2
    )

    // Trailing data rejected by decode()
    assertAsn1Error(() => decode(fromHex('050000')), 'ERR_ASN1_TRAILING_DATA')
  })

  it('produces privacy-safe Asn1Error messages that never leak secret bytes', () => {
    const secretMarker = 'SUPER_SECRET_PRIVATE_KEY_MATERIAL_987654321'
    const secretBytes = new TextEncoder().encode(secretMarker)

    // Malformed PKCS#8 containing secret bytes (wrong version 99)
    const badPkcs8 = encode({
      tagClass: 0,
      constructed: true,
      tagNumber: 16,
      children: [
        {
          tagClass: 0,
          constructed: false,
          tagNumber: 2,
          value: new Uint8Array([99]),
        },
        {
          tagClass: 0,
          constructed: true,
          tagNumber: 16,
          children: [
            {
              tagClass: 0,
              constructed: false,
              tagNumber: 6,
              value: fromHex('2b6570'),
            },
          ],
        },
        { tagClass: 0, constructed: false, tagNumber: 4, value: secretBytes },
      ],
    })

    try {
      decodePkcs8(badPkcs8)
      assert.fail('Expected decodePkcs8 to throw')
    } catch (err) {
      assert.ok(err instanceof Asn1Error)
      assert.equal(err.code, 'ERR_ASN1_INVALID_PKCS8')
      assert.ok(!err.message.includes(secretMarker))
      assert.ok(!err.message.includes('5355504552'))
    }

    // Malformed PEM body containing secret marker
    const badPem = `-----BEGIN PRIVATE KEY-----\n${secretMarker}!!!\n-----END PRIVATE KEY-----\n`
    try {
      decodePem(badPem)
      assert.fail('Expected decodePem to throw')
    } catch (err) {
      assert.ok(err instanceof Asn1Error)
      assert.equal(err.code, 'ERR_ASN1_INVALID_BASE64')
      assert.ok(!err.message.includes(secretMarker))
    }

    // Malleated ECDSA DER signature (redundant 0x00 on r)
    assertAsn1Error(
      () => ecdsaDerToRaw(fromHex('3007 02020001 020101'), 32),
      'ERR_ASN1_NON_CANONICAL_INTEGER'
    )
    // Negative r
    assertAsn1Error(
      () => ecdsaDerToRaw(fromHex('3006 0201ff 020101'), 32),
      'ERR_ASN1_INVALID_SIGNATURE'
    )
    // Zero r
    assertAsn1Error(
      () => ecdsaDerToRaw(fromHex('3006 020100 020101'), 32),
      'ERR_ASN1_INVALID_SIGNATURE'
    )
    // Trailing bytes in ECDSA DER
    assertAsn1Error(
      () => ecdsaDerToRaw(fromHex('3006 020101 020101 00'), 32),
      'ERR_ASN1_TRAILING_DATA'
    )
  })
})

describe('Asn1Error', () => {
  it('supports Asn1Error.is() for instances, cross-realm markers, and rejects non-matching values', () => {
    const err = new Asn1Error('ERR_ASN1_TRUNCATED', 'Unexpected end', {
      offset: 4,
    })
    assert.equal(err.name, 'Asn1Error')
    assert.equal(err.code, 'ERR_ASN1_TRUNCATED')
    assert.equal(err.offset, 4)
    assert.equal(Asn1Error.is(err), true)

    const marker = Symbol.for('iso-repo/asn1-error')
    assert.equal(
      Object.getOwnPropertyDescriptor(Asn1Error.prototype, marker)?.enumerable,
      false
    )
    assert.equal(Asn1Error.is({ [marker]: true }), true)
    assert.equal(Asn1Error.is(Object.create({ [marker]: true })), true)

    assert.equal(Asn1Error.is(new Error('plain')), false)
    assert.equal(Asn1Error.is({}), false)
    assert.equal(Asn1Error.is(null), false)
    assert.equal(Asn1Error.is(undefined), false)
    assert.equal(Asn1Error.is('ERR_ASN1_TRUNCATED'), false)
    assert.equal(Asn1Error.is(42), false)
    assert.equal(Asn1Error.is(true), false)
  })

  it('handles cause option and default offset cleanly', () => {
    const withoutCause = new Asn1Error('ERR_ASN1_INVALID_TAG', 'Bad tag')
    assert.equal(withoutCause.offset, 0)
    assert.equal('cause' in withoutCause, false)

    const withUndefinedCause = new Asn1Error(
      'ERR_ASN1_INVALID_TAG',
      'Bad tag',
      {
        offset: 7,
        cause: undefined,
      }
    )
    assert.equal(withUndefinedCause.offset, 7)
    assert.equal('cause' in withUndefinedCause, false)

    const rootCause = new TypeError('underlying')
    const withCause = new Asn1Error('ERR_ASN1_INVALID_PEM', 'Bad PEM', {
      offset: 12,
      cause: rootCause,
    })
    assert.equal(withCause.offset, 12)
    assert.equal('cause' in withCause, true)
    assert.equal(withCause.cause, rootCause)
  })
})
