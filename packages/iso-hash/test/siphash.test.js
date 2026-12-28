import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  SipHash24,
  SipHash24128,
  siphash24,
  siphash24128,
} from '../src/siphash.js'

/**
 * Official SipHash-2-4 64-bit test vectors from Aumasson & Bernstein
 * `vectors.h` (`key = 00 01 .. 0f`, `in[i] = i`, lengths `0..63`),
 * expressed as little-endian hex strings (matching reference C output bytes).
 */
const VECTORS_64_LE = [
  '310e0edd47db6f72',
  'fd67dc93c539f874',
  '5a4fa9d909806c0d',
  '2d7efbd796666785',
  'b7877127e09427cf',
  '8da699cd64557618',
  'cee3fe586e46c9cb',
  '37d1018bf50002ab',
  '6224939a79f5f593',
  'b0e4a90bdf82009e',
  'f3b9dd94c5bb5d7a',
  'a7ad6b22462fb3f4',
  'fbefe5ec685e14e7',
  '97062f0019b77eb6',
  '532f55e310724d58',
  'e545be4961ca29a1',
  'db9bc2577fcc2a9f',
  '9447be2deb5e4ce6',
  'd0c7e5b67c59d30c',
  '47d7a2d5a06674a6',
  '6562f4b8685c4966',
  '7849c3a749b21e88',
  '7e21d95e60452383',
  '60b88f64b5b33d08',
  '6f4e4502cf42a930',
  'd374c9036b43f115',
  '1737c42423a466bc',
  '4808e3640153a46b',
  'e46f14a216fb196e',
  '80a619555f9be40e',
  'c4a2b7b1f090f20c',
  '79eb24b338c26d0b',
  '1914e3694735cc63',
  'b8a0f08b904a89d5',
  'c9d6e4a8f1f404a4',
  '7a4c6e3b9b6a59e5',
  '6c687c7f0c73cb75',
  'f1db02f52d0a3ef4',
  'e3f7cb1168d53d47',
  '41f3641a647a27ce',
  'd5b9703c0a42b47c',
  '2c0f6e61a02c504d',
  'c7c410f30e27c68b',
  '17d8a3f974c76a32',
  'e32c967a7e0c259b',
  '72b3e302c7800d62',
  '8c362e31e3963460',
  '22301fb24f50cd8b',
  '30c607b2e838c592',
  '9d42d81e11600c54',
  '5b41e748b2a5f665',
  '25e4f582909878b9',
  '2f563e70a5c0d52b',
  '25e1e6e180d3a545',
  'f736df593d816908',
  'f04f07a846642442',
  '7e423476926269a0',
  '29e20e75eb9c30a0',
  'a50c4b1ef2d50f20',
  '3c2f5b77694f3d44',
  '41684b44594a5934',
  '2c5d3a36a1a4e406',
  '42a32b2f58cf9342',
  '958a324ceb064572',
]

/**
 * Parse a 16-char little-endian hex string into an unsigned 64-bit `bigint`.
 *
 * @param {string} leHex
 * @returns {bigint}
 */
function leHexToBigInt(leHex) {
  let out = 0n
  for (let i = 7; i >= 0; i--) {
    out =
      (out << 8n) | BigInt(Number.parseInt(leHex.slice(i * 2, i * 2 + 2), 16))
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

describe('SipHash-2-4 (64-bit and 128-bit)', () => {
  const key = new Uint8Array(16)
  for (let i = 0; i < 16; i++) key[i] = i

  it('matches official Aumasson & Bernstein reference vectors (len 0, 1..15, 63)', () => {
    // Check official spec example (len 15) and exact BigInt reference across all 0..63
    const full = new Uint8Array(64)
    for (let i = 0; i < 64; i++) full[i] = i

    assert.strictEqual(
      siphash24(full.subarray(0, 0), key),
      leHexToBigInt(VECTORS_64_LE[0])
    )
    assert.strictEqual(
      siphash24(full.subarray(0, 1), key),
      leHexToBigInt(VECTORS_64_LE[1])
    )
    assert.strictEqual(
      siphash24(full.subarray(0, 15), key),
      0xa129ca6149be45e5n
    )
    assert.strictEqual(
      siphash24(full.subarray(0, 63), key),
      0x958a324ceb064572n
    )

    // Independent BigInt reference for all 0..63 bytes (64-bit and 128-bit)
    const M = 0xffff_ffff_ffff_ffffn
    /** @param {bigint} x @param {bigint} r */
    const rotl = (x, r) => ((x << r) | (x >> (64n - r))) & M
    /**
     * @param {Uint8Array} msg
     * @param {boolean} is128
     */
    const refSip = (msg, is128) => {
      let k0 = 0n
      let k1 = 0n
      for (let i = 7; i >= 0; i--) {
        k0 = (k0 << 8n) | BigInt(key[i])
        k1 = (k1 << 8n) | BigInt(key[8 + i])
      }
      let v0 = k0 ^ 0x736f6d6570736575n
      let v1 = k1 ^ 0x646f72616e646f6dn ^ (is128 ? 0xeen : 0n)
      let v2 = k0 ^ 0x6c7967656e657261n
      let v3 = k1 ^ 0x7465646279746573n
      const round = () => {
        v0 = (v0 + v1) & M
        v1 = rotl(v1, 13n) ^ v0
        v0 = rotl(v0, 32n)
        v2 = (v2 + v3) & M
        v3 = rotl(v3, 16n) ^ v2
        v0 = (v0 + v3) & M
        v3 = rotl(v3, 21n) ^ v0
        v2 = (v2 + v1) & M
        v1 = rotl(v1, 17n) ^ v2
        v2 = rotl(v2, 32n)
      }
      const tailLen = msg.length & 7
      const end = msg.length - tailLen
      for (let i = 0; i < end; i += 8) {
        let m = 0n
        for (let j = 7; j >= 0; j--) m = (m << 8n) | BigInt(msg[i + j])
        v3 ^= m
        round()
        round()
        v0 ^= m
      }
      let b = BigInt(msg.length & 0xff) << 56n
      for (let j = tailLen - 1; j >= 0; j--) {
        b |= BigInt(msg[end + j]) << BigInt(j * 8)
      }
      v3 ^= b
      round()
      round()
      v0 ^= b
      v2 ^= is128 ? 0xeen : 0xffn
      round()
      round()
      round()
      round()
      const h0 = v0 ^ v1 ^ v2 ^ v3
      if (!is128) return h0
      v1 ^= 0xddn
      round()
      round()
      round()
      round()
      const h1 = v0 ^ v1 ^ v2 ^ v3
      const out = new Uint8Array(16)
      for (let i = 0; i < 8; i++) {
        out[i] = Number((h0 >> BigInt(i * 8)) & 0xffn)
        out[8 + i] = Number((h1 >> BigInt(i * 8)) & 0xffn)
      }
      return out
    }

    for (let len = 0; len <= 63; len++) {
      const slice = full.subarray(0, len)
      assert.strictEqual(
        siphash24(slice, key),
        refSip(slice, false),
        `sip64 len=${len}`
      )
      assert.deepStrictEqual(
        siphash24128(slice, key),
        refSip(slice, true),
        `sip128 len=${len}`
      )
    }

    // Official SipHash-2-4-128 len=0 & len=15 reference vectors from vectors.h
    assert.strictEqual(
      toHex(siphash24128(full.subarray(0, 0), key)),
      'a3817f04ba25a8e66df67214c7550293'
    )
    assert.strictEqual(
      toHex(siphash24128(full.subarray(0, 15), key)),
      '5493e99933b0a8117e08ec0f97cfc3d9'
    )
  })

  it('matches streaming across arbitrary chunk splits and validates key length', () => {
    const data = new Uint8Array(73)
    for (let i = 0; i < data.length; i++) data[i] = (i * 29 + 5) & 0xff

    const exp64 = siphash24(data, key)
    const exp128 = siphash24128(data, key)

    for (const step of [1, 3, 7, 8, 9, 16, 33]) {
      const h64 = new SipHash24(key)
      const h128 = new SipHash24128(key)
      for (let i = 0; i < data.length; i += step) {
        const end = Math.min(i + step, data.length)
        const chunk = data.subarray(i, end)
        h64.update(chunk)
        h128.update(chunk)
        assert.strictEqual(h64.digest(), siphash24(data.subarray(0, end), key))
      }
      assert.strictEqual(h64.digest(), exp64)
      assert.strictEqual(h64.digestHex(), exp64.toString(16).padStart(16, '0'))
      assert.deepStrictEqual(h128.digest(), exp128)
      assert.strictEqual(h128.digestHex(), toHex(exp128))
    }

    assert.throws(() => siphash24('abc', new Uint8Array(15)), RangeError)
    assert.throws(() => siphash24('abc', new Uint8Array(17)), RangeError)
    assert.throws(() => new SipHash24(new Uint8Array(0)), RangeError)
    assert.throws(() => siphash24128('abc', new Uint8Array(8)), RangeError)
    assert.throws(
      () => siphash24128('abc', key, new Uint8Array(15)),
      RangeError
    )
  })
})
