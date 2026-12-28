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
    assertAsn1Error(() => decode(fromHex('048101aa')), 'NON_CANONICAL_LENGTH')
    // Leading 0x00 in long-form length
    assertAsn1Error(
      () => decode(fromHex(`04820080${'aa'.repeat(128)}`)),
      'NON_CANONICAL_LENGTH'
    )
    // Reserved 0xff length octet
    assertAsn1Error(() => decode(fromHex('04ff01')), 'INVALID_LENGTH')
    // Indefinite length in DER
    assertAsn1Error(() => decode(fromHex('30800000')), 'INDEFINITE_LENGTH')
    // Indefinite length on primitive even in BER
    assertAsn1Error(
      () => decode(fromHex('04800000'), berDecodeOptions),
      'INVALID_CONSTRUCTED'
    )
    // Stray EOC outside indefinite container
    assertAsn1Error(
      () => decode(fromHex('30020000'), berDecodeOptions),
      'UNEXPECTED_EOC'
    )
    // Unclosed indefinite container
    assertAsn1Error(
      () => decode(fromHex('30800500'), berDecodeOptions),
      'TRUNCATED'
    )
    // Indefinite BER frame cannot escape outer definite SEQUENCE parent bounds
    assertAsn1Error(
      () => decode(fromHex('300230800000'), berDecodeOptions),
      'TRUNCATED'
    )
    // Exact 2-byte EOC required: reject long-form EOC (00 81 00)
    assertAsn1Error(
      () => decode(fromHex('3080008100'), berDecodeOptions),
      'INVALID_LENGTH'
    )
    // Constructed universal tag 0 (20 00) rejected in both DER and BER
    assertAsn1Error(() => decode(fromHex('2000')), 'INVALID_CONSTRUCTED')
    assertAsn1Error(
      () => decode(fromHex('2000'), berDecodeOptions),
      'INVALID_CONSTRUCTED'
    )
    // Mandatory structural checks on universal primitives enforced even in BER
    assertAsn1Error(
      () => decode(fromHex('0100'), berDecodeOptions),
      'INVALID_BOOLEAN'
    )
    assertAsn1Error(
      () => decode(fromHex('0200'), berDecodeOptions),
      'INVALID_INTEGER'
    )
    assertAsn1Error(
      () => decode(fromHex('0300'), berDecodeOptions),
      'INVALID_BIT_STRING'
    )
    assertAsn1Error(
      () => decode(fromHex('030108'), berDecodeOptions),
      'INVALID_BIT_STRING'
    )
    assertAsn1Error(
      () => decode(fromHex('050100'), berDecodeOptions),
      'INVALID_NULL'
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
    assertAsn1Error(() => decode(oidBomb), 'INVALID_OID')
    assertAsn1Error(() => decode(oidBomb, berDecodeOptions), 'INVALID_OID')
    assertAsn1Error(() => decodeOid(oidBomb.subarray(2)), 'INVALID_OID')

    // Overlong OID arc string rejected by encodeOid (including exact 2^224 boundary & combined 80+arc1)
    assertAsn1Error(() => encodeOid(`2.25.${'9'.repeat(100)}`), 'INVALID_OID')
    assertAsn1Error(
      () => encodeOid(`2.25.${(1n << 224n).toString()}`),
      'INVALID_OID'
    )
    assertAsn1Error(
      () => encodeOid(`2.${((1n << 224n) - 80n).toString()}`),
      'INVALID_OID'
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
      'NON_CANONICAL_SET_ORDER'
    )

    // Out-of-range slice bounds in decodeOid rejected cleanly
    const validOid = fromHex('2a8648ce3d0201')
    assertAsn1Error(() => decodeOid(validOid, -1, 3), 'INVALID_INPUT')
    assertAsn1Error(() => decodeOid(validOid, 0, 99), 'INVALID_INPUT')
    assertAsn1Error(() => decodeOid(validOid, 1.5, 3), 'INVALID_INPUT')
    assertAsn1Error(() => decodeOid(validOid, 3, 3), 'INVALID_OID')
  })

  it('rejects non-canonical high-tag-number encodings and tag overflows', () => {
    // Tag < 31 encoded in high-tag-number form
    assertAsn1Error(() => decode(fromHex('1f020100')), 'NON_CANONICAL_TAG')
    // Leading 0x80 continuation byte
    assertAsn1Error(() => decode(fromHex('1f801f00')), 'NON_CANONICAL_TAG')
    // Tag number > 31-bit limit
    assertAsn1Error(() => decode(fromHex('1f888080800000')), 'TAG_OVERFLOW')
    // Truncated high-tag-number
    assertAsn1Error(() => decode(fromHex('1f81')), 'TRUNCATED')
  })

  it('blocks length bombs upfront without allocating', () => {
    // Declared length exceeds buffer
    assertAsn1Error(() => decode(fromHex('047f0102')), 'LENGTH_EXCEEDS_PARENT')
    // Declared length exceeds parent container even though outer buffer has bytes
    assertAsn1Error(
      () => decode(fromHex('30040405aabbccdd')),
      'LENGTH_EXCEEDS_PARENT'
    )
    // 8-byte huge length bomb (> 31-bit)
    assertAsn1Error(
      () => decode(fromHex('0488ffffffffffffffff')),
      'LENGTH_OVERFLOW'
    )
    // 4-byte >= 2 GiB length bomb
    assertAsn1Error(() => decode(fromHex('048480000000')), 'LENGTH_OVERFLOW')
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
      'MAX_DEPTH_EXCEEDED'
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
    assertAsn1Error(() => decode(der), 'MAX_DEPTH_EXCEEDED')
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

    assertAsn1Error(() => decode(seq, { maxNodes: 20 }), 'MAX_NODES_EXCEEDED')
    assertAsn1Error(() => decode(seq, { maxBytes: 50 }), 'MAX_BYTES_EXCEEDED')
  })

  it('enforces canonical DER universal values (Bleichenbacher / malleability protection)', () => {
    // BOOLEAN: non-0x00/0xff and wrong length
    assertAsn1Error(() => decode(fromHex('010101')), 'NON_CANONICAL_BOOLEAN')
    assertAsn1Error(() => decode(fromHex('0100')), 'INVALID_BOOLEAN')
    assertAsn1Error(() => decode(fromHex('0102ffff')), 'INVALID_BOOLEAN')

    // INTEGER: empty, redundant leading 0x00, redundant leading 0xff
    assertAsn1Error(() => decode(fromHex('0200')), 'INVALID_INTEGER')
    assertAsn1Error(() => decode(fromHex('02020001')), 'NON_CANONICAL_INTEGER')
    assertAsn1Error(() => decode(fromHex('0202007f')), 'NON_CANONICAL_INTEGER')
    assertAsn1Error(() => decode(fromHex('0202ff80')), 'NON_CANONICAL_INTEGER')
    assertAsn1Error(() => decode(fromHex('0202ffff')), 'NON_CANONICAL_INTEGER')

    // BIT STRING: empty, unused > 7, empty with unused > 0, non-zero trailing bits
    assertAsn1Error(() => decode(fromHex('0300')), 'INVALID_BIT_STRING')
    assertAsn1Error(() => decode(fromHex('03020800')), 'INVALID_BIT_STRING')
    assertAsn1Error(() => decode(fromHex('030101')), 'INVALID_BIT_STRING')
    assertAsn1Error(
      () => decode(fromHex('03020101')),
      'NON_CANONICAL_BIT_STRING'
    )
    assertAsn1Error(
      () => decode(fromHex('0302040f')),
      'NON_CANONICAL_BIT_STRING'
    )

    // NULL: non-zero length
    assertAsn1Error(() => decode(fromHex('050100')), 'INVALID_NULL')

    // OID: empty, unterminated, leading 0x80 subidentifier
    assertAsn1Error(() => decode(fromHex('0600')), 'INVALID_OID')
    assertAsn1Error(() => decode(fromHex('06022a86')), 'INVALID_OID')
    assertAsn1Error(() => decode(fromHex('06032a8001')), 'NON_CANONICAL_OID')

    // UTF8String: invalid overlong / surrogate / truncated UTF-8
    assertAsn1Error(() => decode(fromHex('0c02c0af')), 'INVALID_UTF8')
    assertAsn1Error(() => decode(fromHex('0c03eda080')), 'INVALID_UTF8')
    assertAsn1Error(() => decode(fromHex('0c01e2')), 'INVALID_UTF8')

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
      'NON_CANONICAL_TIME'
    )
    assertAsn1Error(
      () => decode(enc(0x17, '260720143000+0000')),
      'NON_CANONICAL_TIME'
    )
    assertAsn1Error(() => decode(enc(0x17, '250229000000Z')), 'INVALID_TIME') // 2025 not leap
    assertAsn1Error(
      () => decode(enc(0x18, '20260720143000.50Z')),
      'NON_CANONICAL_TIME'
    )
    assertAsn1Error(() => decode(enc(0x18, '20261301000000Z')), 'INVALID_TIME')

    // Constructed string types forbidden in DER
    assertAsn1Error(
      () => decode(fromHex('24030401aa')),
      'CONSTRUCTED_STRING_IN_DER'
    )
    assertAsn1Error(
      () => decode(fromHex('2304030200ff')),
      'CONSTRUCTED_STRING_IN_DER'
    )

    // Primitive SEQUENCE/SET forbidden
    assertAsn1Error(() => decode(fromHex('1000')), 'INVALID_CONSTRUCTED')
    assertAsn1Error(() => decode(fromHex('1100')), 'INVALID_CONSTRUCTED')

    // Unsorted SET rejected in DER
    assertAsn1Error(
      () => decode(fromHex('3106020102020101')),
      'NON_CANONICAL_SET_ORDER'
    )
    // Accepted when checkSetOrder: false
    assert.equal(
      decode(fromHex('3106020102020101'), { checkSetOrder: false }).children
        ?.length,
      2
    )

    // Trailing data rejected by decode()
    assertAsn1Error(() => decode(fromHex('050000')), 'TRAILING_DATA')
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
      assert.equal(err.code, 'INVALID_PKCS8')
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
      assert.equal(err.code, 'INVALID_BASE64')
      assert.ok(!err.message.includes(secretMarker))
    }

    // Malleated ECDSA DER signature (redundant 0x00 on r)
    assertAsn1Error(
      () => ecdsaDerToRaw(fromHex('3007 02020001 020101'), 32),
      'NON_CANONICAL_INTEGER'
    )
    // Negative r
    assertAsn1Error(
      () => ecdsaDerToRaw(fromHex('3006 0201ff 020101'), 32),
      'INVALID_SIGNATURE'
    )
    // Zero r
    assertAsn1Error(
      () => ecdsaDerToRaw(fromHex('3006 020100 020101'), 32),
      'INVALID_SIGNATURE'
    )
    // Trailing bytes in ECDSA DER
    assertAsn1Error(
      () => ecdsaDerToRaw(fromHex('3006 020101 020101 00'), 32),
      'TRAILING_DATA'
    )
  })
})
