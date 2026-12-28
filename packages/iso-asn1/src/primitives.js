/**
 * Low-level zero-allocation ASN.1 DER/BER wire primitives.
 *
 * @module
 */

import { Asn1Error } from './errors.js'

/**
 * @import {
 *   LengthReadResult,
 *   ReadLengthOptions,
 *   TagClassValue,
 *   TagReadResult,
 * } from './types.js'
 */

/**
 * Constructed bit (bit 6 = `0x20`) in the initial identifier octet.
 */
export const CONSTRUCTED_BIT = 0x20

/**
 * ASN.1 identifier tag classes (bits 8–7 shifted down by 6).
 */
export const TagClass = Object.freeze(
  /** @type {const} */ ({
    UNIVERSAL: 0,
    APPLICATION: 1,
    CONTEXT: 2,
    PRIVATE: 3,
  })
)

/**
 * Standard ASN.1 Universal tag numbers (X.680 / X.690).
 */
export const Tag = Object.freeze({
  EOC: 0x00,
  BOOLEAN: 0x01,
  INTEGER: 0x02,
  BIT_STRING: 0x03,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OBJECT_IDENTIFIER: 0x06,
  OBJECT_DESCRIPTOR: 0x07,
  EXTERNAL: 0x08,
  REAL: 0x09,
  ENUMERATED: 0x0a,
  EMBEDDED_PDV: 0x0b,
  UTF8_STRING: 0x0c,
  RELATIVE_OID: 0x0d,
  SEQUENCE: 0x10,
  SET: 0x11,
  NUMERIC_STRING: 0x12,
  PRINTABLE_STRING: 0x13,
  T61_STRING: 0x14,
  VIDEOTEX_STRING: 0x15,
  IA5_STRING: 0x16,
  UTC_TIME: 0x17,
  GENERALIZED_TIME: 0x18,
  GRAPHIC_STRING: 0x19,
  VISIBLE_STRING: 0x1a,
  GENERAL_STRING: 0x1b,
  UNIVERSAL_STRING: 0x1c,
  BMP_STRING: 0x1e,
})

/** Maximum supported tag number (signed 31-bit safe integer). */
const MAX_TAG_NUMBER = 0x7fffffff

/** Maximum supported definite length (signed 31-bit safe integer). */
const MAX_DEFINITE_LENGTH = 0x7fffffff

/**
 * Maximum encoded byte length for a single OID base-128 subidentifier (224 bits;
 * comfortably covers 128-bit UUID arcs under `2.25.*` while preventing BigInt DoS).
 */
export const MAX_OID_SUBID_BYTES = 32

/** Maximum decimal digits for an OID arc (~224 bits). */
const MAX_OID_ARC_DIGITS = 68

/**
 * Compute the exact number of wire bytes required to encode `tagNumber`.
 *
 * @param {number} tagNumber
 * @returns {number}
 */
export function tagLength(tagNumber) {
  if (
    typeof tagNumber !== 'number' ||
    !Number.isInteger(tagNumber) ||
    tagNumber < 0 ||
    tagNumber > MAX_TAG_NUMBER
  ) {
    throw new Asn1Error('INVALID_TAG', 'Tag number out of valid range')
  }
  if (tagNumber < 31) {
    return 1
  }
  let len = 1
  let v = tagNumber
  do {
    len++
    v >>>= 7
  } while (v > 0)
  return len
}

/**
 * Compute the exact number of wire bytes required to encode definite `length` in DER.
 *
 * @param {number} length
 * @returns {number}
 */
export function lengthByteLength(length) {
  if (
    typeof length !== 'number' ||
    !Number.isInteger(length) ||
    length < 0 ||
    length > MAX_DEFINITE_LENGTH
  ) {
    throw new Asn1Error('INVALID_LENGTH', 'Length out of valid range')
  }
  if (length < 0x80) {
    return 1
  }
  if (length < 0x100) {
    return 2
  }
  if (length < 0x10000) {
    return 3
  }
  if (length < 0x1000000) {
    return 4
  }
  return 5
}

/**
 * Compute the total wire byte length of a DER TLV element.
 *
 * @param {number} tagNumber
 * @param {number} contentLength
 * @returns {number}
 */
export function tlvLength(tagNumber, contentLength) {
  return tagLength(tagNumber) + lengthByteLength(contentLength) + contentLength
}

/**
 * Parse an ASN.1 identifier tag starting at `offset`.
 *
 * Supports both short-form (`0..30`) and base-128 high-tag-number (`>= 31`)
 * encodings, enforcing canonical minimal representation when `strict` is `true`.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @param {number} [end]
 * @param {boolean} [strict]
 * @returns {TagReadResult}
 */
export function readTag(bytes, offset = 0, end = bytes.length, strict = true) {
  if (offset >= end) {
    throw new Asn1Error(
      'TRUNCATED',
      'Unexpected end of input while reading tag',
      offset
    )
  }

  const first = bytes[offset]
  const tagClass = /** @type {TagClassValue} */ ((first >>> 6) & 0x03)
  const constructed = (first & CONSTRUCTED_BIT) !== 0
  const lowBits = first & 0x1f

  if (lowBits < 31) {
    return {
      tagClass,
      constructed,
      tagNumber: lowBits,
      byteLength: 1,
      nextOffset: offset + 1,
    }
  }

  let pos = offset + 1
  if (pos >= end) {
    throw new Asn1Error(
      'TRUNCATED',
      'Unexpected end of input in high-tag-number encoding',
      offset
    )
  }

  const firstSub = bytes[pos]
  if (strict && firstSub === 0x80) {
    throw new Asn1Error(
      'NON_CANONICAL_TAG',
      'High-tag-number encoding has leading zero octet',
      offset
    )
  }

  let tagNumber = 0
  while (true) {
    if (pos >= end) {
      throw new Asn1Error(
        'TRUNCATED',
        'Unterminated high-tag-number encoding',
        offset
      )
    }
    const octet = bytes[pos++]
    if (tagNumber > 0x00ffffff) {
      throw new Asn1Error(
        'TAG_OVERFLOW',
        'Tag number exceeds 31-bit limit',
        offset
      )
    }
    tagNumber = (tagNumber << 7) | (octet & 0x7f)
    if ((octet & 0x80) === 0) {
      break
    }
  }

  if (strict && tagNumber < 31) {
    throw new Asn1Error(
      'NON_CANONICAL_TAG',
      'Tag number < 31 encoded in high-tag-number form',
      offset
    )
  }

  return {
    tagClass,
    constructed,
    tagNumber,
    byteLength: pos - offset,
    nextOffset: pos,
  }
}

/**
 * Write an ASN.1 identifier tag directly into `out` at `offset` (zero allocation).
 * Returns the new byte offset after the written tag.
 *
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {TagClassValue} tagClass
 * @param {boolean} constructed
 * @param {number} tagNumber
 * @returns {number}
 */
export function writeTag(out, offset, tagClass, constructed, tagNumber) {
  if (tagClass < 0 || tagClass > 3 || (tagClass | 0) !== tagClass) {
    throw new Asn1Error('INVALID_TAG', 'Invalid tag class', offset)
  }
  const lead = (tagClass << 6) | (constructed ? CONSTRUCTED_BIT : 0)
  if (tagNumber < 31) {
    if (tagNumber < 0 || !Number.isInteger(tagNumber)) {
      throw new Asn1Error('INVALID_TAG', 'Invalid tag number', offset)
    }
    out[offset] = lead | tagNumber
    return offset + 1
  }

  if (tagNumber > MAX_TAG_NUMBER || !Number.isInteger(tagNumber)) {
    throw new Asn1Error('INVALID_TAG', 'Tag number out of valid range', offset)
  }

  out[offset] = lead | 0x1f
  // Determine number of 7-bit groups (at most 5 for 31-bit integer)
  const len = tagLength(tagNumber) - 1
  let v = tagNumber
  for (let i = len; i >= 1; i--) {
    out[offset + i] = (v & 0x7f) | (i === len ? 0 : 0x80)
    v >>>= 7
  }
  return offset + 1 + len
}

/**
 * Parse an ASN.1 DER/BER length field starting at `offset`.
 *
 * Performs upfront length-bomb bounds checks against `end` and `maxLength`.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @param {number} [end]
 * @param {ReadLengthOptions} [options]
 * @returns {LengthReadResult}
 */
export function readLength(
  bytes,
  offset = 0,
  end = bytes.length,
  options = undefined
) {
  const strict = options?.strict ?? true
  const allowIndefinite = options?.allowIndefinite ?? !strict

  if (offset >= end) {
    throw new Asn1Error(
      'TRUNCATED',
      'Unexpected end of input while reading length',
      offset
    )
  }

  const first = bytes[offset]
  if (first < 0x80) {
    const contentOffset = offset + 1
    const maxLen = options?.maxLength ?? end - contentOffset
    if (first > maxLen) {
      throw new Asn1Error(
        'LENGTH_EXCEEDS_PARENT',
        'Declared length exceeds available bytes',
        offset
      )
    }
    return {
      length: first,
      indefinite: false,
      byteLength: 1,
      nextOffset: contentOffset,
    }
  }

  if (first === 0x80) {
    if (!allowIndefinite) {
      throw new Asn1Error(
        'INDEFINITE_LENGTH',
        'Indefinite length is not allowed in DER',
        offset
      )
    }
    return {
      length: -1,
      indefinite: true,
      byteLength: 1,
      nextOffset: offset + 1,
    }
  }

  if (first === 0xff) {
    throw new Asn1Error(
      'INVALID_LENGTH',
      'Reserved length octet 0xff is invalid',
      offset
    )
  }

  const count = first & 0x7f
  const contentOffset = offset + 1 + count
  if (contentOffset > end) {
    throw new Asn1Error(
      'TRUNCATED',
      'Unexpected end of input in long-form length',
      offset
    )
  }

  if (strict && bytes[offset + 1] === 0x00) {
    throw new Asn1Error(
      'NON_CANONICAL_LENGTH',
      'Long-form length has leading zero octet',
      offset
    )
  }

  // Skip leading zeros in BER while checking overflow
  let start = offset + 1
  if (!strict) {
    while (start < contentOffset && bytes[start] === 0) {
      start++
    }
  }

  const sigBytes = contentOffset - start
  if (sigBytes > 4) {
    throw new Asn1Error(
      'LENGTH_OVERFLOW',
      'Declared length exceeds 31-bit limit',
      offset
    )
  }

  let length = 0
  for (let i = start; i < contentOffset; i++) {
    length = length * 256 + bytes[i]
  }

  if (length > MAX_DEFINITE_LENGTH) {
    throw new Asn1Error(
      'LENGTH_OVERFLOW',
      'Declared length exceeds 31-bit limit',
      offset
    )
  }

  if (strict && length < 0x80) {
    throw new Asn1Error(
      'NON_CANONICAL_LENGTH',
      'Length < 128 encoded in long form',
      offset
    )
  }

  const maxLen = options?.maxLength ?? end - contentOffset
  if (length > maxLen) {
    throw new Asn1Error(
      'LENGTH_EXCEEDS_PARENT',
      'Declared length exceeds available bytes',
      offset
    )
  }

  return {
    length,
    indefinite: false,
    byteLength: 1 + count,
    nextOffset: contentOffset,
  }
}

/**
 * Write a canonical DER definite length directly into `out` at `offset` (zero allocation).
 * Returns the new byte offset after the written length.
 *
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} length
 * @returns {number}
 */
export function writeLength(out, offset, length) {
  if (length < 0 || length > MAX_DEFINITE_LENGTH || !Number.isInteger(length)) {
    throw new Asn1Error('INVALID_LENGTH', 'Length out of valid range', offset)
  }
  if (length < 0x80) {
    out[offset] = length
    return offset + 1
  }
  if (length < 0x100) {
    out[offset] = 0x81
    out[offset + 1] = length
    return offset + 2
  }
  if (length < 0x10000) {
    out[offset] = 0x82
    out[offset + 1] = length >>> 8
    out[offset + 2] = length & 0xff
    return offset + 3
  }
  if (length < 0x1000000) {
    out[offset] = 0x83
    out[offset + 1] = length >>> 16
    out[offset + 2] = (length >>> 8) & 0xff
    out[offset + 3] = length & 0xff
    return offset + 4
  }
  out[offset] = 0x84
  out[offset + 1] = (length >>> 24) & 0xff
  out[offset + 2] = (length >>> 16) & 0xff
  out[offset + 3] = (length >>> 8) & 0xff
  out[offset + 4] = length & 0xff
  return offset + 5
}

/**
 * Parse a non-negative decimal arc substring from `oid[start..end)` into a
 * safe JS number or `bigint` (for arcs > 2^53 - 1, such as `2.25.<uuid>`).
 *
 * @param {string} oid
 * @param {number} start
 * @param {number} end
 * @returns {number | bigint}
 */
function parseOidArc(oid, start, end) {
  const len = end - start
  if (len === 0) {
    throw new Asn1Error('INVALID_OID', 'Empty arc in OBJECT IDENTIFIER')
  }
  if (len > MAX_OID_ARC_DIGITS) {
    throw new Asn1Error(
      'INVALID_OID',
      'OBJECT IDENTIFIER arc exceeds maximum supported size'
    )
  }
  if (len > 1 && oid.charCodeAt(start) === 48) {
    throw new Asn1Error('INVALID_OID', 'Leading zero in OBJECT IDENTIFIER arc')
  }
  if (len <= 15) {
    let n = 0
    for (let i = start; i < end; i++) {
      const d = oid.charCodeAt(i) - 48
      if (d < 0 || d > 9) {
        throw new Asn1Error(
          'INVALID_OID',
          'Non-digit character in OBJECT IDENTIFIER'
        )
      }
      n = n * 10 + d
    }
    return n
  }
  // BigInt path for very large arcs (e.g. UUID-based OIDs under 2.25.*)
  for (let i = start; i < end; i++) {
    const d = oid.charCodeAt(i) - 48
    if (d < 0 || d > 9) {
      throw new Asn1Error(
        'INVALID_OID',
        'Non-digit character in OBJECT IDENTIFIER'
      )
    }
  }
  return BigInt(oid.slice(start, end))
}

/**
 * Push a base-128 VLQ subidentifier (number or bigint) onto `out`.
 *
 * @param {number[]} out
 * @param {number | bigint} value
 */
function pushBase128(out, value) {
  if (typeof value === 'number') {
    if (value < 0x80) {
      out.push(value)
      return
    }
    if (value < 0x4000) {
      out.push((value >>> 7) | 0x80, value & 0x7f)
      return
    }
    if (value < 0x200000) {
      out.push(
        ((value >>> 14) & 0x7f) | 0x80,
        ((value >>> 7) & 0x7f) | 0x80,
        value & 0x7f
      )
      return
    }
    if (value < 0x10000000) {
      out.push(
        ((value >>> 21) & 0x7f) | 0x80,
        ((value >>> 14) & 0x7f) | 0x80,
        ((value >>> 7) & 0x7f) | 0x80,
        value & 0x7f
      )
      return
    }
    // 29..53-bit safe integer
    const tmp = []
    let v = value
    tmp.push(v % 128)
    v = Math.floor(v / 128)
    while (v > 0) {
      tmp.push((v % 128) | 0x80)
      v = Math.floor(v / 128)
    }
    for (let i = tmp.length - 1; i >= 0; i--) {
      out.push(tmp[i])
    }
    return
  }

  const tmp = []
  let v = value
  tmp.push(Number(v & 0x7fn))
  v >>= 7n
  while (v > 0n) {
    if (tmp.length >= MAX_OID_SUBID_BYTES) {
      throw new Asn1Error(
        'INVALID_OID',
        'OBJECT IDENTIFIER subidentifier exceeds maximum length'
      )
    }
    tmp.push(Number(v & 0x7fn) | 0x80)
    v >>= 7n
  }
  for (let i = tmp.length - 1; i >= 0; i--) {
    out.push(tmp[i])
  }
}

/**
 * Encode a dot-separated OID string (e.g. `'1.2.840.113549.1.1.11'`) into
 * canonical DER `OBJECT IDENTIFIER` content octets (without TLV header).
 *
 * @param {string} oid
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encodeOid(oid) {
  if (typeof oid !== 'string' || oid.length < 3) {
    throw new Asn1Error('INVALID_OID', 'Invalid OBJECT IDENTIFIER string')
  }

  /** @type {(number | bigint)[]} */
  const arcs = []
  let start = 0
  const len = oid.length
  for (let i = 0; i <= len; i++) {
    if (i === len || oid.charCodeAt(i) === 46) {
      arcs.push(parseOidArc(oid, start, i))
      start = i + 1
    }
  }

  if (arcs.length < 2) {
    throw new Asn1Error(
      'INVALID_OID',
      'OBJECT IDENTIFIER must have at least two arcs'
    )
  }

  const first = arcs[0]
  const second = arcs[1]
  if (typeof first !== 'number' || first > 2) {
    throw new Asn1Error('INVALID_OID', 'First OID arc must be 0, 1, or 2')
  }

  /** @type {number | bigint} */
  let combined
  if (first < 2) {
    if (typeof second !== 'number' || second >= 40) {
      throw new Asn1Error(
        'INVALID_OID',
        'Second OID arc must be < 40 when first arc is 0 or 1'
      )
    }
    combined = first * 40 + second
  } else if (
    typeof second === 'number' &&
    second <= Number.MAX_SAFE_INTEGER - 80
  ) {
    combined = 80 + second
  } else {
    combined = 80n + BigInt(second)
  }

  /** @type {number[]} */
  const out = []
  pushBase128(out, combined)
  for (let i = 2; i < arcs.length; i++) {
    pushBase128(out, arcs[i])
  }
  return Uint8Array.from(out)
}

/**
 * Decode canonical DER `OBJECT IDENTIFIER` content octets into a dot-separated
 * OID string (e.g. `'1.2.840.113549.1.1.11'`).
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @param {number} [end]
 * @returns {string}
 */
export function decodeOid(bytes, offset = 0, end = bytes.length) {
  if (!(bytes instanceof Uint8Array)) {
    throw new Asn1Error('INVALID_INPUT', 'Expected Uint8Array for OID', 0)
  }
  if (
    !Number.isInteger(offset) ||
    !Number.isInteger(end) ||
    offset < 0 ||
    end > bytes.length
  ) {
    throw new Asn1Error('INVALID_INPUT', 'Invalid OID slice bounds', 0)
  }
  if (offset >= end) {
    throw new Asn1Error('INVALID_OID', 'Empty OBJECT IDENTIFIER', offset)
  }
  if ((bytes[end - 1] & 0x80) !== 0) {
    throw new Asn1Error(
      'INVALID_OID',
      'Unterminated OBJECT IDENTIFIER',
      end - 1
    )
  }

  let pos = offset
  let out = ''
  let isFirst = true

  while (pos < end) {
    const startPos = pos
    const firstByte = bytes[pos]
    if (firstByte === 0x80) {
      throw new Asn1Error(
        'NON_CANONICAL_OID',
        'OBJECT IDENTIFIER subidentifier has leading 0x80 octet',
        startPos
      )
    }

    if (firstByte < 0x80) {
      pos++
      if (isFirst) {
        isFirst = false
        if (firstByte < 40) {
          out = `0.${firstByte}`
        } else if (firstByte < 80) {
          out = `1.${firstByte - 40}`
        } else {
          out = `2.${firstByte - 80}`
        }
      } else {
        out += `.${firstByte}`
      }
      continue
    }

    // Multi-byte base-128 subidentifier: stay in safe integer arithmetic up to 7 bytes (49 bits)
    let val = 0
    let count = 0
    let bigVal = 0n
    let useBig = false

    while (pos < end) {
      if (pos - startPos >= MAX_OID_SUBID_BYTES) {
        throw new Asn1Error(
          'INVALID_OID',
          'OBJECT IDENTIFIER subidentifier exceeds maximum length',
          startPos
        )
      }
      const b = bytes[pos++]
      if (useBig) {
        bigVal = (bigVal << 7n) | BigInt(b & 0x7f)
      } else if (count === 7) {
        useBig = true
        bigVal = (BigInt(val) << 7n) | BigInt(b & 0x7f)
      } else {
        val = val * 128 + (b & 0x7f)
        count++
      }
      if ((b & 0x80) === 0) {
        break
      }
    }

    if (isFirst) {
      isFirst = false
      if (useBig) {
        out = `2.${(bigVal - 80n).toString()}`
      } else if (val < 40) {
        out = `0.${val}`
      } else if (val < 80) {
        out = `1.${val - 40}`
      } else {
        out = `2.${val - 80}`
      }
    } else if (useBig) {
      out += `.${bigVal.toString()}`
    } else {
      out += `.${val}`
    }
  }

  return out
}
