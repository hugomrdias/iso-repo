/**
 * Direct-`Uint8Array`, zero-tuple-allocation Protocol Buffers wire reader
 * with strict security limits by default.
 *
 * @module
 */

import { fail } from './errors.js'
import { decodeUtf8Range, isUint8Array, toLocalUint8Array } from './utf8.js'
import { WireType, zigzagDecode32, zigzagDecode64 } from './wire.js'

/**
 * @import { ProtoReaderOptions } from './types.js'
 */

const DEFAULT_MAX_DEPTH = 64
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024 // 16 MiB
const DEFAULT_MAX_FIELDS = 100_000
const DEFAULT_MAX_REPEATED = 100_000
const EMPTY_BYTES = new Uint8Array(0)

const PV_INT32 = 0
const PV_UINT32 = 1
const PV_SINT32 = 2
const PV_INT64 = 3
const PV_UINT64 = 4
const PV_SINT64 = 5
const PV_BOOL = 6

const PF_FIXED32 = 0
const PF_SFIXED32 = 1
const PF_FLOAT = 2
const PF_FIXED64 = 3
const PF_SFIXED64 = 4
const PF_DOUBLE = 5

let readerHi = 0

/**
 * Shared multi-byte base-128 varint decoder for {@link ProtoReader}.
 * Sets `readerHi` (`>>> 0`), advances `reader.pos`, and returns `lo >>> 0`.
 *
 * @param {ProtoReader} reader
 * @returns {number}
 */
function readVarintSlow(reader) {
  const bytes = reader.buf
  const end = reader.end
  const start = reader.pos
  if (start >= end) {
    fail(
      'ERR_PROTOBUF_TRUNCATED',
      'Unexpected end of input while reading varint',
      start
    )
  }
  let pos = start + 1
  let lo = bytes[start] & 0x7f
  if (pos >= end) fail('ERR_PROTOBUF_TRUNCATED', 'Truncated varint', start)
  const b1 = bytes[pos++]
  lo |= (b1 & 0x7f) << 7
  if (b1 < 0x80) {
    reader.pos = pos
    readerHi = 0
    return lo >>> 0
  }
  let hi = 0
  for (let i = 2; i < 10; i++) {
    if (pos >= end) fail('ERR_PROTOBUF_TRUNCATED', 'Truncated varint', start)
    const b = bytes[pos++]
    if (i < 4) {
      lo |= (b & 0x7f) << (i * 7)
    } else if (i === 4) {
      lo |= (b & 0x0f) << 28
      hi = (b & 0x7f) >>> 4
    } else if (i < 9) {
      hi |= (b & 0x7f) << (i * 7 - 32)
    } else {
      if (b > 0x01) {
        fail(
          'ERR_PROTOBUF_VARINT_OVERFLOW',
          'Varint exceeds 64-bit (10-byte) maximum length',
          start
        )
      }
      hi |= b << 31
    }
    if (b < 0x80) {
      reader.pos = pos
      readerHi = hi >>> 0
      return lo >>> 0
    }
  }
  fail(
    'ERR_PROTOBUF_VARINT_OVERFLOW',
    'Varint exceeds 64-bit (10-byte) maximum length',
    start
  )
}

/**
 * Continuation for {@link ProtoReader.uint64} past byte 4 (values >= 2^28).
 *
 * @param {ProtoReader} reader
 * @param {number} start
 * @param {number} pos
 * @param {number} lo
 * @returns {bigint}
 */
function readVarint64Slow(reader, start, pos, lo) {
  const bytes = reader.buf
  const end = reader.end
  let hi = 0
  for (let i = 4; i < 10; i++) {
    if (pos >= end) fail('ERR_PROTOBUF_TRUNCATED', 'Truncated varint64', start)
    const b = bytes[pos++]
    if (i === 4) {
      lo |= (b & 0x0f) << 28
      hi = (b & 0x7f) >>> 4
    } else if (i < 9) {
      hi |= (b & 0x7f) << (i * 7 - 32)
    } else {
      if (b > 0x01) {
        fail(
          'ERR_PROTOBUF_VARINT_OVERFLOW',
          'Varint exceeds 64-bit (10-byte) maximum length',
          start
        )
      }
      hi |= b << 31
    }
    if (b < 0x80) {
      reader.pos = pos
      return hi === 0
        ? BigInt(lo >>> 0)
        : (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)
    }
  }
  fail(
    'ERR_PROTOBUF_VARINT_OVERFLOW',
    'Varint exceeds 64-bit (10-byte) maximum length',
    start
  )
}

/**
 * Mutable, zero-allocation Protocol Buffers wire reader over a `Uint8Array`.
 *
 * Enforces `maxDepth`, `maxBytes`, `maxFields`, `maxRepeatedLength`, upfront
 * length-bomb validation, strict <=10-byte varints, valid field numbers and
 * wire types, and strict UTF-8 decoding by default.
 */
export class ProtoReader {
  /** @type {Uint8Array} */
  buf = EMPTY_BYTES
  /** @type {number} */
  pos = 0
  /** @type {number} */
  end = 0
  /** @type {number} */
  depth = 0
  /** @type {number} */
  maxDepth = DEFAULT_MAX_DEPTH
  /** @type {number} */
  maxBytes = DEFAULT_MAX_BYTES
  /** @type {number} */
  maxFields = DEFAULT_MAX_FIELDS
  /** @type {number} */
  maxRepeatedLength = DEFAULT_MAX_REPEATED
  /** @type {boolean} */
  copyBytes = false
  /** @type {boolean} */
  rejectInvalidUtf8 = true
  /** @type {boolean} */
  allowGroups = true
  /** @type {number} */
  #fieldCount = 0
  /** @type {{ count: number } | null} */
  #sharedFields = null
  /** @type {DataView | null} */
  #view = null

  /**
   * @param {Uint8Array} bytes
   * @param {ProtoReaderOptions} [options]
   * @param {{ count: number }} [sharedFields]
   */
  constructor(bytes, options, sharedFields) {
    if (
      options === undefined &&
      sharedFields === undefined &&
      bytes instanceof Uint8Array &&
      bytes.constructor === Uint8Array &&
      bytes.length <= DEFAULT_MAX_BYTES
    ) {
      this.buf = bytes
      this.end = bytes.length
      return
    }
    this.#initSlow(bytes, options, sharedFields)
  }

  /**
   * @param {Uint8Array} bytes
   * @param {ProtoReaderOptions | undefined} options
   * @param {{ count: number } | undefined} sharedFields
   */
  #initSlow(bytes, options, sharedFields) {
    if (!isUint8Array(bytes)) {
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
        'ProtoReader input must be a Uint8Array'
      )
    }
    const local = toLocalUint8Array(bytes)
    const offset = options?.offset ?? 0
    const end = options?.end ?? local.length
    if (
      (offset !== 0 || end !== local.length) &&
      (!Number.isInteger(offset) ||
        !Number.isInteger(end) ||
        offset < 0 ||
        end < offset ||
        end > local.length)
    ) {
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
        'Invalid ProtoReader offset/end bounds',
        offset
      )
    }

    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES
    if (end - offset > maxBytes) {
      fail(
        'ERR_PROTOBUF_MAX_BYTES',
        `Protobuf input exceeds maximum byte limit of ${maxBytes}`,
        offset
      )
    }

    this.buf = local
    this.pos = offset
    this.end = end
    this.maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH
    this.maxBytes = maxBytes
    this.maxFields = options?.maxFields ?? DEFAULT_MAX_FIELDS
    this.maxRepeatedLength = options?.maxRepeatedLength ?? DEFAULT_MAX_REPEATED
    this.copyBytes = options?.copyBytes ?? false
    this.rejectInvalidUtf8 = options?.rejectInvalidUtf8 ?? true
    this.allowGroups = options?.allowGroups ?? true
    if (sharedFields !== undefined) {
      this.#sharedFields = sharedFields
    }
  }

  /** Whether the cursor has reached the end of the current message slice. */
  get done() {
    return this.pos >= this.end
  }

  /** Number of unread bytes remaining in the current message slice. */
  get remaining() {
    return this.end - this.pos
  }

  /** Total number of fields decoded so far across this reader tree. */
  get fieldCount() {
    return this.#sharedFields === null
      ? this.#fieldCount
      : this.#sharedFields.count
  }

  /** @returns {DataView} */
  #getView() {
    if (this.#view === null) {
      this.#view = new DataView(
        this.buf.buffer,
        this.buf.byteOffset,
        this.buf.byteLength
      )
    }
    return this.#view
  }

  /** @returns {number} Unsigned 32-bit integer (`>>> 0`). */
  #readVarint32Raw() {
    const pos = this.pos
    if (pos < this.end) {
      const b = this.buf[pos]
      if (b < 0x80) {
        this.pos = pos + 1
        return b
      }
    }
    return readVarintSlow(this)
  }

  /**
   * Read an unsigned 64-bit varint into a `bigint` using split 32-bit math.
   *
   * @returns {bigint}
   */
  uint64() {
    const bytes = this.buf
    const end = this.end
    let pos = this.pos
    if (pos >= end) {
      fail(
        'ERR_PROTOBUF_TRUNCATED',
        'Unexpected end of input while reading varint64',
        pos
      )
    }
    let b = bytes[pos++]
    if (b < 0x80) {
      this.pos = pos
      return BigInt(b)
    }
    const start = pos - 1
    let lo = b & 0x7f
    if (pos >= end) fail('ERR_PROTOBUF_TRUNCATED', 'Truncated varint64', start)
    b = bytes[pos++]
    if (b < 0x80) {
      this.pos = pos
      return BigInt(lo | (b << 7))
    }
    lo |= (b & 0x7f) << 7
    if (pos >= end) fail('ERR_PROTOBUF_TRUNCATED', 'Truncated varint64', start)
    b = bytes[pos++]
    if (b < 0x80) {
      this.pos = pos
      return BigInt(lo | (b << 14))
    }
    lo |= (b & 0x7f) << 14
    if (pos >= end) fail('ERR_PROTOBUF_TRUNCATED', 'Truncated varint64', start)
    b = bytes[pos++]
    if (b < 0x80) {
      this.pos = pos
      return BigInt(lo | (b << 21))
    }
    return readVarint64Slow(this, start, pos, lo | ((b & 0x7f) << 21))
  }

  /**
   * Read a strict uint32 varint used for tags and byte lengths. Rejects any
   * value above `0xffff_ffff` (including negative 10-byte length bombs).
   *
   * @param {'tag' | 'length'} kind
   * @returns {number}
   */
  #readStrictUint32(kind) {
    const start = this.pos
    if (start < this.end) {
      const b = this.buf[start]
      if (b < 0x80) {
        this.pos = start + 1
        return b
      }
    }
    const lo = readVarintSlow(this)
    if (readerHi !== 0) {
      fail(
        kind === 'tag' ? 'ERR_PROTOBUF_INVALID_TAG' : 'ERR_PROTOBUF_MAX_BYTES',
        kind === 'tag'
          ? 'Protobuf tag overflows uint32'
          : 'Length-delimited field length overflows uint32',
        start
      )
    }
    return lo
  }

  /**
   * Read the next Protocol Buffers field tag `(fieldNumber << 3) | wireType`.
   *
   * @returns {number}
   */
  readTag() {
    const start = this.pos
    const count = this.#fieldCount
    if (
      this.#sharedFields === null &&
      count < this.maxFields &&
      start < this.end
    ) {
      const t = this.buf[start]
      if (t < 0x80 && t >= 8 && (t & 7) <= 2) {
        this.#fieldCount = count + 1
        this.pos = start + 1
        return t
      }
    }
    return this.#readTagSlow(start)
  }

  /**
   * @param {number} start
   * @returns {number}
   */
  #readTagSlow(start) {
    const shared = this.#sharedFields
    if (shared === null) {
      if (this.#fieldCount >= this.maxFields) {
        fail(
          'ERR_PROTOBUF_MAX_FIELDS',
          `Message exceeds maximum field count of ${this.maxFields}`,
          start
        )
      }
      this.#fieldCount++
    } else {
      if (shared.count >= this.maxFields) {
        fail(
          'ERR_PROTOBUF_MAX_FIELDS',
          `Message exceeds maximum field count of ${this.maxFields}`,
          start
        )
      }
      shared.count++
    }

    if (start >= this.end) {
      fail(
        'ERR_PROTOBUF_TRUNCATED',
        'Unexpected end of input while reading tag',
        start
      )
    }
    let t = this.buf[start]
    if (t < 0x80) {
      this.pos = start + 1
    } else {
      t = this.#readStrictUint32('tag')
    }
    if (t >>> 3 === 0) {
      fail(
        'ERR_PROTOBUF_INVALID_TAG',
        'Protobuf field number cannot be 0',
        start
      )
    }
    const wt = t & 7
    if (wt > 5 || (!this.allowGroups && (wt === 3 || wt === 4))) {
      fail(
        'ERR_PROTOBUF_INVALID_WIRE_TYPE',
        `Invalid protobuf wire type: ${wt}`,
        start
      )
    }
    return t
  }

  /** @returns {number} */
  #readLength() {
    const start = this.pos
    const end = this.end
    let len
    if (start < end) {
      const b = this.buf[start]
      if (b < 0x80) {
        this.pos = start + 1
        len = b
      } else {
        len = this.#readStrictUint32('length')
      }
    } else {
      len = this.#readStrictUint32('length')
    }
    if (len > this.maxBytes) {
      fail(
        'ERR_PROTOBUF_MAX_BYTES',
        `Length-delimited field exceeds maximum byte limit of ${this.maxBytes}`,
        start
      )
    }
    if (len > end - this.pos) {
      fail(
        'ERR_PROTOBUF_TRUNCATED',
        'Length-delimited field runs past end of input',
        start
      )
    }
    return len
  }

  /** @returns {number} */
  #readLe32() {
    const p = this.pos
    if (p + 4 > this.end) {
      fail('ERR_PROTOBUF_TRUNCATED', 'Fixed32 field runs past end of input', p)
    }
    const b = this.buf
    this.pos = p + 4
    return b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)
  }

  /** Read an unsigned 32-bit varint (`uint32`). */
  uint32() {
    return this.#readVarint32Raw()
  }

  /** Read a signed 32-bit varint (`int32`, including 10-byte negative sign extension). */
  int32() {
    return this.#readVarint32Raw() | 0
  }

  /** Read a ZigZag-encoded signed 32-bit varint (`sint32`). */
  sint32() {
    return zigzagDecode32(this.#readVarint32Raw())
  }

  /** Read a signed 64-bit varint (`int64`) as a native `bigint`. */
  int64() {
    return BigInt.asIntN(64, this.uint64())
  }

  /** Read a ZigZag-encoded signed 64-bit varint (`sint64`) as a native `bigint`. */
  sint64() {
    return zigzagDecode64(this.uint64())
  }

  /** Read a protobuf `bool` varint (non-zero 64-bit varint is `true`). */
  bool() {
    const pos = this.pos
    if (pos < this.end) {
      const b = this.buf[pos]
      if (b < 0x80) {
        this.pos = pos + 1
        return b !== 0
      }
    }
    const lo = readVarintSlow(this)
    return (lo | readerHi) !== 0
  }

  /** Read a little-endian unsigned 32-bit fixed integer (`fixed32`). */
  fixed32() {
    return this.#readLe32() >>> 0
  }

  /** Read a little-endian signed 32-bit fixed integer (`sfixed32`). */
  sfixed32() {
    return this.#readLe32()
  }

  /** Read a little-endian unsigned 64-bit fixed integer (`fixed64`) as `bigint`. */
  fixed64() {
    const p = this.pos
    if (p + 8 > this.end) {
      fail('ERR_PROTOBUF_TRUNCATED', 'Fixed64 field runs past end of input', p)
    }
    const b = this.buf
    const lo =
      (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0
    const hi =
      (b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24)) >>> 0
    this.pos = p + 8
    return hi === 0 ? BigInt(lo) : (BigInt(hi) << 32n) | BigInt(lo)
  }

  /** Read a little-endian signed 64-bit fixed integer (`sfixed64`) as `bigint`. */
  sfixed64() {
    return BigInt.asIntN(64, this.fixed64())
  }

  /** Read an IEEE 754 little-endian 32-bit float (`float`). */
  float() {
    const p = this.pos
    if (p + 4 > this.end) {
      fail('ERR_PROTOBUF_TRUNCATED', 'Float field runs past end of input', p)
    }
    this.pos = p + 4
    return this.#getView().getFloat32(p, true)
  }

  /** Read an IEEE 754 little-endian 64-bit double (`double`). */
  double() {
    const p = this.pos
    if (p + 8 > this.end) {
      fail('ERR_PROTOBUF_TRUNCATED', 'Double field runs past end of input', p)
    }
    this.pos = p + 8
    return this.#getView().getFloat64(p, true)
  }

  /**
   * Read a length-delimited `bytes` field. Returns a zero-copy `subarray` view
   * unless `copyBytes: true` was configured.
   *
   * @returns {Uint8Array}
   */
  bytes() {
    const start = this.pos
    const end = this.end
    if (start < end) {
      const len = this.buf[start]
      if (len < 0x80 && len <= this.maxBytes) {
        const dataStart = start + 1
        const dataEnd = dataStart + len
        if (dataEnd <= end) {
          this.pos = dataEnd
          return this.copyBytes
            ? this.buf.slice(dataStart, dataEnd)
            : this.buf.subarray(dataStart, dataEnd)
        }
      }
    }
    const len = this.#readLength()
    const dataStart = this.pos
    const dataEnd = dataStart + len
    this.pos = dataEnd
    return this.copyBytes
      ? this.buf.slice(dataStart, dataEnd)
      : this.buf.subarray(dataStart, dataEnd)
  }

  /**
   * Read a length-delimited UTF-8 `string` field with strict UTF-8 validation
   * by default (and unrolled ASCII fast path).
   *
   * @returns {string}
   */
  string() {
    const len = this.#readLength()
    const start = this.pos
    const end = start + len
    this.pos = end
    return decodeUtf8Range(this.buf, start, end, this.rejectInvalidUtf8)
  }

  /**
   * Begin reading a length-delimited top-level frame without incrementing
   * nesting depth. Returns the saved outer `end` offset to pass to
   * {@link endFrame}.
   *
   * @returns {number}
   */
  beginFrame() {
    const len = this.#readLength()
    const savedEnd = this.end
    this.end = this.pos + len
    return savedEnd
  }

  /**
   * Finish reading a top-level frame begun with {@link beginFrame}.
   *
   * @param {number} savedEnd
   */
  endFrame(savedEnd) {
    this.pos = this.end
    this.end = savedEnd
  }

  /**
   * Begin reading a length-delimited nested message in-place without allocating
   * a child `ProtoReader`. Returns the saved outer `end` offset to pass to
   * {@link endSubmessage}.
   *
   * @returns {number}
   */
  beginSubmessage() {
    if (this.depth >= this.maxDepth) {
      fail(
        'ERR_PROTOBUF_MAX_DEPTH',
        `Message nesting exceeds maximum depth of ${this.maxDepth}`,
        this.pos
      )
    }
    const savedEnd = this.beginFrame()
    this.depth++
    return savedEnd
  }

  /**
   * Finish reading a nested message begun with {@link beginSubmessage}.
   *
   * @param {number} savedEnd
   */
  endSubmessage(savedEnd) {
    this.endFrame(savedEnd)
    this.depth--
  }

  /**
   * Create a child `ProtoReader` bounded to the next length-delimited
   * submessage, sharing `maxFields` accounting and incrementing `depth`.
   *
   * @returns {ProtoReader}
   */
  submessage() {
    if (this.depth >= this.maxDepth) {
      fail(
        'ERR_PROTOBUF_MAX_DEPTH',
        `Message nesting exceeds maximum depth of ${this.maxDepth}`,
        this.pos
      )
    }
    const len = this.#readLength()
    const start = this.pos
    const end = start + len
    this.pos = end
    let shared = this.#sharedFields
    if (shared === null) {
      shared = { count: this.#fieldCount }
      this.#sharedFields = shared
    }
    const child = new ProtoReader(
      this.buf,
      {
        offset: start,
        end,
        maxDepth: this.maxDepth,
        maxBytes: this.maxBytes,
        maxFields: this.maxFields,
        maxRepeatedLength: this.maxRepeatedLength,
        copyBytes: this.copyBytes,
        rejectInvalidUtf8: this.rejectInvalidUtf8,
        allowGroups: this.allowGroups,
      },
      shared
    )
    child.depth = this.depth + 1
    return child
  }

  /** @param {number} wt */
  #skipScalar(wt) {
    if (wt === WireType.Varint) {
      this.#readVarint32Raw()
      return
    }
    if (wt === WireType.Fixed64) {
      if (this.pos + 8 > this.end) {
        fail(
          'ERR_PROTOBUF_TRUNCATED',
          'Fixed64 field runs past end of input',
          this.pos
        )
      }
      this.pos += 8
      return
    }
    if (wt === WireType.Bytes) {
      const len = this.#readLength()
      this.pos += len
      return
    }
    if (wt === WireType.Fixed32) {
      if (this.pos + 4 > this.end) {
        fail(
          'ERR_PROTOBUF_TRUNCATED',
          'Fixed32 field runs past end of input',
          this.pos
        )
      }
      this.pos += 4
      return
    }
    fail(
      'ERR_PROTOBUF_INVALID_WIRE_TYPE',
      `Invalid protobuf wire type: ${wt}`,
      this.pos
    )
  }

  /**
   * Skip a field value of wire type `wt` starting at the current cursor.
   *
   * @param {number} wt
   * @param {number} [expectedFieldNo=0]
   */
  skip(wt, expectedFieldNo = 0) {
    if (wt === WireType.EndGroup) {
      fail(
        'ERR_PROTOBUF_INVALID_WIRE_TYPE',
        'Unexpected EndGroup wire type',
        this.pos
      )
    }
    if (wt !== WireType.StartGroup) {
      this.#skipScalar(wt)
      return
    }
    if (!this.allowGroups) {
      fail(
        'ERR_PROTOBUF_INVALID_WIRE_TYPE',
        'Protobuf groups are disallowed',
        this.pos
      )
    }
    if (this.depth >= this.maxDepth) {
      fail(
        'ERR_PROTOBUF_MAX_DEPTH',
        `Group nesting exceeds maximum depth of ${this.maxDepth}`,
        this.pos
      )
    }
    /** @type {number[]} */
    const groupStack = [expectedFieldNo]
    while (groupStack.length > 0) {
      if (this.pos >= this.end) {
        fail('ERR_PROTOBUF_TRUNCATED', 'Unterminated protobuf group', this.pos)
      }
      const t = this.readTag()
      const fn = t >>> 3
      const innerWt = t & 7
      if (innerWt === WireType.EndGroup) {
        const expected = groupStack.pop()
        if (expected !== 0 && fn !== expected) {
          fail(
            'ERR_PROTOBUF_INVALID_WIRE_TYPE',
            'Mismatched EndGroup field number',
            this.pos
          )
        }
      } else if (innerWt === WireType.StartGroup) {
        if (this.depth + groupStack.length >= this.maxDepth) {
          fail(
            'ERR_PROTOBUF_MAX_DEPTH',
            `Group nesting exceeds maximum depth of ${this.maxDepth}`,
            this.pos
          )
        }
        groupStack.push(fn)
      } else {
        this.#skipScalar(innerWt)
      }
    }
  }

  /**
   * Skip a field value and return its raw wire bytes (for unknown-field
   * preservation).
   *
   * @param {number} wt
   * @param {number} [expectedFieldNo=0]
   * @returns {Uint8Array}
   */
  skipRaw(wt, expectedFieldNo = 0) {
    const start = this.pos
    this.skip(wt, expectedFieldNo)
    return this.copyBytes
      ? this.buf.slice(start, this.pos)
      : this.buf.subarray(start, this.pos)
  }

  /** @param {unknown[]} out @param {number} mode */
  #readPackedVarint(out, mode) {
    const len = this.#readLength()
    const targetEnd = this.pos + len
    const savedEnd = this.end
    this.end = targetEnd
    const limit = this.maxRepeatedLength
    try {
      while (this.pos < targetEnd) {
        if (out.length >= limit) {
          fail(
            'ERR_PROTOBUF_MAX_REPEATED',
            `Repeated field exceeds maximum length of ${limit}`,
            this.pos
          )
        }
        switch (mode) {
          case PV_INT32:
            out.push(this.#readVarint32Raw() | 0)
            break
          case PV_UINT32:
            out.push(this.#readVarint32Raw())
            break
          case PV_SINT32:
            out.push(zigzagDecode32(this.#readVarint32Raw()))
            break
          case PV_INT64:
            out.push(BigInt.asIntN(64, this.uint64()))
            break
          case PV_UINT64:
            out.push(this.uint64())
            break
          case PV_SINT64:
            out.push(zigzagDecode64(this.uint64()))
            break
          case PV_BOOL:
            out.push(this.bool())
            break
        }
      }
    } finally {
      this.end = savedEnd
    }
  }

  /** @param {unknown[]} out @param {4 | 8} stride @param {number} mode */
  #readPackedFixed(out, stride, mode) {
    const len = this.#readLength()
    if ((len & (stride - 1)) !== 0) {
      fail(
        'ERR_PROTOBUF_TRUNCATED',
        `Packed fixed field byte length is not a multiple of ${stride}`,
        this.pos
      )
    }
    const count = stride === 4 ? len >>> 2 : len >>> 3
    if (out.length + count > this.maxRepeatedLength) {
      fail(
        'ERR_PROTOBUF_MAX_REPEATED',
        `Repeated field exceeds maximum length of ${this.maxRepeatedLength}`,
        this.pos
      )
    }
    const targetEnd = this.pos + len
    if (mode === PF_FLOAT || mode === PF_DOUBLE) {
      const view = this.#getView()
      let p = this.pos
      if (mode === PF_FLOAT) {
        while (p < targetEnd) {
          out.push(view.getFloat32(p, true))
          p += 4
        }
      } else {
        while (p < targetEnd) {
          out.push(view.getFloat64(p, true))
          p += 8
        }
      }
      this.pos = targetEnd
      return
    }
    if (mode === PF_FIXED32 || mode === PF_SFIXED32) {
      const b = this.buf
      let p = this.pos
      const unsigned = mode === PF_FIXED32
      while (p < targetEnd) {
        const w = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)
        out.push(unsigned ? w >>> 0 : w)
        p += 4
      }
      this.pos = targetEnd
      return
    }
    const signed = mode === PF_SFIXED64
    while (this.pos < targetEnd) {
      const v = this.fixed64()
      out.push(signed ? BigInt.asIntN(64, v) : v)
    }
  }

  /** @param {number[]} [out=[]] @returns {number[]} */
  packedInt32(out = []) {
    this.#readPackedVarint(out, PV_INT32)
    return out
  }
  /** @param {number[]} [out=[]] @returns {number[]} */
  packedUint32(out = []) {
    this.#readPackedVarint(out, PV_UINT32)
    return out
  }
  /** @param {number[]} [out=[]] @returns {number[]} */
  packedSint32(out = []) {
    this.#readPackedVarint(out, PV_SINT32)
    return out
  }
  /** @param {bigint[]} [out=[]] @returns {bigint[]} */
  packedInt64(out = []) {
    this.#readPackedVarint(out, PV_INT64)
    return out
  }
  /** @param {bigint[]} [out=[]] @returns {bigint[]} */
  packedUint64(out = []) {
    this.#readPackedVarint(out, PV_UINT64)
    return out
  }
  /** @param {bigint[]} [out=[]] @returns {bigint[]} */
  packedSint64(out = []) {
    this.#readPackedVarint(out, PV_SINT64)
    return out
  }
  /** @param {boolean[]} [out=[]] @returns {boolean[]} */
  packedBool(out = []) {
    this.#readPackedVarint(out, PV_BOOL)
    return out
  }
  /** @param {number[]} [out=[]] @returns {number[]} */
  packedFixed32(out = []) {
    this.#readPackedFixed(out, 4, PF_FIXED32)
    return out
  }
  /** @param {number[]} [out=[]] @returns {number[]} */
  packedSfixed32(out = []) {
    this.#readPackedFixed(out, 4, PF_SFIXED32)
    return out
  }
  /** @param {bigint[]} [out=[]] @returns {bigint[]} */
  packedFixed64(out = []) {
    this.#readPackedFixed(out, 8, PF_FIXED64)
    return out
  }
  /** @param {bigint[]} [out=[]] @returns {bigint[]} */
  packedSfixed64(out = []) {
    this.#readPackedFixed(out, 8, PF_SFIXED64)
    return out
  }
  /** @param {number[]} [out=[]] @returns {number[]} */
  packedFloat(out = []) {
    this.#readPackedFixed(out, 4, PF_FLOAT)
    return out
  }
  /** @param {number[]} [out=[]] @returns {number[]} */
  packedDouble(out = []) {
    this.#readPackedFixed(out, 8, PF_DOUBLE)
    return out
  }
}
