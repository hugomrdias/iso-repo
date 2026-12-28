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

import { ProtobufError } from './errors.js'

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
    throw new ProtobufError(
      'invalid-tag',
      'Protobuf field number must be an integer between 1 and 536870911'
    )
  }
  if (!Number.isInteger(wt) || wt < 0 || wt > 5) {
    throw new ProtobufError(
      'invalid-wire-type',
      `Invalid protobuf wire type: ${wt}`
    )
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
    throw new ProtobufError(
      'invalid-value',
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
    throw new ProtobufError(
      'invalid-value',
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
    throw new ProtobufError(
      'invalid-value',
      'sint64 encoded value must be an unsigned 64-bit bigint'
    )
  }
  return (value >> 1n) ^ -(value & 1n)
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
      throw new ProtobufError(
        'invalid-value',
        'Varint bigint must be within 64-bit integer range'
      )
    }
    if (value < 0n) return 10
    if (value <= 0xffff_ffffn) {
      return varintLengthUint32(Number(value))
    }
    const hi = Number(value >> 32n)
    if (hi < 0x8) return 5
    if (hi < 0x400) return 6
    if (hi < 0x2_0000) return 7
    if (hi < 0x100_0000) return 8
    if (hi < 0x8000_0000) return 9
    return 10
  }
  if (!Number.isSafeInteger(value) || value < MIN_INT32) {
    throw new ProtobufError(
      'invalid-value',
      'Varint number must be a safe integer >= -2^31'
    )
  }
  if (value < 0) return 10
  if (value <= MAX_UINT32) return varintLengthUint32(value)
  if (value < 0x8_0000_0000) return 5
  if (value < 0x400_0000_0000) return 6
  if (value < 0x2_0000_0000_0000) return 7
  return 8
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
 * Read a base-128 varint at `offset` and return its low 32 bits as an unsigned
 * 32-bit integer (`uint32`), along with `nextOffset`.
 *
 * Handles up to 10-byte two's-complement sign-extended varints (e.g. negative
 * `int32`), while strictly rejecting truncated or overlong (>10-byte / bit-64
 * overflow) varints.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @param {number} [end=bytes.length]
 * @returns {Varint32Result}
 */
export function readVarint32(bytes, offset = 0, end = bytes.length) {
  if (offset >= end) {
    throw new ProtobufError(
      'truncated',
      'Unexpected end of input while reading varint',
      offset
    )
  }

  let b = bytes[offset]
  if (b < 0x80) {
    return { value: b, nextOffset: offset + 1 }
  }

  let pos = offset + 1
  let lo = b & 0x7f

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint', offset)
  }
  b = bytes[pos++]
  lo |= (b & 0x7f) << 7
  if (b < 0x80) return { value: lo >>> 0, nextOffset: pos }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint', offset)
  }
  b = bytes[pos++]
  lo |= (b & 0x7f) << 14
  if (b < 0x80) return { value: lo >>> 0, nextOffset: pos }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint', offset)
  }
  b = bytes[pos++]
  lo |= (b & 0x7f) << 21
  if (b < 0x80) return { value: lo >>> 0, nextOffset: pos }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint', offset)
  }
  b = bytes[pos++]
  lo |= (b & 0x0f) << 28
  if (b < 0x80) return { value: lo >>> 0, nextOffset: pos }

  // Bytes 5..9 (valid for 64-bit / sign-extended negative int32 varints).
  for (let i = 5; i < 9; i++) {
    if (pos >= end) {
      throw new ProtobufError('truncated', 'Truncated varint', offset)
    }
    b = bytes[pos++]
    if (b < 0x80) return { value: lo >>> 0, nextOffset: pos }
  }

  // 10th byte: only bit 0 is valid in 64-bit protobuf varints.
  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint', offset)
  }
  b = bytes[pos++]
  if (b > 0x01) {
    throw new ProtobufError(
      'varint-overflow',
      'Varint exceeds 64-bit (10-byte) maximum length',
      offset
    )
  }
  return { value: lo >>> 0, nextOffset: pos }
}

/**
 * Read a base-128 unsigned 64-bit varint at `offset` as a native `bigint`,
 * along with `nextOffset`.
 *
 * Uses split 32-bit `(lo, hi)` arithmetic with zero intermediate `BigInt`
 * allocations, and rejects truncated or overlong (>10-byte / 10th byte > `0x01`)
 * varints.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @param {number} [end=bytes.length]
 * @returns {Varint64Result}
 */
export function readVarint64(bytes, offset = 0, end = bytes.length) {
  if (offset >= end) {
    throw new ProtobufError(
      'truncated',
      'Unexpected end of input while reading varint64',
      offset
    )
  }

  let b = bytes[offset]
  if (b < 0x80) {
    return { value: BigInt(b), nextOffset: offset + 1 }
  }

  let pos = offset + 1
  let lo = b & 0x7f

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint64', offset)
  }
  b = bytes[pos++]
  lo |= (b & 0x7f) << 7
  if (b < 0x80) return { value: BigInt(lo >>> 0), nextOffset: pos }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint64', offset)
  }
  b = bytes[pos++]
  lo |= (b & 0x7f) << 14
  if (b < 0x80) return { value: BigInt(lo >>> 0), nextOffset: pos }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint64', offset)
  }
  b = bytes[pos++]
  lo |= (b & 0x7f) << 21
  if (b < 0x80) return { value: BigInt(lo >>> 0), nextOffset: pos }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint64', offset)
  }
  b = bytes[pos++]
  lo |= (b & 0x0f) << 28
  let hi = (b & 0x7f) >>> 4
  if (b < 0x80) {
    return {
      value:
        hi === 0
          ? BigInt(lo >>> 0)
          : (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0),
      nextOffset: pos,
    }
  }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint64', offset)
  }
  b = bytes[pos++]
  hi |= (b & 0x7f) << 3
  if (b < 0x80) {
    return {
      value: (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0),
      nextOffset: pos,
    }
  }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint64', offset)
  }
  b = bytes[pos++]
  hi |= (b & 0x7f) << 10
  if (b < 0x80) {
    return {
      value: (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0),
      nextOffset: pos,
    }
  }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint64', offset)
  }
  b = bytes[pos++]
  hi |= (b & 0x7f) << 17
  if (b < 0x80) {
    return {
      value: (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0),
      nextOffset: pos,
    }
  }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint64', offset)
  }
  b = bytes[pos++]
  hi |= (b & 0x7f) << 24
  if (b < 0x80) {
    return {
      value: (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0),
      nextOffset: pos,
    }
  }

  if (pos >= end) {
    throw new ProtobufError('truncated', 'Truncated varint64', offset)
  }
  b = bytes[pos++]
  if (b > 0x01) {
    throw new ProtobufError(
      'varint-overflow',
      'Varint exceeds 64-bit (10-byte) maximum length',
      offset
    )
  }
  hi |= b << 31
  return {
    value: (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0),
    nextOffset: pos,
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
    throw new ProtobufError(
      'invalid-value',
      'writeVarint32 requires an unsigned 32-bit integer',
      offset
    )
  }
  const needed = varintLengthUint32(value)
  if (offset < 0 || offset + needed > target.length) {
    throw new ProtobufError(
      'truncated',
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
    throw new ProtobufError(
      'invalid-value',
      'writeVarint64 requires a 64-bit bigint',
      offset
    )
  }
  const u = value < 0n ? BigInt.asUintN(64, value) : value
  const lo = Number(u & 0xffff_ffffn)
  const hi = Number(u >> 32n)

  if (hi === 0) {
    return writeVarint32(target, offset, lo)
  }

  let needed = 5
  if (hi >= 0x8000_0000) needed = 10
  else if (hi >= 0x100_0000) needed = 9
  else if (hi >= 0x2_0000) needed = 8
  else if (hi >= 0x400) needed = 7
  else if (hi >= 0x8) needed = 6

  if (offset < 0 || offset + needed > target.length) {
    throw new ProtobufError(
      'truncated',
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
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 * @returns {Varint32Result}
 */
function readStrictTag(bytes, offset, end) {
  if (offset >= end) {
    throw new ProtobufError(
      'truncated',
      'Unexpected end of input while reading tag',
      offset
    )
  }
  const b0 = bytes[offset]
  if (b0 < 0x80) {
    const wt = b0 & 7
    if (b0 >>> 3 === 0) {
      throw new ProtobufError(
        'invalid-tag',
        'Protobuf field number cannot be 0',
        offset
      )
    }
    if (wt > 5) {
      throw new ProtobufError(
        'invalid-wire-type',
        `Invalid protobuf wire type: ${wt}`,
        offset
      )
    }
    return { value: b0, nextOffset: offset + 1 }
  }
  const res = readVarint64(bytes, offset, end)
  if (res.value > 0xffff_ffffn) {
    throw new ProtobufError(
      'invalid-tag',
      'Protobuf tag overflows uint32',
      offset
    )
  }
  const tagNum = Number(res.value)
  if (tagNum >>> 3 === 0) {
    throw new ProtobufError(
      'invalid-tag',
      'Protobuf field number cannot be 0',
      offset
    )
  }
  const wt = tagNum & 7
  if (wt > 5) {
    throw new ProtobufError(
      'invalid-wire-type',
      `Invalid protobuf wire type: ${wt}`,
      offset
    )
  }
  return { value: tagNum, nextOffset: res.nextOffset }
}

/**
 * Skip a single Protocol Buffers field value starting at `offset` (immediately
 * after the field's tag), returning the byte offset immediately after the field.
 *
 * Supports iterative, bounded `StartGroup` skipping (no JS call-stack recursion),
 * upfront length-bomb checks for `Bytes`, and strict rejection of wire types 6/7
 * and unmatched `EndGroup`.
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

  switch (wt) {
    case WireType.Varint: {
      return readVarint32(bytes, offset, end).nextOffset
    }
    case WireType.Fixed64: {
      if (offset + 8 > end) {
        throw new ProtobufError(
          'truncated',
          'Fixed64 field runs past end of input',
          offset
        )
      }
      return offset + 8
    }
    case WireType.Bytes: {
      const lenRes = readVarint64(bytes, offset, end)
      const len = lenRes.value
      const start = lenRes.nextOffset
      if (len > BigInt(end - start)) {
        throw new ProtobufError(
          'truncated',
          'Length-delimited field runs past end of input',
          offset
        )
      }
      return start + Number(len)
    }
    case WireType.Fixed32: {
      if (offset + 4 > end) {
        throw new ProtobufError(
          'truncated',
          'Fixed32 field runs past end of input',
          offset
        )
      }
      return offset + 4
    }
    case WireType.StartGroup: {
      if (maxDepth < 1) {
        throw new ProtobufError(
          'max-depth',
          'Group nesting exceeds maximum depth',
          offset
        )
      }
      /** @type {number[]} */
      const groupStack = [options?.fieldNumber ?? 0]
      let pos = offset
      while (groupStack.length > 0) {
        if (pos >= end) {
          throw new ProtobufError(
            'truncated',
            'Unterminated protobuf group',
            pos
          )
        }
        const t = readStrictTag(bytes, pos, end)
        pos = t.nextOffset
        const fn = t.value >>> 3
        const innerWt = t.value & 7
        if (innerWt === WireType.EndGroup) {
          const expected = groupStack.pop()
          if (expected !== 0 && fn !== expected) {
            throw new ProtobufError(
              'invalid-wire-type',
              'Mismatched EndGroup field number',
              pos
            )
          }
        } else if (innerWt === WireType.StartGroup) {
          if (groupStack.length >= maxDepth) {
            throw new ProtobufError(
              'max-depth',
              'Group nesting exceeds maximum depth',
              pos
            )
          }
          groupStack.push(fn)
        } else if (innerWt === WireType.Varint) {
          pos = readVarint32(bytes, pos, end).nextOffset
        } else if (innerWt === WireType.Fixed64) {
          if (pos + 8 > end) {
            throw new ProtobufError(
              'truncated',
              'Fixed64 field runs past end of input',
              pos
            )
          }
          pos += 8
        } else if (innerWt === WireType.Bytes) {
          const lenRes = readVarint64(bytes, pos, end)
          const start = lenRes.nextOffset
          if (lenRes.value > BigInt(end - start)) {
            throw new ProtobufError(
              'truncated',
              'Length-delimited field runs past end of input',
              pos
            )
          }
          pos = start + Number(lenRes.value)
        } else if (innerWt === WireType.Fixed32) {
          if (pos + 4 > end) {
            throw new ProtobufError(
              'truncated',
              'Fixed32 field runs past end of input',
              pos
            )
          }
          pos += 4
        }
      }
      return pos
    }
    case WireType.EndGroup: {
      throw new ProtobufError(
        'invalid-wire-type',
        'Unexpected EndGroup wire type',
        offset
      )
    }
    default: {
      throw new ProtobufError(
        'invalid-wire-type',
        `Invalid protobuf wire type: ${wt}`,
        offset
      )
    }
  }
}
