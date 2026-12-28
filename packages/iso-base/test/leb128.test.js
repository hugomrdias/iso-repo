import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as leb128 from '../src/leb128.js'
import { base16 } from '../src/rfc4648.js'

/** @type {Array<[Uint8Array, number | string | bigint, number]>} */
const VECTORS = [
  [base16.decode('d901'.toUpperCase()), 217, 2],
  [base16.decode('e29a01'.toUpperCase()), 19_810, 3],
  [base16.decode('e086bd2b'.toUpperCase()), 91_177_824, 4],
  [base16.decode('e599c7ed09'.toUpperCase()), 2_645_675_237, 5],
  [
    base16.decode('d8c4ecdcd886dff9e401'.toUpperCase()),
    16_497_666_429_405_569_624n,
    10,
  ],
  [
    base16.decode('d8c4ecdcd886dff9e401'.toUpperCase()),
    '16497666429405569624',
    10,
  ],
  [
    base16.decode('c2ced1e6ecc2ebfaad01'.toUpperCase()),
    '12535116550804629314',
    10,
  ],
]

describe('lib128', () => {
  for (const [bytes, num, size] of VECTORS) {
    it(`${bytes} bytes`, () => {
      assert.deepStrictEqual(leb128.unsigned.decode(bytes)[0], BigInt(num))
    })

    it(`${bytes} size `, () => {
      assert.deepStrictEqual(leb128.unsigned.encodingLength(bytes), size)
    })

    it(`${bytes} num `, () => {
      assert.deepStrictEqual(leb128.unsigned.encode(num), bytes)
    })
  }

  it('offset 1', () => {
    const bytes = Uint8Array.from([4, 226, 154, 1])

    assert.deepStrictEqual(leb128.unsigned.decode(bytes, 1)[0], 19_810n)
    assert.deepStrictEqual(leb128.unsigned.encodingLength(bytes, 1), 3)
  })

  it('offset 0', () => {
    const bytes = Uint8Array.from([226, 154, 1])

    assert.deepStrictEqual(leb128.unsigned.decode(bytes, 0)[0], 19_810n)
    assert.deepStrictEqual(leb128.unsigned.encodingLength(bytes, 0), 3)
  })

  it('offset 2', () => {
    const bytes = Uint8Array.from([10, 4, 226, 154, 1])

    assert.deepStrictEqual(leb128.unsigned.decode(bytes, 2)[0], 19_810n)
    assert.deepStrictEqual(leb128.unsigned.encodingLength(bytes, 2), 3)

    assert.deepStrictEqual(
      leb128.unsigned.encode(19_810),
      Uint8Array.from([226, 154, 1])
    )
  })

  it('handles zero, 1-byte, multi-byte, and huge (>512-bit) values', () => {
    for (const val of [
      0n,
      1n,
      127n,
      128n,
      16383n,
      16384n,
      (1n << 49n) - 1n,
      1n << 49n,
      (1n << 600n) + 123456789n,
    ]) {
      const encoded = leb128.unsigned.encode(val)
      const [decoded, size] = leb128.unsigned.decode(encoded)
      assert.strictEqual(decoded, val)
      assert.strictEqual(size, encoded.length)
      assert.strictEqual(
        leb128.unsigned.encodingLength(encoded),
        encoded.length
      )
    }

    assert.throws(() => leb128.unsigned.encode(-1), /must NOT be negative/)
    assert.throws(
      () => leb128.unsigned.decode(new Uint8Array([0x80, 0x80])),
      RangeError
    )
    assert.throws(
      () => leb128.unsigned.encodingLength(new Uint8Array([0x80, 0x80])),
      RangeError
    )
  })

  it('supports byteLength and write into existing buffers', () => {
    const cases = [
      0,
      1,
      127,
      128,
      16_384,
      0xffff_ffff,
      Number.MAX_SAFE_INTEGER,
      0n,
      0xffff_ffff_ffff_ffffn,
      1n << 64n,
      (1n << 600n) + 99n,
      '16497666429405569624',
    ]

    for (const val of cases) {
      const encoded = leb128.unsigned.encode(val)
      assert.strictEqual(leb128.unsigned.byteLength(val), encoded.length)

      const target = new Uint8Array(encoded.length + 4)
      const next = leb128.unsigned.write(val, target, 2)
      assert.strictEqual(next, 2 + encoded.length)
      assert.deepStrictEqual(target.subarray(2, next), encoded)
    }

    assert.throws(() => leb128.unsigned.byteLength(-1), /must NOT be negative/)
    assert.throws(
      () => leb128.unsigned.write(300, new Uint8Array(1), 0),
      RangeError
    )
    assert.throws(
      () => leb128.unsigned.write(1, new Uint8Array(4), -1),
      RangeError
    )
  })

  it('supports strict minimal, maxBits (64-bit), and streaming tryDecode', () => {
    const maxU64 = 0xffff_ffff_ffff_ffffn
    const maxU64Bytes = leb128.unsigned.encode(maxU64)
    assert.strictEqual(maxU64Bytes.length, 10)

    // 64-bit max passes both minimal and maxBits: 64
    assert.deepStrictEqual(
      leb128.unsigned.decode(maxU64Bytes, 0, { minimal: true, maxBits: 64 }),
      [maxU64, 10]
    )

    // Padded 10-byte zero is allowed by protobuf (maxBits: 64) but rejected with minimal: true
    const padded10Zero = new Uint8Array([
      0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00,
    ])
    assert.deepStrictEqual(
      leb128.unsigned.decode(padded10Zero, 0, { maxBits: 64 }),
      [0n, 10]
    )
    assert.throws(
      () =>
        leb128.unsigned.decode(padded10Zero, 0, { minimal: true, maxBits: 64 }),
      RangeError
    )

    // 2^64 (10th byte = 0x02) and 11-byte varint overflow maxBits: 64
    const overflow64 = leb128.unsigned.encode(1n << 64n)
    assert.throws(
      () => leb128.unsigned.decode(overflow64, 0, { maxBits: 64 }),
      RangeError
    )
    assert.throws(
      () =>
        leb128.unsigned.tryDecode(
          new Uint8Array([
            0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80,
          ]),
          0,
          { maxBits: 64 }
        ),
      RangeError
    )

    // 9-byte / 63-bit multiformats limit
    const max63Bytes = leb128.unsigned.encode((1n << 63n) - 1n)
    assert.deepStrictEqual(
      leb128.unsigned.tryDecode(max63Bytes, 0, { minimal: true, maxBits: 63 }),
      [(1n << 63n) - 1n, 9]
    )
    assert.throws(
      () =>
        leb128.unsigned.tryDecode(leb128.unsigned.encode(1n << 63n), 0, {
          minimal: true,
          maxBits: 63,
        }),
      RangeError
    )

    // Streaming tryDecode returns undefined on truncated prefixes
    for (let len = 0; len < maxU64Bytes.length; len++) {
      assert.strictEqual(
        leb128.unsigned.tryDecode(maxU64Bytes.subarray(0, len), 0, {
          minimal: true,
          maxBits: 64,
        }),
        undefined
      )
    }
    assert.deepStrictEqual(
      leb128.unsigned.tryDecode(maxU64Bytes, 0, { minimal: true, maxBits: 64 }),
      [maxU64, 10]
    )

    // Non-minimal 2-byte zero
    assert.throws(
      () =>
        leb128.unsigned.tryDecode(new Uint8Array([0x80, 0x00]), 0, {
          minimal: true,
        }),
      RangeError
    )
  })
})
