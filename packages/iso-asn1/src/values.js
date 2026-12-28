/**
 * ASN.1 universal value validators, decoders, and node builders.
 *
 * @module
 */

import { Asn1Error } from './errors.js'
import { encodeOid, Tag, TagClass } from './primitives.js'

/**
 * @import {
 *   Asn1Node,
 *   Asn1NodeInput,
 *   BitStringValue,
 *   ValueDecodeOptions,
 * } from './types.js'
 */

/** @type {TextDecoder | undefined} */
let utf8Decoder
/** @type {TextEncoder | undefined} */
let utf8Encoder

const EMPTY_BYTES = new Uint8Array(0)
const HEX_CHARS = '0123456789abcdef'

/**
 * @returns {TextDecoder}
 */
function getUtf8Decoder() {
  if (utf8Decoder === undefined) {
    utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  }
  return utf8Decoder
}

/**
 * @returns {TextEncoder}
 */
function getUtf8Encoder() {
  if (utf8Encoder === undefined) {
    utf8Encoder = new TextEncoder()
  }
  return utf8Encoder
}

/**
 * Validate UTF-8 bytes in `[start, end)` per RFC 3629 (rejects overlongs,
 * UTF-16 surrogates U+D800..U+DFFF, > U+10FFFF, and truncated sequences).
 *
 * Fast-paths pure ASCII spans.
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
export function isValidUtf8(bytes, start, end) {
  let i = start
  while (i < end) {
    const b0 = bytes[i]
    if (b0 < 0x80) {
      i++
      continue
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= end || (bytes[i + 1] & 0xc0) !== 0x80) {
        return false
      }
      i += 2
      continue
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= end) {
        return false
      }
      const b1 = bytes[i + 1]
      const b2 = bytes[i + 2]
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        return false
      }
      // Overlong 3-byte (< U+0800) or surrogate (U+D800..U+DFFF)
      if ((b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 >= 0xa0)) {
        return false
      }
      i += 3
      continue
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= end) {
        return false
      }
      const b1 = bytes[i + 1]
      const b2 = bytes[i + 2]
      const b3 = bytes[i + 3]
      if (
        (b1 & 0xc0) !== 0x80 ||
        (b2 & 0xc0) !== 0x80 ||
        (b3 & 0xc0) !== 0x80
      ) {
        return false
      }
      // Overlong 4-byte (< U+10000) or > U+10FFFF
      if ((b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 > 0x8f)) {
        return false
      }
      i += 4
      continue
    }
    return false
  }
  return true
}

/**
 * Decode validated UTF-8 bytes to string with a fast ASCII loop for short strings.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function utf8BytesToString(bytes) {
  const len = bytes.length
  if (len === 0) {
    return ''
  }
  if (len <= 128) {
    let ascii = true
    for (let i = 0; i < len; i++) {
      if (bytes[i] >= 0x80) {
        ascii = false
        break
      }
    }
    if (ascii) {
      let s = ''
      for (let i = 0; i < len; i++) {
        s += String.fromCharCode(bytes[i])
      }
      return s
    }
  }
  try {
    return getUtf8Decoder().decode(bytes)
  } catch {
    throw new Asn1Error('INVALID_UTF8', 'Invalid UTF-8 byte sequence')
  }
}

/**
 * Encode a JS string to UTF-8 bytes with a fast ASCII loop for short strings.
 *
 * @param {string} str
 * @returns {Uint8Array}
 */
function stringToUtf8Bytes(str) {
  const len = str.length
  if (len === 0) {
    return EMPTY_BYTES
  }
  if (len <= 128) {
    let ascii = true
    for (let i = 0; i < len; i++) {
      if (str.charCodeAt(i) >= 0x80) {
        ascii = false
        break
      }
    }
    if (ascii) {
      const out = new Uint8Array(len)
      for (let i = 0; i < len; i++) {
        out[i] = str.charCodeAt(i)
      }
      return out
    }
  }
  return getUtf8Encoder().encode(str)
}

/**
 * Check if `input` is an `Asn1Node` rather than a `Uint8Array`.
 *
 * @param {Asn1Node | Uint8Array} input
 * @returns {input is Asn1Node}
 */
function isAsn1Node(input) {
  return !(input instanceof Uint8Array)
}

/**
 * Extract content bytes from `Asn1Node | Uint8Array`, verifying expected
 * Universal primitive tag when an `Asn1Node` is supplied.
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {number} expectedTag
 * @returns {{ bytes: Uint8Array, offset: number }}
 */
function unwrapUniversalPrimitive(input, expectedTag) {
  if (isAsn1Node(input)) {
    if (
      input.tagClass !== TagClass.UNIVERSAL ||
      input.constructed ||
      input.tagNumber !== expectedTag
    ) {
      throw new Asn1Error(
        'UNEXPECTED_TAG',
        `Expected universal primitive tag 0x${expectedTag.toString(16)}`,
        input.offset
      )
    }
    return { bytes: input.value, offset: input.offset }
  }
  return { bytes: input, offset: 0 }
}

/**
 * Check calendar date/time validity (leap-year aware).
 *
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @param {number} hour
 * @param {number} minute
 * @param {number} second
 * @returns {boolean}
 */
function isValidCalendarDate(year, month, day, hour, minute, second) {
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false
  }
  let maxDay = 31
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    maxDay = 30
  } else if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    maxDay = isLeap ? 29 : 28
  }
  return day <= maxDay
}

/**
 * Parse 2 ASCII digits at `bytes[pos..pos+2)`, returning `-1` if non-digit.
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @returns {number}
 */
function read2Digits(bytes, pos) {
  const d0 = bytes[pos] - 48
  const d1 = bytes[pos + 1] - 48
  if (d0 < 0 || d0 > 9 || d1 < 0 || d1 > 9) {
    return -1
  }
  return d0 * 10 + d1
}

/**
 * Parse 4 ASCII digits at `bytes[pos..pos+4)`, returning `-1` if non-digit.
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @returns {number}
 */
function read4Digits(bytes, pos) {
  const hi = read2Digits(bytes, pos)
  const lo = read2Digits(bytes, pos + 2)
  if (hi < 0 || lo < 0) {
    return -1
  }
  return hi * 100 + lo
}

/**
 * Validate DER `UTCTime` content bytes in `[start, end)`.
 * DER (X.690 §11.8 & RFC 5280 §4.1.2.5.1) requires exact `YYMMDDHHMMSSZ`.
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {number} offset
 */
export function validateDerUtcTime(bytes, start, end, offset) {
  if (end - start !== 13 || bytes[end - 1] !== 90 /* 'Z' */) {
    throw new Asn1Error(
      'NON_CANONICAL_TIME',
      'DER UTCTime must have format YYMMDDHHMMSSZ',
      offset
    )
  }
  const yy = read2Digits(bytes, start)
  const month = read2Digits(bytes, start + 2)
  const day = read2Digits(bytes, start + 4)
  const hour = read2Digits(bytes, start + 6)
  const minute = read2Digits(bytes, start + 8)
  const second = read2Digits(bytes, start + 10)
  if (yy < 0 || month < 0 || day < 0 || hour < 0 || minute < 0 || second < 0) {
    throw new Asn1Error('INVALID_TIME', 'Invalid digits in UTCTime', offset)
  }
  const year = yy >= 50 ? 1900 + yy : 2000 + yy
  if (!isValidCalendarDate(year, month, day, hour, minute, second)) {
    throw new Asn1Error(
      'INVALID_TIME',
      'Invalid calendar date in UTCTime',
      offset
    )
  }
}

/**
 * Validate DER `GeneralizedTime` content bytes in `[start, end)`.
 * DER (X.690 §11.7) requires `YYYYMMDDHHMMSS[.f+]Z` with no trailing fractional zeros.
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {number} offset
 */
export function validateDerGeneralizedTime(bytes, start, end, offset) {
  const len = end - start
  if (len < 15 || bytes[end - 1] !== 90 /* 'Z' */) {
    throw new Asn1Error(
      'NON_CANONICAL_TIME',
      'DER GeneralizedTime must have format YYYYMMDDHHMMSS[.f+]Z',
      offset
    )
  }
  const year = read4Digits(bytes, start)
  const month = read2Digits(bytes, start + 4)
  const day = read2Digits(bytes, start + 6)
  const hour = read2Digits(bytes, start + 8)
  const minute = read2Digits(bytes, start + 10)
  const second = read2Digits(bytes, start + 12)
  if (
    year < 0 ||
    month < 0 ||
    day < 0 ||
    hour < 0 ||
    minute < 0 ||
    second < 0
  ) {
    throw new Asn1Error(
      'INVALID_TIME',
      'Invalid digits in GeneralizedTime',
      offset
    )
  }
  if (!isValidCalendarDate(year, month, day, hour, minute, second)) {
    throw new Asn1Error(
      'INVALID_TIME',
      'Invalid calendar date in GeneralizedTime',
      offset
    )
  }
  if (len > 15) {
    if (bytes[start + 14] !== 46 /* '.' */ || len === 16) {
      throw new Asn1Error(
        'NON_CANONICAL_TIME',
        'Invalid fractional seconds in DER GeneralizedTime',
        offset
      )
    }
    for (let i = start + 15; i < end - 1; i++) {
      const d = bytes[i] - 48
      if (d < 0 || d > 9) {
        throw new Asn1Error(
          'INVALID_TIME',
          'Non-digit fractional seconds in GeneralizedTime',
          offset
        )
      }
    }
    if (bytes[end - 2] === 48 /* '0' */) {
      throw new Asn1Error(
        'NON_CANONICAL_TIME',
        'DER GeneralizedTime must not have trailing fractional zeros',
        offset
      )
    }
  }
}

/**
 * Decode an ASN.1 BOOLEAN node or content bytes.
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {boolean}
 */
export function decodeBoolean(input, options) {
  const strict = options?.strict ?? true
  const { bytes, offset } = unwrapUniversalPrimitive(input, Tag.BOOLEAN)
  if (bytes.length !== 1) {
    throw new Asn1Error(
      'INVALID_BOOLEAN',
      'BOOLEAN must be exactly 1 byte',
      offset
    )
  }
  const b = bytes[0]
  if (strict && b !== 0x00 && b !== 0xff) {
    throw new Asn1Error(
      'NON_CANONICAL_BOOLEAN',
      'DER BOOLEAN must be 0x00 or 0xff',
      offset
    )
  }
  return b !== 0
}

/**
 * Decode an ASN.1 INTEGER (or ENUMERATED) node or content bytes as an exact `bigint`.
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {bigint}
 */
export function decodeInteger(input, options) {
  const strict = options?.strict ?? true
  let bytes
  let offset
  if (isAsn1Node(input)) {
    if (
      input.tagClass !== TagClass.UNIVERSAL ||
      input.constructed ||
      (input.tagNumber !== Tag.INTEGER && input.tagNumber !== Tag.ENUMERATED)
    ) {
      throw new Asn1Error(
        'UNEXPECTED_TAG',
        'Expected universal primitive INTEGER or ENUMERATED',
        input.offset
      )
    }
    bytes = input.value
    offset = input.offset
  } else {
    bytes = input
    offset = 0
  }

  const len = bytes.length
  if (len === 0) {
    throw new Asn1Error('INVALID_INTEGER', 'INTEGER must not be empty', offset)
  }
  if (strict && len >= 2) {
    const b0 = bytes[0]
    const b1 = bytes[1]
    if (
      (b0 === 0x00 && (b1 & 0x80) === 0) ||
      (b0 === 0xff && (b1 & 0x80) !== 0)
    ) {
      throw new Asn1Error(
        'NON_CANONICAL_INTEGER',
        'INTEGER has redundant leading sign octet',
        offset
      )
    }
  }

  const negative = (bytes[0] & 0x80) !== 0
  if (len <= 6) {
    // Fast 48-bit signed integer path without per-byte BigInt allocation
    let n = negative ? bytes[0] - 256 : bytes[0]
    for (let i = 1; i < len; i++) {
      n = n * 256 + bytes[i]
    }
    return BigInt(n)
  }

  // O(N) bulk hex conversion avoids quadratic BigInt bit-shifting on large INTEGERs
  let hex = '0x'
  for (let i = 0; i < len; i++) {
    const b = bytes[i]
    hex += HEX_CHARS[b >>> 4] + HEX_CHARS[b & 0x0f]
  }
  const unsigned = BigInt(hex)
  return negative ? unsigned - (1n << BigInt(len * 8)) : unsigned
}

/**
 * Decode a non-negative ASN.1 INTEGER node or content bytes into minimal
 * big-endian unsigned bytes (zero-copy view, stripping a leading `0x00` sign pad).
 *
 * Rejects negative integers (`INVALID_INTEGER`).
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {Uint8Array}
 */
export function decodeIntegerBytes(input, options) {
  const strict = options?.strict ?? true
  const { bytes, offset } = unwrapUniversalPrimitive(input, Tag.INTEGER)
  const len = bytes.length
  if (len === 0) {
    throw new Asn1Error('INVALID_INTEGER', 'INTEGER must not be empty', offset)
  }
  if ((bytes[0] & 0x80) !== 0) {
    throw new Asn1Error(
      'INVALID_INTEGER',
      'Expected non-negative INTEGER',
      offset
    )
  }
  if (strict && len >= 2 && bytes[0] === 0x00 && (bytes[1] & 0x80) === 0) {
    throw new Asn1Error(
      'NON_CANONICAL_INTEGER',
      'INTEGER has redundant leading zero octet',
      offset
    )
  }
  let start = 0
  while (start < len - 1 && bytes[start] === 0x00) {
    start++
  }
  return start === 0 ? bytes : bytes.subarray(start)
}

/**
 * Encode a signed `bigint`, safe integer `number`, or unsigned big-endian
 * `Uint8Array` into canonical minimal DER INTEGER content octets.
 *
 * @param {bigint | number | Uint8Array} value
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encodeIntegerBytes(value) {
  if (value instanceof Uint8Array) {
    let start = 0
    const len = value.length
    while (start < len && value[start] === 0) {
      start++
    }
    if (start === len) {
      return new Uint8Array([0])
    }
    const needPad = (value[start] & 0x80) !== 0
    const magLen = len - start
    const out = new Uint8Array(magLen + (needPad ? 1 : 0))
    if (needPad) {
      out[0] = 0
      out.set(value.subarray(start), 1)
    } else {
      out.set(value.subarray(start), 0)
    }
    return out
  }

  let v
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Asn1Error(
        'INVALID_INTEGER',
        'Number value must be a safe integer (use bigint for larger values)'
      )
    }
    if (value >= -128 && value <= 127) {
      return new Uint8Array([value & 0xff])
    }
    v = BigInt(value)
  } else if (typeof value === 'bigint') {
    if (value >= -128n && value <= 127n) {
      return new Uint8Array([Number(value & 0xffn)])
    }
    v = value
  } else {
    throw new Asn1Error('INVALID_INTEGER', 'Unsupported INTEGER value type')
  }

  /** @type {number[]} */
  const octets = []
  if (v >= 0n) {
    while (v > 0n) {
      octets.push(Number(v & 0xffn))
      v >>= 8n
    }
    if (octets.length === 0 || (octets[octets.length - 1] & 0x80) !== 0) {
      octets.push(0x00)
    }
  } else {
    // Two's complement for negative bigint
    while (v < -1n) {
      octets.push(Number(v & 0xffn))
      v >>= 8n
    }
    if (octets.length === 0 || (octets[octets.length - 1] & 0x80) === 0) {
      octets.push(0xff)
    }
  }

  const out = new Uint8Array(octets.length)
  for (let i = 0; i < octets.length; i++) {
    out[i] = octets[octets.length - 1 - i]
  }
  return out
}

/**
 * Decode an ASN.1 BIT STRING node or content bytes.
 * Returns `{ bytes, unusedBits }` where `bytes` is a zero-copy view.
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {BitStringValue}
 */
export function decodeBitString(input, options) {
  const strict = options?.strict ?? true
  const { bytes, offset } = unwrapUniversalPrimitive(input, Tag.BIT_STRING)
  if (bytes.length === 0) {
    throw new Asn1Error(
      'INVALID_BIT_STRING',
      'BIT STRING must not be empty',
      offset
    )
  }
  const unusedBits = bytes[0]
  if (unusedBits > 7) {
    throw new Asn1Error(
      'INVALID_BIT_STRING',
      'BIT STRING unused bits count must be in 0..7',
      offset
    )
  }
  if (bytes.length === 1) {
    if (unusedBits !== 0) {
      throw new Asn1Error(
        'INVALID_BIT_STRING',
        'Empty BIT STRING must have 0 unused bits',
        offset
      )
    }
    return { bytes: bytes.subarray(1), unusedBits: 0 }
  }
  if (strict && unusedBits > 0) {
    const mask = (1 << unusedBits) - 1
    if ((bytes[bytes.length - 1] & mask) !== 0) {
      throw new Asn1Error(
        'NON_CANONICAL_BIT_STRING',
        'DER BIT STRING unused trailing bits must be zero',
        offset
      )
    }
  }
  return { bytes: bytes.subarray(1), unusedBits }
}

/**
 * Decode an ASN.1 OCTET STRING node or content bytes (zero-copy view for
 * primitive DER encodings; concatenates nested chunks for BER constructed
 * OCTET STRINGs when `{ strict: false }`).
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {Uint8Array}
 */
export function decodeOctetString(input, options) {
  if (
    !(input instanceof Uint8Array) &&
    input.tagClass === TagClass.UNIVERSAL &&
    input.tagNumber === Tag.OCTET_STRING &&
    input.constructed
  ) {
    if (options?.strict ?? true) {
      throw new Asn1Error(
        'CONSTRUCTED_STRING_IN_DER',
        'Constructed OCTET STRING is not allowed in DER',
        input.offset
      )
    }
    /** @type {Uint8Array[]} */
    const parts = []
    let totalLen = 0
    /** @type {Asn1Node[]} */
    const stack = [input]
    while (stack.length > 0) {
      const cur = /** @type {Asn1Node} */ (stack.pop())
      if (
        cur.tagClass !== TagClass.UNIVERSAL ||
        cur.tagNumber !== Tag.OCTET_STRING
      ) {
        throw new Asn1Error(
          'UNEXPECTED_TAG',
          'Expected OCTET STRING chunk inside constructed OCTET STRING',
          cur.offset
        )
      }
      if (cur.constructed) {
        const ch = cur.children
        if (ch !== undefined) {
          for (let i = ch.length - 1; i >= 0; i--) {
            stack.push(ch[i])
          }
        }
      } else {
        parts.push(cur.value)
        totalLen += cur.value.length
      }
    }
    const out = new Uint8Array(totalLen)
    let pos = 0
    for (let i = 0; i < parts.length; i++) {
      out.set(parts[i], pos)
      pos += parts[i].length
    }
    return out
  }
  return unwrapUniversalPrimitive(input, Tag.OCTET_STRING).bytes
}

/**
 * Decode an ASN.1 UTF8String node or content bytes.
 *
 * @param {Asn1Node | Uint8Array} input
 * @returns {string}
 */
export function decodeUtf8String(input) {
  const { bytes, offset } = unwrapUniversalPrimitive(input, Tag.UTF8_STRING)
  if (!isValidUtf8(bytes, 0, bytes.length)) {
    throw new Asn1Error('INVALID_UTF8', 'Invalid UTF-8 in UTF8String', offset)
  }
  return utf8BytesToString(bytes)
}

/**
 * Decode any ASN.1 character string node into a JS string.
 *
 * Supports `UTF8String`, `PrintableString`, `IA5String`, `VisibleString`,
 * `NumericString`, `T61String` (Latin-1), `BMPString` (UTF-16BE), and
 * `UniversalString` (UTF-32BE).
 *
 * @param {Asn1Node} node
 * @returns {string}
 */
export function decodeString(node) {
  if (node.tagClass !== TagClass.UNIVERSAL || node.constructed) {
    throw new Asn1Error(
      'UNEXPECTED_TAG',
      'Expected universal primitive string node',
      node.offset
    )
  }
  const bytes = node.value
  switch (node.tagNumber) {
    case Tag.UTF8_STRING: {
      if (!isValidUtf8(bytes, 0, bytes.length)) {
        throw new Asn1Error(
          'INVALID_UTF8',
          'Invalid UTF-8 in UTF8String',
          node.offset
        )
      }
      return utf8BytesToString(bytes)
    }
    case Tag.IA5_STRING:
    case Tag.VISIBLE_STRING:
    case Tag.PRINTABLE_STRING:
    case Tag.NUMERIC_STRING: {
      let out = ''
      for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i]
        if (b >= 0x80) {
          throw new Asn1Error(
            'INVALID_STRING',
            'Non-ASCII byte in ASCII ASN.1 string type',
            node.offset
          )
        }
        out += String.fromCharCode(b)
      }
      return out
    }
    case Tag.T61_STRING:
    case Tag.GENERAL_STRING:
    case Tag.GRAPHIC_STRING:
    case Tag.VIDEOTEX_STRING: {
      let out = ''
      for (let i = 0; i < bytes.length; i++) {
        out += String.fromCharCode(bytes[i])
      }
      return out
    }
    case Tag.BMP_STRING: {
      if ((bytes.length & 1) !== 0) {
        throw new Asn1Error(
          'INVALID_STRING',
          'BMPString byte length must be even',
          node.offset
        )
      }
      let out = ''
      for (let i = 0; i < bytes.length; i += 2) {
        const codeUnit = (bytes[i] << 8) | bytes[i + 1]
        if (codeUnit >= 0xd800 && codeUnit <= 0xdfff) {
          throw new Asn1Error(
            'INVALID_STRING',
            'BMPString must not contain UTF-16 surrogates',
            node.offset
          )
        }
        out += String.fromCharCode(codeUnit)
      }
      return out
    }
    case Tag.UNIVERSAL_STRING: {
      if ((bytes.length & 3) !== 0) {
        throw new Asn1Error(
          'INVALID_STRING',
          'UniversalString byte length must be a multiple of 4',
          node.offset
        )
      }
      let out = ''
      for (let i = 0; i < bytes.length; i += 4) {
        const cp =
          bytes[i] * 0x1000000 +
          (bytes[i + 1] << 16) +
          (bytes[i + 2] << 8) +
          bytes[i + 3]
        if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          throw new Asn1Error(
            'INVALID_STRING',
            'Invalid Unicode code point in UniversalString',
            node.offset
          )
        }
        out += String.fromCodePoint(cp)
      }
      return out
    }
    default: {
      throw new Asn1Error(
        'UNEXPECTED_TAG',
        `Unsupported ASN.1 string tag 0x${node.tagNumber.toString(16)}`,
        node.offset
      )
    }
  }
}

/**
 * Decode an ASN.1 UTCTime node or content bytes into a UTC `Date`.
 *
 * Uses RFC 5280 §4.1.2.5.1 windowing: `YY >= 50` -> `1900 + YY`, `YY < 50` -> `2000 + YY`.
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {Date}
 */
export function decodeUtcTime(input, options) {
  const strict = options?.strict ?? true
  const { bytes, offset } = unwrapUniversalPrimitive(input, Tag.UTC_TIME)
  if (strict) {
    validateDerUtcTime(bytes, 0, bytes.length, offset)
    const yy = read2Digits(bytes, 0)
    const year = yy >= 50 ? 1900 + yy : 2000 + yy
    const month = read2Digits(bytes, 2)
    const day = read2Digits(bytes, 4)
    const hour = read2Digits(bytes, 6)
    const minute = read2Digits(bytes, 8)
    const second = read2Digits(bytes, 10)
    return new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  }

  // BER UTCTime: YYMMDDHHMM[SS](Z | (+|-)HHMM)
  const len = bytes.length
  if (len < 11) {
    throw new Asn1Error('INVALID_TIME', 'UTCTime too short', offset)
  }
  const yy = read2Digits(bytes, 0)
  const month = read2Digits(bytes, 2)
  const day = read2Digits(bytes, 4)
  const hour = read2Digits(bytes, 6)
  const minute = read2Digits(bytes, 8)
  if (yy < 0 || month < 0 || day < 0 || hour < 0 || minute < 0) {
    throw new Asn1Error('INVALID_TIME', 'Invalid digits in UTCTime', offset)
  }
  let pos = 10
  let second = 0
  if (
    pos + 2 <= len &&
    bytes[pos] >= 48 &&
    bytes[pos] <= 57 &&
    bytes[pos + 1] >= 48 &&
    bytes[pos + 1] <= 57
  ) {
    second = read2Digits(bytes, pos)
    pos += 2
  }
  const year = yy >= 50 ? 1900 + yy : 2000 + yy
  if (!isValidCalendarDate(year, month, day, hour, minute, second)) {
    throw new Asn1Error(
      'INVALID_TIME',
      'Invalid calendar date in UTCTime',
      offset
    )
  }

  let tzOffsetMs = 0
  if (pos === len - 1 && bytes[pos] === 90 /* 'Z' */) {
    // UTC
  } else if (
    pos + 5 === len &&
    (bytes[pos] === 43 /* '+' */ || bytes[pos] === 45) /* '-' */
  ) {
    const tzH = read2Digits(bytes, pos + 1)
    const tzM = read2Digits(bytes, pos + 3)
    if (tzH < 0 || tzH > 23 || tzM < 0 || tzM > 59) {
      throw new Asn1Error(
        'INVALID_TIME',
        'Invalid timezone offset in UTCTime',
        offset
      )
    }
    const sign = bytes[pos] === 43 ? 1 : -1
    tzOffsetMs = sign * (tzH * 60 + tzM) * 60000
  } else {
    throw new Asn1Error(
      'INVALID_TIME',
      'Invalid timezone suffix in UTCTime',
      offset
    )
  }

  return new Date(
    Date.UTC(year, month - 1, day, hour, minute, second) - tzOffsetMs
  )
}

/**
 * Decode an ASN.1 GeneralizedTime node or content bytes into a UTC `Date`.
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {Date}
 */
export function decodeGeneralizedTime(input, options) {
  const strict = options?.strict ?? true
  const { bytes, offset } = unwrapUniversalPrimitive(
    input,
    Tag.GENERALIZED_TIME
  )
  if (strict) {
    validateDerGeneralizedTime(bytes, 0, bytes.length, offset)
  }

  const len = bytes.length
  if (len < 15) {
    throw new Asn1Error('INVALID_TIME', 'GeneralizedTime too short', offset)
  }
  const year = read4Digits(bytes, 0)
  const month = read2Digits(bytes, 4)
  const day = read2Digits(bytes, 6)
  const hour = read2Digits(bytes, 8)
  const minute = read2Digits(bytes, 10)
  const second = read2Digits(bytes, 12)
  if (
    year < 0 ||
    month < 0 ||
    day < 0 ||
    hour < 0 ||
    minute < 0 ||
    second < 0 ||
    !isValidCalendarDate(year, month, day, hour, minute, second)
  ) {
    throw new Asn1Error(
      'INVALID_TIME',
      'Invalid calendar date in GeneralizedTime',
      offset
    )
  }

  let pos = 14
  let ms = 0
  if (
    pos < len &&
    (bytes[pos] === 46 /* '.' */ || (!strict && bytes[pos] === 44))
  ) {
    pos++
    const fracStart = pos
    let scale = 100
    while (pos < len && bytes[pos] >= 48 && bytes[pos] <= 57) {
      if (scale >= 1) {
        ms += (bytes[pos] - 48) * scale
        scale /= 10
      }
      pos++
    }
    if (pos === fracStart) {
      throw new Asn1Error(
        'INVALID_TIME',
        'Empty fractional seconds in GeneralizedTime',
        offset
      )
    }
  }

  let tzOffsetMs = 0
  if (pos === len - 1 && bytes[pos] === 90 /* 'Z' */) {
    // UTC
  } else if (
    !strict &&
    pos + 5 === len &&
    (bytes[pos] === 43 || bytes[pos] === 45)
  ) {
    const tzH = read2Digits(bytes, pos + 1)
    const tzM = read2Digits(bytes, pos + 3)
    if (tzH < 0 || tzH > 23 || tzM < 0 || tzM > 59) {
      throw new Asn1Error(
        'INVALID_TIME',
        'Invalid timezone offset in GeneralizedTime',
        offset
      )
    }
    const sign = bytes[pos] === 43 ? 1 : -1
    tzOffsetMs = sign * (tzH * 60 + tzM) * 60000
  } else {
    throw new Asn1Error(
      'INVALID_TIME',
      'Invalid timezone suffix in GeneralizedTime',
      offset
    )
  }

  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, ms)
  if (tzOffsetMs !== 0) {
    date.setTime(date.getTime() - tzOffsetMs)
  }
  return date
}

/**
 * Decode either an ASN.1 `UTCTime` or `GeneralizedTime` node into a `Date`.
 *
 * @param {Asn1Node} node
 * @param {ValueDecodeOptions} [options]
 * @returns {Date}
 */
export function decodeTime(node, options) {
  if (node.tagClass !== TagClass.UNIVERSAL || node.constructed) {
    throw new Asn1Error(
      'UNEXPECTED_TAG',
      'Expected universal primitive UTCTime or GeneralizedTime',
      node.offset
    )
  }
  if (node.tagNumber === Tag.UTC_TIME) {
    return decodeUtcTime(node, options)
  }
  if (node.tagNumber === Tag.GENERALIZED_TIME) {
    return decodeGeneralizedTime(node, options)
  }
  throw new Asn1Error(
    'UNEXPECTED_TAG',
    'Expected UTCTime or GeneralizedTime tag',
    node.offset
  )
}

/**
 * Format 2-digit zero-padded ASCII directly into `out` at `offset`.
 *
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} val
 */
function write2Digits(out, offset, val) {
  out[offset] = 48 + Math.floor(val / 10)
  out[offset + 1] = 48 + (val % 10)
}

/**
 * Create a DER `BOOLEAN` node.
 *
 * @param {boolean} value
 * @returns {Asn1NodeInput}
 */
export function asn1Boolean(value) {
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.BOOLEAN,
    value: new Uint8Array([value ? 0xff : 0x00]),
  }
}

/**
 * Create a canonical DER `INTEGER` node from a `bigint`, safe integer `number`,
 * or unsigned big-endian `Uint8Array`.
 *
 * @param {bigint | number | Uint8Array} value
 * @returns {Asn1NodeInput}
 */
export function asn1Integer(value) {
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.INTEGER,
    value: encodeIntegerBytes(value),
  }
}

/**
 * Create a canonical DER `BIT STRING` node.
 *
 * @param {Uint8Array} bytes
 * @param {number} [unusedBits]
 * @returns {Asn1NodeInput}
 */
export function asn1BitString(bytes, unusedBits = 0) {
  if (!Number.isInteger(unusedBits) || unusedBits < 0 || unusedBits > 7) {
    throw new Asn1Error(
      'INVALID_BIT_STRING',
      'BIT STRING unused bits must be an integer in 0..7'
    )
  }
  if (bytes.length === 0 && unusedBits !== 0) {
    throw new Asn1Error(
      'INVALID_BIT_STRING',
      'Empty BIT STRING must have 0 unused bits'
    )
  }
  if (unusedBits > 0) {
    const mask = (1 << unusedBits) - 1
    if ((bytes[bytes.length - 1] & mask) !== 0) {
      throw new Asn1Error(
        'NON_CANONICAL_BIT_STRING',
        'DER BIT STRING unused trailing bits must be zero'
      )
    }
  }
  const value = new Uint8Array(bytes.length + 1)
  value[0] = unusedBits
  value.set(bytes, 1)
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.BIT_STRING,
    value,
  }
}

/**
 * Create a DER `OCTET STRING` node.
 *
 * @param {Uint8Array} bytes
 * @returns {Asn1NodeInput}
 */
export function asn1OctetString(bytes) {
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.OCTET_STRING,
    value: bytes,
  }
}

/**
 * Create a DER `NULL` node.
 *
 * @returns {Asn1NodeInput}
 */
export function asn1Null() {
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.NULL,
    value: EMPTY_BYTES,
  }
}

/**
 * Create a DER `OBJECT IDENTIFIER` node.
 *
 * @param {string} oid
 * @returns {{ tagClass: 0, constructed: false, tagNumber: number, value: Uint8Array<ArrayBuffer> }}
 */
export function asn1Oid(oid) {
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.OBJECT_IDENTIFIER,
    value: encodeOid(oid),
  }
}

/**
 * Create a DER `UTF8String` node.
 *
 * @param {string} str
 * @returns {Asn1NodeInput}
 */
export function asn1Utf8String(str) {
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.UTF8_STRING,
    value: stringToUtf8Bytes(str),
  }
}

/**
 * Create a DER `PrintableString` node.
 *
 * @param {string} str
 * @returns {Asn1NodeInput}
 */
export function asn1PrintableString(str) {
  const out = new Uint8Array(str.length)
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    const ok =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 32 ||
      c === 39 ||
      (c >= 40 && c <= 41) ||
      c === 43 ||
      (c >= 44 && c <= 47) ||
      c === 58 ||
      c === 61 ||
      c === 63
    if (!ok) {
      throw new Asn1Error(
        'INVALID_STRING',
        'Character not permitted in PrintableString'
      )
    }
    out[i] = c
  }
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.PRINTABLE_STRING,
    value: out,
  }
}

/**
 * Create a DER `IA5String` node.
 *
 * @param {string} str
 * @returns {{ tagClass: 0, constructed: false, tagNumber: number, value: Uint8Array<ArrayBuffer> }}
 */
export function asn1Ia5String(str) {
  const out = new Uint8Array(str.length)
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c > 0x7f) {
      throw new Asn1Error('INVALID_STRING', 'Non-ASCII character in IA5String')
    }
    out[i] = c
  }
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.IA5_STRING,
    value: out,
  }
}

/**
 * Create a canonical DER `UTCTime` (`YYMMDDHHMMSSZ`) node from a `Date`.
 * Years must be in the RFC 5280 range `1950..2049`.
 *
 * @param {Date} date
 * @returns {Asn1NodeInput}
 */
export function asn1UtcTime(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Asn1Error('INVALID_TIME', 'Invalid Date for UTCTime')
  }
  const year = date.getUTCFullYear()
  if (year < 1950 || year > 2049) {
    throw new Asn1Error(
      'INVALID_TIME',
      'UTCTime year must be between 1950 and 2049 (use GeneralizedTime otherwise)'
    )
  }
  const out = new Uint8Array(13)
  write2Digits(out, 0, year % 100)
  write2Digits(out, 2, date.getUTCMonth() + 1)
  write2Digits(out, 4, date.getUTCDate())
  write2Digits(out, 6, date.getUTCHours())
  write2Digits(out, 8, date.getUTCMinutes())
  write2Digits(out, 10, date.getUTCSeconds())
  out[12] = 90 // 'Z'
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.UTC_TIME,
    value: out,
  }
}

/**
 * Create a canonical DER `GeneralizedTime` (`YYYYMMDDHHMMSS[.f+]Z`) node from a `Date`.
 *
 * @param {Date} date
 * @returns {Asn1NodeInput}
 */
export function asn1GeneralizedTime(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Asn1Error('INVALID_TIME', 'Invalid Date for GeneralizedTime')
  }
  const year = date.getUTCFullYear()
  if (year < 0 || year > 9999) {
    throw new Asn1Error(
      'INVALID_TIME',
      'GeneralizedTime year must be between 0000 and 9999'
    )
  }
  const ms = date.getUTCMilliseconds()
  let frac = ''
  if (ms > 0) {
    frac = String(ms).padStart(3, '0').replace(/0+$/, '')
  }
  const out = new Uint8Array(15 + (frac.length > 0 ? 1 + frac.length : 0))
  write2Digits(out, 0, Math.floor(year / 100))
  write2Digits(out, 2, year % 100)
  write2Digits(out, 4, date.getUTCMonth() + 1)
  write2Digits(out, 6, date.getUTCDate())
  write2Digits(out, 8, date.getUTCHours())
  write2Digits(out, 10, date.getUTCMinutes())
  write2Digits(out, 12, date.getUTCSeconds())
  let pos = 14
  if (frac.length > 0) {
    out[pos++] = 46 // '.'
    for (let i = 0; i < frac.length; i++) {
      out[pos++] = frac.charCodeAt(i)
    }
  }
  out[pos] = 90 // 'Z'
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: false,
    tagNumber: Tag.GENERALIZED_TIME,
    value: out,
  }
}

/**
 * Create a DER `SEQUENCE` node.
 *
 * @param {readonly Asn1NodeInput[]} children
 * @returns {Asn1NodeInput}
 */
export function asn1Sequence(children) {
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: true,
    tagNumber: Tag.SEQUENCE,
    children,
  }
}

/**
 * Create a DER `SET` node.
 *
 * @param {readonly Asn1NodeInput[]} children
 * @returns {Asn1NodeInput}
 */
export function asn1Set(children) {
  return {
    tagClass: TagClass.UNIVERSAL,
    constructed: true,
    tagNumber: Tag.SET,
    children,
  }
}

/**
 * Create a context-specific (`[tagNumber]`) ASN.1 node.
 *
 * When `content` is a `Uint8Array`, creates a primitive IMPLICIT node by default
 * (pass `constructed = true` for pre-encoded constructed content).
 * When `content` is an array of child nodes, creates a constructed node.
 *
 * @param {number} tagNumber
 * @param {Uint8Array | readonly Asn1NodeInput[]} content
 * @param {boolean} [constructed]
 * @returns {Asn1NodeInput}
 */
export function asn1Context(tagNumber, content, constructed) {
  if (content instanceof Uint8Array) {
    return {
      tagClass: TagClass.CONTEXT,
      constructed: constructed ?? false,
      tagNumber,
      value: content,
    }
  }
  return {
    tagClass: TagClass.CONTEXT,
    constructed: constructed ?? true,
    tagNumber,
    children: content,
  }
}
