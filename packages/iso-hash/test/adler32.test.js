import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Adler32, adler32, adler32Combine } from '../src/adler32.js'

describe('Adler-32 (RFC 1950)', () => {
  it('matches canonical RFC 1950 vectors', () => {
    assert.strictEqual(adler32(''), 0x00000001)
    assert.strictEqual(adler32(new Uint8Array(0)), 0x00000001)
    assert.strictEqual(adler32('Wikipedia'), 0x11e60398)
    assert.strictEqual(adler32('123456789'), 0x091e01de)
    assert.strictEqual(
      adler32('The quick brown fox jumps over the lazy dog'),
      0x5bdc0fda
    )
  })

  it('never overflows across NMAX deferred-modulo boundaries with all-0xff data', () => {
    /** @param {Uint8Array} b */
    const naiveAdler = (b) => {
      let s1 = 1
      let s2 = 0
      for (let i = 0; i < b.length; i++) {
        s1 = (s1 + b[i]) % 65521
        s2 = (s2 + s1) % 65521
      }
      return ((s2 << 16) | s1) >>> 0
    }

    for (const len of [3849, 3850, 3851, 5551, 5552, 5553, 11104, 20000]) {
      const buf = new Uint8Array(len).fill(0xff)
      assert.strictEqual(adler32(buf), naiveAdler(buf), `len=${len}`)
    }
  })

  it('supports init chaining, streaming, and adler32Combine (including len2 > 65521)', () => {
    const data = new Uint8Array(70000)
    for (let i = 0; i < data.length; i++) data[i] = (i * 41 + 3) & 0xff
    const full = adler32(data)

    for (const split of [0, 1, 16, 3850, 4000, 65521, 69999, 70000]) {
      const a = data.subarray(0, split)
      const b = data.subarray(split)
      assert.strictEqual(adler32(b, adler32(a)), full)
      assert.strictEqual(adler32Combine(adler32(a), adler32(b), b.length), full)
      const s = new Adler32().update(a).update(b)
      assert.strictEqual(s.digest(), full)
      assert.strictEqual(s.digestHex(), full.toString(16).padStart(8, '0'))
    }

    const h = new Adler32().update('abc')
    h.reset().update('Wikipedia')
    assert.strictEqual(h.digest(), 0x11e60398)
  })
})
