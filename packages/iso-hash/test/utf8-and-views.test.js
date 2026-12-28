import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  Adler32,
  adler32,
  Crc32,
  Crc32c,
  crc32,
  crc32c,
  Fnv1a32,
  Fnv1a64,
  fnv1a32,
  fnv1a64,
  Murmur3X6464,
  Murmur3X8632,
  Murmur3X64128,
  Murmur3X86128,
  murmur3X6464,
  murmur3X6464Be,
  murmur3X8632,
  murmur3X64128,
  murmur3X64128Be,
  murmur3X86128,
  murmur3X86128Be,
  SipHash24,
  SipHash24128,
  siphash24,
  siphash24128,
  Xxh32,
  Xxh64,
  Xxh364,
  xxh32,
  xxh64,
  xxh364,
} from '../src/index.js'

const textEncoder = new TextEncoder()
const sipKey = new Uint8Array(16).map((_, i) => (i * 11 + 3) & 0xff)

describe('Cross-cutting UTF-8 string parity and subarray byteOffset safety', () => {
  it('matches TextEncoder.encode(str) byte-for-byte across ASCII, UTF-8, astral emoji, lone surrogates, and >2 KiB strings', () => {
    const strings = [
      '',
      'a',
      'ab',
      'abc',
      'abcd',
      'hello world',
      'a'.repeat(15),
      'a'.repeat(16),
      'a'.repeat(17),
      'a'.repeat(64),
      'a'.repeat(257),
      'a'.repeat(2048),
      'a'.repeat(4099),
      'café.md',
      '日本語/テスト',
      '🚀🎉🔥',
      'prefix-café-🚀-suffix',
      // Unpaired surrogates (must map to U+FFFD like TextEncoder)
      '\ud800',
      '\udfff',
      '\ud800a',
      'a\udc00',
      'a\ud800\ud800b',
      'a\ud800\udc00\ud800b',
      // Large UTF-8 string crossing 680-code-unit streaming chunks with surrogate pair at boundary
      `${'x'.repeat(679)}🚀${'é'.repeat(900)}日本語${'y'.repeat(1200)}`,
      `${'x'.repeat(680)}🚀${'z'.repeat(1500)}`,
    ]

    for (const str of strings) {
      const bytes = textEncoder.encode(str)

      // Murmur3
      assert.strictEqual(murmur3X8632(str), murmur3X8632(bytes))
      assert.strictEqual(
        new Murmur3X8632().update(str).digest(),
        murmur3X8632(bytes)
      )
      assert.deepStrictEqual(murmur3X86128(str), murmur3X86128(bytes))
      assert.deepStrictEqual(murmur3X86128Be(str), murmur3X86128Be(bytes))
      assert.deepStrictEqual(
        new Murmur3X86128().update(str).digest(),
        murmur3X86128(bytes)
      )
      assert.deepStrictEqual(murmur3X64128(str), murmur3X64128(bytes))
      assert.deepStrictEqual(murmur3X64128Be(str), murmur3X64128Be(bytes))
      assert.deepStrictEqual(
        new Murmur3X64128().update(str).digest(),
        murmur3X64128(bytes)
      )
      assert.deepStrictEqual(murmur3X6464(str), murmur3X6464(bytes))
      assert.deepStrictEqual(murmur3X6464Be(str), murmur3X6464Be(bytes))
      assert.deepStrictEqual(
        new Murmur3X6464().update(str).digest(),
        murmur3X6464(bytes)
      )

      // CRC32 & CRC32C
      assert.strictEqual(crc32(str), crc32(bytes))
      assert.strictEqual(new Crc32().update(str).digest(), crc32(bytes))
      assert.strictEqual(crc32c(str), crc32c(bytes))
      assert.strictEqual(new Crc32c().update(str).digest(), crc32c(bytes))

      // xxHash
      assert.strictEqual(xxh32(str), xxh32(bytes))
      assert.strictEqual(new Xxh32().update(str).digest(), xxh32(bytes))
      assert.strictEqual(xxh64(str), xxh64(bytes))
      assert.strictEqual(new Xxh64().update(str).digest(), xxh64(bytes))
      assert.strictEqual(xxh364(str), xxh364(bytes))
      assert.strictEqual(new Xxh364().update(str).digest(), xxh364(bytes))

      // Adler-32
      assert.strictEqual(adler32(str), adler32(bytes))
      assert.strictEqual(new Adler32().update(str).digest(), adler32(bytes))

      // FNV-1a
      assert.strictEqual(fnv1a32(str), fnv1a32(bytes))
      assert.strictEqual(new Fnv1a32().update(str).digest(), fnv1a32(bytes))
      assert.strictEqual(fnv1a64(str), fnv1a64(bytes))
      assert.strictEqual(new Fnv1a64().update(str).digest(), fnv1a64(bytes))

      // SipHash
      assert.strictEqual(siphash24(str, sipKey), siphash24(bytes, sipKey))
      assert.strictEqual(
        new SipHash24(sipKey).update(str).digest(),
        siphash24(bytes, sipKey)
      )
      assert.deepStrictEqual(
        siphash24128(str, sipKey),
        siphash24128(bytes, sipKey)
      )
      assert.deepStrictEqual(
        new SipHash24128(sipKey).update(str).digest(),
        siphash24128(bytes, sipKey)
      )
    }
  })

  it('respects non-zero byteOffset subarray views across all algorithms', () => {
    const backing = new Uint8Array(600)
    for (let i = 0; i < backing.length; i++) backing[i] = (i * 59 + 17) & 0xff

    const view = backing.subarray(37, 37 + 313)
    const copy = new Uint8Array(view)

    assert.strictEqual(murmur3X8632(view), murmur3X8632(copy))
    assert.deepStrictEqual(murmur3X86128(view), murmur3X86128(copy))
    assert.deepStrictEqual(murmur3X64128(view), murmur3X64128(copy))
    assert.deepStrictEqual(murmur3X6464Be(view), murmur3X6464Be(copy))
    assert.strictEqual(crc32(view), crc32(copy))
    assert.strictEqual(crc32c(view), crc32c(copy))
    assert.strictEqual(xxh32(view), xxh32(copy))
    assert.strictEqual(xxh64(view), xxh64(copy))
    assert.strictEqual(xxh364(view), xxh364(copy))
    assert.strictEqual(adler32(view), adler32(copy))
    assert.strictEqual(fnv1a32(view), fnv1a32(copy))
    assert.strictEqual(fnv1a64(view), fnv1a64(copy))
    assert.strictEqual(siphash24(view, sipKey), siphash24(copy, sipKey))
    assert.deepStrictEqual(
      siphash24128(view, sipKey),
      siphash24128(copy, sipKey)
    )
  })
})
