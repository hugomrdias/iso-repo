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

/** Constructed bit (`0x20`) in the initial identifier octet. */
export const CONSTRUCTED_BIT = 0x20

/** ASN.1 identifier tag classes (bits 8–7 shifted down by 6). */
export const TagClass = Object.freeze(
  /** @type {const} */ ({
    UNIVERSAL: 0,
    APPLICATION: 1,
    CONTEXT: 2,
    PRIVATE: 3,
  })
)

/** Standard ASN.1 Universal tag numbers (X.680 / X.690). */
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

const MAX_U31 = 0x7fffffff

/**
 * Maximum encoded byte length for a single OID base-128 subidentifier (224 bits;
 * covers 128-bit `2.25.<UUID>` arcs while preventing BigInt DoS).
 */
export const MAX_OID_SUBID_BYTES = 32
const MAX_OID_ARC_DIGITS = 68

/**
 * Lexicographically compare two byte slices `a[aOff..aOff+aLen)` and
 * `b[bOff..bOff+bLen)` without allocating.
 *
 * @param {Uint8Array} a
 * @param {number} aOff
 * @param {number} aLen
 * @param {Uint8Array} b
 * @param {number} bOff
 * @param {number} bLen
 * @returns {number}
 */
export function compareSlices(a, aOff, aLen, b, bOff, bLen) {
  const minLen = Math.min(aLen, bLen)
  for (let i = 0; i < minLen; i++) {
    const diff = a[aOff + i] - b[bOff + i]
    if (diff !== 0) {
      return diff
    }
  }
  return aLen - bLen
}

/**
 * Compute the exact number of wire bytes required to encode `tagNumber`.
 *
 * @param {number} tagNumber
 * @returns {number}
 */
export function tagLength(tagNumber) {
  if (!Number.isInteger(tagNumber) || tagNumber < 0 || tagNumber > MAX_U31) {
    throw new Asn1Error('ERR_ASN1_INVALID_TAG', 'Tag number out of range')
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
  if (!Number.isInteger(length) || length < 0 || length > MAX_U31) {
    throw new Asn1Error('ERR_ASN1_INVALID_LENGTH', 'Length out of range')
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
  return length < 0x1000000 ? 4 : 5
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
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @param {number} [end]
 * @param {boolean} [strict]
 * @returns {TagReadResult}
 */
export function readTag(bytes, offset = 0, end = bytes.length, strict = true) {
  if (offset >= end) {
    throw new Asn1Error(
      'ERR_ASN1_TRUNCATED',
      'Unexpected end while reading tag',
      { offset }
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
    throw new Asn1Error('ERR_ASN1_TRUNCATED', 'Truncated high-tag-number', {
      offset,
    })
  }
  if (strict && bytes[pos] === 0x80) {
    throw new Asn1Error('ERR_ASN1_NON_CANONICAL_TAG', 'Non-canonical tag', {
      offset,
    })
  }

  let tagNumber = 0
  while (true) {
    if (pos >= end) {
      throw new Asn1Error(
        'ERR_ASN1_TRUNCATED',
        'Unterminated high-tag-number',
        {
          offset,
        }
      )
    }
    const octet = bytes[pos++]
    if (tagNumber > 0x00ffffff) {
      throw new Asn1Error('ERR_ASN1_TAG_OVERFLOW', 'Tag number overflow', {
        offset,
      })
    }
    tagNumber = (tagNumber << 7) | (octet & 0x7f)
    if ((octet & 0x80) === 0) {
      break
    }
  }

  if (strict && tagNumber < 31) {
    throw new Asn1Error('ERR_ASN1_NON_CANONICAL_TAG', 'Non-canonical tag', {
      offset,
    })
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
    throw new Asn1Error('ERR_ASN1_INVALID_TAG', 'Invalid tag class', { offset })
  }
  const lead = (tagClass << 6) | (constructed ? CONSTRUCTED_BIT : 0)
  if (tagNumber < 31) {
    if (tagNumber < 0 || !Number.isInteger(tagNumber)) {
      throw new Asn1Error('ERR_ASN1_INVALID_TAG', 'Invalid tag number', {
        offset,
      })
    }
    out[offset] = lead | tagNumber
    return offset + 1
  }

  const len = tagLength(tagNumber) - 1
  out[offset] = lead | 0x1f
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
      'ERR_ASN1_TRUNCATED',
      'Unexpected end while reading length',
      { offset }
    )
  }

  const first = bytes[offset]
  if (first < 0x80) {
    const nextOffset = offset + 1
    if (first > (options?.maxLength ?? end - nextOffset)) {
      throw new Asn1Error(
        'ERR_ASN1_LENGTH_EXCEEDS_PARENT',
        'Length exceeds bounds',
        { offset }
      )
    }
    return { length: first, indefinite: false, byteLength: 1, nextOffset }
  }

  if (first === 0x80) {
    if (!allowIndefinite) {
      throw new Asn1Error(
        'ERR_ASN1_INDEFINITE_LENGTH',
        'Indefinite length in DER',
        { offset }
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
    throw new Asn1Error('ERR_ASN1_INVALID_LENGTH', 'Reserved length 0xff', {
      offset,
    })
  }

  const count = first & 0x7f
  const nextOffset = offset + 1 + count
  if (nextOffset > end) {
    throw new Asn1Error('ERR_ASN1_TRUNCATED', 'Truncated long-form length', {
      offset,
    })
  }
  if (strict && bytes[offset + 1] === 0x00) {
    throw new Asn1Error(
      'ERR_ASN1_NON_CANONICAL_LENGTH',
      'Non-canonical length',
      { offset }
    )
  }

  let start = offset + 1
  if (!strict) {
    while (start < nextOffset && bytes[start] === 0) {
      start++
    }
  }
  if (nextOffset - start > 4) {
    throw new Asn1Error(
      'ERR_ASN1_LENGTH_OVERFLOW',
      'Length exceeds 31-bit limit',
      { offset }
    )
  }

  let length = 0
  for (let i = start; i < nextOffset; i++) {
    length = length * 256 + bytes[i]
  }
  if (length > MAX_U31) {
    throw new Asn1Error(
      'ERR_ASN1_LENGTH_OVERFLOW',
      'Length exceeds 31-bit limit',
      { offset }
    )
  }
  if (strict && length < 0x80) {
    throw new Asn1Error(
      'ERR_ASN1_NON_CANONICAL_LENGTH',
      'Non-canonical length',
      { offset }
    )
  }
  if (length > (options?.maxLength ?? end - nextOffset)) {
    throw new Asn1Error(
      'ERR_ASN1_LENGTH_EXCEEDS_PARENT',
      'Length exceeds bounds',
      { offset }
    )
  }

  return { length, indefinite: false, byteLength: 1 + count, nextOffset }
}

/**
 * Write a canonical DER definite length directly into `out` at `offset` (zero allocation).
 *
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} length
 * @returns {number}
 */
export function writeLength(out, offset, length) {
  if (!Number.isInteger(length) || length < 0 || length > MAX_U31) {
    throw new Asn1Error('ERR_ASN1_INVALID_LENGTH', 'Length out of range', {
      offset,
    })
  }
  if (length < 0x80) {
    out[offset] = length
    return offset + 1
  }
  const nBytes = lengthByteLength(length) - 1
  out[offset] = 0x80 | nBytes
  for (let i = nBytes; i >= 1; i--) {
    out[offset + i] = length & 0xff
    length >>>= 8
  }
  return offset + 1 + nBytes
}

/**
 * @param {string} oid
 * @param {number} start
 * @param {number} end
 * @returns {number | bigint}
 */
function parseOidArc(oid, start, end) {
  const len = end - start
  if (len === 0 || len > MAX_OID_ARC_DIGITS) {
    throw new Asn1Error('ERR_ASN1_INVALID_OID', 'Invalid OID arc')
  }
  if (len > 1 && oid.charCodeAt(start) === 48) {
    throw new Asn1Error('ERR_ASN1_INVALID_OID', 'Leading zero in OID arc')
  }
  let n = 0
  for (let i = start; i < end; i++) {
    const d = oid.charCodeAt(i) - 48
    if (d < 0 || d > 9) {
      throw new Asn1Error('ERR_ASN1_INVALID_OID', 'Non-digit in OID')
    }
    if (len <= 15) {
      n = n * 10 + d
    }
  }
  return len <= 15 ? n : BigInt(oid.slice(start, end))
}

/**
 * @param {number[]} out
 * @param {number | bigint} value
 */
function pushBase128(out, value) {
  if (typeof value === 'number') {
    if (value < 0x80) {
      out.push(value)
      return
    }
    const tmp = [value % 128]
    let v = Math.floor(value / 128)
    while (v > 0) {
      tmp.push((v % 128) | 0x80)
      v = Math.floor(v / 128)
    }
    for (let i = tmp.length - 1; i >= 0; i--) {
      out.push(tmp[i])
    }
    return
  }

  const tmp = [Number(value & 0x7fn)]
  let v = value >> 7n
  while (v > 0n) {
    if (tmp.length >= MAX_OID_SUBID_BYTES) {
      throw new Asn1Error('ERR_ASN1_INVALID_OID', 'OID subidentifier too long')
    }
    tmp.push(Number(v & 0x7fn) | 0x80)
    v >>= 7n
  }
  for (let i = tmp.length - 1; i >= 0; i--) {
    out.push(tmp[i])
  }
}

/**
 * Encode a dot-separated OID string into canonical DER `OBJECT IDENTIFIER` content octets.
 *
 * @param {string} oid
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encodeOid(oid) {
  if (typeof oid !== 'string' || oid.length < 3) {
    throw new Asn1Error('ERR_ASN1_INVALID_OID', 'Invalid OID string')
  }

  /** @type {(number | bigint)[]} */
  const arcs = []
  let start = 0
  for (let i = 0; i <= oid.length; i++) {
    if (i === oid.length || oid.charCodeAt(i) === 46) {
      arcs.push(parseOidArc(oid, start, i))
      start = i + 1
    }
  }
  if (arcs.length < 2) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_OID',
      'OID requires at least two arcs'
    )
  }

  const first = arcs[0]
  const second = arcs[1]
  if (typeof first !== 'number' || first > 2) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_OID',
      'First OID arc must be 0, 1, or 2'
    )
  }

  /** @type {number | bigint} */
  let combined
  if (first < 2) {
    if (typeof second !== 'number' || second >= 40) {
      throw new Asn1Error('ERR_ASN1_INVALID_OID', 'Second OID arc out of range')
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
 * Decode canonical DER `OBJECT IDENTIFIER` content octets into a dot-separated string.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @param {number} [end]
 * @returns {string}
 */
export function decodeOid(bytes, offset = 0, end = bytes.length) {
  if (
    !(bytes instanceof Uint8Array) ||
    !Number.isInteger(offset) ||
    !Number.isInteger(end) ||
    offset < 0 ||
    end > bytes.length
  ) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_INPUT',
      'Invalid OID input or bounds',
      {
        offset: 0,
      }
    )
  }
  if (offset >= end) {
    throw new Asn1Error('ERR_ASN1_INVALID_OID', 'Empty OID', { offset })
  }
  if ((bytes[end - 1] & 0x80) !== 0) {
    throw new Asn1Error('ERR_ASN1_INVALID_OID', 'Unterminated OID', {
      offset: end - 1,
    })
  }

  let pos = offset
  let out = ''
  let isFirst = true

  while (pos < end) {
    const startPos = pos
    const firstByte = bytes[pos]
    if (firstByte === 0x80) {
      throw new Asn1Error('ERR_ASN1_NON_CANONICAL_OID', 'Non-canonical OID', {
        offset: startPos,
      })
    }

    /** @type {number | bigint} */
    let sub
    if (firstByte < 0x80) {
      pos++
      sub = firstByte
    } else {
      let val = 0
      let count = 0
      let bigVal = 0n
      let useBig = false
      while (pos < end) {
        if (pos - startPos >= MAX_OID_SUBID_BYTES) {
          throw new Asn1Error(
            'ERR_ASN1_INVALID_OID',
            'OID subidentifier too long',
            { offset: startPos }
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
      sub = useBig ? bigVal : val
    }

    if (isFirst) {
      isFirst = false
      if (typeof sub === 'bigint') {
        out = `2.${sub - 80n}`
      } else if (sub < 40) {
        out = `0.${sub}`
      } else if (sub < 80) {
        out = `1.${sub - 40}`
      } else {
        out = `2.${sub - 80}`
      }
    } else {
      out += `.${sub}`
    }
  }

  return out
}
