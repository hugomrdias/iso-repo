import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  fieldNumber,
  ProtoReader,
  ProtoWriter,
  WireType,
  wireType,
} from '../src/index.js'

describe('ProtoReader & ProtoWriter', () => {
  it('round-trips every Protocol Buffers scalar wire type including edge values', () => {
    const rawBytes = new Uint8Array([0, 1, 2, 254, 255])
    const bomStr = '\uFEFFhello 🌍 café'
    const longAscii = 'a'.repeat(120)
    const longUtf8 = '日本語テスト🚀'.repeat(20)

    const w = new ProtoWriter()
    w.tag(1, WireType.Varint).int32(-2147483648)
    w.tag(2, WireType.Varint).int32(2147483647)
    w.tag(3, WireType.Varint).uint32(4294967295)
    w.tag(4, WireType.Varint).sint32(-123456)
    w.tag(5, WireType.Varint).int64(-0x8000_0000_0000_0000n)
    w.tag(6, WireType.Varint).uint64(0xffff_ffff_ffff_ffffn)
    w.tag(7, WireType.Varint).sint64(-0x7fff_ffff_ffff_ffffn)
    w.tag(8, WireType.Varint).bool(true)
    w.tag(9, WireType.Varint).bool(false)
    w.tag(10, WireType.Fixed32).fixed32(0xdead_beef)
    w.tag(11, WireType.Fixed32).sfixed32(-987654321)
    w.tag(12, WireType.Fixed64).fixed64(0xfedc_ba98_7654_3210n)
    w.tag(13, WireType.Fixed64).sfixed64(-0x1234_5678_9abc_def0n)
    w.tag(14, WireType.Fixed32).float(3.5)
    w.tag(15, WireType.Fixed64).double(-0)
    w.tag(16, WireType.Fixed64).double(Number.POSITIVE_INFINITY)
    w.tag(17, WireType.Fixed64).double(Number.NaN)
    w.tag(18, WireType.Bytes).string('')
    w.tag(19, WireType.Bytes).string('short-ascii')
    w.tag(20, WireType.Bytes).string(bomStr)
    w.tag(21, WireType.Bytes).string(longAscii)
    w.tag(22, WireType.Bytes).string(longUtf8)
    w.tag(23, WireType.Bytes).bytes(rawBytes)
    w.tag(24, WireType.Bytes).bytes(new Uint8Array(0))

    const encoded = w.finish()
    const r = new ProtoReader(encoded)

    assert.equal(fieldNumber(r.readTag()), 1)
    assert.equal(r.int32(), -2147483648)
    assert.equal(fieldNumber(r.readTag()), 2)
    assert.equal(r.int32(), 2147483647)
    assert.equal(fieldNumber(r.readTag()), 3)
    assert.equal(r.uint32(), 4294967295)
    assert.equal(fieldNumber(r.readTag()), 4)
    assert.equal(r.sint32(), -123456)
    assert.equal(fieldNumber(r.readTag()), 5)
    assert.equal(r.int64(), -0x8000_0000_0000_0000n)
    assert.equal(fieldNumber(r.readTag()), 6)
    assert.equal(r.uint64(), 0xffff_ffff_ffff_ffffn)
    assert.equal(fieldNumber(r.readTag()), 7)
    assert.equal(r.sint64(), -0x7fff_ffff_ffff_ffffn)
    assert.equal(fieldNumber(r.readTag()), 8)
    assert.equal(r.bool(), true)
    assert.equal(fieldNumber(r.readTag()), 9)
    assert.equal(r.bool(), false)
    assert.equal(fieldNumber(r.readTag()), 10)
    assert.equal(r.fixed32(), 0xdead_beef)
    assert.equal(fieldNumber(r.readTag()), 11)
    assert.equal(r.sfixed32(), -987654321)
    assert.equal(fieldNumber(r.readTag()), 12)
    assert.equal(r.fixed64(), 0xfedc_ba98_7654_3210n)
    assert.equal(fieldNumber(r.readTag()), 13)
    assert.equal(r.sfixed64(), -0x1234_5678_9abc_def0n)
    assert.equal(fieldNumber(r.readTag()), 14)
    assert.equal(r.float(), 3.5)
    assert.equal(fieldNumber(r.readTag()), 15)
    assert.ok(Object.is(r.double(), -0))
    assert.equal(fieldNumber(r.readTag()), 16)
    assert.equal(r.double(), Number.POSITIVE_INFINITY)
    assert.equal(fieldNumber(r.readTag()), 17)
    assert.ok(Number.isNaN(r.double()))
    assert.equal(fieldNumber(r.readTag()), 18)
    assert.equal(r.string(), '')
    assert.equal(fieldNumber(r.readTag()), 19)
    assert.equal(r.string(), 'short-ascii')
    assert.equal(fieldNumber(r.readTag()), 20)
    assert.equal(r.string(), bomStr)
    assert.equal(fieldNumber(r.readTag()), 21)
    assert.equal(r.string(), longAscii)
    assert.equal(fieldNumber(r.readTag()), 22)
    assert.equal(r.string(), longUtf8)
    assert.equal(fieldNumber(r.readTag()), 23)
    const slice = r.bytes()
    assert.deepEqual(slice, rawBytes)
    assert.equal(slice.buffer, encoded.buffer) // zero-copy view by default
    assert.equal(fieldNumber(r.readTag()), 24)
    assert.equal(r.bytes().length, 0)
    assert.equal(r.done, true)
  })

  it('decodes 64-bit non-zero bool varints whose low 32 bits are zero as true', () => {
    // 2^32 = 0x80 0x80 0x80 0x80 0x10
    const buf = new Uint8Array([0x08, 0x80, 0x80, 0x80, 0x80, 0x10])
    const r = new ProtoReader(buf)
    assert.equal(r.readTag(), 0x08)
    assert.equal(r.bool(), true)
    assert.equal(r.done, true)
  })

  it('supports copyBytes: true for detached byte slices', () => {
    const w = new ProtoWriter()
    w.tag(1, WireType.Bytes).bytes(new Uint8Array([10, 20, 30]))
    const encoded = w.finish()
    const r = new ProtoReader(encoded, { copyBytes: true })
    r.readTag()
    const copied = r.bytes()
    assert.deepEqual(copied, new Uint8Array([10, 20, 30]))
    assert.notEqual(copied.buffer, encoded.buffer)
  })

  it('round-trips all 13 packed scalar repeated field types including >128B payloads', () => {
    const manyInts = Array.from({ length: 100 }, (_, i) => i * 1000 - 50_000)
    const w = new ProtoWriter()
    w.tag(1, WireType.Bytes).packedInt32(manyInts)
    w.tag(2, WireType.Bytes).packedUint32([0, 1, 128, 0xffff_ffff])
    w.tag(3, WireType.Bytes).packedSint32([-1000, -1, 0, 1, 1000])
    w.tag(4, WireType.Bytes).packedInt64([-1n, 0n, 1n, 0x7fff_ffff_ffff_ffffn])
    w.tag(5, WireType.Bytes).packedUint64([0n, 1n, 0xffff_ffff_ffff_ffffn])
    w.tag(6, WireType.Bytes).packedSint64([
      -0x8000_0000_0000_0000n,
      -1n,
      0n,
      42n,
    ])
    w.tag(7, WireType.Bytes).packedBool([true, false, true, true])
    w.tag(8, WireType.Bytes).packedFixed32([0, 42, 0xffff_ffff])
    w.tag(9, WireType.Bytes).packedSfixed32([-1, 0, 1, -2147483648])
    w.tag(10, WireType.Bytes).packedFixed64([0n, 0xffff_ffff_ffff_ffffn])
    w.tag(11, WireType.Bytes).packedSfixed64([-0x8000_0000_0000_0000n, 99n])
    w.tag(12, WireType.Bytes).packedFloat([0, 1.5, -2.25])
    w.tag(13, WireType.Bytes).packedDouble([0, -0, Math.PI, -1e100])

    const r = new ProtoReader(w.finish())
    assert.equal(fieldNumber(r.readTag()), 1)
    assert.deepEqual(r.packedInt32(), manyInts)
    assert.equal(fieldNumber(r.readTag()), 2)
    assert.deepEqual(r.packedUint32(), [0, 1, 128, 0xffff_ffff])
    assert.equal(fieldNumber(r.readTag()), 3)
    assert.deepEqual(r.packedSint32(), [-1000, -1, 0, 1, 1000])
    assert.equal(fieldNumber(r.readTag()), 4)
    assert.deepEqual(r.packedInt64(), [-1n, 0n, 1n, 0x7fff_ffff_ffff_ffffn])
    assert.equal(fieldNumber(r.readTag()), 5)
    assert.deepEqual(r.packedUint64(), [0n, 1n, 0xffff_ffff_ffff_ffffn])
    assert.equal(fieldNumber(r.readTag()), 6)
    assert.deepEqual(r.packedSint64(), [-0x8000_0000_0000_0000n, -1n, 0n, 42n])
    assert.equal(fieldNumber(r.readTag()), 7)
    assert.deepEqual(r.packedBool(), [true, false, true, true])
    assert.equal(fieldNumber(r.readTag()), 8)
    assert.deepEqual(r.packedFixed32(), [0, 42, 0xffff_ffff])
    assert.equal(fieldNumber(r.readTag()), 9)
    assert.deepEqual(r.packedSfixed32(), [-1, 0, 1, -2147483648])
    assert.equal(fieldNumber(r.readTag()), 10)
    assert.deepEqual(r.packedFixed64(), [0n, 0xffff_ffff_ffff_ffffn])
    assert.equal(fieldNumber(r.readTag()), 11)
    assert.deepEqual(r.packedSfixed64(), [-0x8000_0000_0000_0000n, 99n])
    assert.equal(fieldNumber(r.readTag()), 12)
    assert.deepEqual(r.packedFloat(), [0, 1.5, -2.25])
    assert.equal(fieldNumber(r.readTag()), 13)
    const doubles = r.packedDouble()
    assert.equal(doubles[0], 0)
    assert.ok(Object.is(doubles[1], -0))
    assert.equal(doubles[2], Math.PI)
    assert.equal(doubles[3], -1e100)
    assert.equal(r.done, true)
  })

  it('handles nested beginBytes/endBytes across <128B, >=128B, and >=16KiB shifts', () => {
    const bigPayload = new Uint8Array(20_000).fill(0xab)
    const w = new ProtoWriter({ initialCapacity: 16 })
    w.tag(1, WireType.Bytes)
    const outer = w.beginBytes()
    w.tag(1, WireType.Bytes)
    const inner = w.beginBytes()
    w.tag(1, WireType.Bytes).bytes(bigPayload)
    w.tag(2, WireType.Varint).uint64(123456789012345n)
    w.endBytes(inner)
    w.tag(2, WireType.Bytes).string('after-big')
    w.endBytes(outer)

    const bytes = w.finish()
    const r = new ProtoReader(bytes)
    assert.equal(fieldNumber(r.readTag()), 1)
    const outerReader = r.submessage()
    assert.equal(fieldNumber(outerReader.readTag()), 1)
    const saved = outerReader.beginSubmessage()
    assert.equal(fieldNumber(outerReader.readTag()), 1)
    assert.deepEqual(outerReader.bytes(), bigPayload)
    assert.equal(fieldNumber(outerReader.readTag()), 2)
    assert.equal(outerReader.uint64(), 123456789012345n)
    outerReader.endSubmessage(saved)
    assert.equal(fieldNumber(outerReader.readTag()), 2)
    assert.equal(outerReader.string(), 'after-big')
    assert.equal(outerReader.done, true)
    assert.equal(r.done, true)
  })

  it('dogfoods hand-rolled DAG-PB (PBNode/PBLink) wire encoding and decoding', () => {
    const cid1 = new Uint8Array([
      0x01,
      0x55,
      0x12,
      0x20,
      ...new Uint8Array(32).fill(1),
    ])
    const cid2 = new Uint8Array([
      0x01,
      0x70,
      0x12,
      0x20,
      ...new Uint8Array(32).fill(2),
    ])
    const data = new Uint8Array([0x08, 0x01]) // UnixFS Directory

    // Canonical DAG-PB: Links (field 2) before Data (field 1)
    const w = new ProtoWriter()
    for (const link of [
      { hash: cid1, name: 'alpha.txt', tsize: 4096n },
      { hash: cid2, name: 'beta.txt', tsize: 9_007_199_254_740_993n },
    ]) {
      w.tag(2, WireType.Bytes)
      const tok = w.beginBytes()
      w.tag(1, WireType.Bytes).bytes(link.hash)
      w.tag(2, WireType.Bytes).string(link.name)
      w.tag(3, WireType.Varint).uint64(link.tsize)
      w.endBytes(tok)
    }
    w.tag(1, WireType.Bytes).bytes(data)

    const encoded = w.finish()
    const r = new ProtoReader(encoded)
    /** @type {{ hash: Uint8Array, name: string, tsize: bigint }[]} */
    const links = []
    /** @type {Uint8Array | undefined} */
    let outData

    while (!r.done) {
      const t = r.readTag()
      assert.equal(wireType(t), WireType.Bytes)
      if (fieldNumber(t) === 1) {
        outData = r.bytes()
      } else if (fieldNumber(t) === 2) {
        const saved = r.beginSubmessage()
        /** @type {Uint8Array} */
        let hash = new Uint8Array(0)
        let name = ''
        let tsize = 0n
        while (!r.done) {
          const lt = r.readTag()
          const fn = fieldNumber(lt)
          if (fn === 1) hash = r.bytes()
          else if (fn === 2) name = r.string()
          else if (fn === 3) tsize = r.uint64()
        }
        r.endSubmessage(saved)
        links.push({ hash, name, tsize })
      }
    }

    assert.deepEqual(outData, data)
    assert.equal(links.length, 2)
    assert.deepEqual(links[0].hash, cid1)
    assert.equal(links[0].name, 'alpha.txt')
    assert.equal(links[0].tsize, 4096n)
    assert.deepEqual(links[1].hash, cid2)
    assert.equal(links[1].name, 'beta.txt')
    assert.equal(links[1].tsize, 9_007_199_254_740_993n)
  })

  it('isolates finish() output across ProtoWriter.reset()', () => {
    const w = new ProtoWriter()
    w.tag(1, WireType.Bytes).string('first')
    const first = w.finish()
    w.reset()
    w.tag(1, WireType.Bytes).string('second')
    const secondView = w.finishView()
    assert.notDeepEqual(first, secondView)
    const r1 = new ProtoReader(first)
    r1.readTag()
    assert.equal(r1.string(), 'first')
  })

  it('allows exact-fit varint and UTF-8 writes up to maxBytes and rejects 1 byte over', () => {
    // 1-byte tag + 1-byte varint = 2 bytes exact
    const w2 = new ProtoWriter({ maxBytes: 2 })
    w2.tag(1, WireType.Varint).uint32(1)
    assert.deepEqual(w2.finish(), new Uint8Array([0x08, 0x01]))
    assert.throws(
      () => new ProtoWriter({ maxBytes: 1 }).tag(1, WireType.Varint).uint32(1),
      (err) =>
        err instanceof Error &&
        'code' in err &&
        err.code === 'ERR_PROTOBUF_MAX_BYTES'
    )

    // 1-byte tag + 5-byte uint64 (2^32) = 6 bytes exact
    const w6 = new ProtoWriter({ maxBytes: 6 })
    w6.tag(1, WireType.Varint).uint64(0x1_0000_0000n)
    assert.equal(w6.finish().length, 6)
    assert.throws(
      () =>
        new ProtoWriter({ maxBytes: 5 })
          .tag(1, WireType.Varint)
          .uint64(0x1_0000_0000n),
      (err) =>
        err instanceof Error &&
        'code' in err &&
        err.code === 'ERR_PROTOBUF_MAX_BYTES'
    )

    // Exact-fit short ASCII string: tag (1) + len (1) + "hello" (5) = 7 bytes
    const w7 = new ProtoWriter({ maxBytes: 7 })
    w7.tag(1, WireType.Bytes).string('hello')
    assert.equal(w7.finish().length, 7)
    assert.throws(
      () =>
        new ProtoWriter({ maxBytes: 6 }).tag(1, WireType.Bytes).string('hello'),
      (err) =>
        err instanceof Error &&
        'code' in err &&
        err.code === 'ERR_PROTOBUF_MAX_BYTES'
    )
  })

  it('rejects non-boolean values in bool() and packedBool()', () => {
    for (const bad of ['false', 'true', 1, 0, null, undefined]) {
      assert.throws(
        () => new ProtoWriter().bool(/** @type {any} */ (bad)),
        (err) =>
          err instanceof Error &&
          'code' in err &&
          err.code === 'ERR_PROTOBUF_INVALID_VALUE'
      )
      assert.throws(
        () => new ProtoWriter().packedBool(/** @type {any} */ ([true, bad])),
        (err) =>
          err instanceof Error &&
          'code' in err &&
          err.code === 'ERR_PROTOBUF_INVALID_VALUE'
      )
    }
  })

  it('tracks fieldCount and enforces maxFields across submessage() trees', () => {
    const w = new ProtoWriter()
    w.tag(1, WireType.Varint).uint32(10)
    w.tag(2, WireType.Bytes)
    const tok = w.beginBytes()
    w.tag(1, WireType.Varint).uint64(127n)
    w.tag(2, WireType.Varint).uint64(16_384n)
    w.tag(3, WireType.Varint).uint64(2_097_152n)
    w.tag(4, WireType.Varint).uint64(268_435_456n)
    w.endBytes(tok)
    w.tag(3, WireType.Varint).uint64(0xffff_ffff_ffff_ffffn)

    const bytes = w.finish()
    const r = new ProtoReader(bytes)
    assert.equal(r.fieldCount, 0)
    assert.equal(fieldNumber(r.readTag()), 1)
    assert.equal(r.uint32(), 10)
    assert.equal(r.fieldCount, 1)

    assert.equal(fieldNumber(r.readTag()), 2)
    assert.equal(r.fieldCount, 2)
    const child = r.submessage()
    assert.equal(child.fieldCount, 2)

    assert.equal(fieldNumber(child.readTag()), 1)
    assert.equal(child.uint64(), 127n)
    assert.equal(fieldNumber(child.readTag()), 2)
    assert.equal(child.uint64(), 16_384n)
    assert.equal(fieldNumber(child.readTag()), 3)
    assert.equal(child.uint64(), 2_097_152n)
    assert.equal(fieldNumber(child.readTag()), 4)
    assert.equal(child.uint64(), 268_435_456n)
    assert.equal(child.done, true)
    assert.equal(child.fieldCount, 6)
    assert.equal(r.fieldCount, 6)

    assert.equal(fieldNumber(r.readTag()), 3)
    assert.equal(r.uint64(), 0xffff_ffff_ffff_ffffn)
    assert.equal(r.fieldCount, 7)
    assert.equal(child.fieldCount, 7)
    assert.equal(r.done, true)

    // maxFields enforced seamlessly across parent + child
    const limited = new ProtoReader(bytes, { maxFields: 5 })
    limited.readTag()
    limited.uint32()
    limited.readTag()
    const limitedChild = limited.submessage()
    limitedChild.readTag()
    limitedChild.uint64()
    limitedChild.readTag()
    limitedChild.uint64()
    limitedChild.readTag()
    limitedChild.uint64()
    assert.throws(
      () => limitedChild.readTag(),
      (err) =>
        err instanceof Error &&
        'code' in err &&
        err.code === 'ERR_PROTOBUF_MAX_FIELDS'
    )
  })
})
