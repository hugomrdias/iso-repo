/**
 * Direct-`Uint8Array`, zero-tuple-allocation Protocol Buffers wire reader
 * with strict security limits by default.
 *
 * @module
 */

import { ProtobufError } from './errors.js'
import { decodeUtf8Range, isUint8Array, toLocalUint8Array } from './utf8.js'
import { WireType, zigzagDecode32, zigzagDecode64 } from './wire.js'

/**
 * @import { ProtoReaderOptions } from './types.js'
 */

const DEFAULT_MAX_DEPTH = 64
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024 // 16 MiB
const DEFAULT_MAX_FIELDS = 100_000
const DEFAULT_MAX_REPEATED = 100_000

/**
 * Mutable, zero-allocation Protocol Buffers wire reader over a `Uint8Array`.
 *
 * Enforces `maxDepth`, `maxBytes`, `maxFields`, `maxRepeatedLength`, upfront
 * length-bomb validation, strict <=10-byte varints, valid field numbers and
 * wire types, and strict UTF-8 decoding by default.
 */
export class ProtoReader {
  /** @type {Uint8Array} */
  buf
  /** @type {number} */
  pos
  /** @type {number} */
  end
  /** @type {number} */
  depth = 0
  /** @type {number} */
  maxDepth
  /** @type {number} */
  maxBytes
  /** @type {number} */
  maxFields
  /** @type {number} */
  maxRepeatedLength
  /** @type {boolean} */
  copyBytes
  /** @type {boolean} */
  rejectInvalidUtf8
  /** @type {boolean} */
  allowGroups
  /** @type {{ count: number }} */
  #fields
  /** @type {DataView | null} */
  #view = null

  /**
   * @param {Uint8Array} bytes
   * @param {ProtoReaderOptions} [options]
   * @param {{ count: number }} [sharedFields]
   */
  constructor(bytes, options, sharedFields) {
    if (!isUint8Array(bytes)) {
      throw new ProtobufError(
        'invalid-value',
        'ProtoReader input must be a Uint8Array'
      )
    }
    const local = toLocalUint8Array(bytes)
    const offset = options?.offset ?? 0
    const end = options?.end ?? local.length
    if (
      !Number.isInteger(offset) ||
      !Number.isInteger(end) ||
      offset < 0 ||
      end < offset ||
      end > local.length
    ) {
      throw new ProtobufError(
        'invalid-value',
        'Invalid ProtoReader offset/end bounds',
        offset
      )
    }

    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES
    if (end - offset > maxBytes) {
      throw new ProtobufError(
        'max-bytes',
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
    this.#fields = sharedFields ?? { count: 0 }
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
    return this.#fields.count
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

  /**
   * Read the next raw unsigned 32-bit varint (advancing `this.pos`), enforcing
   * the strict 64-bit / 10-byte limit.
   *
   * @returns {number} Unsigned 32-bit integer (`>>> 0`).
   */
  #readVarint32Raw() {
    const bytes = this.buf
    const end = this.end
    let pos = this.pos
    if (pos >= end) {
      throw new ProtobufError(
        'truncated',
        'Unexpected end of input while reading varint',
        pos
      )
    }
    let b = bytes[pos++]
    if (b < 0x80) {
      this.pos = pos
      return b
    }

    const start = pos - 1
    let lo = b & 0x7f

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint', start)
    }
    b = bytes[pos++]
    lo |= (b & 0x7f) << 7
    if (b < 0x80) {
      this.pos = pos
      return lo >>> 0
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint', start)
    }
    b = bytes[pos++]
    lo |= (b & 0x7f) << 14
    if (b < 0x80) {
      this.pos = pos
      return lo >>> 0
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint', start)
    }
    b = bytes[pos++]
    lo |= (b & 0x7f) << 21
    if (b < 0x80) {
      this.pos = pos
      return lo >>> 0
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint', start)
    }
    b = bytes[pos++]
    lo |= (b & 0x0f) << 28
    if (b < 0x80) {
      this.pos = pos
      return lo >>> 0
    }

    for (let i = 5; i < 9; i++) {
      if (pos >= end) {
        throw new ProtobufError('truncated', 'Truncated varint', start)
      }
      b = bytes[pos++]
      if (b < 0x80) {
        this.pos = pos
        return lo >>> 0
      }
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint', start)
    }
    b = bytes[pos++]
    if (b > 0x01) {
      throw new ProtobufError(
        'varint-overflow',
        'Varint exceeds 64-bit (10-byte) maximum length',
        start
      )
    }
    this.pos = pos
    return lo >>> 0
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
      throw new ProtobufError(
        'truncated',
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

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint64', start)
    }
    b = bytes[pos++]
    lo |= (b & 0x7f) << 7
    if (b < 0x80) {
      this.pos = pos
      return BigInt(lo >>> 0)
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint64', start)
    }
    b = bytes[pos++]
    lo |= (b & 0x7f) << 14
    if (b < 0x80) {
      this.pos = pos
      return BigInt(lo >>> 0)
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint64', start)
    }
    b = bytes[pos++]
    lo |= (b & 0x7f) << 21
    if (b < 0x80) {
      this.pos = pos
      return BigInt(lo >>> 0)
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint64', start)
    }
    b = bytes[pos++]
    lo |= (b & 0x0f) << 28
    let hi = (b & 0x7f) >>> 4
    if (b < 0x80) {
      this.pos = pos
      return hi === 0
        ? BigInt(lo >>> 0)
        : (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint64', start)
    }
    b = bytes[pos++]
    hi |= (b & 0x7f) << 3
    if (b < 0x80) {
      this.pos = pos
      return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint64', start)
    }
    b = bytes[pos++]
    hi |= (b & 0x7f) << 10
    if (b < 0x80) {
      this.pos = pos
      return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint64', start)
    }
    b = bytes[pos++]
    hi |= (b & 0x7f) << 17
    if (b < 0x80) {
      this.pos = pos
      return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint64', start)
    }
    b = bytes[pos++]
    hi |= (b & 0x7f) << 24
    if (b < 0x80) {
      this.pos = pos
      return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint64', start)
    }
    b = bytes[pos++]
    if (b > 0x01) {
      throw new ProtobufError(
        'varint-overflow',
        'Varint exceeds 64-bit (10-byte) maximum length',
        start
      )
    }
    hi |= b << 31
    this.pos = pos
    return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)
  }

  /**
   * Read a strict uint32 varint used for tags and byte lengths. Rejects any
   * value above `0xffff_ffff` (including negative 10-byte length bombs).
   *
   * @param {'tag' | 'length'} kind
   * @returns {number}
   */
  #readStrictUint32(kind) {
    const bytes = this.buf
    const end = this.end
    let pos = this.pos
    if (pos >= end) {
      throw new ProtobufError(
        'truncated',
        `Unexpected end of input while reading ${kind}`,
        pos
      )
    }
    let b = bytes[pos++]
    if (b < 0x80) {
      this.pos = pos
      return b
    }

    const start = pos - 1
    let lo = b & 0x7f

    if (pos >= end) {
      throw new ProtobufError('truncated', `Truncated ${kind} varint`, start)
    }
    b = bytes[pos++]
    lo |= (b & 0x7f) << 7
    if (b < 0x80) {
      this.pos = pos
      return lo >>> 0
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', `Truncated ${kind} varint`, start)
    }
    b = bytes[pos++]
    lo |= (b & 0x7f) << 14
    if (b < 0x80) {
      this.pos = pos
      return lo >>> 0
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', `Truncated ${kind} varint`, start)
    }
    b = bytes[pos++]
    lo |= (b & 0x7f) << 21
    if (b < 0x80) {
      this.pos = pos
      return lo >>> 0
    }

    if (pos >= end) {
      throw new ProtobufError('truncated', `Truncated ${kind} varint`, start)
    }
    b = bytes[pos++]
    lo |= (b & 0x0f) << 28
    let hi = (b & 0x7f) >>> 4
    if (b >= 0x80) {
      for (let i = 5; i < 9; i++) {
        if (pos >= end) {
          throw new ProtobufError(
            'truncated',
            `Truncated ${kind} varint`,
            start
          )
        }
        b = bytes[pos++]
        hi |= b & 0x7f
        if (b < 0x80) break
      }
      if (b >= 0x80) {
        if (pos >= end) {
          throw new ProtobufError(
            'truncated',
            `Truncated ${kind} varint`,
            start
          )
        }
        b = bytes[pos++]
        if (b > 0x01) {
          throw new ProtobufError(
            'varint-overflow',
            'Varint exceeds 64-bit (10-byte) maximum length',
            start
          )
        }
        hi |= b
      }
    }

    this.pos = pos
    if (hi !== 0) {
      if (kind === 'tag') {
        throw new ProtobufError(
          'invalid-tag',
          'Protobuf tag overflows uint32',
          start
        )
      }
      throw new ProtobufError(
        'max-bytes',
        'Length-delimited field length overflows uint32',
        start
      )
    }
    return lo >>> 0
  }

  /**
   * Read the next Protocol Buffers field tag `(fieldNumber << 3) | wireType`.
   *
   * Enforces `maxFields`, rejects field number `0`, rejects wire types `6`/`7`,
   * and rejects uint32 tag overflow.
   *
   * @returns {number}
   */
  readTag() {
    const start = this.pos
    if (this.#fields.count >= this.maxFields) {
      throw new ProtobufError(
        'max-fields',
        `Message exceeds maximum field count of ${this.maxFields}`,
        start
      )
    }
    this.#fields.count++

    const bytes = this.buf
    if (start >= this.end) {
      throw new ProtobufError(
        'truncated',
        'Unexpected end of input while reading tag',
        start
      )
    }
    const b0 = bytes[start]
    if (b0 < 0x80) {
      const wt = b0 & 7
      if (b0 >>> 3 === 0) {
        throw new ProtobufError(
          'invalid-tag',
          'Protobuf field number cannot be 0',
          start
        )
      }
      if (wt > 5 || (!this.allowGroups && (wt === 3 || wt === 4))) {
        throw new ProtobufError(
          'invalid-wire-type',
          `Invalid protobuf wire type: ${wt}`,
          start
        )
      }
      this.pos = start + 1
      return b0
    }

    const t = this.#readStrictUint32('tag')
    if (t >>> 3 === 0) {
      throw new ProtobufError(
        'invalid-tag',
        'Protobuf field number cannot be 0',
        start
      )
    }
    const wt = t & 7
    if (wt > 5 || (!this.allowGroups && (wt === 3 || wt === 4))) {
      throw new ProtobufError(
        'invalid-wire-type',
        `Invalid protobuf wire type: ${wt}`,
        start
      )
    }
    return t
  }

  /**
   * Read a length-delimited byte length prefix with upfront length-bomb checks
   * against both `maxBytes` and `this.end - this.pos`.
   *
   * @returns {number}
   */
  #readLength() {
    const start = this.pos
    const len = this.#readStrictUint32('length')
    if (len > this.maxBytes) {
      throw new ProtobufError(
        'max-bytes',
        `Length-delimited field exceeds maximum byte limit of ${this.maxBytes}`,
        start
      )
    }
    if (len > this.end - this.pos) {
      throw new ProtobufError(
        'truncated',
        'Length-delimited field runs past end of input',
        start
      )
    }
    return len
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
    if (pos >= this.end) {
      throw new ProtobufError(
        'truncated',
        'Unexpected end of input while reading bool',
        pos
      )
    }
    const b0 = this.buf[pos]
    if (b0 < 0x80) {
      this.pos = pos + 1
      return b0 !== 0
    }
    return this.uint64() !== 0n
  }

  /** Read a little-endian unsigned 32-bit fixed integer (`fixed32`). */
  fixed32() {
    const p = this.pos
    if (p + 4 > this.end) {
      throw new ProtobufError(
        'truncated',
        'Fixed32 field runs past end of input',
        p
      )
    }
    const b = this.buf
    this.pos = p + 4
    return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0
  }

  /** Read a little-endian signed 32-bit fixed integer (`sfixed32`). */
  sfixed32() {
    const p = this.pos
    if (p + 4 > this.end) {
      throw new ProtobufError(
        'truncated',
        'Sfixed32 field runs past end of input',
        p
      )
    }
    const b = this.buf
    this.pos = p + 4
    return b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)
  }

  /** Read a little-endian unsigned 64-bit fixed integer (`fixed64`) as `bigint`. */
  fixed64() {
    const p = this.pos
    if (p + 8 > this.end) {
      throw new ProtobufError(
        'truncated',
        'Fixed64 field runs past end of input',
        p
      )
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
      throw new ProtobufError(
        'truncated',
        'Float field runs past end of input',
        p
      )
    }
    this.pos = p + 4
    return this.#getView().getFloat32(p, true)
  }

  /** Read an IEEE 754 little-endian 64-bit double (`double`). */
  double() {
    const p = this.pos
    if (p + 8 > this.end) {
      throw new ProtobufError(
        'truncated',
        'Double field runs past end of input',
        p
      )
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
    const len = this.#readLength()
    const start = this.pos
    const end = start + len
    this.pos = end
    return this.copyBytes
      ? this.buf.slice(start, end)
      : this.buf.subarray(start, end)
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
      throw new ProtobufError(
        'max-depth',
        `Message nesting exceeds maximum depth of ${this.maxDepth}`,
        this.pos
      )
    }
    const len = this.#readLength()
    const savedEnd = this.end
    this.end = this.pos + len
    this.depth++
    return savedEnd
  }

  /**
   * Finish reading a nested message begun with {@link beginSubmessage}.
   *
   * @param {number} savedEnd
   */
  endSubmessage(savedEnd) {
    this.pos = this.end
    this.end = savedEnd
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
      throw new ProtobufError(
        'max-depth',
        `Message nesting exceeds maximum depth of ${this.maxDepth}`,
        this.pos
      )
    }
    const len = this.#readLength()
    const start = this.pos
    const end = start + len
    this.pos = end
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
      this.#fields
    )
    child.depth = this.depth + 1
    return child
  }

  /**
   * Skip a field value of wire type `wt` starting at the current cursor.
   *
   * Handles iterative, bounded `StartGroup` skipping (sharing `maxDepth` and
   * `maxFields`), upfront length-bomb checks, and rejects invalid wire types.
   *
   * @param {number} wt
   * @param {number} [expectedFieldNo=0]
   */
  skip(wt, expectedFieldNo = 0) {
    switch (wt) {
      case WireType.Varint: {
        this.#readVarint32Raw()
        return
      }
      case WireType.Fixed64: {
        if (this.pos + 8 > this.end) {
          throw new ProtobufError(
            'truncated',
            'Fixed64 field runs past end of input',
            this.pos
          )
        }
        this.pos += 8
        return
      }
      case WireType.Bytes: {
        const len = this.#readLength()
        this.pos += len
        return
      }
      case WireType.Fixed32: {
        if (this.pos + 4 > this.end) {
          throw new ProtobufError(
            'truncated',
            'Fixed32 field runs past end of input',
            this.pos
          )
        }
        this.pos += 4
        return
      }
      case WireType.StartGroup: {
        if (!this.allowGroups) {
          throw new ProtobufError(
            'invalid-wire-type',
            'Protobuf groups are disallowed',
            this.pos
          )
        }
        if (this.depth >= this.maxDepth) {
          throw new ProtobufError(
            'max-depth',
            `Group nesting exceeds maximum depth of ${this.maxDepth}`,
            this.pos
          )
        }
        /** @type {number[]} */
        const groupStack = [expectedFieldNo]
        while (groupStack.length > 0) {
          if (this.pos >= this.end) {
            throw new ProtobufError(
              'truncated',
              'Unterminated protobuf group',
              this.pos
            )
          }
          const t = this.readTag()
          const fn = t >>> 3
          const innerWt = t & 7
          if (innerWt === WireType.EndGroup) {
            const expected = groupStack.pop()
            if (expected !== 0 && fn !== expected) {
              throw new ProtobufError(
                'invalid-wire-type',
                'Mismatched EndGroup field number',
                this.pos
              )
            }
          } else if (innerWt === WireType.StartGroup) {
            if (this.depth + groupStack.length >= this.maxDepth) {
              throw new ProtobufError(
                'max-depth',
                `Group nesting exceeds maximum depth of ${this.maxDepth}`,
                this.pos
              )
            }
            groupStack.push(fn)
          } else if (innerWt === WireType.Varint) {
            this.#readVarint32Raw()
          } else if (innerWt === WireType.Fixed64) {
            if (this.pos + 8 > this.end) {
              throw new ProtobufError(
                'truncated',
                'Fixed64 field runs past end of input',
                this.pos
              )
            }
            this.pos += 8
          } else if (innerWt === WireType.Bytes) {
            const len = this.#readLength()
            this.pos += len
          } else if (innerWt === WireType.Fixed32) {
            if (this.pos + 4 > this.end) {
              throw new ProtobufError(
                'truncated',
                'Fixed32 field runs past end of input',
                this.pos
              )
            }
            this.pos += 4
          }
        }
        return
      }
      case WireType.EndGroup: {
        throw new ProtobufError(
          'invalid-wire-type',
          'Unexpected EndGroup wire type',
          this.pos
        )
      }
      default: {
        throw new ProtobufError(
          'invalid-wire-type',
          `Invalid protobuf wire type: ${wt}`,
          this.pos
        )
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

  /**
   * Decode a packed `int32` repeated field into `out`.
   *
   * @param {number[]} [out=[]]
   * @returns {number[]}
   */
  packedInt32(out = []) {
    const len = this.#readLength()
    const targetEnd = this.pos + len
    const savedEnd = this.end
    this.end = targetEnd
    const limit = this.maxRepeatedLength
    try {
      while (this.pos < targetEnd) {
        if (out.length >= limit) {
          throw new ProtobufError(
            'max-repeated',
            `Repeated field exceeds maximum length of ${limit}`,
            this.pos
          )
        }
        out.push(this.#readVarint32Raw() | 0)
      }
    } finally {
      this.end = savedEnd
    }
    return out
  }

  /**
   * Decode a packed `uint32` repeated field into `out`.
   *
   * @param {number[]} [out=[]]
   * @returns {number[]}
   */
  packedUint32(out = []) {
    const len = this.#readLength()
    const targetEnd = this.pos + len
    const savedEnd = this.end
    this.end = targetEnd
    const limit = this.maxRepeatedLength
    try {
      while (this.pos < targetEnd) {
        if (out.length >= limit) {
          throw new ProtobufError(
            'max-repeated',
            `Repeated field exceeds maximum length of ${limit}`,
            this.pos
          )
        }
        out.push(this.#readVarint32Raw())
      }
    } finally {
      this.end = savedEnd
    }
    return out
  }

  /**
   * Decode a packed `sint32` repeated field into `out`.
   *
   * @param {number[]} [out=[]]
   * @returns {number[]}
   */
  packedSint32(out = []) {
    const len = this.#readLength()
    const targetEnd = this.pos + len
    const savedEnd = this.end
    this.end = targetEnd
    const limit = this.maxRepeatedLength
    try {
      while (this.pos < targetEnd) {
        if (out.length >= limit) {
          throw new ProtobufError(
            'max-repeated',
            `Repeated field exceeds maximum length of ${limit}`,
            this.pos
          )
        }
        out.push(zigzagDecode32(this.#readVarint32Raw()))
      }
    } finally {
      this.end = savedEnd
    }
    return out
  }

  /**
   * Decode a packed `int64` repeated field into `out`.
   *
   * @param {bigint[]} [out=[]]
   * @returns {bigint[]}
   */
  packedInt64(out = []) {
    const len = this.#readLength()
    const targetEnd = this.pos + len
    const savedEnd = this.end
    this.end = targetEnd
    const limit = this.maxRepeatedLength
    try {
      while (this.pos < targetEnd) {
        if (out.length >= limit) {
          throw new ProtobufError(
            'max-repeated',
            `Repeated field exceeds maximum length of ${limit}`,
            this.pos
          )
        }
        out.push(BigInt.asIntN(64, this.uint64()))
      }
    } finally {
      this.end = savedEnd
    }
    return out
  }

  /**
   * Decode a packed `uint64` repeated field into `out`.
   *
   * @param {bigint[]} [out=[]]
   * @returns {bigint[]}
   */
  packedUint64(out = []) {
    const len = this.#readLength()
    const targetEnd = this.pos + len
    const savedEnd = this.end
    this.end = targetEnd
    const limit = this.maxRepeatedLength
    try {
      while (this.pos < targetEnd) {
        if (out.length >= limit) {
          throw new ProtobufError(
            'max-repeated',
            `Repeated field exceeds maximum length of ${limit}`,
            this.pos
          )
        }
        out.push(this.uint64())
      }
    } finally {
      this.end = savedEnd
    }
    return out
  }

  /**
   * Decode a packed `sint64` repeated field into `out`.
   *
   * @param {bigint[]} [out=[]]
   * @returns {bigint[]}
   */
  packedSint64(out = []) {
    const len = this.#readLength()
    const targetEnd = this.pos + len
    const savedEnd = this.end
    this.end = targetEnd
    const limit = this.maxRepeatedLength
    try {
      while (this.pos < targetEnd) {
        if (out.length >= limit) {
          throw new ProtobufError(
            'max-repeated',
            `Repeated field exceeds maximum length of ${limit}`,
            this.pos
          )
        }
        out.push(zigzagDecode64(this.uint64()))
      }
    } finally {
      this.end = savedEnd
    }
    return out
  }

  /**
   * Decode a packed `bool` repeated field into `out`.
   *
   * @param {boolean[]} [out=[]]
   * @returns {boolean[]}
   */
  packedBool(out = []) {
    const len = this.#readLength()
    const targetEnd = this.pos + len
    const savedEnd = this.end
    this.end = targetEnd
    const limit = this.maxRepeatedLength
    try {
      while (this.pos < targetEnd) {
        if (out.length >= limit) {
          throw new ProtobufError(
            'max-repeated',
            `Repeated field exceeds maximum length of ${limit}`,
            this.pos
          )
        }
        out.push(this.bool())
      }
    } finally {
      this.end = savedEnd
    }
    return out
  }

  /**
   * Decode a packed `fixed32` repeated field into `out`.
   *
   * @param {number[]} [out=[]]
   * @returns {number[]}
   */
  packedFixed32(out = []) {
    const len = this.#readLength()
    if ((len & 3) !== 0) {
      throw new ProtobufError(
        'truncated',
        'Packed fixed32 byte length is not a multiple of 4',
        this.pos
      )
    }
    const count = len >>> 2
    if (out.length + count > this.maxRepeatedLength) {
      throw new ProtobufError(
        'max-repeated',
        `Repeated field exceeds maximum length of ${this.maxRepeatedLength}`,
        this.pos
      )
    }
    const b = this.buf
    let p = this.pos
    const targetEnd = p + len
    while (p < targetEnd) {
      out.push(
        (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0
      )
      p += 4
    }
    this.pos = targetEnd
    return out
  }

  /**
   * Decode a packed `sfixed32` repeated field into `out`.
   *
   * @param {number[]} [out=[]]
   * @returns {number[]}
   */
  packedSfixed32(out = []) {
    const len = this.#readLength()
    if ((len & 3) !== 0) {
      throw new ProtobufError(
        'truncated',
        'Packed sfixed32 byte length is not a multiple of 4',
        this.pos
      )
    }
    const count = len >>> 2
    if (out.length + count > this.maxRepeatedLength) {
      throw new ProtobufError(
        'max-repeated',
        `Repeated field exceeds maximum length of ${this.maxRepeatedLength}`,
        this.pos
      )
    }
    const b = this.buf
    let p = this.pos
    const targetEnd = p + len
    while (p < targetEnd) {
      out.push(b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24))
      p += 4
    }
    this.pos = targetEnd
    return out
  }

  /**
   * Decode a packed `fixed64` repeated field into `out`.
   *
   * @param {bigint[]} [out=[]]
   * @returns {bigint[]}
   */
  packedFixed64(out = []) {
    const len = this.#readLength()
    if ((len & 7) !== 0) {
      throw new ProtobufError(
        'truncated',
        'Packed fixed64 byte length is not a multiple of 8',
        this.pos
      )
    }
    const count = len >>> 3
    if (out.length + count > this.maxRepeatedLength) {
      throw new ProtobufError(
        'max-repeated',
        `Repeated field exceeds maximum length of ${this.maxRepeatedLength}`,
        this.pos
      )
    }
    const targetEnd = this.pos + len
    while (this.pos < targetEnd) {
      out.push(this.fixed64())
    }
    return out
  }

  /**
   * Decode a packed `sfixed64` repeated field into `out`.
   *
   * @param {bigint[]} [out=[]]
   * @returns {bigint[]}
   */
  packedSfixed64(out = []) {
    const len = this.#readLength()
    if ((len & 7) !== 0) {
      throw new ProtobufError(
        'truncated',
        'Packed sfixed64 byte length is not a multiple of 8',
        this.pos
      )
    }
    const count = len >>> 3
    if (out.length + count > this.maxRepeatedLength) {
      throw new ProtobufError(
        'max-repeated',
        `Repeated field exceeds maximum length of ${this.maxRepeatedLength}`,
        this.pos
      )
    }
    const targetEnd = this.pos + len
    while (this.pos < targetEnd) {
      out.push(BigInt.asIntN(64, this.fixed64()))
    }
    return out
  }

  /**
   * Decode a packed `float` repeated field into `out`.
   *
   * @param {number[]} [out=[]]
   * @returns {number[]}
   */
  packedFloat(out = []) {
    const len = this.#readLength()
    if ((len & 3) !== 0) {
      throw new ProtobufError(
        'truncated',
        'Packed float byte length is not a multiple of 4',
        this.pos
      )
    }
    const count = len >>> 2
    if (out.length + count > this.maxRepeatedLength) {
      throw new ProtobufError(
        'max-repeated',
        `Repeated field exceeds maximum length of ${this.maxRepeatedLength}`,
        this.pos
      )
    }
    const view = this.#getView()
    let p = this.pos
    const targetEnd = p + len
    while (p < targetEnd) {
      out.push(view.getFloat32(p, true))
      p += 4
    }
    this.pos = targetEnd
    return out
  }

  /**
   * Decode a packed `double` repeated field into `out`.
   *
   * @param {number[]} [out=[]]
   * @returns {number[]}
   */
  packedDouble(out = []) {
    const len = this.#readLength()
    if ((len & 7) !== 0) {
      throw new ProtobufError(
        'truncated',
        'Packed double byte length is not a multiple of 8',
        this.pos
      )
    }
    const count = len >>> 3
    if (out.length + count > this.maxRepeatedLength) {
      throw new ProtobufError(
        'max-repeated',
        `Repeated field exceeds maximum length of ${this.maxRepeatedLength}`,
        this.pos
      )
    }
    const view = this.#getView()
    let p = this.pos
    const targetEnd = p + len
    while (p < targetEnd) {
      out.push(view.getFloat64(p, true))
      p += 8
    }
    this.pos = targetEnd
    return out
  }
}
