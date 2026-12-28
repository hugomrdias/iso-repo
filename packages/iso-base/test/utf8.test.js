import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { utf8, utf8Strict } from '../src/utf8.js'

describe('utf8', () => {
  it('roundtrips empty, short ASCII, long ASCII, and Unicode strings', () => {
    const samples = [
      '',
      'hello world',
      'a'.repeat(128),
      'a'.repeat(256),
      'Hello, 世界! 🌍',
      '÷ïÿ🥰÷ïÿ😎🥶🤯',
    ]

    for (const s of samples) {
      const bytes = utf8.decode(s)
      assert.strictEqual(utf8.encode(bytes), s)
      assert.deepStrictEqual(utf8Strict.decode(s), bytes)
      assert.strictEqual(utf8Strict.encode(bytes), s)
    }
  })

  it('passes through already-decoded/encoded types', () => {
    const bytes = new Uint8Array([104, 105])
    assert.strictEqual(utf8.encode('hi'), 'hi')
    assert.strictEqual(utf8Strict.encode('hi'), 'hi')
    assert.strictEqual(utf8.decode(bytes), bytes)
    assert.strictEqual(utf8Strict.decode(bytes), bytes)
  })

  it('utf8Strict rejects invalid UTF-8 sequences while utf8 replaces them', () => {
    const invalid = new Uint8Array([0xff, 0xfe])
    assert.strictEqual(utf8.encode(invalid), '\ufffd\ufffd')
    assert.throws(() => utf8Strict.encode(invalid), TypeError)

    const truncated = new Uint8Array([0xe2, 0x82])
    assert.throws(() => utf8Strict.encode(truncated), TypeError)
  })

  it('utf8Strict preserves leading U+FEFF BOM while utf8 strips it', () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x62])
    assert.strictEqual(utf8.encode(withBom), 'ab')
    assert.strictEqual(utf8Strict.encode(withBom), '\ufeffab')
  })
})
