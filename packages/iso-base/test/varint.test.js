import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { hex } from '../src/rfc4648.js'
import {
  decode,
  encode,
  encodingLength,
  tag,
  tryDecode,
  untag,
} from '../src/varint.js'

/**
 * @param {number} range
 */
function randint(range) {
  return Math.floor(Math.random() * range)
}

describe('varint', () => {
  it('fuzz test', () => {
    for (let i = 0, len = 100; i < len; ++i) {
      const expect = randint(0x7f_ff_ff_ff)
      const [encoded, size] = encode(expect)
      const [code] = decode(encoded)
      assert.equal(expect, code, `fuzz test: ${expect.toString()}`)
      assert.equal(size, encoded.length)
    }
  })

  it('test single byte works as expected', () => {
    const buf = new Uint8Array(2)
    buf[0] = 172
    buf[1] = 2
    const [data, size] = decode(buf)
    assert.equal(data, 300, 'should equal 300')
    assert.equal(size, 2)
  })

  it('test encode works as expected', () => {
    assert.deepEqual(encode(300)[0], new Uint8Array([0xac, 0x02]))
  })

  it('test decode single bytes', () => {
    const expected = randint(0b1111111)
    const buf = new Uint8Array(1)
    buf[0] = expected
    const [data, size] = decode(buf)
    assert.equal(data, expected)
    assert.equal(size, 1)
  })

  it('test decode multiple bytes with zero', () => {
    const expected = 1 + randint(0b1111110)
    const buf = new Uint8Array(2)
    buf[0] = 128
    buf[1] = expected
    const [data, size] = decode(buf)
    assert.equal(data, expected << 7)
    assert.equal(size, 2)
  })

  it('encode single byte', () => {
    const expected = randint(0b1111111)
    const [encoded, size] = encode(expected)
    assert.deepEqual(encoded, new Uint8Array([expected]))
    assert.equal(size, 1)
  })

  it('encode multiple byte with zero first byte', () => {
    const expected = 0x0f_00
    const [encoded, size] = encode(expected)
    assert.deepEqual(encoded, new Uint8Array([0x80, 0x1e]))
    assert.equal(size, 2)
  })

  it('big integers', () => {
    const bigs = []
    for (let i = 32; i <= 53; i++)
      ((i) => {
        bigs.push(2 ** i - 1)
      })(i)

    for (const n of bigs) {
      const [data] = encode(n)
      // console.error(n, '->', data)
      assert.equal(decode(data)[0], n)
      assert.notEqual(decode(data)[0], n - 1)
    }
  })

  it('fuzz test - big', () => {
    const MAX_INTD = Number.MAX_SAFE_INTEGER
    const MAX_INT = 2 ** 31

    for (let i = 0, len = 100; i < len; ++i) {
      const expect = randint(MAX_INTD - MAX_INT) + MAX_INT
      const [encoded] = encode(expect)
      const [data, size] = decode(encoded)
      assert.equal(expect, data, `fuzz test: ${expect.toString()}`)
      assert.equal(size, encoded.length)
    }
  })

  it('encodingLength', () => {
    for (let i = 0; i <= 53; i++) {
      const n = 2 ** i - 1
      assert.equal(encode(n)[1], encodingLength(n))
    }
  })

  it('buffer too short', () => {
    const [buffer] = encode(9_812_938_912_312)

    let l = buffer.length
    while (l-- > 0) {
      const index = l
      assert.throws(
        () => {
          decode(buffer.slice(0, index))
        },
        {
          name: 'RangeError',
          message: 'Could not decode varint',
        }
      )
    }
  })

  it('buffer too long', () => {
    const buffer = Uint8Array.from([
      ...Array.from({ length: 150 }, () => 0xff),
      ...Array.from({ length: 1 }, () => 0x1),
    ])

    assert.throws(
      () => {
        const [val] = decode(buffer)
        encode(val)
      },
      {
        name: 'RangeError',
        message: 'Could not decode varint',
      }
    )
  })

  /** @type {Array<[string, number , number]>} */
  const VECTORS = [
    ['01', 1, 1],
    ['7f', 127, 1],
    ['8001', 128, 2],
    ['ff01', 255, 2],
    ['ac02', 300, 2],
    ['808001', 16384, 3],
    ['d901', 217, 2],
    ['e29a01', 19_810, 3],
    ['e086bd2b', 91_177_824, 4],
    ['e599c7ed09', 2_645_675_237, 5],
  ]
  for (const [b, num, size] of VECTORS) {
    const bytes = hex.decode(b)
    it(`${b} decode`, () => {
      assert.deepStrictEqual(decode(bytes)[0], num)
    })

    it(`${b} size`, () => {
      assert.deepStrictEqual(encodingLength(num), size)
    })

    it(`${b} encode`, () => {
      assert.deepStrictEqual(encode(num)[0], bytes)
    })
  }

  it('rejects non-minimal encodings and safe-integer overflows on decode', () => {
    assert.throws(() => decode(new Uint8Array([0x80, 0x00])), {
      name: 'RangeError',
      message: /not minimally encoded/,
    })
    assert.throws(() => decode(new Uint8Array([0x81, 0x80, 0x00])), {
      name: 'RangeError',
      message: /not minimally encoded/,
    })
    assert.throws(
      () =>
        decode(
          new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00])
        ),
      { name: 'RangeError', message: /not minimally encoded/ }
    )
    // 2^53 (exceeds Number.MAX_SAFE_INTEGER)
    assert.throws(
      () =>
        decode(
          new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10])
        ),
      RangeError
    )
    // Exact Number.MAX_SAFE_INTEGER succeeds
    assert.deepStrictEqual(
      decode(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f])),
      [Number.MAX_SAFE_INTEGER, 8]
    )
    // Negative and out-of-range inputs on encode/encodingLength
    assert.throws(() => encodingLength(-1), RangeError)
    assert.throws(() => encodingLength(Number.NaN), RangeError)
    assert.throws(() => encodingLength(Number.MAX_SAFE_INTEGER + 1), RangeError)
    // tag/untag roundtrip and non-minimal untag rejection
    const payload = new Uint8Array([1, 2, 3])
    assert.deepStrictEqual(untag(0xed, tag(0xed, payload)), payload)
    assert.deepStrictEqual(untag(0x55, tag(0x55, payload)), payload)
    assert.throws(() => untag(0, new Uint8Array([0x80, 0x00, 1])), RangeError)
  })

  it('tryDecode handles streaming truncation, valid offsets, and errors', () => {
    assert.strictEqual(tryDecode(new Uint8Array(0)), undefined)
    assert.strictEqual(tryDecode(new Uint8Array([0x01]), 1), undefined)

    // Truncated prefixes return undefined
    const [maxBytes] = encode(Number.MAX_SAFE_INTEGER)
    for (let len = 0; len < maxBytes.length; len++) {
      assert.strictEqual(tryDecode(maxBytes.subarray(0, len)), undefined)
    }
    assert.deepStrictEqual(tryDecode(maxBytes), [Number.MAX_SAFE_INTEGER, 8])

    // Valid decode at offset
    const framed = new Uint8Array([0x99, 0xac, 0x02, 0x42])
    assert.deepStrictEqual(tryDecode(framed, 1), [300, 2])
    assert.deepStrictEqual(tryDecode(new Uint8Array([0x00])), [0, 1])

    // Errors still throw RangeError
    assert.throws(() => tryDecode(new Uint8Array([0x01]), -1), RangeError)
    assert.throws(() => tryDecode(new Uint8Array([0x01]), 0.5), RangeError)
    assert.throws(() => tryDecode(new Uint8Array([0x80, 0x00])), RangeError)
    assert.throws(
      () =>
        tryDecode(
          new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10])
        ),
      RangeError
    )
    assert.throws(
      () =>
        tryDecode(
          new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80])
        ),
      RangeError
    )
  })
})
