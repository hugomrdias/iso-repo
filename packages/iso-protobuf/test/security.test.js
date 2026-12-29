import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  f,
  message,
  ProtobufError,
  ProtoReader,
  ProtoWriter,
  WireType,
} from '../src/index.js'
import {
  DelimitedScanner,
  scanFrameBoundary,
  validateWire,
  writeDelimited,
} from '../src/scanner.js'
import { readVarint32, readVarint64, skipField } from '../src/wire.js'

describe('Security & malformed wire invariants', () => {
  it('enforces maxDepth on deeply nested messages and groups (decode and encode)', () => {
    /** @type {import('../src/types.js').MessageCodec<any, any>} */
    const Box = message({ inner: f.message(1, () => Box) })

    // Build nested protobuf bytes of depth 10 directly: 0a <len> 0a <len> ...
    let bytes = new Uint8Array(0)
    for (let i = 0; i < 10; i++) {
      const next = new Uint8Array(2 + bytes.length)
      next[0] = 0x0a
      next[1] = bytes.length
      next.set(bytes, 2)
      bytes = next
    }

    assert.ok(Box.decode(bytes, { maxDepth: 10 }))
    assert.throws(
      () => Box.decode(bytes, { maxDepth: 5 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_DEPTH'
    )

    // Cyclic JS object on encode throws max-depth instead of stack overflow
    /** @type {any} */
    const cyclic = {}
    cyclic.inner = cyclic
    assert.throws(
      () => Box.encode(cyclic, { maxDepth: 8 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_DEPTH'
    )

    // Deeply nested StartGroup / EndGroup
    const depth = 12
    const groupBuf = new Uint8Array(depth * 2)
    for (let i = 0; i < depth; i++) groupBuf[i] = 0x0b // field 1 StartGroup
    for (let i = 0; i < depth; i++) groupBuf[depth + i] = 0x0c // field 1 EndGroup

    assert.throws(
      () => validateWire(groupBuf, { maxDepth: 5 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_DEPTH'
    )
    assert.throws(
      () => {
        const r = new ProtoReader(groupBuf, { maxDepth: 5 })
        const t = r.readTag()
        r.skip(t & 7, t >>> 3)
      },
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_DEPTH'
    )
  })

  it('enforces upfront maxBytes and length-bomb checks before slicing/allocating', () => {
    // 1. Oversized input buffer rejected upfront
    assert.throws(
      () => new ProtoReader(new Uint8Array(100), { maxBytes: 50 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_BYTES'
    )

    // 2. 4 GiB length-delimited bomb in 6 bytes (tag 0x0a + length 0xffff_ffff)
    const bomb32 = new Uint8Array([0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f])
    assert.throws(
      () => {
        const r = new ProtoReader(bomb32)
        r.readTag()
        r.bytes()
      },
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_BYTES'
    )

    // 3. 2^64-1 negative length bomb in 11 bytes
    const bomb64 = new Uint8Array([
      0x0a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
    ])
    assert.throws(
      () => {
        const r = new ProtoReader(bomb64)
        r.readTag()
        r.bytes()
      },
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_BYTES'
    )

    // 4. DelimitedScanner rejects oversized frame length header upfront without allocating
    const scanner = new DelimitedScanner({ maxFrameBytes: 1024 })
    assert.throws(
      () => scanner.update(new Uint8Array([0x81, 0x08, 0x01])), // length = 1025
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_BYTES'
    )

    // 5. Spoofed 10 MiB frame length followed by 3 bytes then EOF does NOT allocate 10 MiB
    const spoofed = new DelimitedScanner({ maxFrameBytes: 16 * 1024 * 1024 })
    // 10_485_760 = 0x80 0x80 0x80 0x05
    assert.deepEqual(
      spoofed.update(new Uint8Array([0x80, 0x80, 0x80, 0x05, 1, 2, 3])),
      []
    )
    assert.throws(
      () => spoofed.finish(),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_TRUNCATED'
    )
  })

  it('enforces maxFields (including inside unknown skipped groups) and maxRepeatedLength', () => {
    const Msg = message({
      nums: f.repeated(1, 'fixed32'),
      tags: f.repeated(2, 'int32'),
      meta: f.map(3, 'string', 'string'),
    })

    // Field flood
    const manyFields = new Uint8Array(200)
    for (let i = 0; i < 100; i++) {
      manyFields[i * 2] = 0x10 // field 2 varint
      manyFields[i * 2 + 1] = 0x01
    }
    assert.throws(
      () => Msg.decode(manyFields, { maxFields: 50 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_FIELDS'
    )

    // Packed fixed32 exceeding maxRepeatedLength (5 elements = 20 bytes)
    const w = new ProtoWriter()
    w.tag(1, WireType.Bytes).packedFixed32([1, 2, 3, 4, 5])
    assert.throws(
      () => Msg.decode(w.finish(), { maxRepeatedLength: 4 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_REPEATED'
    )

    // Packed varint exceeding maxRepeatedLength
    const w2 = new ProtoWriter()
    w2.tag(2, WireType.Bytes).packedInt32([1, 2, 3, 4, 5])
    assert.throws(
      () => Msg.decode(w2.finish(), { maxRepeatedLength: 4 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_REPEATED'
    )

    // Map entries exceeding maxRepeatedLength (even with duplicate keys!)
    const w3 = new ProtoWriter()
    for (let i = 0; i < 6; i++) {
      w3.tag(3, WireType.Bytes)
      const tok = w3.beginBytes()
      w3.tag(1, WireType.Bytes).string('same-key')
      w3.tag(2, WireType.Bytes).string('val')
      w3.endBytes(tok)
    }
    assert.throws(
      () => Msg.decode(w3.finish(), { maxRepeatedLength: 5 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_REPEATED'
    )
    assert.throws(
      () => Msg.decode(w3.finish(), { maxRepeatedLength: 5, useMaps: true }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_REPEATED'
    )
  })

  it('rejects overlong (>10-byte) and bit-64-overflowing varints', () => {
    // 11-byte varint
    const eleven = new Uint8Array([
      0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00,
    ])
    // 10th byte = 0x02 (overflows uint64 bit 63)
    const tenthOverflow = new Uint8Array([
      0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02,
    ])

    for (const bad of [eleven, tenthOverflow]) {
      assert.throws(
        () => readVarint32(bad, 0),
        (err) =>
          err instanceof ProtobufError &&
          err.code === 'ERR_PROTOBUF_VARINT_OVERFLOW'
      )
      assert.throws(
        () => readVarint64(bad, 0),
        (err) =>
          err instanceof ProtobufError &&
          err.code === 'ERR_PROTOBUF_VARINT_OVERFLOW'
      )
      assert.throws(
        () => new ProtoReader(bad).uint64(),
        (err) =>
          err instanceof ProtobufError &&
          err.code === 'ERR_PROTOBUF_VARINT_OVERFLOW'
      )
      assert.throws(
        () => new ProtoReader(bad).int32(),
        (err) =>
          err instanceof ProtobufError &&
          err.code === 'ERR_PROTOBUF_VARINT_OVERFLOW'
      )
    }
  })

  it('rejects field number 0, tag uint32 overflow, and wire types 6 & 7', () => {
    const cases = [
      { bytes: new Uint8Array([0x00, 0x01]), code: 'ERR_PROTOBUF_INVALID_TAG' }, // field 0, wt 0
      {
        bytes: new Uint8Array([0x80, 0x00, 0x01]),
        code: 'ERR_PROTOBUF_INVALID_TAG',
      }, // non-minimal field 0
      {
        bytes: new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x10]),
        code: 'ERR_PROTOBUF_INVALID_TAG',
      }, // tag = 2^32 (overflows uint32)
      { bytes: new Uint8Array([0x0e]), code: 'ERR_PROTOBUF_INVALID_WIRE_TYPE' }, // field 1, wt 6
      { bytes: new Uint8Array([0x0f]), code: 'ERR_PROTOBUF_INVALID_WIRE_TYPE' }, // field 1, wt 7
    ]

    for (const c of cases) {
      assert.throws(
        () => new ProtoReader(c.bytes).readTag(),
        (err) =>
          err instanceof ProtobufError &&
          err.code === c.code &&
          err.offset === 0
      )
      assert.throws(
        () => validateWire(c.bytes),
        (err) => err instanceof ProtobufError && err.code === c.code
      )
    }

    // Disallowing groups
    assert.throws(
      () =>
        new ProtoReader(new Uint8Array([0x0b]), {
          allowGroups: false,
        }).readTag(),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_WIRE_TYPE'
    )
    assert.throws(
      () => skipField(new Uint8Array([0x00]), 0, 6),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_WIRE_TYPE'
    )
  })

  it('strictly validates UTF-8 in string fields by default', () => {
    const Msg = message({ text: f.string(1) })
    const invalidSequences = [
      new Uint8Array([0x0a, 0x02, 0xc0, 0xaf]), // overlong '/'
      new Uint8Array([0x0a, 0x03, 0xed, 0xa0, 0x80]), // UTF-16 high surrogate
      new Uint8Array([0x0a, 0x01, 0xff]), // invalid lead byte
      new Uint8Array([0x0a, 0x02, 0xe2, 0x82]), // truncated 3-byte sequence
    ]

    for (const seq of invalidSequences) {
      assert.throws(
        () => Msg.decode(seq),
        (err) =>
          err instanceof ProtobufError &&
          err.code === 'ERR_PROTOBUF_INVALID_UTF8' &&
          err.offset === 2
      )
    }

    // Opt-in lenient decoding replaces invalid bytes with U+FFFD
    const lenient = Msg.decode(invalidSequences[2], {
      rejectInvalidUtf8: false,
    })
    assert.equal(lenient.text, '\uFFFD')
  })

  it('prevents __proto__ prototype pollution in map fields', () => {
    const Msg = message({
      meta: f.map(1, 'string', 'string'),
    })

    const w = new ProtoWriter()
    for (const [k, v] of [
      ['__proto__', 'polluted'],
      ['constructor', 'ctor'],
      ['prototype', 'proto'],
      ['normal', 'ok'],
    ]) {
      w.tag(1, WireType.Bytes)
      const tok = w.beginBytes()
      w.tag(1, WireType.Bytes).string(k)
      w.tag(2, WireType.Bytes).string(v)
      w.endBytes(tok)
    }

    const decoded = Msg.decode(w.finish())
    assert.equal(Object.getPrototypeOf(decoded.meta), Object.prototype)
    assert.equal(/** @type {any} */ ({}).polluted, undefined)
    assert.equal(Object.hasOwn(decoded.meta, '__proto__'), true)
    assert.equal(
      Object.getOwnPropertyDescriptor(decoded.meta, '__proto__')?.value,
      'polluted'
    )
    assert.equal(decoded.meta.constructor, 'ctor')
    assert.equal(decoded.meta.prototype, 'proto')
    assert.equal(decoded.meta.normal, 'ok')

    // Round-trip re-encode preserves __proto__ cleanly
    const reencoded = Msg.encode(decoded)
    const decoded2 = Msg.decode(reencoded)
    assert.equal(Object.hasOwn(decoded2.meta, '__proto__'), true)
    assert.equal(
      Object.getOwnPropertyDescriptor(decoded2.meta, '__proto__')?.value,
      'polluted'
    )
  })

  it('produces privacy-safe ProtobufError messages with structured code and offset', () => {
    const secret = 'SUPER_SECRET_TOKEN_999'
    const secretBytes = new TextEncoder().encode(secret)
    // Valid ASCII secret followed by invalid UTF-8 byte 0xff
    const badStr = new Uint8Array(2 + secretBytes.length + 1)
    badStr[0] = 0x0a
    badStr[1] = secretBytes.length + 1
    badStr.set(secretBytes, 2)
    badStr[badStr.length - 1] = 0xff

    const Msg = message({ token: f.string(1) })
    try {
      Msg.decode(badStr)
      assert.fail('Expected ProtobufError')
    } catch (err) {
      assert.ok(err instanceof ProtobufError)
      assert.equal(err.code, 'ERR_PROTOBUF_INVALID_UTF8')
      assert.equal(err.offset, 2)
      assert.equal(err.message.includes(secret), false)
    }

    // Invalid 64-bit integer map key never leaks raw key via message or cause
    const Map64 = message({ m: f.map(1, 'int64', 'string') })
    try {
      Map64.encode({ m: { [secret]: 'x' } })
      assert.fail('Expected ProtobufError')
    } catch (err) {
      assert.ok(err instanceof ProtobufError)
      assert.equal(err.code, 'ERR_PROTOBUF_INVALID_VALUE')
      assert.equal(err.message.includes(secret), false)
      assert.equal(err.cause, undefined)
    }
  })

  it('prevents prototype pollution when a schema has a __proto__ nested message field', () => {
    const Child = message({
      polluted: f.string(1),
      extra: f.int32(2),
    })
    const Parent = message({
      ['__proto__']: f.message(1, Child),
    })

    // Two wire occurrences of field 1 to exercise submessage merging
    const w = new ProtoWriter()
    w.tag(1, WireType.Bytes)
    let tok = w.beginBytes()
    w.tag(1, WireType.Bytes).string('yes')
    w.endBytes(tok)
    w.tag(1, WireType.Bytes)
    tok = w.beginBytes()
    w.tag(2, WireType.Varint).int32(7)
    w.endBytes(tok)

    const decoded = Parent.decode(w.finish())
    assert.equal(Object.getPrototypeOf(decoded), Object.prototype)
    assert.equal(/** @type {any} */ ({}).polluted, undefined)
    assert.equal(Object.hasOwn(decoded, '__proto__'), true)
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(decoded, '__proto__')?.value,
      { polluted: 'yes', extra: 7 }
    )

    // Encoding empty object must NOT read inherited Object.prototype for '__proto__'
    assert.equal(Parent.encode({}).length, 0)

    // Encoding a class instance with inherited methods/getters ignores inherited props
    const Named = message({
      id: f.uint32(1),
      label: f.string(2),
      choice: f.oneof({ a: f.int32(3) }),
    })
    class Custom {
      id = 5
      label() {
        return 'inherited-method'
      }
      get choice() {
        return { case: 'a', value: 99 }
      }
    }
    assert.deepEqual(
      Named.decode(Named.encode(/** @type {any} */ (new Custom()))),
      { id: 5, label: '', choice: undefined }
    )
  })

  it('enforces maxRepeatedLength across merged map submessages', () => {
    const Child = message({ m: f.map(1, 'string', 'string') })
    const Parent = message({ child: f.message(1, Child) })

    // Split 6 map entries across two occurrences of singular `child` (3 each)
    const part1 = Parent.encode({ child: { m: { a: '1', b: '2', c: '3' } } })
    const part2 = Parent.encode({ child: { m: { d: '4', e: '5', f: '6' } } })
    const combined = new Uint8Array(part1.length + part2.length)
    combined.set(part1, 0)
    combined.set(part2, part1.length)

    assert.throws(
      () => Parent.decode(combined, { maxRepeatedLength: 5 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_REPEATED'
    )
    assert.throws(
      () => Parent.decode(combined, { maxRepeatedLength: 5, useMaps: true }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_REPEATED'
    )
  })

  it('enforces maxDepth on scalar map entries during encode', () => {
    const WithMap = message({ m: f.map(1, 'string', 'string') })
    // Empty map succeeds at maxDepth: 0
    assert.equal(WithMap.encode({ m: {} }, { maxDepth: 0 }).length, 0)
    // Non-empty map requires depth + 1 <= maxDepth
    assert.throws(
      () => WithMap.encode({ m: { a: '1' } }, { maxDepth: 0 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_DEPTH'
    )
    assert.throws(
      () => WithMap.encode({ m: new Map([['a', '1']]) }, { maxDepth: 0 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_DEPTH'
    )
    assert.ok(WithMap.encode({ m: { a: '1' } }, { maxDepth: 1 }).length > 0)
  })

  it('normalizes Uint8Array subclasses (including Node Buffer) for copyBytes and copyFrames', () => {
    class SharedSliceU8 extends Uint8Array {
      /**
       * @param {number} [start]
       * @param {number} [end]
       */
      slice(start, end) {
        return this.subarray(start, end)
      }
    }

    const w = new ProtoWriter()
    w.tag(1, WireType.Bytes).bytes(new Uint8Array([1, 2, 3, 4]))
    const raw = w.finish()
    const framed = writeDelimited(raw)

    // Test custom subclass (runs in both Node and Chromium)
    const subMsg = new SharedSliceU8(raw)
    const rSub = new ProtoReader(subMsg, { copyBytes: true })
    rSub.readTag()
    const copiedSub = rSub.bytes()
    subMsg.fill(0xff)
    assert.deepEqual(copiedSub, new Uint8Array([1, 2, 3, 4]))

    const subFramed = new SharedSliceU8(framed)
    const sSub = new DelimitedScanner({ copyFrames: true })
    const [fSub] = sSub.update(subFramed)
    subFramed.fill(0xff)
    assert.deepEqual(fSub, raw)

    // Test Node.js Buffer directly when available
    if (typeof Buffer !== 'undefined') {
      const nodeMsg = Buffer.from(raw)
      const rNode = new ProtoReader(nodeMsg, { copyBytes: true })
      rNode.readTag()
      const copiedNode = rNode.bytes()
      nodeMsg.fill(0xff)
      assert.deepEqual(copiedNode, new Uint8Array([1, 2, 3, 4]))

      const nodeFramed = Buffer.from(framed)
      const sNode = new DelimitedScanner({ copyFrames: true })
      const [fNode] = sNode.update(nodeFramed)
      nodeFramed.fill(0xff)
      assert.deepEqual(fNode, raw)
    }
  })

  it('assembles many tiny scanner chunks into a single growing buffer cleanly', () => {
    const payload = new Uint8Array(5000)
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff
    const framed = writeDelimited(payload)
    const scanner = new DelimitedScanner()
    /** @type {Uint8Array[]} */
    const out = []
    for (let i = 0; i < framed.length; i++) {
      out.push(...scanner.update(framed.subarray(i, i + 1)))
    }
    scanner.finish()
    assert.equal(out.length, 1)
    assert.deepEqual(out[0], payload)
  })

  it('validates offset and end bounds in validateWire and scanFrameBoundary', () => {
    const buf = new Uint8Array([0x08, 0x01])
    for (const opts of [
      { offset: -1 },
      { offset: 1, end: 0 },
      { offset: 0, end: 3 },
      { offset: 0.5 },
      { end: Number.NaN },
    ]) {
      assert.throws(
        () => validateWire(buf, opts),
        (err) =>
          err instanceof ProtobufError &&
          err.code === 'ERR_PROTOBUF_INVALID_VALUE'
      )
    }
    assert.throws(
      () => scanFrameBoundary(buf, -1),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_VALUE'
    )
    assert.throws(
      () => scanFrameBoundary(buf, 1.5),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_VALUE'
    )
  })

  it('supports ProtobufError.is() cross-realm checks, offset defaults, and cause forwarding', () => {
    const plain = new ProtobufError(
      'ERR_PROTOBUF_TRUNCATED',
      'Unexpected end of input'
    )
    assert.equal(plain.name, 'ProtobufError')
    assert.equal(plain.code, 'ERR_PROTOBUF_TRUNCATED')
    assert.equal(plain.message, 'Unexpected end of input')
    assert.equal(plain.offset, -1)
    assert.equal(Object.hasOwn(plain, 'cause'), false)
    assert.equal(ProtobufError.is(plain), true)

    const rootCause = new TypeError('invalid utf-8')
    const withDetails = new ProtobufError(
      'ERR_PROTOBUF_INVALID_UTF8',
      'Invalid UTF-8',
      { offset: 12, cause: rootCause }
    )
    assert.equal(withDetails.offset, 12)
    assert.equal(withDetails.cause, rootCause)
    assert.equal(ProtobufError.is(withDetails), true)

    const withUndefinedCause = new ProtobufError(
      'ERR_PROTOBUF_INVALID_TAG',
      'Bad tag',
      { offset: 4, cause: undefined }
    )
    assert.equal(withUndefinedCause.offset, 4)
    assert.equal(Object.hasOwn(withUndefinedCause, 'cause'), false)

    // Cross-realm / dual-package symbol-marked object
    const crossRealm = Object.assign(new Error('cross-realm'), {
      name: 'ProtobufError',
      code: 'ERR_PROTOBUF_MAX_BYTES',
      offset: 0,
      [Symbol.for('iso-repo/protobuf-error')]: true,
    })
    assert.equal(crossRealm instanceof ProtobufError, false)
    assert.equal(ProtobufError.is(crossRealm), true)

    // Non-errors and unrelated errors
    assert.equal(ProtobufError.is(new Error('plain')), false)
    assert.equal(ProtobufError.is(null), false)
    assert.equal(ProtobufError.is(undefined), false)
    assert.equal(ProtobufError.is('ERR_PROTOBUF_TRUNCATED'), false)
    assert.equal(ProtobufError.is({}), false)

    // Real UTF-8 decode error forwards underlying TextDecoder cause
    const Msg = message({ text: f.string(1) })
    assert.throws(
      () => Msg.decode(new Uint8Array([0x0a, 0x01, 0xff])),
      (err) =>
        ProtobufError.is(err) &&
        err.code === 'ERR_PROTOBUF_INVALID_UTF8' &&
        err.offset === 2 &&
        err.cause instanceof TypeError
    )
  })
})
