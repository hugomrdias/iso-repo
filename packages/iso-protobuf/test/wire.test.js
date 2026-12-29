import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ProtobufError } from '../src/errors.js'
import {
  fieldNumber,
  MAX_FIELD_NUMBER,
  readVarint32,
  readVarint64,
  skipField,
  tag,
  varintLength,
  WireType,
  wireType,
  writeVarint32,
  writeVarint64,
  zigzagDecode32,
  zigzagDecode64,
  zigzagEncode32,
  zigzagEncode64,
} from '../src/wire.js'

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

describe('iso-protobuf/wire', () => {
  it('encodes and decodes tags, field numbers, and wire types', () => {
    assert.equal(tag(1, WireType.Varint), 0x08)
    assert.equal(tag(2, WireType.Bytes), 0x12)
    assert.equal(tag(15, WireType.Fixed32), (15 << 3) | 5)
    assert.equal(tag(16, WireType.Fixed64), (16 << 3) | 1)
    assert.equal(tag(MAX_FIELD_NUMBER, WireType.Fixed32), 0xffff_fffd)

    const t = tag(MAX_FIELD_NUMBER, WireType.Fixed32)
    assert.equal(fieldNumber(t), MAX_FIELD_NUMBER)
    assert.equal(wireType(t), WireType.Fixed32)

    assert.throws(
      () => tag(0, WireType.Varint),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_INVALID_TAG'
    )
    assert.throws(
      () => tag(MAX_FIELD_NUMBER + 1, WireType.Varint),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_INVALID_TAG'
    )
    assert.throws(
      () => tag(1, /** @type {any} */ (6)),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_WIRE_TYPE'
    )
    assert.throws(
      () => tag(1, /** @type {any} */ (7)),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_WIRE_TYPE'
    )
  })

  it('computes exact varintLength across 32-bit, 64-bit, and negative boundaries', () => {
    assert.equal(varintLength(0), 1)
    assert.equal(varintLength(127), 1)
    assert.equal(varintLength(128), 2)
    assert.equal(varintLength(16383), 2)
    assert.equal(varintLength(16384), 3)
    assert.equal(varintLength(0x1f_ffff), 3)
    assert.equal(varintLength(0x20_0000), 4)
    assert.equal(varintLength(0x0fff_ffff), 4)
    assert.equal(varintLength(0x1000_0000), 5)
    assert.equal(varintLength(0xffff_ffff), 5)
    assert.equal(varintLength(-1), 10)
    assert.equal(varintLength(-2147483648), 10)

    assert.equal(varintLength(0n), 1)
    assert.equal(varintLength(127n), 1)
    assert.equal(varintLength(128n), 2)
    assert.equal(varintLength(0xffff_ffffn), 5)
    assert.equal(varintLength(0x1_0000_0000n), 5)
    assert.equal(varintLength(0x7_ffff_ffffn), 5)
    assert.equal(varintLength(0x8_0000_0000n), 6)
    assert.equal(varintLength(0x7fff_ffff_ffff_ffffn), 9)
    assert.equal(varintLength(0x8000_0000_0000_0000n), 10)
    assert.equal(varintLength(0xffff_ffff_ffff_ffffn), 10)
    assert.equal(varintLength(-1n), 10)
    assert.equal(varintLength(-0x8000_0000_0000_0000n), 10)
  })

  it('round-trips readVarint32 / writeVarint32 and sign-extended 10-byte int32', () => {
    const values = [
      0, 1, 127, 128, 150, 300, 16383, 16384, 0x0fff_ffff, 0x1000_0000,
      0x7fff_ffff, 0x8000_0000, 0xffff_ffff,
    ]
    for (const v of values) {
      const buf = new Uint8Array(varintLength(v))
      const written = writeVarint32(buf, 0, v)
      assert.equal(written, buf.length)
      const res = readVarint32(buf, 0)
      assert.equal(res.value, v)
      assert.equal(res.nextOffset, buf.length)
    }

    // Protobuf spec example: 150 -> 96 01
    const buf150 = new Uint8Array(2)
    writeVarint32(buf150, 0, 150)
    assert.equal(toHex(buf150), '9601')

    // Negative int32 (-1) encoded as 10-byte two's complement
    const negOne = fromHex('ffffffffffffffffff01')
    const r = readVarint32(negOne, 0)
    assert.equal(r.value, 0xffff_ffff)
    assert.equal(r.value | 0, -1)
    assert.equal(r.nextOffset, 10)
  })

  it('round-trips readVarint64 / writeVarint64 with full 64-bit BigInt precision', () => {
    /** @type {[bigint, string][]} */
    const vectors = [
      [0n, '00'],
      [1n, '01'],
      [127n, '7f'],
      [128n, '8001'],
      [150n, '9601'],
      [0xffff_ffffn, 'ffffffff0f'],
      [0x1_0000_0000n, '8080808010'],
      [9007199254740993n, '8180808080808010'], // 2^53 + 1 (exceeds float53)
      [0x7fff_ffff_ffff_ffffn, 'ffffffffffffffff7f'],
      [0x8000_0000_0000_0000n, '80808080808080808001'],
      [0xffff_ffff_ffff_ffffn, 'ffffffffffffffffff01'],
    ]

    for (const [val, hex] of vectors) {
      const expected = fromHex(hex)
      const buf = new Uint8Array(varintLength(val))
      const end = writeVarint64(buf, 0, val)
      assert.equal(end, expected.length)
      assert.equal(toHex(buf), hex)

      const decoded = readVarint64(buf, 0)
      assert.equal(decoded.value, val)
      assert.equal(decoded.nextOffset, expected.length)
    }

    // Signed negative int64 values via writeVarint64
    const negBuf = new Uint8Array(10)
    assert.equal(writeVarint64(negBuf, 0, -1n), 10)
    assert.equal(toHex(negBuf), 'ffffffffffffffffff01')
    assert.equal(BigInt.asIntN(64, readVarint64(negBuf, 0).value), -1n)

    assert.equal(writeVarint64(negBuf, 0, -0x8000_0000_0000_0000n), 10)
    assert.equal(toHex(negBuf), '80808080808080808001')
    assert.equal(
      BigInt.asIntN(64, readVarint64(negBuf, 0).value),
      -0x8000_0000_0000_0000n
    )
  })

  it('encodes and decodes ZigZag 32-bit and 64-bit values per spec', () => {
    /** @type {[number, number][]} */
    const z32 = [
      [0, 0],
      [-1, 1],
      [1, 2],
      [-2, 3],
      [2147483647, 4294967294],
      [-2147483648, 4294967295],
    ]
    for (const [signed, unsigned] of z32) {
      assert.equal(zigzagEncode32(signed), unsigned)
      assert.equal(zigzagDecode32(unsigned), signed)
    }

    /** @type {[bigint, bigint][]} */
    const z64 = [
      [0n, 0n],
      [-1n, 1n],
      [1n, 2n],
      [-2n, 3n],
      [0x7fff_ffff_ffff_ffffn, 0xffff_ffff_ffff_fffen],
      [-0x8000_0000_0000_0000n, 0xffff_ffff_ffff_ffffn],
    ]
    for (const [signed, unsigned] of z64) {
      assert.equal(zigzagEncode64(signed), unsigned)
      assert.equal(zigzagDecode64(unsigned), signed)
    }
  })

  it('skips all valid wire types including nested groups and rejects invalid ones', () => {
    // Varint
    assert.equal(skipField(fromHex('9601aa'), 0, WireType.Varint), 2)
    // Fixed64
    assert.equal(skipField(new Uint8Array(10), 1, WireType.Fixed64), 9)
    // Bytes
    assert.equal(skipField(fromHex('03616263ff'), 0, WireType.Bytes), 4)
    // Fixed32
    assert.equal(skipField(new Uint8Array(6), 1, WireType.Fixed32), 5)

    // Nested StartGroup (field 2 -> inner StartGroup field 3 + varint field 1 + EndGroup 3 -> EndGroup 2)
    // field 2 StartGroup tag = (2 << 3) | 3 = 0x13 (consumed before skipField)
    // inside: 0x1b (field 3 SGROUP), 0x08 0x2a (field 1 varint 42), 0x1c (field 3 EGROUP), 0x14 (field 2 EGROUP)
    const groupBody = fromHex('1b082a1c14ff')
    assert.equal(
      skipField(groupBody, 0, WireType.StartGroup, { fieldNumber: 2 }),
      5
    )

    // Mismatched EndGroup
    assert.throws(
      () =>
        skipField(fromHex('1c'), 0, WireType.StartGroup, { fieldNumber: 2 }),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_WIRE_TYPE'
    )
    // Unmatched EndGroup
    assert.throws(
      () => skipField(fromHex('00'), 0, WireType.EndGroup),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_WIRE_TYPE'
    )
    // Wire types 6 & 7
    assert.throws(
      () => skipField(fromHex('00'), 0, 6),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_WIRE_TYPE'
    )
    assert.throws(
      () => skipField(fromHex('00'), 0, 7),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_WIRE_TYPE'
    )
  })
})
