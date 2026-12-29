import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  Asn1Error,
  asn1BitString,
  asn1Boolean,
  asn1Context,
  asn1GeneralizedTime,
  asn1Ia5String,
  asn1Integer,
  asn1Null,
  asn1OctetString,
  asn1Oid,
  asn1PrintableString,
  asn1Set,
  asn1UtcTime,
  asn1Utf8String,
  berDecodeOptions,
  decode,
  decodeBitString,
  decodeBoolean,
  decodeFirst,
  decodeGeneralizedTime,
  decodeInteger,
  decodeIntegerBytes,
  decodeOctetString,
  decodeOid,
  decodeString,
  decodeTime,
  decodeUtcTime,
  decodeUtf8String,
  derDecodeOptions,
  encode,
  encodeIntegerBytes,
  encodeOid,
  Tag,
  TagClass,
} from '../src/index.js'
import {
  lengthByteLength,
  readLength,
  readTag,
  tagLength,
  tlvLength,
  writeLength,
  writeTag,
} from '../src/primitives.js'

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
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

describe('iso-asn1/primitives', () => {
  it('reads and writes short and high-tag-number tags', () => {
    const cases = [
      {
        tagClass: TagClass.UNIVERSAL,
        constructed: false,
        tagNumber: 2,
        hex: '02',
      },
      {
        tagClass: TagClass.UNIVERSAL,
        constructed: true,
        tagNumber: 16,
        hex: '30',
      },
      {
        tagClass: TagClass.CONTEXT,
        constructed: true,
        tagNumber: 0,
        hex: 'a0',
      },
      {
        tagClass: TagClass.CONTEXT,
        constructed: false,
        tagNumber: 30,
        hex: '9e',
      },
      {
        tagClass: TagClass.APPLICATION,
        constructed: true,
        tagNumber: 31,
        hex: '7f1f',
      },
      {
        tagClass: TagClass.PRIVATE,
        constructed: false,
        tagNumber: 128,
        hex: 'df8100',
      },
      {
        tagClass: TagClass.CONTEXT,
        constructed: true,
        tagNumber: 16384,
        hex: 'bf818000',
      },
      {
        tagClass: TagClass.APPLICATION,
        constructed: false,
        tagNumber: 0x1fffff,
        hex: '5fffff7f',
      },
    ]

    for (const c of cases) {
      const len = tagLength(c.tagNumber)
      const buf = new Uint8Array(len)
      const end = writeTag(buf, 0, c.tagClass, c.constructed, c.tagNumber)
      assert.equal(end, len)
      assert.equal(toHex(buf), c.hex)

      const parsed = readTag(buf, 0, buf.length, true)
      assert.equal(parsed.tagClass, c.tagClass)
      assert.equal(parsed.constructed, c.constructed)
      assert.equal(parsed.tagNumber, c.tagNumber)
      assert.equal(parsed.byteLength, len)
      assert.equal(parsed.nextOffset, len)
    }
  })

  it('reads and writes canonical DER lengths and computes tlvLength', () => {
    const cases = [
      { len: 0, hex: '00' },
      { len: 127, hex: '7f' },
      { len: 128, hex: '8180' },
      { len: 255, hex: '81ff' },
      { len: 256, hex: '820100' },
      { len: 65535, hex: '82ffff' },
      { len: 65536, hex: '83010000' },
      { len: 0x1000000, hex: '8401000000' },
    ]

    for (const c of cases) {
      const lBytes = lengthByteLength(c.len)
      const buf = new Uint8Array(lBytes)
      const next = writeLength(buf, 0, c.len)
      assert.equal(next, lBytes)
      assert.equal(toHex(buf), c.hex)

      const parsed = readLength(buf, 0, buf.length, {
        strict: true,
        maxLength: c.len,
      })
      assert.equal(parsed.length, c.len)
      assert.equal(parsed.indefinite, false)
      assert.equal(parsed.byteLength, lBytes)
      assert.equal(parsed.nextOffset, lBytes)
      assert.equal(tlvLength(Tag.SEQUENCE, c.len), 1 + lBytes + c.len)
    }
  })

  it('encodes and decodes OIDs including 0.*, 1.*, 2.*, and UUID 2.25.* large arcs', () => {
    const vectors = [
      ['0.0', '00'],
      ['0.39', '27'],
      ['1.2.840.113549.1.1.1', '2a864886f70d010101'],
      ['1.2.840.113549.1.1.11', '2a864886f70d01010b'],
      ['1.2.840.10045.2.1', '2a8648ce3d0201'],
      ['1.3.101.112', '2b6570'],
      ['2.5.4.3', '550403'],
      ['2.16.840.1.101.3.4.2.1', '608648016503040201'],
      ['2.999.3', '883703'],
      // UUID-derived OID (> 64 bits, requires BigInt path):
      // 329800735698586629295641978511506172918 = 0xf81d4fae7dec11d0a76500a0c91e6bf6 (RFC 4122 example UUID)
      [
        '2.25.329800735698586629295641978511506172918',
        '6983f09da7ebcfdee0c7a1a7b2c0948cc8f9d776',
      ],
      // Large second arc under root 2 (> 53 bits): 80 + 2^53 + 1 = 16 * 128^7 + 81
      ['2.9007199254740993.1', '908080808080805101'],
    ]

    for (const [oid, hex] of vectors) {
      const encoded = encodeOid(oid)
      assert.equal(toHex(encoded), hex, `encodeOid(${oid})`)
      assert.equal(decodeOid(encoded), oid, `decodeOid(${hex})`)

      const node = decode(encode(asn1Oid(oid)))
      assert.equal(decodeOid(node), oid)
    }
  })
})

describe('DER TLV codec & universal value helpers', () => {
  it('roundtrips BOOLEAN, NULL, OCTET STRING, and BIT STRING', () => {
    assert.equal(toHex(encode(asn1Boolean(true))), '0101ff')
    assert.equal(toHex(encode(asn1Boolean(false))), '010100')
    assert.equal(decodeBoolean(decode(fromHex('0101ff'))), true)
    assert.equal(decodeBoolean(decode(fromHex('010100'))), false)

    const nullDer = encode(asn1Null())
    assert.equal(toHex(nullDer), '0500')
    const nullNode = decode(nullDer)
    assert.equal(nullNode.tagNumber, Tag.NULL)
    assert.equal(nullNode.value.length, 0)

    const octDer = encode(asn1OctetString(fromHex('deadbeef')))
    assert.equal(toHex(octDer), '0404deadbeef')
    const octNode = decode(octDer)
    assert.equal(toHex(decodeOctetString(octNode)), 'deadbeef')
    // Zero-copy slice check
    assert.equal(octNode.value.buffer, octDer.buffer)
    assert.equal(octNode.value.byteOffset, octDer.byteOffset + 2)

    // BIT STRING with 0 unused bits and 4 unused bits
    const bs0 = encode(asn1BitString(fromHex('a55a'), 0))
    assert.equal(toHex(bs0), '030300a55a')
    const decBs0 = decodeBitString(decode(bs0))
    assert.equal(decBs0.unusedBits, 0)
    assert.equal(toHex(decBs0.bytes), 'a55a')

    const bs4 = encode(asn1BitString(fromHex('a0'), 4))
    assert.equal(toHex(bs4), '030204a0')
    const decBs4 = decodeBitString(decode(bs4))
    assert.equal(decBs4.unusedBits, 4)
    assert.equal(toHex(decBs4.bytes), 'a0')

    // Empty BIT STRING
    const bsEmpty = encode(asn1BitString(new Uint8Array(0), 0))
    assert.equal(toHex(bsEmpty), '030100')
    assert.equal(decodeBitString(decode(bsEmpty)).bytes.length, 0)
  })

  it('roundtrips signed and arbitrary-precision INTEGER values', () => {
    /** @type {[bigint | number, string][]} */
    const cases = [
      [0, '020100'],
      [1, '020101'],
      [127, '02017f'],
      [128, '02020080'],
      [255, '020200ff'],
      [256, '02020100'],
      [32767, '02027fff'],
      [32768, '0203008000'],
      [-1, '0201ff'],
      [-128, '020180'],
      [-129, '0202ff7f'],
      [-256, '0202ff00'],
      [-32768, '02028000'],
      [-32769, '0203ff7fff'],
      [
        0xffffffffffffffffffffffffffffffffn,
        '021100ffffffffffffffffffffffffffffffff',
      ],
      [
        -0x80000000000000000000000000000001n,
        '0211ff7fffffffffffffffffffffffffffffff',
      ],
    ]

    for (const [val, hex] of cases) {
      const der = encode(asn1Integer(val))
      assert.equal(toHex(der), hex, `encode(${val})`)
      const node = decode(der)
      assert.equal(decodeInteger(node), BigInt(val), `decode(${hex})`)
    }

    // Large INTEGER (2048-bit positive and negative) via O(N) bulk conversion
    const bigPos = (1n << 2048n) - 12345n
    assert.equal(decodeInteger(decode(encode(asn1Integer(bigPos)))), bigPos)
    const bigNeg = -(1n << 2048n) + 12345n
    assert.equal(decodeInteger(decode(encode(asn1Integer(bigNeg)))), bigNeg)

    // Unsigned bytes helper strips leading zeros & adds sign pad when MSB >= 0x80
    assert.equal(toHex(encodeIntegerBytes(fromHex('000080ff'))), '0080ff')
    assert.equal(toHex(encodeIntegerBytes(fromHex('000000'))), '00')
    assert.equal(toHex(decodeIntegerBytes(decode(fromHex('02020080')))), '80')
    assert.equal(toHex(decodeIntegerBytes(decode(fromHex('020100')))), '00')
    assert.throws(
      () => decodeIntegerBytes(decode(fromHex('0201ff'))),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_INTEGER'
    )
  })

  it('roundtrips UTF8String, PrintableString, IA5String, and decodes BMP/Universal/T61 strings', () => {
    const utf8Str = 'Hello 🌍 Café 日本語'
    const utf8Node = decode(encode(asn1Utf8String(utf8Str)))
    assert.equal(decodeUtf8String(utf8Node), utf8Str)
    assert.equal(decodeString(utf8Node), utf8Str)

    // UTF8String with leading BOM (\uFEFF) must be preserved
    const bomStr = '\uFEFFhello'
    const bomNode = decode(encode(asn1Utf8String(bomStr)))
    assert.equal(decodeUtf8String(bomNode), bomStr)
    assert.equal(decodeString(bomNode), bomStr)

    // Large multi-byte UTF-8 string (> 128 bytes) with leading BOM goes through TextDecoder
    const longBomStr = `\uFEFF${'é'.repeat(80)}`
    const longBomNode = decode(encode(asn1Utf8String(longBomStr)))
    assert.equal(decodeUtf8String(longBomNode), longBomStr)

    const printNode = decode(encode(asn1PrintableString('Example Org, Inc.')))
    assert.equal(decodeString(printNode), 'Example Org, Inc.')

    const ia5Node = decode(encode(asn1Ia5String('user@example.com')))
    assert.equal(decodeString(ia5Node), 'user@example.com')

    // BMPString (UTF-16BE): "Hi" = 00 48 00 69
    const bmpNode = decode(fromHex('1e0400480069'))
    assert.equal(decodeString(bmpNode), 'Hi')

    // UniversalString (UTF-32BE): "😀" = 00 01 f6 00
    const univNode = decode(fromHex('1c040001f600'))
    assert.equal(decodeString(univNode), '😀')

    // T61String (Latin-1): "Café"
    const t61Node = decode(fromHex('1404436166e9'))
    assert.equal(decodeString(t61Node), 'Café')
  })

  it('roundtrips UTCTime and GeneralizedTime including leap years and fractional seconds', () => {
    const d1 = new Date('2026-07-20T14:35:09Z')
    const utcDer = encode(asn1UtcTime(d1))
    const utcNode = decode(utcDer)
    assert.equal(decodeUtcTime(utcNode).toISOString(), d1.toISOString())
    assert.equal(decodeTime(utcNode).toISOString(), d1.toISOString())

    // RFC 5280 windowing: 1999 -> 99..., 2049 -> 49...
    const d1999 = new Date('1999-12-31T23:59:59Z')
    assert.equal(
      decodeUtcTime(decode(encode(asn1UtcTime(d1999)))).toISOString(),
      d1999.toISOString()
    )

    // GeneralizedTime with and without fractional seconds (2050+)
    const d2055 = new Date('2055-02-28T00:00:00Z')
    const genDer = encode(asn1GeneralizedTime(d2055))
    assert.equal(
      decodeGeneralizedTime(decode(genDer)).toISOString(),
      d2055.toISOString()
    )

    // GeneralizedTime with years 0000-0099 (must not map to 1900-1999)
    const d0050 = decodeGeneralizedTime(
      new TextEncoder().encode('00500102030405Z')
    )
    assert.equal(d0050.getUTCFullYear(), 50)
    assert.equal(d0050.getUTCMonth(), 0)
    assert.equal(d0050.getUTCDate(), 2)
    assert.equal(d0050.getUTCHours(), 3)

    const d0000 = decodeGeneralizedTime(
      new TextEncoder().encode('00000101000000Z')
    )
    assert.equal(d0000.getUTCFullYear(), 0)

    const dFrac = new Date('2024-02-29T12:34:56.750Z') // leap day + .75
    const genFracDer = encode(asn1GeneralizedTime(dFrac))
    assert.equal(
      new TextDecoder().decode(decode(genFracDer).value),
      '20240229123456.75Z'
    )
    assert.equal(
      decodeTime(decode(genFracDer)).toISOString(),
      dFrac.toISOString()
    )
  })

  it('canonically sorts SET and nested SET elements during encode()', () => {
    // Out-of-order SET OF INTEGER: 300, 1, 2
    const unsorted = asn1Set([asn1Integer(300), asn1Integer(2), asn1Integer(1)])
    const der = encode(unsorted)
    const decoded = decode(der, derDecodeOptions)
    assert.deepEqual(
      decoded.children?.map((c) => decodeInteger(c)),
      [1n, 2n, 300n]
    )

    // Valid SET OF CHOICE: PrintableString (0x13) before SEQUENCE (0x30) in DER
    const setOfChoice = decode(fromHex('31051301413000'), derDecodeOptions)
    assert.equal(setOfChoice.children?.length, 2)
    assert.equal(setOfChoice.children[0].tagNumber, Tag.PRINTABLE_STRING)
    assert.equal(setOfChoice.children[1].tagNumber, Tag.SEQUENCE)

    // Valid SET with distinct tags ordered by tag number: [0] constructed (0xa0) before [1] primitive (0x81)
    const setDistinct = decode(fromHex('3104a0008100'), derDecodeOptions)
    assert.equal(setDistinct.children?.length, 2)

    // Nested SET inside SET
    const nested = asn1Set([
      asn1Set([asn1Integer(5), asn1Integer(3)]),
      asn1Set([asn1Integer(4), asn1Integer(1)]),
    ])
    const nestedDer = encode(nested)
    const nestedDec = decode(nestedDer, derDecodeOptions)
    assert.deepEqual(
      nestedDec.children?.map((s) => s.children?.map((c) => decodeInteger(c))),
      [
        [1n, 4n],
        [3n, 5n],
      ]
    )
  })

  it('supports decodeFirst() on concatenated TLV streams and high-tag context nodes', () => {
    const a = encode(asn1Integer(10))
    const b = encode(asn1Context(42, [asn1Utf8String('hi')], true))
    const stream = new Uint8Array(a.length + b.length)
    stream.set(a, 0)
    stream.set(b, a.length)

    const r1 = decodeFirst(stream, 0)
    assert.equal(decodeInteger(r1.node), 10n)
    assert.equal(r1.nextOffset, a.length)

    const r2 = decodeFirst(stream, r1.nextOffset)
    assert.equal(r2.node.tagClass, TagClass.CONTEXT)
    assert.equal(r2.node.constructed, true)
    assert.equal(r2.node.tagNumber, 42)
    assert.ok(r2.node.children?.[0])
    assert.equal(decodeUtf8String(r2.node.children[0]), 'hi')
    assert.equal(r2.nextOffset, stream.length)
  })

  it('supports opt-in BER decoding (indefinite lengths, constructed strings, non-minimal lengths)', () => {
    // Indefinite-length SEQUENCE { INTEGER 1, constructed OCTET STRING { "ab", "cd" } } EOC
    const ber = fromHex('3080 02810101 2480 04026162 04026364 0000 0000')
    assert.throws(
      () => decode(ber),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INDEFINITE_LENGTH'
    )

    const node = decode(ber, berDecodeOptions)
    assert.equal(node.tagNumber, Tag.SEQUENCE)
    assert.equal(node.byteLength, ber.length)
    assert.equal(node.children?.length, 2)
    assert.equal(decodeInteger(node.children[0], { strict: false }), 1n)
    assert.equal(node.children[1].tagNumber, Tag.OCTET_STRING)
    assert.equal(node.children[1].constructed, true)
    assert.equal(node.children[1].children?.length, 2)
    assert.equal(toHex(node.children[1].children[0].value), '6162')
    assert.equal(toHex(node.children[1].children[1].value), '6364')

    // BER UTCTime with timezone offset and missing seconds
    const berTime = new TextEncoder().encode('2607201430+0200')
    assert.equal(
      decodeUtcTime(berTime, { strict: false }).toISOString(),
      '2026-07-20T12:30:00.000Z'
    )

    // BER non-canonical BOOLEAN 0x01
    assert.equal(decodeBoolean(fromHex('01'), { strict: false }), true)
  })
})
