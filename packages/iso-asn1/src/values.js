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
const HAS_NATIVE_TO_HEX =
  typeof (/** @type {any} */ (Uint8Array.prototype).toHex) === 'function'

/**
 * Convert bytes to lowercase hex string.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  if (HAS_NATIVE_TO_HEX) {
    return /** @type {string} */ (/** @type {any} */ (bytes).toHex())
  }
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    out += HEX_CHARS[b >>> 4] + HEX_CHARS[b & 0x0f]
  }
  return out
}

/**
 * Validate UTF-8 bytes in `[start, end)` per RFC 3629 (fast-paths ASCII).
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
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= end) {
        return false
      }
      const b1 = bytes[i + 1]
      if (
        (b1 & 0xc0) !== 0x80 ||
        (bytes[i + 2] & 0xc0) !== 0x80 ||
        (b0 === 0xe0 && b1 < 0xa0) ||
        (b0 === 0xed && b1 >= 0xa0)
      ) {
        return false
      }
      i += 3
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= end) {
        return false
      }
      const b1 = bytes[i + 1]
      if (
        (b1 & 0xc0) !== 0x80 ||
        (bytes[i + 2] & 0xc0) !== 0x80 ||
        (bytes[i + 3] & 0xc0) !== 0x80 ||
        (b0 === 0xf0 && b1 < 0x90) ||
        (b0 === 0xf4 && b1 > 0x8f)
      ) {
        return false
      }
      i += 4
    } else {
      return false
    }
  }
  return true
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function utf8BytesToString(bytes) {
  const len = bytes.length
  if (len === 0) {
    return ''
  }
  if (len <= 128) {
    let s = ''
    for (let i = 0; i < len; i++) {
      if (bytes[i] >= 0x80) {
        s = ''
        break
      }
      s += String.fromCharCode(bytes[i])
    }
    if (s.length === len) {
      return s
    }
  }
  if (utf8Decoder === undefined) {
    utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  }
  try {
    return utf8Decoder.decode(bytes)
  } catch (err) {
    throw new Asn1Error('ERR_ASN1_INVALID_UTF8', 'Invalid UTF-8', {
      cause: err,
    })
  }
}

/**
 * @param {string} str
 * @returns {Uint8Array<ArrayBuffer>}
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
  if (utf8Encoder === undefined) {
    utf8Encoder = new TextEncoder()
  }
  return utf8Encoder.encode(str)
}

/**
 * @param {Asn1Node | Uint8Array} input
 * @param {number} expectedTag
 * @returns {{ bytes: Uint8Array, offset: number }}
 */
function unwrapPrimitive(input, expectedTag) {
  if (input instanceof Uint8Array) {
    return { bytes: input, offset: 0 }
  }
  if (
    input.tagClass !== TagClass.UNIVERSAL ||
    input.constructed ||
    input.tagNumber !== expectedTag
  ) {
    throw new Asn1Error(
      'ERR_ASN1_UNEXPECTED_TAG',
      `Expected universal tag 0x${expectedTag.toString(16)}`,
      { offset: input.offset }
    )
  }
  return { bytes: input.value, offset: input.offset }
}

/**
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
    maxDay = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
  }
  return day <= maxDay
}

/**
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @returns {number}
 */
function read2Digits(bytes, pos) {
  const d0 = bytes[pos] - 48
  const d1 = bytes[pos + 1] - 48
  return d0 < 0 || d0 > 9 || d1 < 0 || d1 > 9 ? -1 : d0 * 10 + d1
}

/**
 * Parse trailing `Z` or BER `(+-)HHMM` timezone suffix into milliseconds offset.
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} end
 * @param {number} offset
 * @param {boolean} strict
 * @returns {number}
 */
function parseTzOffsetMs(bytes, pos, end, offset, strict) {
  if (pos === end - 1 && bytes[pos] === 90 /* 'Z' */) {
    return 0
  }
  if (!strict && pos + 5 === end && (bytes[pos] === 43 || bytes[pos] === 45)) {
    const tzH = read2Digits(bytes, pos + 1)
    const tzM = read2Digits(bytes, pos + 3)
    if (tzH >= 0 && tzH <= 23 && tzM >= 0 && tzM <= 59) {
      return (bytes[pos] === 43 ? 1 : -1) * (tzH * 60 + tzM) * 60000
    }
  }
  throw new Asn1Error(
    strict ? 'ERR_ASN1_NON_CANONICAL_TIME' : 'ERR_ASN1_INVALID_TIME',
    'Invalid ASN.1 time timezone',
    { offset }
  )
}

/**
 * Build a UTC `Date` preserving years `0000..0099` without legacy 1900 offset.
 *
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @param {number} hour
 * @param {number} minute
 * @param {number} second
 * @param {number} ms
 * @param {number} tzOffsetMs
 * @returns {Date}
 */
function makeUtcDate(year, month, day, hour, minute, second, ms, tzOffsetMs) {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, ms)
  if (tzOffsetMs !== 0) {
    date.setTime(date.getTime() - tzOffsetMs)
  }
  return date
}

/**
 * Validate or parse `UTCTime` bytes in `[start, end)`.
 * Returns `undefined` when `toDate` is `false` (zero allocation for `decode()`).
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {number} offset
 * @param {boolean} strict
 * @param {boolean} toDate
 * @returns {Date | undefined}
 */
function parseUtcTimeSpan(bytes, start, end, offset, strict, toDate) {
  const len = end - start
  if (strict) {
    if (len !== 13 || bytes[end - 1] !== 90) {
      throw new Asn1Error(
        'ERR_ASN1_NON_CANONICAL_TIME',
        'DER UTCTime must be YYMMDDHHMMSSZ',
        { offset }
      )
    }
  } else if (len < 11) {
    throw new Asn1Error('ERR_ASN1_INVALID_TIME', 'UTCTime too short', {
      offset,
    })
  }

  const yy = read2Digits(bytes, start)
  const month = read2Digits(bytes, start + 2)
  const day = read2Digits(bytes, start + 4)
  const hour = read2Digits(bytes, start + 6)
  const minute = read2Digits(bytes, start + 8)
  if (yy < 0 || month < 0 || day < 0 || hour < 0 || minute < 0) {
    throw new Asn1Error('ERR_ASN1_INVALID_TIME', 'Invalid UTCTime digits', {
      offset,
    })
  }

  let pos = start + 10
  let second = 0
  if (strict) {
    second = read2Digits(bytes, pos)
    if (second < 0) {
      throw new Asn1Error('ERR_ASN1_INVALID_TIME', 'Invalid UTCTime digits', {
        offset,
      })
    }
    pos += 2
  } else if (pos + 2 <= end) {
    const s = read2Digits(bytes, pos)
    if (s >= 0) {
      second = s
      pos += 2
    }
  }

  const year = yy >= 50 ? 1900 + yy : 2000 + yy
  if (!isValidCalendarDate(year, month, day, hour, minute, second)) {
    throw new Asn1Error('ERR_ASN1_INVALID_TIME', 'Invalid UTCTime date', {
      offset,
    })
  }
  const tzOffsetMs = strict
    ? 0
    : parseTzOffsetMs(bytes, pos, end, offset, false)
  return toDate
    ? makeUtcDate(year, month, day, hour, minute, second, 0, tzOffsetMs)
    : undefined
}

/**
 * Validate or parse `GeneralizedTime` bytes in `[start, end)`.
 * Returns `undefined` when `toDate` is `false` (zero allocation for `decode()`).
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {number} offset
 * @param {boolean} strict
 * @param {boolean} toDate
 * @returns {Date | undefined}
 */
function parseGeneralizedTimeSpan(bytes, start, end, offset, strict, toDate) {
  const len = end - start
  if (len < 15 || (strict && bytes[end - 1] !== 90)) {
    throw new Asn1Error(
      strict ? 'ERR_ASN1_NON_CANONICAL_TIME' : 'ERR_ASN1_INVALID_TIME',
      'Invalid GeneralizedTime',
      { offset }
    )
  }

  const yHi = read2Digits(bytes, start)
  const yLo = read2Digits(bytes, start + 2)
  const month = read2Digits(bytes, start + 4)
  const day = read2Digits(bytes, start + 6)
  const hour = read2Digits(bytes, start + 8)
  const minute = read2Digits(bytes, start + 10)
  const second = read2Digits(bytes, start + 12)
  if (
    yHi < 0 ||
    yLo < 0 ||
    month < 0 ||
    day < 0 ||
    hour < 0 ||
    minute < 0 ||
    second < 0
  ) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_TIME',
      'Invalid GeneralizedTime digits',
      { offset }
    )
  }
  const year = yHi * 100 + yLo
  if (!isValidCalendarDate(year, month, day, hour, minute, second)) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_TIME',
      'Invalid GeneralizedTime date',
      { offset }
    )
  }

  let pos = start + 14
  let ms = 0
  if (
    pos < end &&
    (bytes[pos] === 46 /* '.' */ || (!strict && bytes[pos] === 44))
  ) {
    pos++
    const fracStart = pos
    let scale = 100
    while (pos < end && bytes[pos] >= 48 && bytes[pos] <= 57) {
      if (scale >= 1) {
        ms += (bytes[pos] - 48) * scale
        scale /= 10
      }
      pos++
    }
    if (pos === fracStart) {
      throw new Asn1Error(
        strict ? 'ERR_ASN1_NON_CANONICAL_TIME' : 'ERR_ASN1_INVALID_TIME',
        'Empty fractional seconds',
        { offset }
      )
    }
    if (strict && bytes[pos - 1] === 48) {
      throw new Asn1Error(
        'ERR_ASN1_NON_CANONICAL_TIME',
        'Trailing zero in GeneralizedTime fraction',
        { offset }
      )
    }
  }

  const tzOffsetMs = parseTzOffsetMs(bytes, pos, end, offset, strict)
  return toDate
    ? makeUtcDate(year, month, day, hour, minute, second, ms, tzOffsetMs)
    : undefined
}

/**
 * Validate DER `UTCTime` content bytes in `[start, end)` (zero allocation).
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {number} offset
 */
export function validateDerUtcTime(bytes, start, end, offset) {
  parseUtcTimeSpan(bytes, start, end, offset, true, false)
}

/**
 * Validate DER `GeneralizedTime` content bytes in `[start, end)` (zero allocation).
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {number} offset
 */
export function validateDerGeneralizedTime(bytes, start, end, offset) {
  parseGeneralizedTimeSpan(bytes, start, end, offset, true, false)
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
  const { bytes, offset } = unwrapPrimitive(input, Tag.BOOLEAN)
  if (bytes.length !== 1) {
    throw new Asn1Error('ERR_ASN1_INVALID_BOOLEAN', 'BOOLEAN must be 1 byte', {
      offset,
    })
  }
  const b = bytes[0]
  if (strict && b !== 0x00 && b !== 0xff) {
    throw new Asn1Error(
      'ERR_ASN1_NON_CANONICAL_BOOLEAN',
      'DER BOOLEAN must be 0x00 or 0xff',
      { offset }
    )
  }
  return b !== 0
}

/**
 * Decode an ASN.1 INTEGER (or ENUMERATED) node or content bytes as `bigint`.
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {bigint}
 */
export function decodeInteger(input, options) {
  const strict = options?.strict ?? true
  let bytes
  let offset
  if (input instanceof Uint8Array) {
    bytes = input
    offset = 0
  } else {
    if (
      input.tagClass !== TagClass.UNIVERSAL ||
      input.constructed ||
      (input.tagNumber !== Tag.INTEGER && input.tagNumber !== Tag.ENUMERATED)
    ) {
      throw new Asn1Error(
        'ERR_ASN1_UNEXPECTED_TAG',
        'Expected INTEGER or ENUMERATED',
        { offset: input.offset }
      )
    }
    bytes = input.value
    offset = input.offset
  }

  const len = bytes.length
  if (len === 0) {
    throw new Asn1Error('ERR_ASN1_INVALID_INTEGER', 'Empty INTEGER', { offset })
  }
  if (strict && len >= 2) {
    const b0 = bytes[0]
    const b1 = bytes[1]
    if (
      (b0 === 0x00 && (b1 & 0x80) === 0) ||
      (b0 === 0xff && (b1 & 0x80) !== 0)
    ) {
      throw new Asn1Error(
        'ERR_ASN1_NON_CANONICAL_INTEGER',
        'Non-canonical INTEGER',
        { offset }
      )
    }
  }

  const negative = (bytes[0] & 0x80) !== 0
  if (len <= 6) {
    let n = negative ? bytes[0] - 256 : bytes[0]
    for (let i = 1; i < len; i++) {
      n = n * 256 + bytes[i]
    }
    return BigInt(n)
  }

  const unsigned = BigInt(`0x${bytesToHex(bytes)}`)
  return negative ? unsigned - (1n << BigInt(len * 8)) : unsigned
}

/**
 * Decode a non-negative ASN.1 INTEGER into minimal unsigned big-endian bytes (zero copy).
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {Uint8Array}
 */
export function decodeIntegerBytes(input, options) {
  const strict = options?.strict ?? true
  const { bytes, offset } = unwrapPrimitive(input, Tag.INTEGER)
  const len = bytes.length
  if (len === 0 || (bytes[0] & 0x80) !== 0) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_INTEGER',
      'Expected non-negative INTEGER',
      { offset }
    )
  }
  if (strict && len >= 2 && bytes[0] === 0x00 && (bytes[1] & 0x80) === 0) {
    throw new Asn1Error(
      'ERR_ASN1_NON_CANONICAL_INTEGER',
      'Non-canonical INTEGER',
      { offset }
    )
  }
  let start = 0
  while (start < len - 1 && bytes[start] === 0x00) {
    start++
  }
  return start === 0 ? bytes : bytes.subarray(start)
}

/**
 * Encode a `bigint`, safe integer `number`, or unsigned big-endian `Uint8Array`
 * into canonical minimal DER INTEGER content octets.
 *
 * @param {bigint | number | Uint8Array} value
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encodeIntegerBytes(value) {
  if (value instanceof Uint8Array) {
    let start = 0
    while (start < value.length && value[start] === 0) {
      start++
    }
    if (start === value.length) {
      return new Uint8Array([0])
    }
    const pad = (value[start] & 0x80) === 0 ? 0 : 1
    const out = new Uint8Array(value.length - start + pad)
    out.set(value.subarray(start), pad)
    return out
  }

  let v
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Asn1Error('ERR_ASN1_INVALID_INTEGER', 'Expected safe integer')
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
    throw new Asn1Error('ERR_ASN1_INVALID_INTEGER', 'Unsupported INTEGER value')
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
 * Decode an ASN.1 BIT STRING node or content bytes (zero-copy view).
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {BitStringValue}
 */
export function decodeBitString(input, options) {
  const strict = options?.strict ?? true
  const { bytes, offset } = unwrapPrimitive(input, Tag.BIT_STRING)
  if (bytes.length === 0) {
    throw new Asn1Error('ERR_ASN1_INVALID_BIT_STRING', 'Empty BIT STRING', {
      offset,
    })
  }
  const unusedBits = bytes[0]
  if (unusedBits > 7 || (bytes.length === 1 && unusedBits !== 0)) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_BIT_STRING',
      'Invalid BIT STRING unused bits',
      { offset }
    )
  }
  if (
    strict &&
    unusedBits > 0 &&
    (bytes[bytes.length - 1] & ((1 << unusedBits) - 1)) !== 0
  ) {
    throw new Asn1Error(
      'ERR_ASN1_NON_CANONICAL_BIT_STRING',
      'Non-zero BIT STRING padding bits',
      { offset }
    )
  }
  return { bytes: bytes.subarray(1), unusedBits }
}

/**
 * Decode an ASN.1 OCTET STRING node or content bytes (zero-copy for DER;
 * concatenates nested chunks for BER constructed OCTET STRINGs when `{ strict: false }`).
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
        'ERR_ASN1_CONSTRUCTED_STRING_IN_DER',
        'Constructed OCTET STRING in DER',
        { offset: input.offset }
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
          'ERR_ASN1_UNEXPECTED_TAG',
          'Expected OCTET STRING chunk',
          { offset: cur.offset }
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
  return unwrapPrimitive(input, Tag.OCTET_STRING).bytes
}

/**
 * Decode an ASN.1 UTF8String node or content bytes.
 *
 * @param {Asn1Node | Uint8Array} input
 * @returns {string}
 */
export function decodeUtf8String(input) {
  const { bytes, offset } = unwrapPrimitive(input, Tag.UTF8_STRING)
  if (!isValidUtf8(bytes, 0, bytes.length)) {
    throw new Asn1Error('ERR_ASN1_INVALID_UTF8', 'Invalid UTF-8', { offset })
  }
  return utf8BytesToString(bytes)
}

/**
 * Decode any universal primitive ASN.1 character string node into a JS string.
 *
 * @param {Asn1Node} node
 * @returns {string}
 */
export function decodeString(node) {
  if (node.tagClass !== TagClass.UNIVERSAL || node.constructed) {
    throw new Asn1Error(
      'ERR_ASN1_UNEXPECTED_TAG',
      'Expected primitive string',
      { offset: node.offset }
    )
  }
  const bytes = node.value
  switch (node.tagNumber) {
    case Tag.UTF8_STRING: {
      if (!isValidUtf8(bytes, 0, bytes.length)) {
        throw new Asn1Error('ERR_ASN1_INVALID_UTF8', 'Invalid UTF-8', {
          offset: node.offset,
        })
      }
      return utf8BytesToString(bytes)
    }
    case Tag.IA5_STRING:
    case Tag.VISIBLE_STRING:
    case Tag.PRINTABLE_STRING:
    case Tag.NUMERIC_STRING: {
      let out = ''
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] >= 0x80) {
          throw new Asn1Error('ERR_ASN1_INVALID_STRING', 'Non-ASCII byte', {
            offset: node.offset,
          })
        }
        out += String.fromCharCode(bytes[i])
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
        throw new Asn1Error('ERR_ASN1_INVALID_STRING', 'Odd BMPString length', {
          offset: node.offset,
        })
      }
      let out = ''
      for (let i = 0; i < bytes.length; i += 2) {
        const cu = (bytes[i] << 8) | bytes[i + 1]
        if (cu >= 0xd800 && cu <= 0xdfff) {
          throw new Asn1Error(
            'ERR_ASN1_INVALID_STRING',
            'Surrogate in BMPString',
            { offset: node.offset }
          )
        }
        out += String.fromCharCode(cu)
      }
      return out
    }
    case Tag.UNIVERSAL_STRING: {
      if ((bytes.length & 3) !== 0) {
        throw new Asn1Error(
          'ERR_ASN1_INVALID_STRING',
          'Invalid UniversalString length',
          { offset: node.offset }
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
            'ERR_ASN1_INVALID_STRING',
            'Invalid UniversalString code point',
            { offset: node.offset }
          )
        }
        out += String.fromCodePoint(cp)
      }
      return out
    }
    default: {
      throw new Asn1Error(
        'ERR_ASN1_UNEXPECTED_TAG',
        `Unsupported string tag 0x${node.tagNumber.toString(16)}`,
        { offset: node.offset }
      )
    }
  }
}

/**
 * Decode an ASN.1 `UTCTime` node or content bytes into a UTC `Date`.
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {Date}
 */
export function decodeUtcTime(input, options) {
  const { bytes, offset } = unwrapPrimitive(input, Tag.UTC_TIME)
  return /** @type {Date} */ (
    parseUtcTimeSpan(
      bytes,
      0,
      bytes.length,
      offset,
      options?.strict ?? true,
      true
    )
  )
}

/**
 * Decode an ASN.1 `GeneralizedTime` node or content bytes into a UTC `Date`.
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {ValueDecodeOptions} [options]
 * @returns {Date}
 */
export function decodeGeneralizedTime(input, options) {
  const { bytes, offset } = unwrapPrimitive(input, Tag.GENERALIZED_TIME)
  return /** @type {Date} */ (
    parseGeneralizedTimeSpan(
      bytes,
      0,
      bytes.length,
      offset,
      options?.strict ?? true,
      true
    )
  )
}

/**
 * Decode either an ASN.1 `UTCTime` or `GeneralizedTime` node into a `Date`.
 *
 * @param {Asn1Node} node
 * @param {ValueDecodeOptions} [options]
 * @returns {Date}
 */
export function decodeTime(node, options) {
  if (node.tagClass === TagClass.UNIVERSAL && !node.constructed) {
    if (node.tagNumber === Tag.UTC_TIME) {
      return decodeUtcTime(node, options)
    }
    if (node.tagNumber === Tag.GENERALIZED_TIME) {
      return decodeGeneralizedTime(node, options)
    }
  }
  throw new Asn1Error(
    'ERR_ASN1_UNEXPECTED_TAG',
    'Expected UTCTime or GeneralizedTime',
    { offset: node.offset }
  )
}

/**
 * @param {number} tagNumber
 * @param {Uint8Array<ArrayBuffer>} value
 * @returns {{ tagClass: 0, constructed: false, tagNumber: number, value: Uint8Array<ArrayBuffer> }}
 */
function universalPrimitive(tagNumber, value) {
  return { tagClass: TagClass.UNIVERSAL, constructed: false, tagNumber, value }
}

/**
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} val
 */
function write2Digits(out, offset, val) {
  out[offset] = 48 + Math.floor(val / 10)
  out[offset + 1] = 48 + (val % 10)
}

/**
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {Date} date
 */
function writeDateTimeFields(out, offset, date) {
  write2Digits(out, offset, date.getUTCMonth() + 1)
  write2Digits(out, offset + 2, date.getUTCDate())
  write2Digits(out, offset + 4, date.getUTCHours())
  write2Digits(out, offset + 6, date.getUTCMinutes())
  write2Digits(out, offset + 8, date.getUTCSeconds())
}

/**
 * Create a DER `BOOLEAN` node.
 *
 * @param {boolean} value
 * @returns {Asn1NodeInput}
 */
export function asn1Boolean(value) {
  return universalPrimitive(Tag.BOOLEAN, new Uint8Array([value ? 0xff : 0x00]))
}

/**
 * Create a canonical DER `INTEGER` node.
 *
 * @param {bigint | number | Uint8Array} value
 * @returns {Asn1NodeInput}
 */
export function asn1Integer(value) {
  return universalPrimitive(Tag.INTEGER, encodeIntegerBytes(value))
}

/**
 * Create a canonical DER `BIT STRING` node.
 *
 * @param {Uint8Array} bytes
 * @param {number} [unusedBits]
 * @returns {Asn1NodeInput}
 */
export function asn1BitString(bytes, unusedBits = 0) {
  if (
    !Number.isInteger(unusedBits) ||
    unusedBits < 0 ||
    unusedBits > 7 ||
    (bytes.length === 0 && unusedBits !== 0)
  ) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_BIT_STRING',
      'Invalid BIT STRING unused bits'
    )
  }
  if (
    unusedBits > 0 &&
    (bytes[bytes.length - 1] & ((1 << unusedBits) - 1)) !== 0
  ) {
    throw new Asn1Error(
      'ERR_ASN1_NON_CANONICAL_BIT_STRING',
      'Non-zero BIT STRING padding bits'
    )
  }
  const value = new Uint8Array(bytes.length + 1)
  value[0] = unusedBits
  value.set(bytes, 1)
  return universalPrimitive(Tag.BIT_STRING, value)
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
  return universalPrimitive(Tag.NULL, EMPTY_BYTES)
}

/**
 * Create a DER `OBJECT IDENTIFIER` node.
 *
 * @param {string} oid
 * @returns {{ tagClass: 0, constructed: false, tagNumber: number, value: Uint8Array<ArrayBuffer> }}
 */
export function asn1Oid(oid) {
  return universalPrimitive(Tag.OBJECT_IDENTIFIER, encodeOid(oid))
}

/**
 * Create a DER `UTF8String` node.
 *
 * @param {string} str
 * @returns {Asn1NodeInput}
 */
export function asn1Utf8String(str) {
  return universalPrimitive(Tag.UTF8_STRING, stringToUtf8Bytes(str))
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
      (c >= 39 && c <= 41) ||
      (c >= 43 && c <= 47) ||
      c === 58 ||
      c === 61 ||
      c === 63
    if (!ok) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_STRING',
        'Invalid PrintableString character'
      )
    }
    out[i] = c
  }
  return universalPrimitive(Tag.PRINTABLE_STRING, out)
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
      throw new Asn1Error('ERR_ASN1_INVALID_STRING', 'Non-ASCII in IA5String')
    }
    out[i] = c
  }
  return universalPrimitive(Tag.IA5_STRING, out)
}

/**
 * Create a canonical DER `UTCTime` (`YYMMDDHHMMSSZ`) node (`1950..2049`).
 *
 * @param {Date} date
 * @returns {Asn1NodeInput}
 */
export function asn1UtcTime(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Asn1Error('ERR_ASN1_INVALID_TIME', 'Invalid Date')
  }
  const year = date.getUTCFullYear()
  if (year < 1950 || year > 2049) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_TIME',
      'UTCTime year must be 1950..2049'
    )
  }
  const out = new Uint8Array(13)
  write2Digits(out, 0, year % 100)
  writeDateTimeFields(out, 2, date)
  out[12] = 90
  return universalPrimitive(Tag.UTC_TIME, out)
}

/**
 * Create a canonical DER `GeneralizedTime` (`YYYYMMDDHHMMSS[.f+]Z`) node.
 *
 * @param {Date} date
 * @returns {Asn1NodeInput}
 */
export function asn1GeneralizedTime(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Asn1Error('ERR_ASN1_INVALID_TIME', 'Invalid Date')
  }
  const year = date.getUTCFullYear()
  if (year < 0 || year > 9999) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_TIME',
      'GeneralizedTime year out of range'
    )
  }
  const ms = date.getUTCMilliseconds()
  const frac = ms > 0 ? String(ms).padStart(3, '0').replace(/0+$/, '') : ''
  const out = new Uint8Array(15 + (frac.length > 0 ? 1 + frac.length : 0))
  write2Digits(out, 0, Math.floor(year / 100))
  write2Digits(out, 2, year % 100)
  writeDateTimeFields(out, 4, date)
  let pos = 14
  if (frac.length > 0) {
    out[pos++] = 46
    for (let i = 0; i < frac.length; i++) {
      out[pos++] = frac.charCodeAt(i)
    }
  }
  out[pos] = 90
  return universalPrimitive(Tag.GENERALIZED_TIME, out)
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
 * @param {number} tagNumber
 * @param {Uint8Array | readonly Asn1NodeInput[]} content
 * @param {boolean} [constructed]
 * @returns {Asn1NodeInput}
 */
export function asn1Context(tagNumber, content, constructed) {
  return content instanceof Uint8Array
    ? {
        tagClass: TagClass.CONTEXT,
        constructed: constructed ?? false,
        tagNumber,
        value: content,
      }
    : {
        tagClass: TagClass.CONTEXT,
        constructed: constructed ?? true,
        tagNumber,
        children: content,
      }
}
