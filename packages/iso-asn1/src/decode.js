/**
 * Iterative (non-recursive) strict DER / opt-in BER TLV decoder.
 *
 * @module
 */

import { Asn1Error } from './errors.js'
import { CONSTRUCTED_BIT, MAX_OID_SUBID_BYTES, Tag } from './primitives.js'
import {
  isValidUtf8,
  validateDerGeneralizedTime,
  validateDerUtcTime,
} from './values.js'

/**
 * @import {
 *   Asn1Node,
 *   DecodeFirstResult,
 *   DecodeOptions,
 *   TagClassValue,
 * } from './types.js'
 */

const DEFAULT_MAX_DEPTH = 64
const DEFAULT_MAX_NODES = 100_000
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024
const MAX_DEFINITE_LENGTH = 0x7fffffff

/**
 * Bitmask of universal tags (0..30) that MUST be primitive in both DER and BER.
 */
const UNIVERSAL_PRIMITIVE_ONLY_MASK =
  (1 << Tag.BOOLEAN) |
  (1 << Tag.INTEGER) |
  (1 << Tag.NULL) |
  (1 << Tag.OBJECT_IDENTIFIER) |
  (1 << Tag.ENUMERATED) |
  (1 << Tag.RELATIVE_OID)

/**
 * Bitmask of universal string/time tags (0..30) that MUST be primitive in DER
 * (may be constructed in BER).
 */
const UNIVERSAL_DER_PRIMITIVE_STRING_MASK =
  (1 << Tag.BIT_STRING) |
  (1 << Tag.OCTET_STRING) |
  (1 << Tag.UTF8_STRING) |
  (1 << Tag.NUMERIC_STRING) |
  (1 << Tag.PRINTABLE_STRING) |
  (1 << Tag.T61_STRING) |
  (1 << Tag.VIDEOTEX_STRING) |
  (1 << Tag.IA5_STRING) |
  (1 << Tag.UTC_TIME) |
  (1 << Tag.GENERALIZED_TIME) |
  (1 << Tag.GRAPHIC_STRING) |
  (1 << Tag.VISIBLE_STRING) |
  (1 << Tag.GENERAL_STRING) |
  (1 << Tag.UNIVERSAL_STRING) |
  (1 << Tag.BMP_STRING)

/**
 * Compare two ASN.1 TLV slices in `bytes` lexicographically (zero allocation).
 *
 * @param {Uint8Array} bytes
 * @param {Asn1Node} a
 * @param {Asn1Node} b
 * @returns {number}
 */
function compareTlvOctets(bytes, a, b) {
  const aOff = a.offset
  const bOff = b.offset
  const aLen = a.byteLength
  const bLen = b.byteLength
  const minLen = Math.min(aLen, bLen)
  for (let i = 0; i < minLen; i++) {
    const diff = bytes[aOff + i] - bytes[bOff + i]
    if (diff !== 0) {
      return diff
    }
  }
  return aLen - bLen
}

/**
 * Validate schema-less DER SET / SET OF ordering between adjacent children.
 *
 * - Identical `(tagClass, tagNumber)` (`SET OF`): requires ascending DER TLV octet order (X.690 §11.6).
 * - Distinct tags: accepts either `SET` tag order (`(tagClass, tagNumber)`, X.690 §11.5)
 *   or `SET OF CHOICE` DER TLV octet order (X.690 §11.6), rejecting pairs that violate both.
 *
 * @param {Uint8Array} bytes
 * @param {Asn1Node} a
 * @param {Asn1Node} b
 * @returns {boolean}
 */
function isValidDerSetPair(bytes, a, b) {
  if (a.tagClass === b.tagClass && a.tagNumber === b.tagNumber) {
    return compareTlvOctets(bytes, a, b) <= 0
  }
  const tagCmp =
    a.tagClass === b.tagClass
      ? a.tagNumber - b.tagNumber
      : a.tagClass - b.tagClass
  if (tagCmp < 0) {
    return true
  }
  return compareTlvOctets(bytes, a, b) <= 0
}

/**
 * Validate universal primitive content bytes in `[cStart, cEnd)`.
 * Structural invariants (e.g. non-empty INTEGER, 1-byte BOOLEAN, empty NULL,
 * BIT STRING unused bits 0..7, terminated OID) are enforced in BOTH BER and DER;
 * canonical DER rules are enforced when `strict` is `true`. Zero allocation.
 *
 * @param {Uint8Array} bytes
 * @param {number} tagNumber
 * @param {number} cStart
 * @param {number} cEnd
 * @param {number} tlvOffset
 * @param {boolean} strict
 */
function validateUniversalPrimitive(
  bytes,
  tagNumber,
  cStart,
  cEnd,
  tlvOffset,
  strict
) {
  const len = cEnd - cStart
  switch (tagNumber) {
    case Tag.BOOLEAN: {
      if (len !== 1) {
        throw new Asn1Error(
          'INVALID_BOOLEAN',
          'BOOLEAN must be exactly 1 byte',
          tlvOffset
        )
      }
      if (strict) {
        const b = bytes[cStart]
        if (b !== 0x00 && b !== 0xff) {
          throw new Asn1Error(
            'NON_CANONICAL_BOOLEAN',
            'DER BOOLEAN must be 0x00 or 0xff',
            tlvOffset
          )
        }
      }
      return
    }
    case Tag.INTEGER:
    case Tag.ENUMERATED: {
      if (len === 0) {
        throw new Asn1Error(
          'INVALID_INTEGER',
          'INTEGER must not be empty',
          tlvOffset
        )
      }
      if (strict && len >= 2) {
        const b0 = bytes[cStart]
        const b1 = bytes[cStart + 1]
        if (
          (b0 === 0x00 && (b1 & 0x80) === 0) ||
          (b0 === 0xff && (b1 & 0x80) !== 0)
        ) {
          throw new Asn1Error(
            'NON_CANONICAL_INTEGER',
            'DER INTEGER has redundant leading sign octet',
            tlvOffset
          )
        }
      }
      return
    }
    case Tag.BIT_STRING: {
      if (len === 0) {
        throw new Asn1Error(
          'INVALID_BIT_STRING',
          'BIT STRING must not be empty',
          tlvOffset
        )
      }
      const unused = bytes[cStart]
      if (unused > 7) {
        throw new Asn1Error(
          'INVALID_BIT_STRING',
          'BIT STRING unused bits must be in 0..7',
          tlvOffset
        )
      }
      if (len === 1) {
        if (unused !== 0) {
          throw new Asn1Error(
            'INVALID_BIT_STRING',
            'Empty BIT STRING must have 0 unused bits',
            tlvOffset
          )
        }
        return
      }
      if (strict && unused > 0) {
        const mask = (1 << unused) - 1
        if ((bytes[cEnd - 1] & mask) !== 0) {
          throw new Asn1Error(
            'NON_CANONICAL_BIT_STRING',
            'DER BIT STRING unused trailing bits must be zero',
            tlvOffset
          )
        }
      }
      return
    }
    case Tag.NULL: {
      if (len !== 0) {
        throw new Asn1Error(
          'INVALID_NULL',
          'NULL must have length 0',
          tlvOffset
        )
      }
      return
    }
    case Tag.OBJECT_IDENTIFIER: {
      if (len === 0) {
        throw new Asn1Error(
          'INVALID_OID',
          'OBJECT IDENTIFIER must not be empty',
          tlvOffset
        )
      }
      if ((bytes[cEnd - 1] & 0x80) !== 0) {
        throw new Asn1Error(
          'INVALID_OID',
          'Unterminated OBJECT IDENTIFIER',
          cEnd - 1
        )
      }
      let subLen = 0
      for (let i = cStart; i < cEnd; i++) {
        const b = bytes[i]
        if (subLen === 0 && strict && b === 0x80) {
          throw new Asn1Error(
            'NON_CANONICAL_OID',
            'OBJECT IDENTIFIER subidentifier has leading 0x80 octet',
            i
          )
        }
        subLen++
        if (subLen > MAX_OID_SUBID_BYTES) {
          throw new Asn1Error(
            'INVALID_OID',
            'OBJECT IDENTIFIER subidentifier exceeds maximum length',
            i - subLen + 1
          )
        }
        if ((b & 0x80) === 0) {
          subLen = 0
        }
      }
      return
    }
    case Tag.UTF8_STRING: {
      if (strict && !isValidUtf8(bytes, cStart, cEnd)) {
        throw new Asn1Error(
          'INVALID_UTF8',
          'Invalid UTF-8 in UTF8String',
          tlvOffset
        )
      }
      return
    }
    case Tag.UTC_TIME: {
      if (strict) {
        validateDerUtcTime(bytes, cStart, cEnd, tlvOffset)
      }
      return
    }
    case Tag.GENERALIZED_TIME: {
      if (strict) {
        validateDerGeneralizedTime(bytes, cStart, cEnd, tlvOffset)
      }
      return
    }
    default: {
      return
    }
  }
}

/**
 * Decode a single ASN.1 DER/BER TLV element starting at `offset`.
 *
 * Returns `{ node, nextOffset }` without consuming trailing bytes after the
 * decoded element.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @param {DecodeOptions} [options]
 * @returns {DecodeFirstResult}
 */
export function decodeFirst(bytes, offset = 0, options = undefined) {
  if (!(bytes instanceof Uint8Array)) {
    throw new Asn1Error('INVALID_INPUT', 'Expected Uint8Array input', 0)
  }

  const strict = options?.strict ?? true
  const allowIndefinite = options?.allowIndefinite ?? !strict
  const checkSetOrder = options?.checkSetOrder ?? strict
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxNodes = options?.maxNodes ?? DEFAULT_MAX_NODES
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES

  const totalLen = bytes.length
  if (totalLen > maxBytes) {
    throw new Asn1Error(
      'MAX_BYTES_EXCEEDED',
      `Input exceeds maximum byte limit (${maxBytes})`,
      0
    )
  }
  if (offset < 0 || offset > totalLen || !Number.isInteger(offset)) {
    throw new Asn1Error('INVALID_INPUT', 'Invalid starting byte offset', 0)
  }
  if (offset === totalLen) {
    throw new Asn1Error('TRUNCATED', 'Unexpected end of ASN.1 input', offset)
  }

  /**
   * Explicit heap frame stack for constructed containers.
   * `effectiveEnd` always inherits the nearest definite ancestor's bound so
   * indefinite BER containers can never escape a definite parent.
   * @type {{ node: Asn1Node, children: Asn1Node[], contentStart: number, contentEnd: number, effectiveEnd: number, indefinite: boolean, isSet: boolean }[]}
   */
  const stack = []
  let pos = offset
  let nodeCount = 0
  /** @type {Asn1Node | undefined} */
  let root

  while (true) {
    // Close any definite-length containers that have reached their end
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      if (top.indefinite) {
        break
      }
      if (pos < top.contentEnd) {
        break
      }
      stack.pop()
      if (checkSetOrder && top.isSet) {
        const ch = top.node.children
        if (ch !== undefined && ch.length >= 2) {
          for (let i = 1; i < ch.length; i++) {
            if (!isValidDerSetPair(bytes, ch[i - 1], ch[i])) {
              throw new Asn1Error(
                'NON_CANONICAL_SET_ORDER',
                'DER SET elements are not in canonical ascending order',
                ch[i].offset
              )
            }
          }
        }
      }
    }

    if (root !== undefined && stack.length === 0) {
      return { node: root, nextOffset: pos }
    }

    const parent = stack.length > 0 ? stack[stack.length - 1] : undefined
    const limit = parent === undefined ? totalLen : parent.effectiveEnd

    if (pos >= limit) {
      throw new Asn1Error('TRUNCATED', 'Unexpected end of ASN.1 container', pos)
    }

    const tlvOffset = pos
    const firstTag = bytes[pos++]
    const tagClass = /** @type {TagClassValue} */ ((firstTag >>> 6) & 0x03)
    const constructed = (firstTag & CONSTRUCTED_BIT) !== 0
    let tagNumber = firstTag & 0x1f

    if (tagNumber === 31) {
      if (pos >= limit) {
        throw new Asn1Error(
          'TRUNCATED',
          'Unexpected end of input in high-tag-number encoding',
          tlvOffset
        )
      }
      if (strict && bytes[pos] === 0x80) {
        throw new Asn1Error(
          'NON_CANONICAL_TAG',
          'High-tag-number encoding has leading zero octet',
          tlvOffset
        )
      }
      tagNumber = 0
      while (true) {
        if (pos >= limit) {
          throw new Asn1Error(
            'TRUNCATED',
            'Unterminated high-tag-number encoding',
            tlvOffset
          )
        }
        const octet = bytes[pos++]
        if (tagNumber > 0x00ffffff) {
          throw new Asn1Error(
            'TAG_OVERFLOW',
            'Tag number exceeds 31-bit limit',
            tlvOffset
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
          tlvOffset
        )
      }
    }

    // Parse length
    if (pos >= limit) {
      throw new Asn1Error(
        'TRUNCATED',
        'Unexpected end of input while reading length',
        pos
      )
    }

    const lenOffset = pos
    const firstLen = bytes[pos++]
    let contentLen = 0
    let indefinite = false

    if (firstLen < 0x80) {
      contentLen = firstLen
    } else if (firstLen === 0x80) {
      if (!allowIndefinite) {
        throw new Asn1Error(
          'INDEFINITE_LENGTH',
          'Indefinite length is not allowed in DER',
          lenOffset
        )
      }
      if (!constructed) {
        throw new Asn1Error(
          'INVALID_CONSTRUCTED',
          'Indefinite length is only permitted on constructed tags',
          tlvOffset
        )
      }
      indefinite = true
    } else if (firstLen === 0xff) {
      throw new Asn1Error(
        'INVALID_LENGTH',
        'Reserved length octet 0xff is invalid',
        lenOffset
      )
    } else {
      const count = firstLen & 0x7f
      if (pos + count > limit) {
        throw new Asn1Error(
          'TRUNCATED',
          'Unexpected end of input in long-form length',
          lenOffset
        )
      }
      if (strict && bytes[pos] === 0x00) {
        throw new Asn1Error(
          'NON_CANONICAL_LENGTH',
          'Long-form length has leading zero octet',
          lenOffset
        )
      }
      let sigStart = pos
      const lenEnd = pos + count
      if (!strict) {
        while (sigStart < lenEnd && bytes[sigStart] === 0) {
          sigStart++
        }
      }
      if (lenEnd - sigStart > 4) {
        throw new Asn1Error(
          'LENGTH_OVERFLOW',
          'Declared length exceeds 31-bit limit',
          lenOffset
        )
      }
      for (let i = sigStart; i < lenEnd; i++) {
        contentLen = contentLen * 256 + bytes[i]
      }
      if (contentLen > MAX_DEFINITE_LENGTH) {
        throw new Asn1Error(
          'LENGTH_OVERFLOW',
          'Declared length exceeds 31-bit limit',
          lenOffset
        )
      }
      if (strict && contentLen < 0x80) {
        throw new Asn1Error(
          'NON_CANONICAL_LENGTH',
          'Length < 128 encoded in long form',
          lenOffset
        )
      }
      pos = lenEnd
    }

    // Handle BER End-of-Contents (must be exact 2 bytes 0x00 0x00)
    if (tagClass === 0 && tagNumber === 0) {
      if (constructed) {
        throw new Asn1Error(
          'INVALID_CONSTRUCTED',
          'Universal EOC tag 0 cannot be constructed',
          tlvOffset
        )
      }
      if (parent === undefined || !parent.indefinite) {
        throw new Asn1Error(
          'UNEXPECTED_EOC',
          'Unexpected EOC marker outside indefinite-length container',
          tlvOffset
        )
      }
      if (indefinite || contentLen !== 0 || pos - tlvOffset !== 2) {
        throw new Asn1Error(
          'INVALID_LENGTH',
          'EOC marker must be exact 2-byte sequence 0x00 0x00',
          lenOffset
        )
      }
      stack.pop()
      parent.node.value = bytes.subarray(parent.contentStart, tlvOffset)
      parent.node.byteLength = pos - parent.node.offset
      if (checkSetOrder && parent.isSet && parent.children.length >= 2) {
        for (let i = 1; i < parent.children.length; i++) {
          if (
            !isValidDerSetPair(
              bytes,
              parent.children[i - 1],
              parent.children[i]
            )
          ) {
            throw new Asn1Error(
              'NON_CANONICAL_SET_ORDER',
              'DER SET elements are not in canonical ascending order',
              parent.children[i].offset
            )
          }
        }
      }
      continue
    }

    // Validate universal tag constructed/primitive rules
    if (tagClass === 0 && tagNumber < 31) {
      const bit = 1 << tagNumber
      if (tagNumber === Tag.SEQUENCE || tagNumber === Tag.SET) {
        if (!constructed) {
          throw new Asn1Error(
            'INVALID_CONSTRUCTED',
            'Universal SEQUENCE/SET must be constructed',
            tlvOffset
          )
        }
      } else if ((UNIVERSAL_PRIMITIVE_ONLY_MASK & bit) !== 0) {
        if (constructed) {
          throw new Asn1Error(
            'INVALID_CONSTRUCTED',
            'Universal primitive type cannot be constructed',
            tlvOffset
          )
        }
      } else if (strict && (UNIVERSAL_DER_PRIMITIVE_STRING_MASK & bit) !== 0) {
        if (constructed) {
          throw new Asn1Error(
            'CONSTRUCTED_STRING_IN_DER',
            'Constructed string types are not allowed in DER',
            tlvOffset
          )
        }
      }
    }

    nodeCount++
    if (nodeCount > maxNodes) {
      throw new Asn1Error(
        'MAX_NODES_EXCEEDED',
        `ASN.1 structure exceeds maximum node limit (${maxNodes})`,
        tlvOffset
      )
    }

    const contentStart = pos
    const headerLength = contentStart - tlvOffset

    if (constructed) {
      if (stack.length >= maxDepth) {
        throw new Asn1Error(
          'MAX_DEPTH_EXCEEDED',
          `ASN.1 nesting exceeds maximum depth (${maxDepth})`,
          tlvOffset
        )
      }
      let contentEnd = limit
      if (!indefinite) {
        contentEnd = contentStart + contentLen
        if (contentEnd > limit) {
          throw new Asn1Error(
            'LENGTH_EXCEEDS_PARENT',
            'Declared length exceeds remaining parent bytes',
            lenOffset
          )
        }
      }

      /** @type {Asn1Node[]} */
      const children = []
      /** @type {Asn1Node} */
      const node = {
        tagClass,
        constructed: true,
        tagNumber,
        value: indefinite
          ? bytes.subarray(contentStart, contentStart)
          : bytes.subarray(contentStart, contentEnd),
        children,
        offset: tlvOffset,
        headerLength,
        byteLength: indefinite ? 0 : headerLength + contentLen,
      }

      if (parent === undefined) {
        root = node
      } else {
        parent.children.push(node)
      }

      stack.push({
        node,
        children,
        contentStart,
        contentEnd,
        effectiveEnd: contentEnd,
        indefinite,
        isSet: tagClass === 0 && tagNumber === Tag.SET,
      })
    } else {
      const contentEnd = contentStart + contentLen
      if (contentEnd > limit) {
        throw new Asn1Error(
          'LENGTH_EXCEEDS_PARENT',
          'Declared length exceeds remaining parent bytes',
          lenOffset
        )
      }

      if (tagClass === 0) {
        validateUniversalPrimitive(
          bytes,
          tagNumber,
          contentStart,
          contentEnd,
          tlvOffset,
          strict
        )
      }

      /** @type {Asn1Node} */
      const node = {
        tagClass,
        constructed: false,
        tagNumber,
        value: bytes.subarray(contentStart, contentEnd),
        offset: tlvOffset,
        headerLength,
        byteLength: headerLength + contentLen,
      }

      pos = contentEnd

      if (parent === undefined) {
        root = node
      } else {
        parent.children.push(node)
      }
    }
  }
}

/**
 * Decode a complete ASN.1 DER/BER buffer into a single root {@link Asn1Node}.
 *
 * Enforces strict DER by default and rejects any trailing bytes after the root
 * element. Use {@link decodeFirst} when reading concatenated TLV streams.
 *
 * @param {Uint8Array} bytes
 * @param {DecodeOptions} [options]
 * @returns {Asn1Node}
 */
export function decode(bytes, options) {
  const { node, nextOffset } = decodeFirst(bytes, 0, options)
  if (nextOffset !== bytes.length) {
    throw new Asn1Error(
      'TRAILING_DATA',
      'Unexpected trailing bytes after root ASN.1 element',
      nextOffset
    )
  }
  return node
}
