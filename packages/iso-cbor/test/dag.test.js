import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as dagCbor from '../src/dag.js'
import { CborError, encode as coreEncode, Simple, Tag } from '../src/index.js'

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

describe('iso-cbor/dag (IPLD DAG-CBOR 0x71)', () => {
  it('exposes multicodec metadata', () => {
    assert.equal(dagCbor.name, 'dag-cbor')
    assert.equal(dagCbor.code, 0x71)
  })

  it('encodes & decodes CARv1 header byte-for-byte with IPLD DAG-CBOR', () => {
    // CIDv1 raw sha2-256 sample bytes
    const rawCidBytes = new Uint8Array([
      0x01,
      0x55,
      0x12,
      0x20,
      ...new Uint8Array(32).fill(0xab),
    ])
    const link = new dagCbor.CidLink(rawCidBytes)
    const encoded = dagCbor.encode({ version: 1, roots: [link] })

    // Expected canonical DAG-CBOR:
    // a2 (map 2) | 65 "roots" | 81 (arr 1) | d8 2a (tag 42) | 58 25 (bstr 37) | 00 || cid | 67 "version" | 01
    const expectedHex =
      'a2' +
      '65726f6f7473' +
      '81' +
      'd82a' +
      '5825' +
      '00' +
      toHex(rawCidBytes) +
      '6776657273696f6e' +
      '01'
    assert.equal(toHex(encoded), expectedHex)

    const decoded =
      /** @type {{ roots: dagCbor.CidLink[], version: number }} */ (
        dagCbor.decode(encoded)
      )
    assert.equal(decoded.version, 1)
    assert.equal(decoded.roots.length, 1)
    assert.ok(dagCbor.isCidLink(decoded.roots[0]))
    assert.deepEqual(decoded.roots[0].bytes, rawCidBytes)
  })

  it('supports multiformats-shaped CID objects and custom encodeCid/decodeCid hooks', () => {
    const cidBytes = new Uint8Array([
      0x01,
      0x71,
      0x12,
      0x20,
      ...new Uint8Array(32).fill(0xcd),
    ])
    // Structural multiformats CID duck type
    const multiformatsLike = { asCID: {}, bytes: cidBytes }
    const encoded = dagCbor.encode({ link: multiformatsLike })

    const decoded = /** @type {{ link: { custom: Uint8Array } }} */ (
      dagCbor.decode(encoded, {
        decodeCid: (bytes) => ({ custom: bytes }),
      })
    )
    assert.deepEqual(decoded.link.custom, cidBytes)

    // Custom encodeCid
    const reencoded = dagCbor.encode(decoded, {
      encodeCid: (v) =>
        typeof v === 'object' && v !== null && 'custom' in v
          ? /** @type {{ custom: Uint8Array }} */ (v).custom
          : undefined,
    })
    assert.deepEqual(reencoded, encoded)
  })

  it('enforces DAG-CBOR float64, -0 -> 0, and rejects NaN / Infinity / undefined', () => {
    // 1.5 MUST encode as float64 (0xfb), NOT float16
    assert.equal(toHex(dagCbor.encode(1.5)), 'fb3ff8000000000000')
    assert.equal(dagCbor.decode(fromHex('fb3ff8000000000000')), 1.5)

    // -0 encodes as integer 0x00
    assert.equal(toHex(dagCbor.encode(-0)), '00')

    // Rejects float16 and float32 on strict decode
    assertCborError(
      () => dagCbor.decode(fromHex('f93e00')),
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => dagCbor.decode(fromHex('fa3fc00000')),
      'ERR_CBOR_NON_CANONICAL'
    )
    // Lenient mode accepts float16/float32
    assert.equal(dagCbor.decode(fromHex('f93e00'), { strict: false }), 1.5)

    // Rejects NaN, Infinity, -Infinity, undefined on both encode and decode
    assertCborError(
      () => dagCbor.encode(Number.NaN),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => dagCbor.encode(Number.POSITIVE_INFINITY),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => dagCbor.encode(Number.NEGATIVE_INFINITY),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => dagCbor.encode(undefined),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => dagCbor.encode({ a: undefined }),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => dagCbor.decode(fromHex('fb7ff8000000000000')),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => dagCbor.decode(fromHex('fb7ff0000000000000')),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => dagCbor.decode(fromHex('f7')),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
  })

  it('rejects non-canonical map key order, unknown tags, and malformed tag 42 on strict decode', () => {
    // Unsorted map: { "version": 1, "roots": [] } ("version" before "roots")
    const unsorted = coreEncode({ version: 1, roots: [] }, { sortKeys: false })
    assertCborError(() => dagCbor.decode(unsorted), 'ERR_CBOR_NON_CANONICAL')
    // Accepted with strict: false
    assert.deepEqual(dagCbor.decode(unsorted, { strict: false }), {
      version: 1,
      roots: [],
    })

    // Non-42 tag rejected
    assertCborError(
      () => dagCbor.decode(coreEncode(new Tag(1, 12345))),
      'ERR_CBOR_INVALID_TAG'
    )
    // Tag 42 missing 0x00 multibase prefix rejected
    assertCborError(
      () =>
        dagCbor.decode(
          coreEncode(new Tag(42, new Uint8Array([0x01, 0x55, 0x12])))
        ),
      'ERR_CBOR_INVALID_TAG'
    )
    // Tag 42 empty after 0x00 rejected
    assertCborError(
      () => dagCbor.decode(coreEncode(new Tag(42, new Uint8Array([0x00])))),
      'ERR_CBOR_INVALID_TAG'
    )
    // Tag 42 wrapping non-bytes rejected
    assertCborError(
      () => dagCbor.decode(coreEncode(new Tag(42, 'not-bytes'))),
      'ERR_CBOR_INVALID_TAG'
    )
    // decodeFirst supports trailing bytes
    const encoded = dagCbor.encode({ a: 1 })
    const combined = new Uint8Array([...encoded, 0xde, 0xad])
    assert.deepEqual(dagCbor.decodeFirst(combined), [{ a: 1 }, encoded.length])
  })

  it('rejects non-DAG-CBOR Tag, Simple, and Map values on encode and unassigned Simple on decode', () => {
    assertCborError(
      () => dagCbor.encode(new Tag(1, 5)),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => dagCbor.encode(new Simple(16)),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => dagCbor.encode(new Map([[1, 2]])),
      'ERR_CBOR_UNSUPPORTED_TYPE'
    )
    assertCborError(
      () => dagCbor.decode(fromHex('f0')),
      'ERR_CBOR_INVALID_SIMPLE'
    )
    assertCborError(
      () => dagCbor.decode(fromHex('f820')),
      'ERR_CBOR_INVALID_SIMPLE'
    )
  })

  it('supports rejectIntegralFloats on DAG-CBOR decode', () => {
    // float64 1.0 allowed by default, rejected when rejectIntegralFloats: true
    const f64One = fromHex('fb3ff0000000000000')
    const f64NegZero = fromHex('fb8000000000000000')
    const f64Half = fromHex('fb3ff8000000000000')
    assert.equal(dagCbor.decode(f64One), 1)
    assertCborError(
      () => dagCbor.decode(f64One, { rejectIntegralFloats: true }),
      'ERR_CBOR_NON_CANONICAL'
    )
    assertCborError(
      () => dagCbor.decode(f64NegZero, { rejectIntegralFloats: true }),
      'ERR_CBOR_NON_CANONICAL'
    )
    assert.equal(dagCbor.decode(f64Half, { rejectIntegralFloats: true }), 1.5)

    // Plain object with `{ asCID: undefined, bytes }` must not be misidentified as a CID
    const notCid = { asCID: undefined, bytes: new Uint8Array([1, 2, 3]) }
    assertCborError(() => dagCbor.encode(notCid), 'ERR_CBOR_UNSUPPORTED_TYPE')
  })

  it('handles large CIDs, detached decoded bytes, maxDepth on tag 42, and option caching safely', () => {
    // Large identity CID (>= 4096 bytes) exercises chunked zero-copy CID path
    const bigCidBytes = new Uint8Array(5000)
    for (let i = 0; i < bigCidBytes.length; i++) bigCidBytes[i] = i & 0xff
    const bigEncoded = dagCbor.encode({ cid: new dagCbor.CidLink(bigCidBytes) })
    const bigDecoded = /** @type {{ cid: dagCbor.CidLink }} */ (
      dagCbor.decode(bigEncoded)
    )
    assert.deepEqual(bigDecoded.cid.bytes, bigCidBytes)
    assert.equal(bigDecoded.cid.bytes.constructor, Uint8Array)

    // Decoded CID bytes are detached from input buffer (including Node Buffer)
    const cidBytes = new Uint8Array([0x01, 0x55, 0x12, 0x20, 1, 2, 3, 4])
    const encoded = dagCbor.encode(new dagCbor.CidLink(cidBytes))
    const mutable = encoded.slice()
    const decU8 = /** @type {dagCbor.CidLink} */ (dagCbor.decode(mutable))
    mutable.fill(0xff)
    assert.deepEqual(decU8.bytes, cidBytes)

    if (typeof Buffer !== 'undefined') {
      const mutableBuf = Buffer.from(encoded)
      const decBuf = /** @type {dagCbor.CidLink} */ (dagCbor.decode(mutableBuf))
      mutableBuf.fill(0xff)
      assert.equal(decBuf.bytes.constructor, Uint8Array)
      assert.deepEqual(decBuf.bytes, cidBytes)
    }

    // maxDepth enforced on Tag 42 both on encode and decode
    const nested = [new dagCbor.CidLink(cidBytes)]
    assertCborError(
      () => dagCbor.encode(nested, { maxDepth: 1 }),
      'ERR_CBOR_MAX_DEPTH'
    )
    const nestedBytes = dagCbor.encode(nested, { maxDepth: 2 })
    assertCborError(
      () => dagCbor.decode(nestedBytes, { maxDepth: 1 }),
      'ERR_CBOR_MAX_DEPTH'
    )
    assert.ok(dagCbor.decode(nestedBytes, { maxDepth: 2 }))

    // Empty CID bytes from custom encodeCid rejected
    assertCborError(
      () =>
        dagCbor.encode({ empty: true }, { encodeCid: () => new Uint8Array(0) }),
      'ERR_CBOR_INVALID_TAG'
    )

    // Mutating an unfrozen options object is never stale-cached
    /** @type {import('../src/types.js').DagCborDecodeOptions<unknown>} */
    const decOpts = { strict: true }
    const unsorted = coreEncode({ version: 1, roots: [] }, { sortKeys: false })
    assertCborError(
      () => dagCbor.decode(unsorted, decOpts),
      'ERR_CBOR_NON_CANONICAL'
    )
    decOpts.strict = false
    assert.deepEqual(dagCbor.decode(unsorted, decOpts), {
      version: 1,
      roots: [],
    })

    // Frozen options reuse cached config cleanly
    const frozenOpts = Object.freeze({
      decodeCid: (/** @type {Uint8Array} */ b) => ({ len: b.length }),
    })
    assert.deepEqual(dagCbor.decode(encoded, frozenOpts), { len: 8 })
    assert.deepEqual(dagCbor.decode(encoded, frozenOpts), { len: 8 })

    // Untyped null options fall back to defaults instead of throwing in WeakMap.set
    const nullEncoded = dagCbor.encode(
      new dagCbor.CidLink(cidBytes),
      /** @type {any} */ (null)
    )
    assert.deepEqual(nullEncoded, encoded)
    assert.deepEqual(
      /** @type {dagCbor.CidLink} */ (
        dagCbor.decode(encoded, /** @type {any} */ (null))
      ).bytes,
      cidBytes
    )
    assert.deepEqual(
      dagCbor.decodeFirst(encoded, /** @type {any} */ (null))[1],
      encoded.length
    )
  })
})
