/**
 * Low-level zero-allocation CBOR wire primitives (RFC 8949 §3 & Appendix D).
 *
 * Useful for building fixed-schema codecs (such as CARv1 headers or COSE
 * `Enc_structure`) without allocating intermediate buffers or tokens.
 *
 * @module
 */

import { CborError } from './errors.js'

/**
 * @import { MajorType } from './types.js'
 */

const floatBuf = new ArrayBuffer(8)
const floatView = new DataView(floatBuf)

const MAX_UINT32 = 0x1_0000_0000
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn

const HEX_TABLE = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0')
)

/**
 * Byte length of a CBOR initial byte + argument for a non-negative integer.
 *
 * @param {number | bigint} value - Non-negative uint64 value.
 * @returns {number} Encoded head length in bytes (1, 2, 3, 5, or 9).
 */
export function headLength(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > MAX_UINT64) {
      throw new RangeError('CBOR head argument must be in range 0..2^64-1')
    }
    if (value < 24n) return 1
    if (value < 0x100n) return 2
    if (value < 0x10000n) return 3
    if (value < 0x1_0000_0000n) return 5
    return 9
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      'CBOR head argument must be a non-negative safe integer or uint64 bigint'
    )
  }
  if (value < 24) return 1
  if (value < 0x100) return 2
  if (value < 0x10000) return 3
  if (value < MAX_UINT32) return 5
  return 9
}

/**
 * Write a CBOR major type + unsigned argument into `target` at `offset`,
 * returning the next byte offset.
 *
 * @param {Uint8Array} target
 * @param {number} offset
 * @param {MajorType} major
 * @param {number | bigint} value - Non-negative integer in 0..2^64-1.
 * @returns {number} Next offset after the written head.
 */
export function writeHead(target, offset, major, value) {
  const high = major << 5
  if (typeof value === 'bigint') {
    if (value < 0n || value > MAX_UINT64) {
      throw new RangeError('CBOR head argument must be in range 0..2^64-1')
    }
    if (value < 0x1_0000_0000n) {
      return writeHead(target, offset, major, Number(value))
    }
    target[offset] = high | 27
    const hi = Number((value >> 32n) & 0xffff_ffffn)
    const lo = Number(value & 0xffff_ffffn)
    target[offset + 1] = (hi >>> 24) & 0xff
    target[offset + 2] = (hi >>> 16) & 0xff
    target[offset + 3] = (hi >>> 8) & 0xff
    target[offset + 4] = hi & 0xff
    target[offset + 5] = (lo >>> 24) & 0xff
    target[offset + 6] = (lo >>> 16) & 0xff
    target[offset + 7] = (lo >>> 8) & 0xff
    target[offset + 8] = lo & 0xff
    return offset + 9
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      'CBOR head argument must be a non-negative safe integer or uint64 bigint'
    )
  }
  if (value < 24) {
    target[offset] = high | value
    return offset + 1
  }
  if (value < 0x100) {
    target[offset] = high | 24
    target[offset + 1] = value
    return offset + 2
  }
  if (value < 0x10000) {
    target[offset] = high | 25
    target[offset + 1] = value >>> 8
    target[offset + 2] = value & 0xff
    return offset + 3
  }
  if (value < MAX_UINT32) {
    target[offset] = high | 26
    target[offset + 1] = (value >>> 24) & 0xff
    target[offset + 2] = (value >>> 16) & 0xff
    target[offset + 3] = (value >>> 8) & 0xff
    target[offset + 4] = value & 0xff
    return offset + 5
  }
  target[offset] = high | 27
  const hi = Math.floor(value / MAX_UINT32)
  const lo = value >>> 0
  target[offset + 1] = (hi >>> 24) & 0xff
  target[offset + 2] = (hi >>> 16) & 0xff
  target[offset + 3] = (hi >>> 8) & 0xff
  target[offset + 4] = hi & 0xff
  target[offset + 5] = (lo >>> 24) & 0xff
  target[offset + 6] = (lo >>> 16) & 0xff
  target[offset + 7] = (lo >>> 8) & 0xff
  target[offset + 8] = lo & 0xff
  return offset + 9
}

/**
 * Read a CBOR head (major type 0..6 + unsigned argument) at `offset`.
 *
 * Rejects indefinite-length (`ai = 31`) and reserved (`ai = 28..30`) heads.
 * Returns `value` as `number` when `<= Number.MAX_SAFE_INTEGER`, else `bigint`.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {{ strictIntegers?: boolean }} [options]
 * @returns {{ major: MajorType, info: number, value: number | bigint, nextOffset: number }}
 */
export function readHead(bytes, offset, options) {
  const strict = options?.strictIntegers ?? true
  if (offset >= bytes.length) {
    throw new CborError('ERR_CBOR_TRUNCATED', 'Unexpected end of CBOR input')
  }
  const initial = bytes[offset]
  const major = /** @type {MajorType} */ (initial >>> 5)
  const info = initial & 0x1f

  if (info < 24) {
    return { major, info, value: info, nextOffset: offset + 1 }
  }
  if (info === 24) {
    if (offset + 2 > bytes.length) {
      throw new CborError(
        'ERR_CBOR_TRUNCATED',
        'Unexpected end of CBOR uint8 argument'
      )
    }
    const value = bytes[offset + 1]
    if (strict && value < 24) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Non-minimal CBOR uint8 argument'
      )
    }
    return { major, info, value, nextOffset: offset + 2 }
  }
  if (info === 25) {
    if (offset + 3 > bytes.length) {
      throw new CborError(
        'ERR_CBOR_TRUNCATED',
        'Unexpected end of CBOR uint16 argument'
      )
    }
    const value = (bytes[offset + 1] << 8) | bytes[offset + 2]
    if (strict && value < 0x100) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Non-minimal CBOR uint16 argument'
      )
    }
    return { major, info, value, nextOffset: offset + 3 }
  }
  if (info === 26) {
    if (offset + 5 > bytes.length) {
      throw new CborError(
        'ERR_CBOR_TRUNCATED',
        'Unexpected end of CBOR uint32 argument'
      )
    }
    const value =
      ((bytes[offset + 1] << 24) |
        (bytes[offset + 2] << 16) |
        (bytes[offset + 3] << 8) |
        bytes[offset + 4]) >>>
      0
    if (strict && value < 0x10000) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Non-minimal CBOR uint32 argument'
      )
    }
    return { major, info, value, nextOffset: offset + 5 }
  }
  if (info === 27) {
    if (offset + 9 > bytes.length) {
      throw new CborError(
        'ERR_CBOR_TRUNCATED',
        'Unexpected end of CBOR uint64 argument'
      )
    }
    const hi =
      ((bytes[offset + 1] << 24) |
        (bytes[offset + 2] << 16) |
        (bytes[offset + 3] << 8) |
        bytes[offset + 4]) >>>
      0
    const lo =
      ((bytes[offset + 5] << 24) |
        (bytes[offset + 6] << 16) |
        (bytes[offset + 7] << 8) |
        bytes[offset + 8]) >>>
      0
    if (strict && hi === 0) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Non-minimal CBOR uint64 argument'
      )
    }
    if (hi <= 0x1f_ffff) {
      return {
        major,
        info,
        value: hi * MAX_UINT32 + lo,
        nextOffset: offset + 9,
      }
    }
    return {
      major,
      info,
      value: (BigInt(hi) << 32n) | BigInt(lo),
      nextOffset: offset + 9,
    }
  }
  if (info === 31) {
    throw new CborError(
      'ERR_CBOR_INDEFINITE_LENGTH',
      'Indefinite-length CBOR item is not permitted here'
    )
  }
  throw new CborError(
    'ERR_CBOR_NON_CANONICAL',
    `Invalid CBOR additional info: ${info}`
  )
}

/**
 * Decode an IEEE 754 binary16 (half-precision float) uint16 bit pattern to a JS
 * `number` (RFC 8949 Appendix D). Preserves `-0`, `±Infinity`, and `NaN`.
 *
 * @param {number} u16 - 16-bit unsigned integer bit pattern.
 * @returns {number}
 */
export function float16ToNumber(u16) {
  const sign = (u16 & 0x8000) !== 0
  const exp = (u16 >>> 10) & 0x1f
  const mant = u16 & 0x03ff

  /** @type {number} */
  let val
  if (exp === 0) {
    val = mant * 2 ** -24
  } else if (exp === 31) {
    return mant === 0
      ? sign
        ? Number.NEGATIVE_INFINITY
        : Number.POSITIVE_INFINITY
      : Number.NaN
  } else {
    val = (1024 + mant) * 2 ** (exp - 25)
  }
  return sign ? -val : val
}

/**
 * Encode a JS `number` into an IEEE 754 binary16 uint16 bit pattern if and
 * only if it round-trips losslessly (RFC 8949 §4.2.1 preferred serialization).
 *
 * Returns `-1` if `num` cannot be represented losslessly as float16.
 * All `NaN` values map to canonical quiet NaN `0x7e00`.
 *
 * @param {number} num
 * @returns {number} uint16 in `0..0xffff`, or `-1` if float16 is lossy.
 */
export function numberToFloat16(num) {
  if (Number.isNaN(num)) return 0x7e00
  if (num === 0) return Object.is(num, -0) ? 0x8000 : 0x0000
  if (num === Number.POSITIVE_INFINITY) return 0x7c00
  if (num === Number.NEGATIVE_INFINITY) return 0xfc00

  floatView.setFloat32(0, num, false)
  if (floatView.getFloat32(0, false) !== num) return -1

  const u32 = floatView.getUint32(0, false)
  const sign = (u32 >>> 16) & 0x8000
  const exp32 = (u32 >>> 23) & 0xff
  const mant32 = u32 & 0x7f_ffff

  // Normal float16 range: exp32 in 113..142 -> exp16 in 1..30
  if (exp32 >= 113 && exp32 <= 142) {
    if ((mant32 & 0x1fff) !== 0) return -1
    return sign | ((exp32 - 112) << 10) | (mant32 >>> 13)
  }
  // Subnormal float16 range: exp32 in 103..112
  if (exp32 >= 103 && exp32 <= 112) {
    const shift = 126 - exp32 // 14..23
    const fullMant = 0x80_0000 | mant32
    if ((fullMant & ((1 << shift) - 1)) !== 0) return -1
    return sign | (fullMant >>> shift)
  }
  return -1
}

/**
 * Test whether a finite JS `number` round-trips losslessly as an IEEE 754
 * binary32 (single-precision float) and return its big-endian uint32 bit
 * pattern, or `-1` if float64 is required.
 *
 * @param {number} num - Finite number (check `numberToFloat16` first for special values).
 * @returns {number} uint32 bit pattern, or `-1` if float32 is lossy.
 */
export function numberToFloat32(num) {
  floatView.setFloat32(0, num, false)
  if (floatView.getFloat32(0, false) !== num) return -1
  return floatView.getUint32(0, false)
}

/**
 * Convert an ASCII hex character code (`0-9`, `a-f`) to its nibble value (`0..15`).
 *
 * @param {number} code
 * @returns {number}
 */
function hexNibble(code) {
  return code <= 57 ? code - 48 : code - 87
}

/**
 * Encode a non-negative `bigint` to its minimal big-endian unsigned byte
 * representation (RFC 8949 §3.4.3 bignum payload, no leading `0x00` bytes).
 *
 * @param {bigint} value - Non-negative integer.
 * @returns {Uint8Array}
 */
export function encodeBigIntBytes(value) {
  if (value < 0n) {
    throw new RangeError('BigInt magnitude must be non-negative')
  }
  if (value === 0n) return new Uint8Array(0)
  const hex = value.toString(16)
  const odd = hex.length & 1
  const len = (hex.length + odd) >>> 1
  const out = new Uint8Array(len)
  let hi = 0
  let outIdx = 0
  if (odd === 1) {
    out[outIdx++] = hexNibble(hex.charCodeAt(hi++))
  }
  for (; outIdx < len; outIdx++) {
    out[outIdx] =
      (hexNibble(hex.charCodeAt(hi++)) << 4) | hexNibble(hex.charCodeAt(hi++))
  }
  return out
}

/**
 * Decode a big-endian unsigned byte string to a non-negative `bigint`
 * (RFC 8949 §3.4.3).
 *
 * @param {Uint8Array} bytes
 * @returns {bigint}
 */
export function decodeBigIntBytes(bytes) {
  const len = bytes.length
  if (len === 0) return 0n
  // Single hex parse is O(n); repeated BigInt shifts are O(n^2) on large inputs.
  let hex = '0x'
  for (let i = 0; i < len; i++) {
    hex += HEX_TABLE[bytes[i]]
  }
  return BigInt(hex)
}

/**
 * Compare two byte slices in RFC 8949 bytewise lexicographical order.
 *
 * @param {Uint8Array} a
 * @param {number} aStart
 * @param {number} aEnd
 * @param {Uint8Array} b
 * @param {number} bStart
 * @param {number} bEnd
 * @returns {number} Negative if a < b, 0 if equal, positive if a > b.
 */
export function compareByteRanges(a, aStart, aEnd, b, bStart, bEnd) {
  const aLen = aEnd - aStart
  const bLen = bEnd - bStart
  const minLen = Math.min(aLen, bLen)
  for (let i = 0; i < minLen; i++) {
    const diff = a[aStart + i] - b[bStart + i]
    if (diff !== 0) return diff
  }
  return aLen - bLen
}

/**
 * Compare two byte slices in legacy RFC 7049 length-first order
 * (shorter slice first, then bytewise lexicographical).
 *
 * @param {Uint8Array} a
 * @param {number} aStart
 * @param {number} aEnd
 * @param {Uint8Array} b
 * @param {number} bStart
 * @param {number} bEnd
 * @returns {number} Negative if a < b, 0 if equal, positive if a > b.
 */
export function compareByteRangesLengthFirst(a, aStart, aEnd, b, bStart, bEnd) {
  const aLen = aEnd - aStart
  const bLen = bEnd - bStart
  if (aLen !== bLen) return aLen - bLen
  for (let i = 0; i < aLen; i++) {
    const diff = a[aStart + i] - b[bStart + i]
    if (diff !== 0) return diff
  }
  return 0
}
