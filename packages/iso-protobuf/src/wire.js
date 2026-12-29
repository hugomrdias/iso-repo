/**
 * Ultra-thin, zero-dependency Protocol Buffers low-level wire primitives.
 *
 * Implements base-128 varints (strict <=10-byte limit, native `BigInt` for
 * 64-bit values with zero `BigInt` math in byte loops), ZigZag 32/64-bit
 * encoding/decoding, tag helpers, and bounded iterative field skipping.
 *
 * @see https://protobuf.dev/programming-guides/encoding/
 * @module
 */

import { fail } from './errors.js'

/**
 * @import { SkipFieldOptions, Varint32Result, Varint64Result, WireTypeValue } from './types.js'
 */

/**
 * Protocol Buffers wire type constants (0..5). Wire types 6 and 7 are invalid.
 */
export const WireType = Object.freeze({
  /** Varint: int32, int64, uint32, uint64, sint32, sint64, bool, enum. */
  Varint: /** @type {0} */ (0),
  /** 64-bit little-endian: fixed64, sfixed64, double. */
  Fixed64: /** @type {1} */ (1),
  /** Length-delimited: string, bytes, embedded messages, packed repeated fields. */
  Bytes: /** @type {2} */ (2),
  /** Proto2/editions start group (deprecated). */
  StartGroup: /** @type {3} */ (3),
  /** Proto2/editions end group (deprecated). */
  EndGroup: /** @type {4} */ (4),
  /** 32-bit little-endian: fixed32, sfixed32, float. */
  Fixed32: /** @type {5} */ (5),
})

/** Maximum valid Protocol Buffers field number (`2^29 - 1`). */
export const MAX_FIELD_NUMBER = 0x1fff_ffff

const MIN_INT32 = -0x8000_0000
const MAX_INT32 = 0x7fff_ffff
const MAX_UINT32 = 0xffff_ffff
const MIN_INT64 = -0x8000_0000_0000_0000n
const MAX_INT64 = 0x7fff_ffff_ffff_ffffn
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn

// Synchronous side-channel for split 32-bit varint decoding (zero extra allocations).
let lastHi = 0
let lastNext = 0

/**
 * Shared multi-byte base-128 varint decoder (`offset` points to byte 0 with
 * `bytes[offset] >= 0x80`). Sets `lastHi` and `lastNext`, returning `lo >>> 0`.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 * @returns {number}
 */
function readVarintMulti(bytes, offset, end) {
  let pos = offset + 1
  let lo = bytes[offset] & 0x7f
  let hi = 0
  for (let i = 1; i < 10; i++) {
    if (pos >= end) fail('ERR_PROTOBUF_TRUNCATED', 'Truncated varint', offset)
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
          offset
        )
      }
      hi |= b << 31
    }
    if (b < 0x80) {
      lastHi = hi >>> 0
      lastNext = pos
      return lo >>> 0
    }
  }
  fail(
    'ERR_PROTOBUF_VARINT_OVERFLOW',
    'Varint exceeds 64-bit (10-byte) maximum length',
    offset
  )
}

/**
 * Encode a field number (`1..536870911`) and wire type (`0..5`) into an
 * unsigned 32-bit Protocol Buffers tag.
 *
 * @param {number} fieldNum
 * @param {WireTypeValue} wt
 * @returns {number}
 */
export function tag(fieldNum, wt) {
  if (
    !Number.isInteger(fieldNum) ||
    fieldNum < 1 ||
    fieldNum > MAX_FIELD_NUMBER
  ) {
    fail(
      'ERR_PROTOBUF_INVALID_TAG',
      'Protobuf field number must be an integer between 1 and 536870911'
    )
  }
  if (!Number.isInteger(wt) || wt < 0 || wt > 5) {
    fail('ERR_PROTOBUF_INVALID_WIRE_TYPE', `Invalid protobuf wire type: ${wt}`)
  }
  return ((fieldNum << 3) | wt) >>> 0
}

/**
 * Extract the wire type (`0..7`) from a decoded protobuf tag.
 *
 * @param {number} tagValue
 * @returns {number}
 */
export function wireType(tagValue) {
  return tagValue & 7
}

/**
 * Extract the field number from a decoded protobuf tag.
 *
 * @param {number} tagValue
 * @returns {number}
 */
export function fieldNumber(tagValue) {
  return tagValue >>> 3
}

/**
 * ZigZag-encode a signed 32-bit integer (`sint32`) into an unsigned 32-bit integer.
 *
 * @param {number} value
 * @returns {number}
 */
export function zigzagEncode32(value) {
  if (!Number.isInteger(value) || value < MIN_INT32 || value > MAX_INT32) {
    fail(
      'ERR_PROTOBUF_INVALID_VALUE',
      'sint32 value must be a signed 32-bit integer'
    )
  }
  return ((value << 1) ^ (value >> 31)) >>> 0
}

/**
 * ZigZag-decode an unsigned 32-bit integer back into a signed 32-bit integer (`sint32`).
 *
 * @param {number} value
 * @returns {number}
 */
export function zigzagDecode32(value) {
  return (value >>> 1) ^ -(value & 1)
}

/**
 * ZigZag-encode a signed 64-bit `bigint` (`sint64`) into an unsigned 64-bit `bigint`.
 *
 * @param {bigint} value
 * @returns {bigint}
 */
export function zigzagEncode64(value) {
  if (typeof value !== 'bigint' || value < MIN_INT64 || value > MAX_INT64) {
    fail(
      'ERR_PROTOBUF_INVALID_VALUE',
      'sint64 value must be a signed 64-bit bigint'
    )
  }
  return BigInt.asUintN(64, (value << 1n) ^ (value >> 63n))
}

/**
 * ZigZag-decode an unsigned 64-bit `bigint` back into a signed 64-bit `bigint` (`sint64`).
 *
 * @param {bigint} value
 * @returns {bigint}
 */
export function zigzagDecode64(value) {
  if (typeof value !== 'bigint' || value < 0n || value > MAX_UINT64) {
    fail(
      'ERR_PROTOBUF_INVALID_VALUE',
      'sint64 encoded value must be an unsigned 64-bit bigint'
    )
  }
  return (value >> 1n) ^ -(value & 1n)
}

/**
 * Fast unsigned 32-bit varint length (`0..0xffffffff`).
 *
 * @param {number} v
 * @returns {number}
 */
export function varintLengthUint32(v) {
  if (v < 0x80) return 1
  if (v < 0x4000) return 2
  if (v < 0x20_0000) return 3
  if (v < 0x1000_0000) return 4
  return 5
}

/**
 * Fast unsigned 64-bit varint length from high 32-bit word (`hi > 0`).
 *
 * @param {number} hi
 * @returns {number}
 */
export function varintLengthHi32(hi) {
  if (hi < 0x8) return 5
  if (hi < 0x400) return 6
  if (hi < 0x2_0000) return 7
  if (hi < 0x100_0000) return 8
  if (hi < 0x8000_0000) return 9
  return 10
}

/**
 * Compute the base-128 varint encoded byte length of a `number` or `bigint`.
 *
 * Negative `int32` / `int64` values encode as 10-byte two's-complement varints
 * per the Protocol Buffers specification.
 *
 * @param {number | bigint} value
 * @returns {number} Encoded byte length in `1..10`.
 */
export function varintLength(value) {
  if (typeof value === 'bigint') {
    if (value < MIN_INT64 || value > MAX_UINT64) {
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
        'Varint bigint must be within 64-bit integer range'
      )
    }
    if (value < 0n) return 10
    if (value <= 0xffff_ffffn) return varintLengthUint32(Number(value))
    return varintLengthHi32(Number(value >> 32n))
  }
  if (!Number.isSafeInteger(value) || value < MIN_INT32) {
    fail(
      'ERR_PROTOBUF_INVALID_VALUE',
      'Varint number must be a safe integer >= -2^31'
    )
  }
  if (value < 0) return 10
  if (value <= MAX_UINT32) return varintLengthUint32(value)
  return varintLengthHi32(Math.floor(value / 0x1_0000_0000))
}

/**
 * Read a base-128 varint at `offset` and return its low 32 bits as an unsigned
 * 32-bit integer (`uint32`), along with `nextOffset`.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @param {number} [end=bytes.length]
 * @returns {Varint32Result}
 */
export function readVarint32(bytes, offset = 0, end = bytes.length) {
  if (offset >= end) {
    fail(
      'ERR_PROTOBUF_TRUNCATED',
      'Unexpected end of input while reading varint',
      offset
    )
  }
  const b = bytes[offset]
  if (b < 0x80) return { value: b, nextOffset: offset + 1 }
  return { value: readVarintMulti(bytes, offset, end), nextOffset: lastNext }
}

/**
 * Read a base-128 unsigned 64-bit varint at `offset` as a native `bigint`,
 * along with `nextOffset`.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @param {number} [end=bytes.length]
 * @returns {Varint64Result}
 */
export function readVarint64(bytes, offset = 0, end = bytes.length) {
  if (offset >= end) {
    fail(
      'ERR_PROTOBUF_TRUNCATED',
      'Unexpected end of input while reading varint64',
      offset
    )
  }
  const b = bytes[offset]
  if (b < 0x80) return { value: BigInt(b), nextOffset: offset + 1 }
  const lo = readVarintMulti(bytes, offset, end)
  return {
    value: lastHi === 0 ? BigInt(lo) : (BigInt(lastHi) << 32n) | BigInt(lo),
    nextOffset: lastNext,
  }
}

/**
 * Write an unsigned 32-bit integer (`0..0xffffffff`) as a base-128 varint into
 * `target` at `offset`, returning the next byte offset.
 *
 * @param {Uint8Array} target
 * @param {number} offset
 * @param {number} value
 * @returns {number}
 */
export function writeVarint32(target, offset, value) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
    fail(
      'ERR_PROTOBUF_INVALID_VALUE',
      'writeVarint32 requires an unsigned 32-bit integer',
      offset
    )
  }
  if (offset < 0 || offset + varintLengthUint32(value) > target.length) {
    fail(
      'ERR_PROTOBUF_TRUNCATED',
      'Target buffer is too small for varint32',
      offset
    )
  }
  let v = value >>> 0
  let p = offset
  while (v > 0x7f) {
    target[p++] = (v & 0x7f) | 0x80
    v >>>= 7
  }
  target[p++] = v
  return p
}

/**
 * Write a 64-bit `bigint` (`-2^63..2^64-1`, signed values encoded as 10-byte
 * two's-complement) as a base-128 varint into `target` at `offset`, returning
 * the next byte offset.
 *
 * @param {Uint8Array} target
 * @param {number} offset
 * @param {bigint} value
 * @returns {number}
 */
export function writeVarint64(target, offset, value) {
  if (typeof value !== 'bigint' || value < MIN_INT64 || value > MAX_UINT64) {
    fail(
      'ERR_PROTOBUF_INVALID_VALUE',
      'writeVarint64 requires a 64-bit bigint',
      offset
    )
  }
  const u = value < 0n ? BigInt.asUintN(64, value) : value
  const lo = Number(u & 0xffff_ffffn)
  const hi = Number(u >> 32n)
  if (hi === 0) return writeVarint32(target, offset, lo)

  if (offset < 0 || offset + varintLengthHi32(hi) > target.length) {
    fail(
      'ERR_PROTOBUF_TRUNCATED',
      'Target buffer is too small for varint64',
      offset
    )
  }

  let p = offset
  target[p++] = (lo & 0x7f) | 0x80
  target[p++] = ((lo >>> 7) & 0x7f) | 0x80
  target[p++] = ((lo >>> 14) & 0x7f) | 0x80
  target[p++] = ((lo >>> 21) & 0x7f) | 0x80
  let h = hi >>> 3
  const b4 = (lo >>> 28) | ((hi & 0x07) << 4)
  if (h === 0) {
    target[p++] = b4
    return p
  }
  target[p++] = b4 | 0x80
  while (h > 0x7f) {
    target[p++] = (h & 0x7f) | 0x80
    h >>>= 7
  }
  target[p++] = h
  return p
}

/**
 * Scan a strict uint32 tag at `offset` (validating field number != 0,
 * uint32 range, and valid wire type 0..5).
 *
 * @internal
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 * @returns {Varint32Result}
 */
export function readStrictTag(bytes, offset, end) {
  if (offset >= end) {
    fail(
      'ERR_PROTOBUF_TRUNCATED',
      'Unexpected end of input while reading tag',
      offset
    )
  }
  const b0 = bytes[offset]
  let tagNum
  let nextOffset
  if (b0 < 0x80) {
    tagNum = b0
    nextOffset = offset + 1
  } else {
    tagNum = readVarintMulti(bytes, offset, end)
    if (lastHi !== 0)
      fail('ERR_PROTOBUF_INVALID_TAG', 'Protobuf tag overflows uint32', offset)
    nextOffset = lastNext
  }
  if (tagNum >>> 3 === 0) {
    fail(
      'ERR_PROTOBUF_INVALID_TAG',
      'Protobuf field number cannot be 0',
      offset
    )
  }
  const wt = tagNum & 7
  if (wt > 5)
    fail(
      'ERR_PROTOBUF_INVALID_WIRE_TYPE',
      `Invalid protobuf wire type: ${wt}`,
      offset
    )
  return { value: tagNum, nextOffset }
}

/**
 * Skip a single non-group scalar/length-delimited field value at `offset`.
 *
 * @internal
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 * @param {number} wt
 * @returns {number}
 */
export function skipScalarField(bytes, offset, end, wt) {
  if (wt === WireType.Varint) return readVarint32(bytes, offset, end).nextOffset
  if (wt === WireType.Fixed64) {
    if (offset + 8 > end) {
      fail(
        'ERR_PROTOBUF_TRUNCATED',
        'Fixed64 field runs past end of input',
        offset
      )
    }
    return offset + 8
  }
  if (wt === WireType.Bytes) {
    const lenRes = readVarint64(bytes, offset, end)
    const start = lenRes.nextOffset
    if (lenRes.value > BigInt(end - start)) {
      fail(
        'ERR_PROTOBUF_TRUNCATED',
        'Length-delimited field runs past end of input',
        offset
      )
    }
    return start + Number(lenRes.value)
  }
  if (wt === WireType.Fixed32) {
    if (offset + 4 > end) {
      fail(
        'ERR_PROTOBUF_TRUNCATED',
        'Fixed32 field runs past end of input',
        offset
      )
    }
    return offset + 4
  }
  fail(
    'ERR_PROTOBUF_INVALID_WIRE_TYPE',
    `Invalid protobuf wire type: ${wt}`,
    offset
  )
}

/**
 * Skip a single Protocol Buffers field value starting at `offset` (immediately
 * after the field's tag), returning the byte offset immediately after the field.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} wt
 * @param {SkipFieldOptions} [options]
 * @returns {number}
 */
export function skipField(bytes, offset, wt, options) {
  const end = options?.end ?? bytes.length
  const maxDepth = options?.maxDepth ?? 64

  if (wt === WireType.EndGroup) {
    fail(
      'ERR_PROTOBUF_INVALID_WIRE_TYPE',
      'Unexpected EndGroup wire type',
      offset
    )
  }
  if (wt !== WireType.StartGroup) return skipScalarField(bytes, offset, end, wt)
  if (maxDepth < 1) {
    fail(
      'ERR_PROTOBUF_MAX_DEPTH',
      'Group nesting exceeds maximum depth',
      offset
    )
  }

  /** @type {number[]} */
  const groupStack = [options?.fieldNumber ?? 0]
  let pos = offset
  while (groupStack.length > 0) {
    if (pos >= end)
      fail('ERR_PROTOBUF_TRUNCATED', 'Unterminated protobuf group', pos)
    const t = readStrictTag(bytes, pos, end)
    pos = t.nextOffset
    const fn = t.value >>> 3
    const innerWt = t.value & 7
    if (innerWt === WireType.EndGroup) {
      const expected = groupStack.pop()
      if (expected !== 0 && fn !== expected) {
        fail(
          'ERR_PROTOBUF_INVALID_WIRE_TYPE',
          'Mismatched EndGroup field number',
          pos
        )
      }
    } else if (innerWt === WireType.StartGroup) {
      if (groupStack.length >= maxDepth) {
        fail(
          'ERR_PROTOBUF_MAX_DEPTH',
          'Group nesting exceeds maximum depth',
          pos
        )
      }
      groupStack.push(fn)
    } else {
      pos = skipScalarField(bytes, pos, end, innerWt)
    }
  }
  return pos
}
