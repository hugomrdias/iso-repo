import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Xxh32, Xxh64, Xxh364, xxh32, xxh64, xxh364 } from '../src/xxhash.js'

const PRIME32 = 2654435761
const PRIME64 = 0x9e3779b185ebca87n

/**
 * Official Cyan4973 xxHash `XSUM_fillTestBuffer` generator from
 * `cli/xsum_sanity_check.c`.
 *
 * @param {number} len
 * @returns {Uint8Array}
 */
function xxhSanityBuffer(len) {
  const buf = new Uint8Array(len)
  let byteGen = BigInt(PRIME32)
  for (let i = 0; i < len; i++) {
    buf[i] = Number((byteGen >> 56n) & 0xffn)
    byteGen = BigInt.asUintN(64, byteGen * PRIME64)
  }
  return buf
}

describe('xxHash32 official Cyan4973 sanity vectors', () => {
  it('matches official xsum_sanity_check vectors', () => {
    const buf = xxhSanityBuffer(2048)

    /** @type {[number, number, number][]} */
    const vectors = [
      [0, 0, 0x02cc5d05],
      [0, PRIME32, 0x36b78ae7],
      [1, 0, 0xcf65b03e],
      [1, PRIME32, 0xb4545aa4],
      [4, 0, 0xa4957822],
      [4, PRIME32, 0xa4453cba],
      [14, 0, 0xb4edf2ac],
      [14, PRIME32, 0x411b08e6],
      [222, 0, 0xf5bdb5be],
      [222, PRIME32, 0xe95e0a6b],
    ]

    for (const [len, seed, expected] of vectors) {
      assert.strictEqual(
        xxh32(buf.subarray(0, len), seed),
        expected,
        `xxh32 len=${len} seed=${seed}`
      )
    }

    assert.strictEqual(xxh32(''), 0x02cc5d05)
    assert.strictEqual(xxh32('a'), 0x550d7456)
    assert.strictEqual(xxh32('abc'), 0x32d153ff)
    assert.strictEqual(xxh32('123456789'), 0x937bad67)
    assert.strictEqual(
      xxh32('The quick brown fox jumps over the lazy dog'),
      0xe85ea4de
    )
  })

  it('matches streaming across arbitrary chunk splits', () => {
    const buf = xxhSanityBuffer(517)
    for (const seed of [0, PRIME32, 0xffffffff]) {
      const expected = xxh32(buf, seed)
      for (const step of [1, 3, 15, 16, 17, 63, 128]) {
        const h = new Xxh32(seed)
        for (let i = 0; i < buf.length; i += step) {
          const end = Math.min(i + step, buf.length)
          h.update(buf.subarray(i, end))
          assert.strictEqual(h.digest(), xxh32(buf.subarray(0, end), seed))
        }
        assert.strictEqual(h.digest(), expected)
        assert.strictEqual(
          h.digestHex(),
          expected.toString(16).padStart(8, '0')
        )
      }
    }
  })
})

describe('xxHash64 official Cyan4973 sanity vectors', () => {
  it('matches official xsum_sanity_check vectors', () => {
    const buf = xxhSanityBuffer(2048)

    /** @type {[number, number | bigint, bigint][]} */
    const vectors = [
      [0, 0, 0xef46db3751d8e999n],
      [0, PRIME32, 0xac75fda2929b17efn],
      [1, 0, 0xe934a84adb052768n],
      [1, PRIME32, 0x5014607643a9b4c3n],
      [4, 0, 0xe244ddbcf81e29e4n],
      [4, PRIME32, 0x9c2a66164d52ebc2n],
      [14, 0, 0xb89b3598e0bd0a0an],
      [14, PRIME32, 0x9bb5720d90b3d7f1n],
      [222, 0, 0x06cc5bd930bcec3an],
      [222, PRIME32, 0x0b105469df89af66n],
    ]

    for (const [len, seed, expected] of vectors) {
      assert.strictEqual(
        xxh64(buf.subarray(0, len), seed),
        expected,
        `xxh64 len=${len} seed=${seed}`
      )
    }

    assert.strictEqual(xxh64(''), 0xef46db3751d8e999n)
    assert.strictEqual(
      xxh64('The quick brown fox jumps over the lazy dog'),
      0x0b242d361fda71bcn
    )
  })

  it('matches streaming and digestBytes/digestHex across chunk splits', () => {
    const buf = xxhSanityBuffer(517)
    for (const seed of [0, PRIME32, PRIME64]) {
      const expected = xxh64(buf, seed)
      for (const step of [1, 7, 31, 32, 33, 128]) {
        const h = new Xxh64(seed)
        for (let i = 0; i < buf.length; i += step) {
          const end = Math.min(i + step, buf.length)
          h.update(buf.subarray(i, end))
          assert.strictEqual(h.digest(), xxh64(buf.subarray(0, end), seed))
        }
        assert.strictEqual(h.digest(), expected)
        assert.strictEqual(
          h.digestHex(),
          expected.toString(16).padStart(16, '0')
        )
        const bytesBe = h.digestBytes()
        const bytesLe = h.digestBytes(undefined, 'le')
        for (let i = 0; i < 8; i++) {
          assert.strictEqual(bytesLe[i], bytesBe[7 - i])
        }
      }
    }
  })
})

describe('XXH3-64 official Cyan4973 sanity vectors', () => {
  it('matches official xsum_sanity_check vectors across all length tiers', () => {
    const buf = xxhSanityBuffer(2243)

    /** @type {[number, number | bigint, bigint][]} */
    const vectors = [
      // 0 bytes
      [0, 0, 0x2d06800538d394c2n],
      [0, PRIME64, 0x07f70f819703314dn],
      // 1..3 bytes
      [1, 0, 0xc44bdff4074eecdbn],
      [1, PRIME64, 0x719ae0fc4eb5db08n],
      // 4..8 bytes
      [6, 0, 0x3cc50d1b34772c2cn],
      [6, PRIME64, 0x9d7c15833137d5dcn],
      // 9..16 bytes
      [12, 0, 0x08662add2c628c21n],
      [12, PRIME64, 0x39c3c5cba7756bd8n],
      // 17..128 bytes
      [24, 0, 0x6cbf7a5dc0f3b4abn],
      [24, PRIME64, 0x143113bcc0ea101bn],
      [48, 0, 0x7dec70f0c65e9e15n],
      [48, PRIME64, 0x7fad27e669631d49n],
      [80, 0, 0x343ea68f9abb0da5n],
      [80, PRIME64, 0x00deea347af34150n],
      // 129..240 bytes
      [195, 0, 0x64586f630891d72fn],
      [195, PRIME64, 0xfe594a6df6645fcbn],
      // > 240 bytes (1 block, 2 blocks)
      [403, 0, 0x8f23b428730c6887n],
      [403, PRIME64, 0xa9c80181a1fe2bd1n],
      [512, 0, 0x2670a49459b231dan],
      [512, PRIME64, 0x35725961beb9603bn],
      [2048, 0, 0x8c9a8e3f25d392d6n],
      [2048, PRIME64, 0x2f465fa3e879a56bn],
      [2243, 0, 0x01d4c244cbe2b06an],
      [2243, PRIME64, 0x5a5d1d6a6b3ee67fn],
    ]

    for (const [len, seed, expected] of vectors) {
      assert.strictEqual(
        xxh364(buf.subarray(0, len), seed),
        expected,
        `xxh364 len=${len} seed=${seed}`
      )
    }
  })

  it('matches streaming across every length tier boundary (240, 241, 256, 257, 1024, 1025, 2243)', () => {
    const buf = xxhSanityBuffer(2243)

    for (const len of [
      0, 1, 3, 4, 8, 9, 16, 17, 128, 129, 240, 241, 256, 257, 1024, 1025, 2243,
    ]) {
      const slice = buf.subarray(0, len)
      for (const seed of [0, PRIME64]) {
        const expected = xxh364(slice, seed)
        for (const step of [1, 13, 64, 100, 241, 512]) {
          const h = new Xxh364(seed)
          for (let i = 0; i < slice.length; i += step) {
            const end = Math.min(i + step, slice.length)
            h.update(slice.subarray(i, end))
            // Mid-stream non-destructive digest check on boundary points
            if (
              end === 240 ||
              end === 256 ||
              end === 1024 ||
              end === slice.length
            ) {
              assert.strictEqual(
                h.digest(),
                xxh364(slice.subarray(0, end), seed),
                `stream mid-check len=${len} end=${end} step=${step}`
              )
            }
          }
          assert.strictEqual(h.digest(), expected)
          assert.strictEqual(
            h.digestHex(),
            expected.toString(16).padStart(16, '0')
          )
        }
      }
    }

    // Verify reset() preserves or updates custom secret across seed transitions
    const reseed = new Xxh364(PRIME64)
    assert.strictEqual(reseed.update(buf).digest(), xxh364(buf, PRIME64))
    assert.strictEqual(
      reseed.reset().update(buf).digest(),
      xxh364(buf, PRIME64)
    )
    assert.strictEqual(reseed.reset(42n).update(buf).digest(), xxh364(buf, 42n))
    assert.strictEqual(reseed.reset(0n).update(buf).digest(), xxh364(buf, 0n))
    assert.strictEqual(reseed.reset(99n).update(buf).digest(), xxh364(buf, 99n))
  })
})
