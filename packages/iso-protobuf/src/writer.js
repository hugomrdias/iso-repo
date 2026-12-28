/**
 * Single-pass, direct-`Uint8Array` Protocol Buffers wire writer with in-place
 * length-delimited backpatching (zero sub-buffer allocations for submessages
 * and packed fields).
 *
 * @module
 */

import { ProtobufError } from './errors.js'
import { isUint8Array, utf8Length, writeUtf8 } from './utf8.js'
import {
  tag as encodeTag,
  varintLengthUint32,
  zigzagEncode32,
  zigzagEncode64,
} from './wire.js'

/**
 * @import { ProtoWriterOptions, WireTypeValue } from './types.js'
 */

const MIN_INT32 = -0x8000_0000
const MAX_INT32 = 0x7fff_ffff
const MAX_UINT32 = 0xffff_ffff
const MIN_INT64 = -0x8000_0000_0000_0000n
const MAX_INT64 = 0x7fff_ffff_ffff_ffffn
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn

const DEFAULT_INITIAL_CAPACITY = 256

/**
 * Direct-buffer Protocol Buffers wire writer.
 *
 * Writes directly into a growable `Uint8Array` with chainable scalar, string,
 * bytes, packed-repeated, and in-place length-delimited (`beginBytes`/`endBytes`)
 * methods.
 */
export class ProtoWriter {
  /** @type {Uint8Array} */
  #buf
  /** @type {number} */
  #pos = 0
  /** @type {number} */
  #maxBytes
  /** @type {DataView | null} */
  #view = null

  /**
   * @param {ProtoWriterOptions} [options]
   */
  constructor(options) {
    const initial = options?.initialCapacity ?? DEFAULT_INITIAL_CAPACITY
    if (!Number.isInteger(initial) || initial < 1) {
      throw new ProtobufError(
        'invalid-value',
        'ProtoWriter initialCapacity must be a positive integer'
      )
    }
    const maxBytes = options?.maxBytes ?? Number.POSITIVE_INFINITY
    if (
      typeof maxBytes !== 'number' ||
      Number.isNaN(maxBytes) ||
      maxBytes < 0
    ) {
      throw new ProtobufError(
        'invalid-value',
        'ProtoWriter maxBytes must be a non-negative number'
      )
    }
    this.#maxBytes = maxBytes
    // Maintain invariant: this.#buf.length <= this.#maxBytes so fast-path
    // capacity checks can never bypass maxBytes.
    const cap = Number.isFinite(maxBytes)
      ? Math.min(initial, maxBytes)
      : initial
    this.#buf = new Uint8Array(cap)
  }

  /** Number of bytes written so far. */
  get length() {
    return this.#pos
  }

  /** Current allocated capacity of the internal buffer in bytes. */
  get capacity() {
    return this.#buf.length
  }

  /**
   * Ensure at least `extra` bytes of capacity remain in the internal buffer.
   *
   * @param {number} extra
   */
  #ensure(extra) {
    const needed = this.#pos + extra
    if (needed > this.#maxBytes) {
      throw new ProtobufError(
        'max-bytes',
        `Encoded message exceeds maximum byte limit of ${this.#maxBytes}`,
        this.#pos
      )
    }
    if (needed <= this.#buf.length) return
    let nextCap =
      this.#buf.length === 0 ? Math.max(16, needed) : this.#buf.length * 2
    while (nextCap < needed) {
      nextCap *= 2
    }
    if (nextCap > this.#maxBytes && Number.isFinite(this.#maxBytes)) {
      nextCap = this.#maxBytes
    }
    const next = new Uint8Array(nextCap)
    next.set(this.#buf.subarray(0, this.#pos))
    this.#buf = next
    this.#view = null
  }

  /** @returns {DataView} */
  #getView() {
    if (this.#view === null) {
      this.#view = new DataView(
        this.#buf.buffer,
        this.#buf.byteOffset,
        this.#buf.byteLength
      )
    }
    return this.#view
  }

  /**
   * Write an unsigned 32-bit varint directly (caller validated range).
   *
   * @param {number} v
   */
  #writeU32(v) {
    const x0 = v >>> 0
    if (this.#pos + 5 > this.#buf.length) {
      this.#ensure(varintLengthUint32(x0))
    }
    const buf = this.#buf
    let p = this.#pos
    let x = x0
    while (x > 0x7f) {
      buf[p++] = (x & 0x7f) | 0x80
      x >>>= 7
    }
    buf[p++] = x
    this.#pos = p
  }

  /**
   * Write an unsigned 64-bit `(lo, hi)` pair as base-128 varint.
   *
   * @param {number} lo
   * @param {number} hi
   */
  #writeU64Parts(lo, hi) {
    if (hi === 0) {
      this.#writeU32(lo)
      return
    }
    if (this.#pos + 10 > this.#buf.length) {
      let exact = 5
      if (hi >= 0x8000_0000) exact = 10
      else if (hi >= 0x100_0000) exact = 9
      else if (hi >= 0x2_0000) exact = 8
      else if (hi >= 0x400) exact = 7
      else if (hi >= 0x8) exact = 6
      this.#ensure(exact)
    }
    const buf = this.#buf
    let p = this.#pos
    buf[p++] = (lo & 0x7f) | 0x80
    buf[p++] = ((lo >>> 7) & 0x7f) | 0x80
    buf[p++] = ((lo >>> 14) & 0x7f) | 0x80
    buf[p++] = ((lo >>> 21) & 0x7f) | 0x80
    let h = hi >>> 3
    const b4 = (lo >>> 28) | ((hi & 0x07) << 4)
    if (h === 0) {
      buf[p++] = b4
      this.#pos = p
      return
    }
    buf[p++] = b4 | 0x80
    while (h > 0x7f) {
      buf[p++] = (h & 0x7f) | 0x80
      h >>>= 7
    }
    buf[p++] = h
    this.#pos = p
  }

  /**
   * Write a pre-encoded unsigned 32-bit tag directly (internal fast path).
   *
   * @param {number} encodedTag
   * @returns {this}
   */
  rawTag(encodedTag) {
    if (encodedTag < 0x80) {
      this.#ensure(1)
      this.#buf[this.#pos++] = encodedTag
      return this
    }
    this.#writeU32(encodedTag)
    return this
  }

  /**
   * Write a Protocol Buffers field tag `(fieldNumber << 3) | wireType`.
   *
   * @param {number} fieldNumber
   * @param {WireTypeValue} wt
   * @returns {this}
   */
  tag(fieldNumber, wt) {
    return this.rawTag(encodeTag(fieldNumber, wt))
  }

  /**
   * Write an unsigned 32-bit varint (`uint32`).
   *
   * @param {number} value
   * @returns {this}
   */
  uint32(value) {
    if (!Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
      throw new ProtobufError(
        'invalid-value',
        'uint32 value must be an integer in 0..4294967295',
        this.#pos
      )
    }
    this.#writeU32(value)
    return this
  }

  /**
   * Write a signed 32-bit varint (`int32`). Negative values are sign-extended
   * to 10-byte 64-bit two's complement per the Protobuf wire specification.
   *
   * @param {number} value
   * @returns {this}
   */
  int32(value) {
    if (!Number.isInteger(value) || value < MIN_INT32 || value > MAX_INT32) {
      throw new ProtobufError(
        'invalid-value',
        'int32 value must be a signed 32-bit integer',
        this.#pos
      )
    }
    if (value >= 0) {
      this.#writeU32(value)
      return this
    }
    this.#writeU64Parts(value >>> 0, 0xffff_ffff)
    return this
  }

  /**
   * Write a ZigZag-encoded signed 32-bit varint (`sint32`).
   *
   * @param {number} value
   * @returns {this}
   */
  sint32(value) {
    this.#writeU32(zigzagEncode32(value))
    return this
  }

  /**
   * Write an unsigned 64-bit `bigint` varint (`uint64`).
   *
   * @param {bigint} value
   * @returns {this}
   */
  uint64(value) {
    if (typeof value !== 'bigint' || value < 0n || value > MAX_UINT64) {
      throw new ProtobufError(
        'invalid-value',
        'uint64 value must be a bigint in 0n..2^64-1',
        this.#pos
      )
    }
    this.#writeU64Parts(Number(value & 0xffff_ffffn), Number(value >> 32n))
    return this
  }

  /**
   * Write a signed 64-bit `bigint` varint (`int64`).
   *
   * @param {bigint} value
   * @returns {this}
   */
  int64(value) {
    if (typeof value !== 'bigint' || value < MIN_INT64 || value > MAX_INT64) {
      throw new ProtobufError(
        'invalid-value',
        'int64 value must be a signed 64-bit bigint',
        this.#pos
      )
    }
    const u = value < 0n ? BigInt.asUintN(64, value) : value
    this.#writeU64Parts(Number(u & 0xffff_ffffn), Number(u >> 32n))
    return this
  }

  /**
   * Write a ZigZag-encoded signed 64-bit `bigint` varint (`sint64`).
   *
   * @param {bigint} value
   * @returns {this}
   */
  sint64(value) {
    const u = zigzagEncode64(value)
    this.#writeU64Parts(Number(u & 0xffff_ffffn), Number(u >> 32n))
    return this
  }

  /**
   * Write a `bool` varint (`0` or `1`).
   *
   * @param {boolean} value
   * @returns {this}
   */
  bool(value) {
    if (typeof value !== 'boolean') {
      throw new ProtobufError(
        'invalid-value',
        'bool value must be a boolean',
        this.#pos
      )
    }
    this.#ensure(1)
    this.#buf[this.#pos++] = value ? 1 : 0
    return this
  }

  /**
   * Write a little-endian unsigned 32-bit fixed integer (`fixed32`).
   *
   * @param {number} value
   * @returns {this}
   */
  fixed32(value) {
    if (!Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
      throw new ProtobufError(
        'invalid-value',
        'fixed32 value must be an unsigned 32-bit integer',
        this.#pos
      )
    }
    this.#ensure(4)
    const buf = this.#buf
    const p = this.#pos
    buf[p] = value & 0xff
    buf[p + 1] = (value >>> 8) & 0xff
    buf[p + 2] = (value >>> 16) & 0xff
    buf[p + 3] = (value >>> 24) & 0xff
    this.#pos = p + 4
    return this
  }

  /**
   * Write a little-endian signed 32-bit fixed integer (`sfixed32`).
   *
   * @param {number} value
   * @returns {this}
   */
  sfixed32(value) {
    if (!Number.isInteger(value) || value < MIN_INT32 || value > MAX_INT32) {
      throw new ProtobufError(
        'invalid-value',
        'sfixed32 value must be a signed 32-bit integer',
        this.#pos
      )
    }
    this.#ensure(4)
    const buf = this.#buf
    const p = this.#pos
    buf[p] = value & 0xff
    buf[p + 1] = (value >>> 8) & 0xff
    buf[p + 2] = (value >>> 16) & 0xff
    buf[p + 3] = (value >>> 24) & 0xff
    this.#pos = p + 4
    return this
  }

  /**
   * Write a little-endian unsigned 64-bit `bigint` (`fixed64`).
   *
   * @param {bigint} value
   * @returns {this}
   */
  fixed64(value) {
    if (typeof value !== 'bigint' || value < 0n || value > MAX_UINT64) {
      throw new ProtobufError(
        'invalid-value',
        'fixed64 value must be an unsigned 64-bit bigint',
        this.#pos
      )
    }
    this.#ensure(8)
    const lo = Number(value & 0xffff_ffffn)
    const hi = Number(value >> 32n)
    const buf = this.#buf
    const p = this.#pos
    buf[p] = lo & 0xff
    buf[p + 1] = (lo >>> 8) & 0xff
    buf[p + 2] = (lo >>> 16) & 0xff
    buf[p + 3] = (lo >>> 24) & 0xff
    buf[p + 4] = hi & 0xff
    buf[p + 5] = (hi >>> 8) & 0xff
    buf[p + 6] = (hi >>> 16) & 0xff
    buf[p + 7] = (hi >>> 24) & 0xff
    this.#pos = p + 8
    return this
  }

  /**
   * Write a little-endian signed 64-bit `bigint` (`sfixed64`).
   *
   * @param {bigint} value
   * @returns {this}
   */
  sfixed64(value) {
    if (typeof value !== 'bigint' || value < MIN_INT64 || value > MAX_INT64) {
      throw new ProtobufError(
        'invalid-value',
        'sfixed64 value must be a signed 64-bit bigint',
        this.#pos
      )
    }
    return this.fixed64(value < 0n ? BigInt.asUintN(64, value) : value)
  }

  /**
   * Write a little-endian IEEE 754 32-bit float (`float`).
   *
   * @param {number} value
   * @returns {this}
   */
  float(value) {
    if (typeof value !== 'number') {
      throw new ProtobufError(
        'invalid-value',
        'float value must be a number',
        this.#pos
      )
    }
    this.#ensure(4)
    this.#getView().setFloat32(this.#pos, value, true)
    this.#pos += 4
    return this
  }

  /**
   * Write a little-endian IEEE 754 64-bit double (`double`).
   *
   * @param {number} value
   * @returns {this}
   */
  double(value) {
    if (typeof value !== 'number') {
      throw new ProtobufError(
        'invalid-value',
        'double value must be a number',
        this.#pos
      )
    }
    this.#ensure(8)
    this.#getView().setFloat64(this.#pos, value, true)
    this.#pos += 8
    return this
  }

  /**
   * Write a length-delimited `bytes` field (varint byte length + raw bytes).
   *
   * @param {Uint8Array} value
   * @returns {this}
   */
  bytes(value) {
    if (!isUint8Array(value)) {
      throw new ProtobufError(
        'invalid-value',
        'bytes field value must be a Uint8Array',
        this.#pos
      )
    }
    const len = value.length
    this.#writeU32(len)
    if (len > 0) {
      this.#ensure(len)
      this.#buf.set(value, this.#pos)
      this.#pos += len
    }
    return this
  }

  /**
   * Write raw bytes without a length prefix.
   *
   * @param {Uint8Array} value
   * @returns {this}
   */
  rawBytes(value) {
    const len = value.length
    if (len > 0) {
      this.#ensure(len)
      this.#buf.set(value, this.#pos)
      this.#pos += len
    }
    return this
  }

  /**
   * Write a length-delimited UTF-8 `string` field.
   *
   * Uses a single-pass inline ASCII fast-path with zero intermediate
   * allocations for short strings.
   *
   * @param {string} value
   * @returns {this}
   */
  string(value) {
    if (typeof value !== 'string') {
      throw new ProtobufError(
        'invalid-value',
        'string field value must be a string',
        this.#pos
      )
    }
    const strLen = value.length
    if (strLen === 0) {
      this.#ensure(1)
      this.#buf[this.#pos++] = 0
      return this
    }

    // Fast path: strings < 42 UTF-16 code units are guaranteed < 128 UTF-8 bytes
    // (1-byte length prefix), so we write in a single pass when worst-case space
    // fits within maxBytes. Otherwise fall through to exact utf8Length().
    if (strLen < 42 && this.#pos + 1 + strLen * 3 <= this.#maxBytes) {
      this.#ensure(1 + strLen * 3)
      const buf = this.#buf
      const lenPos = this.#pos
      let p = lenPos + 1
      let i = 0
      for (; i < strLen; i++) {
        const c = value.charCodeAt(i)
        if (c > 0x7f) break
        buf[p++] = c
      }
      if (i === strLen) {
        buf[lenPos] = strLen
        this.#pos = p
        return this
      }
      const written = i + writeUtf8(buf, p, value.slice(i))
      buf[lenPos] = written
      this.#pos = lenPos + 1 + written
      return this
    }

    const byteLen = utf8Length(value)
    this.#writeU32(byteLen)
    this.#ensure(byteLen)
    if (byteLen === strLen) {
      const buf = this.#buf
      let p = this.#pos
      for (let i = 0; i < strLen; i++) {
        buf[p++] = value.charCodeAt(i)
      }
      this.#pos = p
    } else {
      this.#pos += writeUtf8(this.#buf, this.#pos, value)
    }
    return this
  }

  /**
   * Reserve space for a length-delimited section (nested message or packed
   * repeated field) in-place. Pair with {@link endBytes}.
   *
   * @returns {number} Bookmark token to pass to {@link endBytes}.
   */
  beginBytes() {
    this.#ensure(1)
    const lenPos = this.#pos
    this.#pos = lenPos + 1
    return lenPos
  }

  /**
   * Finalize a length-delimited section started with {@link beginBytes},
   * backpatching its varint byte length in-place.
   *
   * @param {number} lenPos
   * @returns {this}
   */
  endBytes(lenPos) {
    const start = lenPos + 1
    const byteLen = this.#pos - start
    if (byteLen < 0x80) {
      this.#buf[lenPos] = byteLen
      return this
    }
    const extra = varintLengthUint32(byteLen) - 1
    this.#ensure(extra)
    const buf = this.#buf
    buf.copyWithin(start + extra, start, this.#pos)
    let p = lenPos
    let v = byteLen >>> 0
    while (v > 0x7f) {
      buf[p++] = (v & 0x7f) | 0x80
      v >>>= 7
    }
    buf[p] = v
    this.#pos += extra
    return this
  }

  /**
   * Write a packed `int32` repeated field (length prefix + varints).
   *
   * @param {readonly number[]} values
   * @returns {this}
   */
  packedInt32(values) {
    const lenPos = this.beginBytes()
    for (let i = 0; i < values.length; i++) {
      this.int32(values[i])
    }
    return this.endBytes(lenPos)
  }

  /**
   * Write a packed `uint32` repeated field.
   *
   * @param {readonly number[]} values
   * @returns {this}
   */
  packedUint32(values) {
    const lenPos = this.beginBytes()
    for (let i = 0; i < values.length; i++) {
      this.uint32(values[i])
    }
    return this.endBytes(lenPos)
  }

  /**
   * Write a packed `sint32` repeated field.
   *
   * @param {readonly number[]} values
   * @returns {this}
   */
  packedSint32(values) {
    const lenPos = this.beginBytes()
    for (let i = 0; i < values.length; i++) {
      this.sint32(values[i])
    }
    return this.endBytes(lenPos)
  }

  /**
   * Write a packed `int64` repeated field.
   *
   * @param {readonly bigint[]} values
   * @returns {this}
   */
  packedInt64(values) {
    const lenPos = this.beginBytes()
    for (let i = 0; i < values.length; i++) {
      this.int64(values[i])
    }
    return this.endBytes(lenPos)
  }

  /**
   * Write a packed `uint64` repeated field.
   *
   * @param {readonly bigint[]} values
   * @returns {this}
   */
  packedUint64(values) {
    const lenPos = this.beginBytes()
    for (let i = 0; i < values.length; i++) {
      this.uint64(values[i])
    }
    return this.endBytes(lenPos)
  }

  /**
   * Write a packed `sint64` repeated field.
   *
   * @param {readonly bigint[]} values
   * @returns {this}
   */
  packedSint64(values) {
    const lenPos = this.beginBytes()
    for (let i = 0; i < values.length; i++) {
      this.sint64(values[i])
    }
    return this.endBytes(lenPos)
  }

  /**
   * Write a packed `bool` repeated field.
   *
   * @param {readonly boolean[]} values
   * @returns {this}
   */
  packedBool(values) {
    const len = values.length
    this.#writeU32(len)
    this.#ensure(len)
    const buf = this.#buf
    let p = this.#pos
    for (let i = 0; i < len; i++) {
      const v = values[i]
      if (typeof v !== 'boolean') {
        throw new ProtobufError(
          'invalid-value',
          'bool value must be a boolean',
          p
        )
      }
      buf[p++] = v ? 1 : 0
    }
    this.#pos = p
    return this
  }

  /**
   * Write a packed `fixed32` repeated field.
   *
   * @param {readonly number[]} values
   * @returns {this}
   */
  packedFixed32(values) {
    const byteLen = values.length * 4
    this.#writeU32(byteLen)
    this.#ensure(byteLen)
    for (let i = 0; i < values.length; i++) {
      this.fixed32(values[i])
    }
    return this
  }

  /**
   * Write a packed `sfixed32` repeated field.
   *
   * @param {readonly number[]} values
   * @returns {this}
   */
  packedSfixed32(values) {
    const byteLen = values.length * 4
    this.#writeU32(byteLen)
    this.#ensure(byteLen)
    for (let i = 0; i < values.length; i++) {
      this.sfixed32(values[i])
    }
    return this
  }

  /**
   * Write a packed `fixed64` repeated field.
   *
   * @param {readonly bigint[]} values
   * @returns {this}
   */
  packedFixed64(values) {
    const byteLen = values.length * 8
    this.#writeU32(byteLen)
    this.#ensure(byteLen)
    for (let i = 0; i < values.length; i++) {
      this.fixed64(values[i])
    }
    return this
  }

  /**
   * Write a packed `sfixed64` repeated field.
   *
   * @param {readonly bigint[]} values
   * @returns {this}
   */
  packedSfixed64(values) {
    const byteLen = values.length * 8
    this.#writeU32(byteLen)
    this.#ensure(byteLen)
    for (let i = 0; i < values.length; i++) {
      this.sfixed64(values[i])
    }
    return this
  }

  /**
   * Write a packed `float` repeated field.
   *
   * @param {readonly number[]} values
   * @returns {this}
   */
  packedFloat(values) {
    const byteLen = values.length * 4
    this.#writeU32(byteLen)
    this.#ensure(byteLen)
    const view = this.#getView()
    let p = this.#pos
    for (let i = 0; i < values.length; i++) {
      const v = values[i]
      if (typeof v !== 'number') {
        throw new ProtobufError(
          'invalid-value',
          'float value must be a number',
          p
        )
      }
      view.setFloat32(p, v, true)
      p += 4
    }
    this.#pos = p
    return this
  }

  /**
   * Write a packed `double` repeated field.
   *
   * @param {readonly number[]} values
   * @returns {this}
   */
  packedDouble(values) {
    const byteLen = values.length * 8
    this.#writeU32(byteLen)
    this.#ensure(byteLen)
    const view = this.#getView()
    let p = this.#pos
    for (let i = 0; i < values.length; i++) {
      const v = values[i]
      if (typeof v !== 'number') {
        throw new ProtobufError(
          'invalid-value',
          'double value must be a number',
          p
        )
      }
      view.setFloat64(p, v, true)
      p += 8
    }
    this.#pos = p
    return this
  }

  /**
   * Reset the write cursor to `0` so the internal buffer can be reused.
   *
   * @returns {this}
   */
  reset() {
    this.#pos = 0
    return this
  }

  /**
   * Return an exact-sized `Uint8Array` copy of the written bytes.
   * Safe to retain even if {@link reset} is subsequently called.
   *
   * @returns {Uint8Array}
   */
  finish() {
    return this.#buf.slice(0, this.#pos)
  }

  /**
   * Return a zero-copy `subarray` view of the written bytes inside the internal
   * buffer. Do not call {@link reset} or write further while retaining this view.
   *
   * @returns {Uint8Array}
   */
  finishView() {
    return this.#buf.subarray(0, this.#pos)
  }
}
