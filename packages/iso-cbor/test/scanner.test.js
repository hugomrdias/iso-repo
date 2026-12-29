import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CborError, encode, Tag } from '../src/index.js'
import { CborScanner, peekMajorType, scanCborEnd } from '../src/scanner.js'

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

describe('iso-cbor/scanner (incremental boundary scanner)', () => {
  it('peekMajorType inspects leading major type without decoding', () => {
    assert.equal(peekMajorType(new Uint8Array(0)), undefined)
    assert.equal(peekMajorType(encode(42)), 0)
    assert.equal(peekMajorType(encode(-1)), 1)
    assert.equal(peekMajorType(encode(new Uint8Array([1]))), 2)
    assert.equal(peekMajorType(encode('hi')), 3)
    assert.equal(peekMajorType(encode([1, 2])), 4)
    assert.equal(peekMajorType(encode({ a: 1 })), 5)
    assert.equal(peekMajorType(encode(new Tag(16, [1]))), 6)
    assert.equal(peekMajorType(encode(true)), 7)
  })

  it('finds exact CBOR header end followed by arbitrary trailing ciphertext', () => {
    // COSE_Encrypt0-like Tag(16, [bstr, map, null]) || ciphertext
    const protectedBytes = encode(
      new Map(
        /** @type {[number, unknown][]} */ ([
          [1, -65793],
          [3, 'application/vnd.ipld.car'],
        ])
      )
    )
    const header = encode(new Tag(16, [protectedBytes, new Map(), null]))
    const ciphertext = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x11])
    const stream = new Uint8Array(header.length + ciphertext.length)
    stream.set(header, 0)
    stream.set(ciphertext, header.length)

    assert.equal(scanCborEnd(stream), header.length)
    assert.equal(scanCborEnd(header.subarray(0, header.length - 1)), undefined)

    // Feed 1 byte at a time across every single head / string / container boundary!
    const scanner = new CborScanner({ maxDepth: 8, maxBytes: 4096 })
    let finishedAt = -1
    for (let i = 0; i < stream.length; i++) {
      const res = scanner.update(stream.subarray(i, i + 1))
      if (res.done) {
        finishedAt = i + res.bytesConsumed
        assert.equal(res.totalBytes, header.length)
        break
      }
    }
    assert.equal(finishedAt, header.length)
    assert.deepEqual(stream.subarray(finishedAt), ciphertext)

    // Reset and reuse on another payload with 64-bit integer split mid-head
    scanner.reset()
    const bigHeader = encode({ big: 18446744073709551615n, s: 'abcdef' })
    const r1 = scanner.update(bigHeader.subarray(0, 7)) // splits inside uint64
    assert.equal(r1.done, false)
    const r2 = scanner.update(bigHeader.subarray(7))
    assert.equal(r2.done, true)
    if (r2.done) {
      assert.equal(r2.totalBytes, bigHeader.length)
    }
  })

  it('enforces maxDepth even on tail-nested single-element arrays and tags', () => {
    // [[[[0]]]] -> depth 4
    const depth4 = fromHex('8181818100')
    assert.equal(scanCborEnd(depth4, { maxDepth: 4 }), 5)
    assertCborError(
      () => scanCborEnd(depth4, { maxDepth: 3 }),
      'ERR_CBOR_MAX_DEPTH'
    )

    // 5,000 nested arrays
    const deep = new Uint8Array(5001).fill(0x81)
    deep[5000] = 0x00
    assertCborError(
      () => scanCborEnd(deep, { maxDepth: 16 }),
      'ERR_CBOR_MAX_DEPTH'
    )

    // Nested empty array [[]] -> depth 2
    assert.equal(scanCborEnd(fromHex('8180'), { maxDepth: 2 }), 2)
    assertCborError(
      () => scanCborEnd(fromHex('8180'), { maxDepth: 1 }),
      'ERR_CBOR_MAX_DEPTH'
    )
  })

  it('enforces maxBytes budget before reading length bombs', () => {
    assertCborError(
      () => scanCborEnd(fromHex('5a7fffffff'), { maxBytes: 1024 }),
      'ERR_CBOR_MAX_BYTES'
    )
    assertCborError(
      () => scanCborEnd(fromHex('9a7fffffff'), { maxBytes: 1024 }),
      'ERR_CBOR_MAX_BYTES'
    )
    assertCborError(
      () => scanCborEnd(encode('0123456789'), { maxBytes: 8 }),
      'ERR_CBOR_MAX_BYTES'
    )
  })

  it('handles indefinite-length scanning when allowIndefinite: true', () => {
    // Rejects by default
    assertCborError(
      () => scanCborEnd(fromHex('9f0102ff')),
      'ERR_CBOR_INDEFINITE_LENGTH'
    )

    // Accepts indefinite array, map, bstr, tstr + trailing bytes
    const indef = fromHex('bf61619f0102ff61625f420102ffffaabb')
    assert.equal(
      scanCborEnd(indef, { allowIndefinite: true }),
      indef.length - 2
    )

    // Rejects odd break inside indefinite map
    assertCborError(
      () => scanCborEnd(fromHex('bf6161ff'), { allowIndefinite: true }),
      'ERR_CBOR_INVALID_BREAK'
    )
    // Rejects wrong major type chunk inside indefinite bstr
    assertCborError(
      () => scanCborEnd(fromHex('5f6161ff'), { allowIndefinite: true }),
      'ERR_CBOR_INDEFINITE_LENGTH'
    )
  })

  it('optionally rejects non-minimal integers when strictIntegers: true', () => {
    assert.equal(scanCborEnd(fromHex('1805')), 2)
    assertCborError(
      () => scanCborEnd(fromHex('1805'), { strictIntegers: true }),
      'ERR_CBOR_NON_CANONICAL'
    )
  })

  it('scans tags with 64-bit tag numbers >= 2^53 without false max-bytes errors', () => {
    const tag53 = encode(new Tag(2n ** 53n, 1))
    assert.equal(scanCborEnd(tag53), tag53.length)

    const tagMax = encode(new Tag(0xffff_ffff_ffff_ffffn, 'ok'))
    assert.equal(scanCborEnd(tagMax), tagMax.length)

    // Still enforces maxBytes for the tagged item's actual byte length
    assertCborError(
      () => scanCborEnd(tag53, { maxBytes: tag53.length - 1 }),
      'ERR_CBOR_MAX_BYTES'
    )
  })
})
