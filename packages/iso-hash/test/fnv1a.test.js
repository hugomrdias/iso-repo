import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Fnv1a32, Fnv1a64, fnv1a32, fnv1a64 } from '../src/fnv1a.js'

describe('FNV-1a (32-bit and 64-bit)', () => {
  it('matches official IETF draft-eastlake-fnv test vectors', () => {
    /** @type {[string, number, bigint][]} */
    const vectors = [
      ['', 0x811c9dc5, 0xcbf29ce484222325n],
      ['a', 0xe40c292c, 0xaf63dc4c8601ec8cn],
      ['b', 0xe70c2de5, 0xaf63df4c8601f1a5n],
      ['c', 0xe60c2c52, 0xaf63de4c8601eff2n],
      ['d', 0xe10c2473, 0xaf63d94c8601e773n],
      ['e', 0xe00c22e0, 0xaf63d84c8601e5c0n],
      ['f', 0xe30c2799, 0xaf63db4c8601ead9n],
      ['fo', 0x6222e842, 0x08985907b541d342n],
      ['foo', 0xa9f37ed7, 0xdcb27518fed9d577n],
      ['foob', 0x3f5076ef, 0xdd120e790c2512afn],
      ['fooba', 0x39aaa18a, 0xcac165afa2fef40an],
      ['foobar', 0xbf9cf968, 0x85944171f73967e8n],
      ['a\0', 0x2b24d044, 0x089be207b544f1e4n],
      ['foobar\0', 0x0c1c9eb8, 0x34531ca7168b8f38n],
    ]

    for (const [input, exp32, exp64] of vectors) {
      assert.strictEqual(
        fnv1a32(input),
        exp32,
        `fnv1a32(${JSON.stringify(input)})`
      )
      assert.strictEqual(
        fnv1a64(input),
        exp64,
        `fnv1a64(${JSON.stringify(input)})`
      )
    }
  })

  it('matches BigInt reference across all byte values and carry patterns', () => {
    /** @param {Uint8Array} bytes */
    const ref64 = (bytes) => {
      let h = 0xcbf29ce484222325n
      for (let i = 0; i < bytes.length; i++) {
        h ^= BigInt(bytes[i])
        h = BigInt.asUintN(64, h * 0x00000100000001b3n)
      }
      return h
    }

    const allBytes = new Uint8Array(256)
    for (let i = 0; i < 256; i++) allBytes[i] = i
    assert.strictEqual(fnv1a64(allBytes), ref64(allBytes))

    const allFF = new Uint8Array(128).fill(0xff)
    assert.strictEqual(fnv1a64(allFF), ref64(allFF))
  })

  it('matches streaming, digestBytes, digestHex, and reset', () => {
    const h32 = new Fnv1a32().update('foo').update('bar')
    assert.strictEqual(h32.digest(), 0xbf9cf968)
    assert.strictEqual(h32.digestHex(), 'bf9cf968')
    h32.reset().update('a')
    assert.strictEqual(h32.digest(), 0xe40c292c)

    const h64 = new Fnv1a64().update('foo').update('bar')
    assert.strictEqual(h64.digest(), 0x85944171f73967e8n)
    assert.strictEqual(h64.digestHex(), '85944171f73967e8')
    assert.strictEqual(h64.digestHex('le'), 'e86739f771419485')

    const out = new Uint8Array(8)
    assert.strictEqual(h64.digestBytes(out), out)
    assert.deepStrictEqual(
      out,
      new Uint8Array([0x85, 0x94, 0x41, 0x71, 0xf7, 0x39, 0x67, 0xe8])
    )
    h64.reset().update('a')
    assert.strictEqual(h64.digest(), 0xaf63dc4c8601ec8cn)
  })
})
