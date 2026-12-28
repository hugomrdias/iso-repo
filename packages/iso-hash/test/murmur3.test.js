import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  Murmur3X6464,
  Murmur3X8632,
  Murmur3X64128,
  Murmur3X86128,
  murmur3MultiformatsOptions,
  murmur3SmhasherOptions,
  murmur3X6464,
  murmur3X6464Be,
  murmur3X8632,
  murmur3X64128,
  murmur3X64128Be,
  murmur3X86128,
  murmur3X86128Be,
} from '../src/murmur3.js'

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
 * Official SMHasher VerificationTest from Austin Appleby's `KeysetTest.cpp`.
 *
 * Hashes keys of length `0..255` with `key[i] = i` and `seed = 256 - i`,
 * collects all 256 digests into a contiguous buffer, hashes that buffer with
 * `seed = 0`, and interprets the first 4 bytes as a little-endian uint32.
 *
 * @param {(data: Uint8Array, seed: number) => Uint8Array} hashFn
 * @param {number} hashBytes
 * @returns {number}
 */
function smhasherVerify(hashFn, hashBytes) {
  const key = new Uint8Array(256)
  const hashes = new Uint8Array(hashBytes * 256)
  for (let i = 0; i < 256; i++) {
    key[i] = i
    const digest = hashFn(key.subarray(0, i), 256 - i)
    hashes.set(digest, i * hashBytes)
  }
  const final = hashFn(hashes, 0)
  return (
    (final[0] | (final[1] << 8) | (final[2] << 16) | (final[3] << 24)) >>> 0
  )
}

describe('MurmurHash3 SMHasher VerificationTest', () => {
  it('passes official SMHasher verification for x86-32 (0xb0f57ee3)', () => {
    const out = new Uint8Array(4)
    const verified = smhasherVerify((data, seed) => {
      const h = murmur3X8632(data, seed)
      out[0] = h & 0xff
      out[1] = (h >>> 8) & 0xff
      out[2] = (h >>> 16) & 0xff
      out[3] = (h >>> 24) & 0xff
      return out
    }, 4)
    assert.strictEqual(verified, 0xb0f57ee3)
  })

  it('passes official SMHasher verification for x86-128 (0xb3ece62a)', () => {
    const verified = smhasherVerify(
      (data, seed) => murmur3X86128(data, { seed, byteOrder: 'le' }),
      16
    )
    assert.strictEqual(verified, 0xb3ece62a)
  })

  it('passes official SMHasher verification for x64-128 (0x6384ba69)', () => {
    const verified = smhasherVerify(
      (data, seed) => murmur3X64128(data, { seed, byteOrder: 'le' }),
      16
    )
    assert.strictEqual(verified, 0x6384ba69)
  })
})

describe('MurmurHash3 byte order & Multiformats/UnixFS interop', () => {
  it('supports SMHasher LE default, Multiformats BE preset, and zero-option Be helpers', () => {
    const inputs = [
      '',
      'a',
      'hello',
      'index.html',
      'file-1234-xxxxxxxx.txt',
      'The quick brown fox jumps over the lazy dog',
      'café.md',
      '日本語/テスト',
      '🚀',
    ]

    for (const input of inputs) {
      const le128 = murmur3X64128(input)
      const le128Preset = murmur3X64128(input, murmur3SmhasherOptions)
      const be128Preset = murmur3X64128(input, murmur3MultiformatsOptions)
      const be128Zero = murmur3X64128Be(input)

      assert.deepStrictEqual(le128, le128Preset)
      assert.deepStrictEqual(be128Preset, be128Zero)

      // Each 64-bit half in BE must be the exact byte-reversal of the LE half
      for (let i = 0; i < 8; i++) {
        assert.strictEqual(be128Zero[i], le128[7 - i])
        assert.strictEqual(be128Zero[8 + i], le128[15 - i])
      }

      // x64-64 matches first 8 bytes of x64-128 for the same byte order
      assert.deepStrictEqual(murmur3X6464(input), le128.subarray(0, 8))
      assert.deepStrictEqual(
        murmur3X6464(input, murmur3MultiformatsOptions),
        be128Zero.subarray(0, 8)
      )
      assert.deepStrictEqual(murmur3X6464Be(input), be128Zero.subarray(0, 8))

      // x86-128 BE reverses each 32-bit word
      const x86Le = murmur3X86128(input)
      const x86Be = murmur3X86128Be(input)
      assert.deepStrictEqual(
        x86Be,
        murmur3X86128(input, murmur3MultiformatsOptions)
      )
      for (let w = 0; w < 4; w++) {
        const base = w * 4
        assert.strictEqual(x86Be[base], x86Le[base + 3])
        assert.strictEqual(x86Be[base + 1], x86Le[base + 2])
        assert.strictEqual(x86Be[base + 2], x86Le[base + 1])
        assert.strictEqual(x86Be[base + 3], x86Le[base])
      }
    }
  })

  it('matches known Go spaolacci/murmur3 / @multiformats/murmur3 / UnixFS vectors', () => {
    // Verified against @multiformats/murmur3 and BigInt reference
    assert.strictEqual(
      toHex(murmur3X64128Be('')),
      '00000000000000000000000000000000'
    )
    assert.strictEqual(toHex(murmur3X6464Be('')), '0000000000000000')
    assert.strictEqual(
      toHex(murmur3X64128('The quick brown fox jumps over the lazy dog')),
      '6c1b07bc7bbc4be347939ac4a93c437a'
    )
    assert.strictEqual(
      toHex(murmur3X64128Be('The quick brown fox jumps over the lazy dog')),
      'e34bbc7bbc071b6c7a433ca9c49a9347'
    )
    assert.strictEqual(
      toHex(murmur3X6464Be('The quick brown fox jumps over the lazy dog')),
      'e34bbc7bbc071b6c'
    )
  })

  it('matches BigInt reference across carry-stress inputs (0..96 bytes, 0xff/0x80/pattern)', () => {
    const MASK64 = 0xffff_ffff_ffff_ffffn
    const C1 = 0x87c3_7b91_1142_53d5n
    const C2 = 0x4cf5_ad43_2745_937fn
    const FM1 = 0xff51_afd7_ed55_8ccdn
    const FM2 = 0xc4ce_b9fe_1a85_ec53n
    /** @param {bigint} x @param {bigint} r */
    const rotl = (x, r) => ((x << r) | (x >> (64n - r))) & MASK64
    /** @param {bigint} k */
    const fmix = (k) => {
      k ^= k >> 33n
      k = BigInt.asUintN(64, k * FM1)
      k ^= k >> 33n
      k = BigInt.asUintN(64, k * FM2)
      k ^= k >> 33n
      return k
    }
    /** @param {Uint8Array} key @param {number} seed */
    const refX64128Be = (key, seed) => {
      let h1 = BigInt(seed >>> 0)
      let h2 = h1
      const tailLen = key.length & 15
      const end = key.length - tailLen
      for (let i = 0; i < end; i += 16) {
        let k1 = 0n
        let k2 = 0n
        for (let j = 7; j >= 0; j--) k1 = (k1 << 8n) | BigInt(key[i + j])
        for (let j = 15; j >= 8; j--) k2 = (k2 << 8n) | BigInt(key[i + j])
        k1 = BigInt.asUintN(64, rotl(BigInt.asUintN(64, k1 * C1), 31n) * C2)
        h1 ^= k1
        h1 = BigInt.asUintN(64, (rotl(h1, 27n) + h2) * 5n + 0x52dce729n)
        k2 = BigInt.asUintN(64, rotl(BigInt.asUintN(64, k2 * C2), 33n) * C1)
        h2 ^= k2
        h2 = BigInt.asUintN(64, (rotl(h2, 31n) + h1) * 5n + 0x38495ab5n)
      }
      if (tailLen > 0) {
        let k1 = 0n
        let k2 = 0n
        for (let i = tailLen - 1; i >= 8; i--)
          k2 = (k2 << 8n) | BigInt(key[end + i])
        if (tailLen > 8) {
          k2 = BigInt.asUintN(64, rotl(BigInt.asUintN(64, k2 * C2), 33n) * C1)
          h2 ^= k2
        }
        for (let i = Math.min(tailLen, 8) - 1; i >= 0; i--) {
          k1 = (k1 << 8n) | BigInt(key[end + i])
        }
        k1 = BigInt.asUintN(64, rotl(BigInt.asUintN(64, k1 * C1), 31n) * C2)
        h1 ^= k1
      }
      const lenBig = BigInt(key.length)
      h1 ^= lenBig
      h2 ^= lenBig
      h1 = BigInt.asUintN(64, h1 + h2)
      h2 = BigInt.asUintN(64, h2 + h1)
      h1 = fmix(h1)
      h2 = fmix(h2)
      h1 = BigInt.asUintN(64, h1 + h2)
      h2 = BigInt.asUintN(64, h2 + h1)
      const out = new Uint8Array(16)
      for (let i = 0; i < 8; i++) {
        out[i] = Number((h1 >> BigInt((7 - i) * 8)) & 0xffn)
        out[8 + i] = Number((h2 >> BigInt((7 - i) * 8)) & 0xffn)
      }
      return out
    }

    const seeds = [0, 1, 0x9747b28c, 0xffffffff]
    for (let len = 0; len <= 96; len++) {
      const pattern = new Uint8Array(len)
      for (let i = 0; i < len; i++) pattern[i] = (i * 37 + len) & 0xff
      const allFF = new Uint8Array(len).fill(0xff)
      const all80 = new Uint8Array(len).fill(0x80)
      for (const seed of seeds) {
        for (const buf of [pattern, allFF, all80]) {
          const expected = refX64128Be(buf, seed)
          assert.deepStrictEqual(murmur3X64128Be(buf, seed), expected)
          assert.deepStrictEqual(
            murmur3X6464Be(buf, seed),
            expected.subarray(0, 8)
          )
        }
      }
    }
  })

  it('supports zero-allocation `out` buffer reuse and validates size', () => {
    const out16 = new Uint8Array(16)
    const out8 = new Uint8Array(8)
    const ret16 = murmur3X64128Be('hello.txt', 0, out16)
    const ret8 = murmur3X6464Be('hello.txt', 0, out8)
    assert.strictEqual(ret16, out16)
    assert.strictEqual(ret8, out8)
    assert.deepStrictEqual(out8, out16.subarray(0, 8))

    assert.throws(() => murmur3X64128Be('a', 0, new Uint8Array(15)), RangeError)
    assert.throws(() => murmur3X6464Be('a', 0, new Uint8Array(7)), RangeError)
    assert.throws(() => murmur3X86128Be('a', 0, new Uint8Array(15)), RangeError)
  })
})

describe('MurmurHash3 streaming equivalence', () => {
  it('matches one-shot across arbitrary chunk splits, non-destructive digest, and reset', () => {
    const data = new Uint8Array(137)
    for (let i = 0; i < data.length; i++) data[i] = (i * 73 + 19) & 0xff

    const seed = 0x12345678
    const expected32 = murmur3X8632(data, seed)
    const expectedX86128 = murmur3X86128(data, { seed })
    const expectedX64128Le = murmur3X64128(data, { seed, byteOrder: 'le' })
    const expectedX64128Be = murmur3X64128Be(data, seed)
    const expectedX6464Be = murmur3X6464Be(data, seed)

    for (const step of [1, 2, 3, 4, 7, 15, 16, 17, 33, 64]) {
      const h32 = new Murmur3X8632(seed)
      const h86 = new Murmur3X86128({ seed })
      const h64Le = new Murmur3X64128({ seed, byteOrder: 'le' })
      const h64Be = new Murmur3X64128({ seed, byteOrder: 'be' })
      const h6464Be = new Murmur3X6464({ seed, byteOrder: 'be' })

      for (let i = 0; i < data.length; i += step) {
        const chunk = data.subarray(i, Math.min(i + step, data.length))
        h32.update(chunk)
        h86.update(chunk)
        h64Le.update(chunk)
        h64Be.update(chunk)
        h6464Be.update(chunk)
        // Non-destructive mid-stream digest call
        assert.strictEqual(
          h32.digest(),
          murmur3X8632(data.subarray(0, Math.min(i + step, data.length)), seed)
        )
      }

      assert.strictEqual(h32.digest(), expected32)
      assert.strictEqual(
        h32.digestHex(),
        expected32.toString(16).padStart(8, '0')
      )
      assert.deepStrictEqual(h86.digest(), expectedX86128)
      assert.strictEqual(h86.digestHex(), toHex(expectedX86128))
      assert.deepStrictEqual(h64Le.digest(), expectedX64128Le)
      assert.deepStrictEqual(h64Be.digest(), expectedX64128Be)
      assert.strictEqual(h64Be.digestHex(), toHex(expectedX64128Be))
      assert.deepStrictEqual(h6464Be.digest(), expectedX6464Be)

      // Reset and reuse
      h32.reset(0).update('abc')
      assert.strictEqual(h32.digest(), murmur3X8632('abc', 0))
      h64Be.reset({ seed: 0, byteOrder: 'be' }).update('abc')
      assert.deepStrictEqual(h64Be.digest(), murmur3X64128Be('abc', 0))
    }
  })
})
