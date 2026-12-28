import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  cdeDecodeOptions,
  cdeEncodeOptions,
  decode,
  decodeFirst,
  decodeSequence,
  encode,
  permissiveDecodeOptions,
  Simple,
  Tag,
} from '../src/index.js'
import {
  decodeBigIntBytes,
  encodeBigIntBytes,
  float16ToNumber,
  headLength,
  numberToFloat16,
  readHead,
  writeHead,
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

describe('RFC 8949 Appendix A test vectors', () => {
  /** @type {[string, unknown, boolean?][]} */
  const roundtripVectors = [
    // Unsigned integers
    ['00', 0],
    ['01', 1],
    ['0a', 10],
    ['17', 23],
    ['1818', 24],
    ['1819', 25],
    ['1864', 100],
    ['1903e8', 1000],
    ['1a000f4240', 1000000],
    ['1b000000e8d4a51000', 1000000000000],
    ['1b001fffffffffffff', Number.MAX_SAFE_INTEGER],
    ['1b0020000000000000', 9007199254740992n],
    ['1bffffffffffffffff', 18446744073709551615n],
    ['c249010000000000000000', 18446744073709551616n],

    // Negative integers
    ['20', -1],
    ['29', -10],
    ['37', -24],
    ['3818', -25],
    ['3863', -100],
    ['3903e7', -1000],
    ['3b001ffffffffffffe', Number.MIN_SAFE_INTEGER],
    ['3b001fffffffffffff', -9007199254740992n],
    ['3bffffffffffffffff', -18446744073709551616n],
    ['c349010000000000000000', -18446744073709551617n],

    // Floating-point numbers (preferred serialization)
    ['f98000', -0.0],
    ['f93e00', 1.5],
    ['f97bff', 65504.0, false], // integer in JS, tested separately for decode
    ['fa47c35000', 100000.0, false],
    ['fa7f7fffff', 3.4028234663852886e38],
    ['fb7e37e43c8800759c', 1.0e300],
    ['f90001', 2 ** -24],
    ['f90400', 0.00006103515625],
    ['f9c400', -4.0, false],
    ['fbc010666666666666', -4.1],
    ['f97c00', Number.POSITIVE_INFINITY],
    ['f97e00', Number.NaN],
    ['f9fc00', Number.NEGATIVE_INFINITY],
    ['fb3ff199999999999a', 1.1],

    // Simple values
    ['f4', false],
    ['f5', true],
    ['f6', null],
    ['f0', new Simple(16)],
    ['f8ff', new Simple(255)],

    // Byte strings
    ['40', new Uint8Array([])],
    ['4401020304', new Uint8Array([1, 2, 3, 4])],

    // Text strings
    ['60', ''],
    ['6161', 'a'],
    ['6449455446', 'IETF'],
    ['62225c', '"\\'],
    ['62c3bc', '\u00fc'],
    ['63e6b0b4', '\u6c34'],
    ['64f0908591', '\ud800\udd51'],

    // Arrays
    ['80', []],
    ['83010203', [1, 2, 3]],
    ['8301820203820405', [1, [2, 3], [4, 5]]],
    [
      '98190102030405060708090a0b0c0d0e0f101112131415161718181819',
      Array.from({ length: 25 }, (_, i) => i + 1),
    ],

    // Maps (canonical order)
    ['a0', {}],
    ['a26161016162820203', { a: 1, b: [2, 3] }],
    ['826161a161626163', ['a', { b: 'c' }]],
    [
      'a56161614161626142616361436164614461656145',
      { a: 'A', b: 'B', c: 'C', d: 'D', e: 'E' },
    ],

    // Tags
    [
      'c074323031332d30332d32315432303a30343a30305a',
      new Tag(0, '2013-03-21T20:04:00Z'),
    ],
    ['c11a514b67b0', new Tag(1, 1363896240)],
    ['d74401020304', new Tag(23, new Uint8Array([1, 2, 3, 4]))],
    ['d818456449455446', new Tag(24, fromHex('6449455446'))],
    [
      'd82076687474703a2f2f7777772e6578616d706c652e636f6d',
      new Tag(32, 'http://www.example.com'),
    ],
  ]

  for (const [hex, expected, checkRoundtrip = true] of roundtripVectors) {
    it(`decodes ${hex}`, () => {
      const bytes = fromHex(hex)
      const actual = decode(bytes)
      if (typeof expected === 'number' && Number.isNaN(expected)) {
        assert.ok(Number.isNaN(actual))
      } else if (typeof expected === 'number' && Object.is(expected, -0)) {
        assert.ok(Object.is(actual, -0))
      } else {
        assert.deepEqual(actual, expected)
      }

      if (checkRoundtrip) {
        const reencoded = encode(expected, cdeEncodeOptions)
        assert.equal(toHex(reencoded), hex)
        // Must also pass strict CDE decode
        const strictDecoded = decode(reencoded, cdeDecodeOptions)
        if (typeof expected === 'number' && Number.isNaN(expected)) {
          assert.ok(Number.isNaN(strictDecoded))
        } else if (typeof expected === 'number' && Object.is(expected, -0)) {
          assert.ok(Object.is(strictDecoded, -0))
        } else {
          assert.deepEqual(strictDecoded, expected)
        }
      }
    })
  }

  it('decodes integer-keyed maps with useMaps: true', () => {
    const bytes = fromHex('a201020304')
    const decoded = decode(bytes, { useMaps: true })
    assert.deepEqual(
      decoded,
      new Map([
        [1, 2],
        [3, 4],
      ])
    )
    assert.equal(toHex(encode(decoded)), 'a201020304')
  })

  it('decodes RFC 8949 indefinite-length items in permissive mode', () => {
    // Indefinite byte string: (_ h'0102', h'030405')
    assert.deepEqual(
      decode(fromHex('5f42010243030405ff'), permissiveDecodeOptions),
      new Uint8Array([1, 2, 3, 4, 5])
    )
    // Indefinite text string: (_ "strea", "ming")
    assert.equal(
      decode(fromHex('7f657374726561646d696e67ff'), permissiveDecodeOptions),
      'streaming'
    )
    // Indefinite array: [_ ]
    assert.deepEqual(decode(fromHex('9fff'), permissiveDecodeOptions), [])
    // Nested indefinite arrays: [_ 1, [2, 3], [_ 4, 5]]
    assert.deepEqual(
      decode(fromHex('9f018202039f0405ffff'), permissiveDecodeOptions),
      [1, [2, 3], [4, 5]]
    )
    // Indefinite map: {_ "a": 1, "b": [_ 2, 3]}
    assert.deepEqual(
      decode(fromHex('bf61610161629f0203ffff'), permissiveDecodeOptions),
      { a: 1, b: [2, 3] }
    )
    // Simple 23 (undefined)
    assert.equal(decode(fromHex('f7'), permissiveDecodeOptions), undefined)
    assert.equal(toHex(encode(undefined, { allowUndefined: true })), 'f7')
  })

  it('round-trips all 65,536 IEEE 754 binary16 bit patterns exhaustively', () => {
    for (let u16 = 0; u16 <= 0xffff; u16++) {
      const num = float16ToNumber(u16)
      const back = numberToFloat16(num)
      if (Number.isNaN(num)) {
        assert.equal(back, 0x7e00, `NaN pattern 0x${u16.toString(16)}`)
      } else {
        assert.equal(
          back,
          u16,
          `float16 mismatch for 0x${u16.toString(16)} (${num})`
        )
      }
    }
  })

  it('encodes & decodes large >8KB payloads (multi-chunk buffer path)', () => {
    const items = Array.from({ length: 300 }, (_, i) => ({
      id: i,
      label: `record-${i}-émoji-🚀`,
      neg: -i * 1000,
      bytes: new Uint8Array(40).fill(i & 0xff),
    }))
    const encoded = encode({ items })
    assert.ok(encoded.length > 16384)
    assert.equal(encoded.constructor, Uint8Array)
    assert.deepEqual(decode(encoded), { items })
  })

  it('supports decodeFirst and decodeSequence (RFC 8742)', () => {
    const seq = new Uint8Array([
      ...encode(1),
      ...encode('hello'),
      ...encode({ a: [true, null] }),
    ])
    const [first, offset] = decodeFirst(seq)
    assert.equal(first, 1)
    assert.equal(offset, 1)

    const all = [...decodeSequence(seq)]
    assert.deepEqual(all, [1, 'hello', { a: [true, null] }])
  })

  it('primitives headLength/writeHead/readHead and bigint bytes round-trip', () => {
    const values = [
      0,
      23,
      24,
      255,
      256,
      65535,
      65536,
      0xffffffff,
      Number.MAX_SAFE_INTEGER,
      0xffff_ffff_ffff_ffffn,
    ]
    const buf = new Uint8Array(16)
    for (const v of values) {
      const len = headLength(v)
      const end = writeHead(buf, 0, 0, v)
      assert.equal(end, len)
      const head = readHead(buf.subarray(0, end), 0)
      assert.equal(head.major, 0)
      assert.equal(head.value, v)
      assert.equal(head.nextOffset, end)
    }

    const big = (1n << 200n) + 123456789n
    assert.equal(decodeBigIntBytes(encodeBigIntBytes(big)), big)
    assert.equal(decodeBigIntBytes(encodeBigIntBytes(0x123n)), 0x123n)
    assert.equal(decodeBigIntBytes(encodeBigIntBytes(0n)), 0n)
    assert.throws(() => encodeBigIntBytes(-1n), RangeError)
  })
})
