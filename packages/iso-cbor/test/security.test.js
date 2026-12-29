import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CborError,
  cdeDecodeOptions,
  cdeEncodeOptions,
  coseDecodeOptions,
  coseEncodeOptions,
  decode,
  decodeFirst,
  decodeSequence,
  encode,
  permissiveDecodeOptions,
  Tag,
} from '../src/index.js'
import { headLength, writeHead } from '../src/primitives.js'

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

/**
 * @param {() => unknown} fn
 * @param {string} code
 */
function assertCborError(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CborError, `Expected CborError, got ${err}`)
    assert.equal(err.code, code)
    return true
  })
}

describe('CBOR strictness, determinism, and security', () => {
  it('rejects non-minimal integer encodings by default', () => {
    assertCborError(() => decode(fromHex('1805')), 'ERR_CBOR_NON_CANONICAL')
    assertCborError(() => decode(fromHex('1900ff')), 'ERR_CBOR_NON_CANONICAL')
    assertCborError(
      () => decode(fromHex('1a0000ffff')),
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => decode(fromHex('1b00000000ffffffff')),
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(() => decode(fromHex('3800')), 'ERR_CBOR_NON_CANONICAL')
    // Non-minimal bignum tag 2/3 (leading zero or fits in uint64)
    assertCborError(() => decode(fromHex('c24100')), 'ERR_CBOR_NON_CANONICAL')
    assertCborError(
      () => decode(fromHex('c248ffffffffffffffff')),
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => decode(fromHex('c24a00010000000000000000')),
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(() => decode(fromHex('c34101')), 'ERR_CBOR_NON_CANONICAL')

    // Accepted when strictIntegers: false
    assert.equal(decode(fromHex('1805'), { strictIntegers: false }), 5)
    assert.equal(decode(fromHex('c24101'), { strictIntegers: false }), 1n)
  })

  it('rejects duplicate map keys without leaking key text in error messages', () => {
    // { "secret_key": 1, "secret_key": 2 }
    const secret = 'secret_key'
    const dupObj = fromHex('a26a7365637265745f6b6579016a7365637265745f6b657902')
    assert.throws(
      () => decode(dupObj),
      (err) => {
        assert.ok(err instanceof CborError)
        assert.equal(err.code, 'ERR_CBOR_DUPLICATE_KEY')
        assert.ok(!err.message.includes(secret), 'must not leak untrusted key')
        return true
      }
    )

    // Duplicate integer keys in Map mode
    assertCborError(
      () => decode(fromHex('a201010102'), { useMaps: true }),
      'ERR_CBOR_DUPLICATE_KEY'
    )

    // Duplicate non-primitive (byte string) keys in Map mode
    assertCborError(
      () => decode(fromHex('a24201020142010202'), { useMaps: true }),
      'ERR_CBOR_DUPLICATE_KEY'
    )
  })

  it('handles __proto__ keys safely without prototype pollution', () => {
    // { "__proto__": { "polluted": 1 } }
    const vec = fromHex('a1695f5f70726f746f5f5fa168706f6c6c7574656401')
    const decoded = /** @type {Record<string, unknown>} */ (decode(vec))
    assert.equal(/** @type {any} */ ({}).polluted, undefined)
    assert.equal(Object.getPrototypeOf(decoded), Object.prototype)
    assert.ok(Object.hasOwn(decoded, '__proto__'))
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(decoded, '__proto__')?.value,
      {
        polluted: 1,
      }
    )
  })

  it('rejects invalid UTF-8 by default', () => {
    assertCborError(() => decode(fromHex('62fffe')), 'ERR_CBOR_INVALID_UTF8')
    assertCborError(() => decode(fromHex('62c0af')), 'ERR_CBOR_INVALID_UTF8') // overlong '/'
    assertCborError(() => decode(fromHex('63eda080')), 'ERR_CBOR_INVALID_UTF8') // surrogate
    // Lenient mode allows replacement char
    assert.equal(
      decode(fromHex('62fffe'), { rejectInvalidUtf8: false }),
      '\ufffd\ufffd'
    )
  })

  it('rejects truncated inputs including float16 in decode and decodeSequence', () => {
    // Regression test for cbor2 #130/#131: truncated float16
    assertCborError(() => decode(fromHex('f900')), 'ERR_CBOR_TRUNCATED')
    assertCborError(
      () => [...decodeSequence(fromHex('f900'))],
      'ERR_CBOR_TRUNCATED'
    )
    assertCborError(
      () => [...decodeSequence(fromHex('01f900'))],
      'ERR_CBOR_TRUNCATED'
    )
    assertCborError(() => decode(fromHex('fa0000')), 'ERR_CBOR_TRUNCATED')
    assertCborError(() => decode(fromHex('fb00000000')), 'ERR_CBOR_TRUNCATED')
    assertCborError(() => decode(new Uint8Array(0)), 'ERR_CBOR_TRUNCATED')

    // Every strict prefix of a nested payload must throw truncated
    const full = encode({
      a: [1, -42, 1.5, new Uint8Array([9, 8, 7]), 'hello'],
      b: { c: true, d: null },
    })
    for (let i = 0; i < full.length; i++) {
      assertCborError(() => decode(full.subarray(0, i)), 'ERR_CBOR_TRUNCATED')
    }
  })

  it('defeats stack-overflow DoS and length-bomb OOM DoS', () => {
    // 5,000 nested arrays (causes RangeError in cbor-x, cborg, tiny-cbor)
    const deep = new Uint8Array(5001).fill(0x81)
    deep[5000] = 0x00
    assertCborError(() => decode(deep), 'ERR_CBOR_MAX_DEPTH')

    // 5,000 nested tags
    const deepTags = new Uint8Array(5001).fill(0xc0)
    deepTags[5000] = 0x00
    assertCborError(() => decode(deepTags), 'ERR_CBOR_MAX_DEPTH')

    // Length bombs (declared 2^31 - 1 elements in 5 bytes)
    assertCborError(() => decode(fromHex('9a7fffffff00')), 'ERR_CBOR_TRUNCATED')
    assertCborError(() => decode(fromHex('ba7fffffff00')), 'ERR_CBOR_TRUNCATED')
    assertCborError(() => decode(fromHex('5a7fffffff00')), 'ERR_CBOR_TRUNCATED')
    assertCborError(() => decode(fromHex('7a7fffffff00')), 'ERR_CBOR_TRUNCATED')

    // Exact maxDepth boundary
    const depth3 = fromHex('81818100') // [[[0]]] -> depth 3
    assert.deepEqual(decode(depth3, { maxDepth: 3 }), [[[0]]])
    assertCborError(() => decode(depth3, { maxDepth: 2 }), 'ERR_CBOR_MAX_DEPTH')
  })

  it('enforces RFC 8949 §4.2.1 CDE float minimality and canonical NaN', () => {
    // Non-minimal floats rejected in CDE
    assertCborError(
      () => decode(fromHex('fa3fc00000'), cdeDecodeOptions), // float32 1.5
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => decode(fromHex('fb3ff8000000000000'), cdeDecodeOptions), // float64 1.5
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => decode(fromHex('f97e01'), cdeDecodeOptions), // non-canonical NaN
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => decode(fromHex('fa7fc00000'), cdeDecodeOptions), // float32 NaN
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => decode(fromHex('fa7f800000'), cdeDecodeOptions), // float32 +Inf
      'ERR_CBOR_NON_CANONICAL'
    )

    // Canonical float16 1.5, NaN, -0.0 pass CDE
    assert.equal(decode(fromHex('f93e00'), cdeDecodeOptions), 1.5)
    assert.ok(Number.isNaN(decode(fromHex('f97e00'), cdeDecodeOptions)))
    assert.ok(Object.is(decode(fromHex('f98000'), cdeDecodeOptions), -0))
  })

  it('distinguishes RFC 8949 bytewise vs RFC 7049 length-first map key sorting', () => {
    // uint 256 (0x19 0x01 0x00, 3B) vs negint -1 (0x20, 1B) vs "a" (0x61 0x61, 2B)
    const map = new Map(
      /** @type {[string | number, number][]} */ ([
        ['a', 1],
        [-1, 2],
        [256, 3],
      ])
    )
    const bytewise = encode(map, { sortKeys: 'bytewise' })
    // Bytewise: 0x190100 < 0x20 < 0x6161
    assert.equal(toHex(bytewise), 'a3190100032002616101')
    assert.deepEqual(
      decode(bytewise, { useMaps: true, checkCanonicalOrder: 'bytewise' }),
      map
    )
    assertCborError(
      () =>
        decode(bytewise, {
          useMaps: true,
          checkCanonicalOrder: 'length-first',
        }),
      'ERR_CBOR_NON_CANONICAL'
    )

    const lenFirst = encode(map, { sortKeys: 'length-first' })
    // Length-first: 0x20 (1B) < 0x6161 (2B) < 0x190100 (3B)
    assert.equal(toHex(lenFirst), 'a3200261610119010003')
    assert.deepEqual(
      decode(lenFirst, { useMaps: true, checkCanonicalOrder: 'length-first' }),
      map
    )
    assertCborError(
      () =>
        decode(lenFirst, { useMaps: true, checkCanonicalOrder: 'bytewise' }),
      'ERR_CBOR_NON_CANONICAL'
    )
  })

  it('sorts non-ASCII & astral Unicode object keys by exact UTF-8 bytes (not UTF-16)', () => {
    // U+FF01 (3 UTF-8 bytes: EF BC 81, 1 UTF-16 unit) vs U+1F600 (4 UTF-8 bytes: F0 9F 98 80, 2 UTF-16 units)
    // And U+E000 (3 UTF-8 bytes: EE 80 80) vs U+F900 (3 UTF-8 bytes: EF A4 80)
    const obj = {
      '\u{1F600}': 1,
      '\uFF01': 2,
      '\uE000': 3,
      a: 4,
    }
    const bytes = encode(obj, cdeEncodeOptions)
    // Must pass strict canonical decode (raw UTF-8 byte verification)
    const decoded = decode(bytes, cdeDecodeOptions)
    assert.deepEqual(decoded, obj)
    assert.deepEqual(Object.keys(/** @type {object} */ (decoded)), [
      'a',
      '\uE000',
      '\uFF01',
      '\u{1F600}',
    ])
  })

  it('enforces COSE / FEE profile (negative int keys, rejectFloats, allowBigInt: false)', () => {
    const header = new Map(
      /** @type {[number, unknown][]} */ ([
        [1, -65793],
        [3, 'application/vnd.ipld.car'],
        [-1, 262144],
        [-65789, 1048576],
        [5, new Uint8Array([1, 2, 3, 4, 5, 6, 7])],
      ])
    )
    const encoded = encode(header, coseEncodeOptions)
    const decoded = decode(encoded, coseDecodeOptions)
    assert.deepEqual(decoded, header)

    // Rejects floats (including integer-valued float16 1.0 = 0xf93c00)
    assertCborError(
      () => decode(fromHex('f93c00'), coseDecodeOptions),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => encode({ x: 1.5 }, coseEncodeOptions),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )

    // Rejects uint64 outside safe int range
    assertCborError(
      () => decode(fromHex('1bffffffffffffffff'), coseDecodeOptions),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => encode(10n, coseEncodeOptions),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )

    // COSE Enc_structure byte-exact match
    const protectedBytes = encoded
    const encStruct = encode(
      ['Encrypt0', protectedBytes, new Uint8Array(0)],
      coseEncodeOptions
    )
    assert.equal(encStruct[0], 0x83)
    assert.equal(encStruct[encStruct.length - 1], 0x40)
  })

  it('always returns bare Uint8Array (never Node Buffer)', () => {
    const payload = encode({ b: new Uint8Array([1, 2, 3, 4]) })
    assert.equal(payload.constructor, Uint8Array)

    // Even when fed a Uint8Array subclass (like Buffer in Node)
    const view = typeof Buffer === 'undefined' ? payload : Buffer.from(payload)
    const decoded = /** @type {{ b: Uint8Array }} */ (decode(view))
    assert.equal(decoded.b.constructor, Uint8Array)
    assert.deepEqual(decoded.b, new Uint8Array([1, 2, 3, 4]))
  })

  it('rejects non-well-formed simple values and stray break stop codes', () => {
    // 0xf8 0x18 (simple 24 in 2-byte form is not well-formed per RFC 8949 §3.3)
    assertCborError(() => decode(fromHex('f818')), 'ERR_CBOR_INVALID_SIMPLE')
    assertCborError(() => decode(fromHex('f800')), 'ERR_CBOR_INVALID_SIMPLE')
    assertCborError(() => decode(fromHex('f81f')), 'ERR_CBOR_INVALID_SIMPLE')
    // Reserved additional info 28, 29, 30
    assertCborError(() => decode(fromHex('1c')), 'ERR_CBOR_NON_CANONICAL')
    assertCborError(() => decode(fromHex('1d')), 'ERR_CBOR_NON_CANONICAL')
    assertCborError(() => decode(fromHex('1e')), 'ERR_CBOR_NON_CANONICAL')
    // Stray break 0xff
    assertCborError(
      () => decode(fromHex('ff'), permissiveDecodeOptions),
      'ERR_CBOR_INVALID_BREAK'
    )
    // Break in odd position of indefinite map: {_ "a": <break>}
    assertCborError(
      () => decode(fromHex('bf6161ff'), permissiveDecodeOptions),
      'ERR_CBOR_INVALID_BREAK'
    )
    // Wrong chunk type inside indefinite byte string
    assertCborError(
      () => decode(fromHex('5f6161ff'), permissiveDecodeOptions),
      'ERR_CBOR_INDEFINITE_LENGTH'
    )
    // Trailing bytes in decode() vs allowed in decodeFirst()
    assertCborError(() => decode(fromHex('0102')), 'ERR_CBOR_TRAILING_BYTES')
    assert.deepEqual(decodeFirst(fromHex('0102')), [1, 1])
    // Break stop code inside definite plain-object map key position
    assertCborError(() => decode(fromHex('a1ff00')), 'ERR_CBOR_INVALID_BREAK')
  })

  it('does not cache mutated options objects and validates Tag/head bounds', () => {
    /** @type {import('../src/types.js').DecodeOptions} */
    const decOpts = { useMaps: false }
    const bytes = encode({ a: 1 })
    assert.deepEqual(decode(bytes, decOpts), { a: 1 })
    decOpts.useMaps = true
    assert.deepEqual(decode(bytes, decOpts), new Map([['a', 1]]))

    /** @type {import('../src/types.js').EncodeOptions} */
    const encOpts = { preserveNegativeZero: true }
    assert.equal(toHex(encode(-0, encOpts)), 'f98000')
    encOpts.preserveNegativeZero = false
    assert.equal(toHex(encode(-0, encOpts)), '00')

    // Validate Tag and head bounds
    assert.throws(() => new Tag(-1, 'x'), RangeError)
    assert.throws(() => new Tag(1.5, 'x'), RangeError)
    assert.throws(() => new Tag(-1n, 'x'), RangeError)
    assert.throws(() => headLength(-1), RangeError)
    assert.throws(() => writeHead(new Uint8Array(9), 0, 0, -1), RangeError)

    // Large maxDepth grows stack pool lazily (no upfront giant allocation)
    assert.equal(decode(fromHex('01'), { maxDepth: 1_000_000 }), 1)
    // Deep nesting beyond initial pool capacity (128) grows lazily
    const depth160 = new Uint8Array(161).fill(0x81)
    depth160[160] = 0x2a
    assert.ok(Array.isArray(decode(depth160, { maxDepth: 200 })))
  })

  it('supports re-entrant decode inside custom tag handlers (RFC 8949 tag 24)', () => {
    const inner = encode({ nested: 1.5, n: 42 })
    const outer = encode({
      before: 2.25,
      embedded: new Tag(24, inner),
      after: 3.75,
    })
    const decoded = decode(outer, {
      tags: {
        24: (val) => decode(/** @type {Uint8Array} */ (val)),
      },
    })
    assert.deepEqual(decoded, {
      before: 2.25,
      embedded: { nested: 1.5, n: 42 },
      after: 3.75,
    })
  })

  it('caps nested array preallocation to prevent OOM on hostile 9a heads', () => {
    // 128 nested canonical uint32 array heads each claiming 70,000 elements
    const depth = 128
    const payload = new Uint8Array(depth * 5 + 80_000)
    const view = new DataView(payload.buffer)
    for (let i = 0; i < depth; i++) {
      payload[i * 5] = 0x9a
      view.setUint32(i * 5 + 1, 70_000, false)
    }
    // Truncated before 70,000 * 128 elements; fails cleanly without multi-GB prealloc
    assertCborError(() => decode(payload), 'ERR_CBOR_TRUNCATED')

    // Legitimate array larger than the 1024 preallocation cap still decodes fully
    const largeArr = Array.from({ length: 2000 }, (_, i) => i)
    assert.deepEqual(decode(encode(largeArr)), largeArr)
  })

  it('decodes large Tag 2/3 bignums in linear time (no quadratic shift DoS)', () => {
    const bigBytes = new Uint8Array(65_536).fill(0xab)
    const encoded = new Uint8Array(1 + 5 + bigBytes.length)
    encoded[0] = 0xc2 // Tag 2
    encoded[1] = 0x5a // bstr uint32 length
    new DataView(encoded.buffer).setUint32(2, bigBytes.length, false)
    encoded.set(bigBytes, 6)

    const t0 = performance.now()
    const val = decode(encoded)
    const elapsed = performance.now() - t0
    assert.equal(typeof val, 'bigint')
    assert.ok(elapsed < 1000, `64 KB bignum took too long: ${elapsed}ms`)
  })

  it('preserves leading U+FEFF BOM in decoded text strings', () => {
    const withBom = '\ufeffabc'
    assert.equal(decode(encode(withBom)), withBom)
    const obj = { '\ufeffabc': 1, abc: 2 }
    assert.deepEqual(decode(encode(obj), cdeDecodeOptions), obj)
  })

  it('rejects lone-surrogate object keys that collapse to duplicate UTF-8 CBOR keys', () => {
    const dupSurrogates = { '\ud800': 1, '\ud801': 2 }
    assertCborError(() => encode(dupSurrogates), 'ERR_CBOR_DUPLICATE_KEY')
    assertCborError(
      () => encode(dupSurrogates, { sortKeys: false }),
      'ERR_CBOR_DUPLICATE_KEY'
    )
  })

  it('rejects colliding integer and float keys in Map even under checkCanonicalOrder', () => {
    // { 1: 10, 1.0: 11 } -> 0x01 < 0xf93c00 in CBOR bytes, but both become key `1` in JS Map
    assertCborError(
      () =>
        decode(fromHex('a2010af93c000b'), {
          ...cdeDecodeOptions,
          useMaps: true,
        }),
      'ERR_CBOR_DUPLICATE_KEY'
    )
  })

  it('rejects integral floats when rejectIntegralFloats: true while allowing fractional floats', () => {
    const opts = { rejectIntegralFloats: true }
    // float16 1.0, float16 -0.0, float32 100000.0, float64 1.0 -> rejected
    assertCborError(
      () => decode(fromHex('f93c00'), opts),
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => decode(fromHex('f98000'), opts),
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => decode(fromHex('fa47c35000'), opts),
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => decode(fromHex('fb3ff0000000000000'), opts),
      'ERR_CBOR_NON_CANONICAL'
    )
    // Fractional floats and non-safe-integer float64 (2^53) still allowed
    assert.equal(decode(fromHex('f93e00'), opts), 1.5)
    assert.equal(decode(fromHex('fb3ff199999999999a'), opts), 1.1)
    assert.equal(decode(fromHex('fb4340000000000000'), opts), 2 ** 53)
  })

  it('encodes NaN and Infinity as float64 when floatEncoding is float64', () => {
    const encOpts = { floatEncoding: /** @type {const} */ ('float64') }
    const decOpts = { requireFloat64: true }
    const nanBytes = encode(Number.NaN, encOpts)
    assert.equal(nanBytes[0], 0xfb)
    assert.equal(nanBytes.length, 9)
    assert.ok(Number.isNaN(decode(nanBytes, decOpts)))

    const posInf = encode(Number.POSITIVE_INFINITY, encOpts)
    assert.equal(posInf[0], 0xfb)
    assert.equal(decode(posInf, decOpts), Number.POSITIVE_INFINITY)

    const negInf = encode(Number.NEGATIVE_INFINITY, encOpts)
    assert.equal(negInf[0], 0xfb)
    assert.equal(decode(negInf, decOpts), Number.NEGATIVE_INFINITY)
  })

  it('rejects duplicate object keys and enforces length-first order even when strictIntegers is false', () => {
    // 6161 ("a", 2B) followed by non-minimal 780161 ("a", 3B) -> duplicate key
    assertCborError(
      () =>
        decode(fromHex('a261610178016102'), {
          strictIntegers: false,
          checkCanonicalOrder: 'bytewise',
        }),
      'ERR_CBOR_DUPLICATE_KEY'
    )
    // 6461626364 ("abcd", 5B) followed by non-minimal 780161 ("a", 3B) -> length-first out of order
    assertCborError(
      () =>
        decode(fromHex('a264616263640178016102'), {
          strictIntegers: false,
          checkCanonicalOrder: 'length-first',
        }),
      'ERR_CBOR_NON_CANONICAL'
    )
  })

  it('round-trips multiple large byte strings across non-scratch chunks without aliasing', () => {
    const a = new Uint8Array(6000).fill(0xaa)
    const b = new Uint8Array(6000).fill(0xbb)
    const c = new Uint8Array(6000).fill(0xcc)
    // Large prefix pushes writer off sharedScratch before putBytes large path
    const payload = {
      pad: 'x'.repeat(9000),
      a,
      mid: 42.5,
      b,
      tail: 'y'.repeat(100),
      c,
    }
    const bytes = encode(payload)
    const decoded = /** @type {typeof payload} */ (decode(bytes))
    assert.equal(decoded.pad, payload.pad)
    assert.deepEqual(decoded.a, a)
    assert.equal(decoded.mid, 42.5)
    assert.deepEqual(decoded.b, b)
    assert.equal(decoded.tail, payload.tail)
    assert.deepEqual(decoded.c, c)
  })
})

describe('CborError', () => {
  it('supports CborError.is() for instances, cross-realm markers, and rejects non-matching values', () => {
    const err = new CborError('ERR_CBOR_TRUNCATED', 'Unexpected end')
    assert.equal(err.name, 'CborError')
    assert.equal(err.code, 'ERR_CBOR_TRUNCATED')
    assert.equal(CborError.is(err), true)

    const marker = Symbol.for('iso-repo/cbor-error')
    assert.equal(
      Object.getOwnPropertyDescriptor(CborError.prototype, marker)?.enumerable,
      false
    )
    assert.equal(CborError.is({ [marker]: true }), true)
    assert.equal(CborError.is(Object.create({ [marker]: true })), true)

    assert.equal(CborError.is(new Error('plain')), false)
    assert.equal(CborError.is({}), false)
    assert.equal(CborError.is(null), false)
    assert.equal(CborError.is(undefined), false)
    assert.equal(CborError.is('ERR_CBOR_TRUNCATED'), false)
    assert.equal(CborError.is(42), false)
    assert.equal(CborError.is(true), false)
  })

  it('handles cause option cleanly', () => {
    const withoutCause = new CborError(
      'ERR_CBOR_NON_CANONICAL',
      'Non-canonical'
    )
    assert.equal('cause' in withoutCause, false)

    const withUndefinedCause = new CborError(
      'ERR_CBOR_NON_CANONICAL',
      'Non-canonical',
      { cause: undefined }
    )
    assert.equal('cause' in withUndefinedCause, false)

    const rootCause = new TypeError('invalid utf-8')
    const withCause = new CborError('ERR_CBOR_INVALID_UTF8', 'Invalid UTF-8', {
      cause: rootCause,
    })
    assert.equal('cause' in withCause, true)
    assert.equal(withCause.cause, rootCause)

    // Verify catch-and-rethrow forwards cause from TextDecoder
    assert.throws(
      () => decode(fromHex('62fffe')),
      (err) => {
        assert.ok(CborError.is(err))
        assert.equal(err.code, 'ERR_CBOR_INVALID_UTF8')
        assert.equal('cause' in err, true)
        assert.ok(err.cause instanceof TypeError)
        return true
      }
    )
  })
})
