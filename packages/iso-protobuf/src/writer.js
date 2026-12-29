/**
 * Single-pass, direct-`Uint8Array` Protocol Buffers wire writer with in-place
 * length-delimited backpatching (zero sub-buffer allocations for submessages
 * and packed fields).
 *
 * @module
 */

import { fail } from './errors.js'
import { isUint8Array, utf8Length, writeUtf8 } from './utf8.js'
import {
  tag as encodeTag,
  varintLengthHi32,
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
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @param {string} label
 * @param {number} pos
 */
function assertIntRange(value, min, max, label, pos) {
  if (!Number.isInteger(value) || value < min || value > max) {
    fail('ERR_PROTOBUF_INVALID_VALUE', `${label} value out of valid range`, pos)
  }
}

/**
 * @param {bigint} value
 * @param {bigint} min
 * @param {bigint} max
 * @param {string} label
 * @param {number} pos
 */
function assertBigIntRange(value, min, max, label, pos) {
  if (typeof value !== 'bigint' || value < min || value > max) {
    fail(
      'ERR_PROTOBUF_INVALID_VALUE',
      `${label} value must be a 64-bit bigint in valid range`,
      pos
    )
  }
}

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
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
        'ProtoWriter initialCapacity must be a positive integer'
      )
    }
    const maxBytes = options?.maxBytes ?? Number.POSITIVE_INFINITY
    if (
      typeof maxBytes !== 'number' ||
      Number.isNaN(maxBytes) ||
      maxBytes < 0
    ) {
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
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
      fail(
        'ERR_PROTOBUF_MAX_BYTES',
        `Encoded message exceeds maximum byte limit of ${this.#maxBytes}`,
        this.#pos
      )
    }
    if (needed <= this.#buf.length) return
    let nextCap =
      this.#buf.length === 0 ? Math.max(16, needed) : this.#buf.length * 2
    while (nextCap < needed) nextCap *= 2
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
      this.#ensure(varintLengthHi32(hi))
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

  /** @param {number} value */
  #writeLe32(value) {
    this.#ensure(4)
    const buf = this.#buf
    const p = this.#pos
    buf[p] = value & 0xff
    buf[p + 1] = (value >>> 8) & 0xff
    buf[p + 2] = (value >>> 16) & 0xff
    buf[p + 3] = (value >>> 24) & 0xff
    this.#pos = p + 4
  }

  /** @param {bigint} value */
  #writeLe64(value) {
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

  /** @param {number} value @returns {this} */
  uint32(value) {
    assertIntRange(value, 0, MAX_UINT32, 'uint32', this.#pos)
    this.#writeU32(value)
    return this
  }

  /** @param {number} value @returns {this} */
  int32(value) {
    assertIntRange(value, MIN_INT32, MAX_INT32, 'int32', this.#pos)
    if (value >= 0) this.#writeU32(value)
    else this.#writeU64Parts(value >>> 0, 0xffff_ffff)
    return this
  }

  /** @param {number} value @returns {this} */
  sint32(value) {
    this.#writeU32(zigzagEncode32(value))
    return this
  }

  /** @param {bigint} value @returns {this} */
  uint64(value) {
    assertBigIntRange(value, 0n, MAX_UINT64, 'uint64', this.#pos)
    this.#writeU64Parts(Number(value & 0xffff_ffffn), Number(value >> 32n))
    return this
  }

  /** @param {bigint} value @returns {this} */
  int64(value) {
    assertBigIntRange(value, MIN_INT64, MAX_INT64, 'int64', this.#pos)
    const u = value < 0n ? BigInt.asUintN(64, value) : value
    this.#writeU64Parts(Number(u & 0xffff_ffffn), Number(u >> 32n))
    return this
  }

  /** @param {bigint} value @returns {this} */
  sint64(value) {
    const u = zigzagEncode64(value)
    this.#writeU64Parts(Number(u & 0xffff_ffffn), Number(u >> 32n))
    return this
  }

  /** @param {boolean} value @returns {this} */
  bool(value) {
    if (typeof value !== 'boolean') {
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
        'bool value must be a boolean',
        this.#pos
      )
    }
    this.#ensure(1)
    this.#buf[this.#pos++] = value ? 1 : 0
    return this
  }

  /** @param {number} value @returns {this} */
  fixed32(value) {
    assertIntRange(value, 0, MAX_UINT32, 'fixed32', this.#pos)
    this.#writeLe32(value)
    return this
  }

  /** @param {number} value @returns {this} */
  sfixed32(value) {
    assertIntRange(value, MIN_INT32, MAX_INT32, 'sfixed32', this.#pos)
    this.#writeLe32(value)
    return this
  }

  /** @param {bigint} value @returns {this} */
  fixed64(value) {
    assertBigIntRange(value, 0n, MAX_UINT64, 'fixed64', this.#pos)
    this.#writeLe64(value)
    return this
  }

  /** @param {bigint} value @returns {this} */
  sfixed64(value) {
    assertBigIntRange(value, MIN_INT64, MAX_INT64, 'sfixed64', this.#pos)
    this.#writeLe64(value < 0n ? BigInt.asUintN(64, value) : value)
    return this
  }

  /** @param {number} value @returns {this} */
  float(value) {
    if (typeof value !== 'number') {
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
        'float value must be a number',
        this.#pos
      )
    }
    this.#ensure(4)
    this.#getView().setFloat32(this.#pos, value, true)
    this.#pos += 4
    return this
  }

  /** @param {number} value @returns {this} */
  double(value) {
    if (typeof value !== 'number') {
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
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
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
        'bytes field value must be a Uint8Array',
        this.#pos
      )
    }
    this.#writeU32(value.length)
    return this.rawBytes(value)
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
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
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
      for (let i = 0; i < strLen; i++) buf[p++] = value.charCodeAt(i)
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

  /** @param {readonly number[]} values @returns {this} */
  packedInt32(values) {
    const tok = this.beginBytes()
    for (let i = 0; i < values.length; i++) this.int32(values[i])
    return this.endBytes(tok)
  }

  /** @param {readonly number[]} values @returns {this} */
  packedUint32(values) {
    const tok = this.beginBytes()
    for (let i = 0; i < values.length; i++) this.uint32(values[i])
    return this.endBytes(tok)
  }

  /** @param {readonly number[]} values @returns {this} */
  packedSint32(values) {
    const tok = this.beginBytes()
    for (let i = 0; i < values.length; i++) this.sint32(values[i])
    return this.endBytes(tok)
  }

  /** @param {readonly bigint[]} values @returns {this} */
  packedInt64(values) {
    const tok = this.beginBytes()
    for (let i = 0; i < values.length; i++) this.int64(values[i])
    return this.endBytes(tok)
  }

  /** @param {readonly bigint[]} values @returns {this} */
  packedUint64(values) {
    const tok = this.beginBytes()
    for (let i = 0; i < values.length; i++) this.uint64(values[i])
    return this.endBytes(tok)
  }

  /** @param {readonly bigint[]} values @returns {this} */
  packedSint64(values) {
    const tok = this.beginBytes()
    for (let i = 0; i < values.length; i++) this.sint64(values[i])
    return this.endBytes(tok)
  }

  /** @param {readonly number[]} values @param {boolean} isDouble @returns {this} */
  #packedIEEE(values, isDouble) {
    const stride = isDouble ? 8 : 4
    const byteLen = values.length * stride
    this.#writeU32(byteLen)
    this.#ensure(byteLen)
    const view = this.#getView()
    let p = this.#pos
    for (let i = 0; i < values.length; i++) {
      const v = values[i]
      if (typeof v !== 'number') {
        fail(
          'ERR_PROTOBUF_INVALID_VALUE',
          `${isDouble ? 'double' : 'float'} value must be a number`,
          p
        )
      }
      if (isDouble) view.setFloat64(p, v, true)
      else view.setFloat32(p, v, true)
      p += stride
    }
    this.#pos = p
    return this
  }

  /** @param {readonly boolean[]} values @returns {this} */
  packedBool(values) {
    const len = values.length
    this.#writeU32(len)
    this.#ensure(len)
    const buf = this.#buf
    let p = this.#pos
    for (let i = 0; i < len; i++) {
      const v = values[i]
      if (typeof v !== 'boolean') {
        fail('ERR_PROTOBUF_INVALID_VALUE', 'bool value must be a boolean', p)
      }
      buf[p++] = v ? 1 : 0
    }
    this.#pos = p
    return this
  }

  /** @param {readonly number[]} values @returns {this} */
  packedFixed32(values) {
    this.#writeU32(values.length * 4)
    this.#ensure(values.length * 4)
    for (let i = 0; i < values.length; i++) this.fixed32(values[i])
    return this
  }

  /** @param {readonly number[]} values @returns {this} */
  packedSfixed32(values) {
    this.#writeU32(values.length * 4)
    this.#ensure(values.length * 4)
    for (let i = 0; i < values.length; i++) this.sfixed32(values[i])
    return this
  }

  /** @param {readonly bigint[]} values @returns {this} */
  packedFixed64(values) {
    this.#writeU32(values.length * 8)
    this.#ensure(values.length * 8)
    for (let i = 0; i < values.length; i++) this.fixed64(values[i])
    return this
  }

  /** @param {readonly bigint[]} values @returns {this} */
  packedSfixed64(values) {
    this.#writeU32(values.length * 8)
    this.#ensure(values.length * 8)
    for (let i = 0; i < values.length; i++) this.sfixed64(values[i])
    return this
  }

  /** @param {readonly number[]} values @returns {this} */
  packedFloat(values) {
    return this.#packedIEEE(values, false)
  }

  /** @param {readonly number[]} values @returns {this} */
  packedDouble(values) {
    return this.#packedIEEE(values, true)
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
