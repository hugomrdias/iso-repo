/**
 * Iterative (non-recursive) strict DER / opt-in BER TLV decoder.
 *
 * @module
 */

import { Asn1Error } from './errors.js'
import {
  CONSTRUCTED_BIT,
  compareSlices,
  MAX_OID_SUBID_BYTES,
  Tag,
} from './primitives.js'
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

const UNIVERSAL_PRIMITIVE_ONLY_MASK =
  (1 << Tag.BOOLEAN) |
  (1 << Tag.INTEGER) |
  (1 << Tag.NULL) |
  (1 << Tag.OBJECT_IDENTIFIER) |
  (1 << Tag.ENUMERATED) |
  (1 << Tag.RELATIVE_OID)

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
 * Validate schema-less DER SET / SET OF ordering across `children`.
 *
 * - Identical `(tagClass, tagNumber)` (`SET OF`): ascending DER TLV octet order.
 * - Distinct tags: accepts either `SET` tag order or `SET OF CHOICE` octet order.
 *
 * @param {Uint8Array} bytes
 * @param {readonly Asn1Node[]} children
 */
function assertDerSetOrder(bytes, children) {
  for (let i = 1; i < children.length; i++) {
    const a = children[i - 1]
    const b = children[i]
    const tagCmp =
      a.tagClass === b.tagClass
        ? a.tagNumber - b.tagNumber
        : a.tagClass - b.tagClass
    if (
      tagCmp >= 0 &&
      compareSlices(
        bytes,
        a.offset,
        a.byteLength,
        bytes,
        b.offset,
        b.byteLength
      ) > 0
    ) {
      throw new Asn1Error(
        'ERR_ASN1_NON_CANONICAL_SET_ORDER',
        'DER SET not in canonical order',
        { offset: b.offset }
      )
    }
  }
}

/**
 * Validate universal primitive content bytes in `[cStart, cEnd)` (zero allocation).
 * Mandatory structural invariants run in both BER and DER; canonical checks run when `strict`.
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
          'ERR_ASN1_INVALID_BOOLEAN',
          'BOOLEAN must be 1 byte',
          { offset: tlvOffset }
        )
      }
      if (strict && bytes[cStart] !== 0x00 && bytes[cStart] !== 0xff) {
        throw new Asn1Error(
          'ERR_ASN1_NON_CANONICAL_BOOLEAN',
          'DER BOOLEAN must be 0x00 or 0xff',
          { offset: tlvOffset }
        )
      }
      return
    }
    case Tag.INTEGER:
    case Tag.ENUMERATED: {
      if (len === 0) {
        throw new Asn1Error('ERR_ASN1_INVALID_INTEGER', 'Empty INTEGER', {
          offset: tlvOffset,
        })
      }
      if (strict && len >= 2) {
        const b0 = bytes[cStart]
        const b1 = bytes[cStart + 1]
        if (
          (b0 === 0x00 && (b1 & 0x80) === 0) ||
          (b0 === 0xff && (b1 & 0x80) !== 0)
        ) {
          throw new Asn1Error(
            'ERR_ASN1_NON_CANONICAL_INTEGER',
            'Non-canonical INTEGER',
            { offset: tlvOffset }
          )
        }
      }
      return
    }
    case Tag.BIT_STRING: {
      if (len === 0) {
        throw new Asn1Error('ERR_ASN1_INVALID_BIT_STRING', 'Empty BIT STRING', {
          offset: tlvOffset,
        })
      }
      const unused = bytes[cStart]
      if (unused > 7 || (len === 1 && unused !== 0)) {
        throw new Asn1Error(
          'ERR_ASN1_INVALID_BIT_STRING',
          'Invalid BIT STRING unused bits',
          { offset: tlvOffset }
        )
      }
      if (
        strict &&
        unused > 0 &&
        (bytes[cEnd - 1] & ((1 << unused) - 1)) !== 0
      ) {
        throw new Asn1Error(
          'ERR_ASN1_NON_CANONICAL_BIT_STRING',
          'Non-zero BIT STRING padding bits',
          { offset: tlvOffset }
        )
      }
      return
    }
    case Tag.NULL: {
      if (len !== 0) {
        throw new Asn1Error(
          'ERR_ASN1_INVALID_NULL',
          'NULL must have length 0',
          { offset: tlvOffset }
        )
      }
      return
    }
    case Tag.OBJECT_IDENTIFIER: {
      if (len === 0 || (bytes[cEnd - 1] & 0x80) !== 0) {
        throw new Asn1Error('ERR_ASN1_INVALID_OID', 'Invalid OID', {
          offset: tlvOffset,
        })
      }
      let subLen = 0
      for (let i = cStart; i < cEnd; i++) {
        const b = bytes[i]
        if (subLen === 0 && strict && b === 0x80) {
          throw new Asn1Error(
            'ERR_ASN1_NON_CANONICAL_OID',
            'Non-canonical OID',
            { offset: i }
          )
        }
        subLen++
        if (subLen > MAX_OID_SUBID_BYTES) {
          throw new Asn1Error(
            'ERR_ASN1_INVALID_OID',
            'OID subidentifier too long',
            { offset: i }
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
        throw new Asn1Error('ERR_ASN1_INVALID_UTF8', 'Invalid UTF-8', {
          offset: tlvOffset,
        })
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
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @param {DecodeOptions} [options]
 * @returns {DecodeFirstResult}
 */
export function decodeFirst(bytes, offset = 0, options = undefined) {
  if (!(bytes instanceof Uint8Array)) {
    throw new Asn1Error('ERR_ASN1_INVALID_INPUT', 'Expected Uint8Array', {
      offset: 0,
    })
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
      'ERR_ASN1_MAX_BYTES_EXCEEDED',
      'Input exceeds maxBytes',
      { offset: 0 }
    )
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > totalLen) {
    throw new Asn1Error('ERR_ASN1_INVALID_INPUT', 'Invalid byte offset', {
      offset: 0,
    })
  }
  if (offset === totalLen) {
    throw new Asn1Error('ERR_ASN1_TRUNCATED', 'Unexpected end of input', {
      offset,
    })
  }

  /**
   * @type {{ node: Asn1Node, children: Asn1Node[], contentStart: number, contentEnd: number, effectiveEnd: number, indefinite: boolean, isSet: boolean }[]}
   */
  const stack = []
  let pos = offset
  let nodeCount = 0
  /** @type {Asn1Node | undefined} */
  let root

  while (true) {
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      if (top.indefinite || pos < top.contentEnd) {
        break
      }
      stack.pop()
      if (checkSetOrder && top.isSet && top.children.length >= 2) {
        assertDerSetOrder(bytes, top.children)
      }
    }

    if (root !== undefined && stack.length === 0) {
      return { node: root, nextOffset: pos }
    }

    const parent = stack.length > 0 ? stack[stack.length - 1] : undefined
    const limit = parent === undefined ? totalLen : parent.effectiveEnd
    if (pos >= limit) {
      throw new Asn1Error('ERR_ASN1_TRUNCATED', 'Unexpected end of container', {
        offset: pos,
      })
    }

    const tlvOffset = pos
    const firstTag = bytes[pos++]
    const tagClass = /** @type {TagClassValue} */ ((firstTag >>> 6) & 0x03)
    const constructed = (firstTag & CONSTRUCTED_BIT) !== 0
    let tagNumber = firstTag & 0x1f

    if (tagNumber === 31) {
      if (pos >= limit) {
        throw new Asn1Error('ERR_ASN1_TRUNCATED', 'Truncated tag', {
          offset: tlvOffset,
        })
      }
      if (strict && bytes[pos] === 0x80) {
        throw new Asn1Error('ERR_ASN1_NON_CANONICAL_TAG', 'Non-canonical tag', {
          offset: tlvOffset,
        })
      }
      tagNumber = 0
      while (true) {
        if (pos >= limit) {
          throw new Asn1Error('ERR_ASN1_TRUNCATED', 'Unterminated tag', {
            offset: tlvOffset,
          })
        }
        const octet = bytes[pos++]
        if (tagNumber > 0x00ffffff) {
          throw new Asn1Error('ERR_ASN1_TAG_OVERFLOW', 'Tag overflow', {
            offset: tlvOffset,
          })
        }
        tagNumber = (tagNumber << 7) | (octet & 0x7f)
        if ((octet & 0x80) === 0) {
          break
        }
      }
      if (strict && tagNumber < 31) {
        throw new Asn1Error('ERR_ASN1_NON_CANONICAL_TAG', 'Non-canonical tag', {
          offset: tlvOffset,
        })
      }
    }

    if (pos >= limit) {
      throw new Asn1Error('ERR_ASN1_TRUNCATED', 'Unexpected end in length', {
        offset: pos,
      })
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
          'ERR_ASN1_INDEFINITE_LENGTH',
          'Indefinite length in DER',
          { offset: lenOffset }
        )
      }
      if (!constructed) {
        throw new Asn1Error(
          'ERR_ASN1_INVALID_CONSTRUCTED',
          'Indefinite length on primitive',
          { offset: tlvOffset }
        )
      }
      indefinite = true
    } else if (firstLen === 0xff) {
      throw new Asn1Error('ERR_ASN1_INVALID_LENGTH', 'Reserved length 0xff', {
        offset: lenOffset,
      })
    } else {
      const count = firstLen & 0x7f
      const lenEnd = pos + count
      if (lenEnd > limit) {
        throw new Asn1Error(
          'ERR_ASN1_TRUNCATED',
          'Truncated long-form length',
          { offset: lenOffset }
        )
      }
      if (strict && bytes[pos] === 0x00) {
        throw new Asn1Error(
          'ERR_ASN1_NON_CANONICAL_LENGTH',
          'Non-canonical length',
          { offset: lenOffset }
        )
      }
      let sigStart = pos
      if (!strict) {
        while (sigStart < lenEnd && bytes[sigStart] === 0) {
          sigStart++
        }
      }
      if (lenEnd - sigStart > 4) {
        throw new Asn1Error('ERR_ASN1_LENGTH_OVERFLOW', 'Length overflow', {
          offset: lenOffset,
        })
      }
      for (let i = sigStart; i < lenEnd; i++) {
        contentLen = contentLen * 256 + bytes[i]
      }
      if (contentLen > MAX_DEFINITE_LENGTH) {
        throw new Asn1Error('ERR_ASN1_LENGTH_OVERFLOW', 'Length overflow', {
          offset: lenOffset,
        })
      }
      if (strict && contentLen < 0x80) {
        throw new Asn1Error(
          'ERR_ASN1_NON_CANONICAL_LENGTH',
          'Non-canonical length',
          { offset: lenOffset }
        )
      }
      pos = lenEnd
    }

    // Handle BER End-of-Contents (must be exact 2 bytes 0x00 0x00)
    if (tagClass === 0 && tagNumber === 0) {
      if (constructed) {
        throw new Asn1Error('ERR_ASN1_INVALID_CONSTRUCTED', 'Constructed EOC', {
          offset: tlvOffset,
        })
      }
      if (parent === undefined || !parent.indefinite) {
        throw new Asn1Error('ERR_ASN1_UNEXPECTED_EOC', 'Unexpected EOC', {
          offset: tlvOffset,
        })
      }
      if (indefinite || contentLen !== 0 || pos - tlvOffset !== 2) {
        throw new Asn1Error('ERR_ASN1_INVALID_LENGTH', 'Invalid EOC length', {
          offset: lenOffset,
        })
      }
      stack.pop()
      parent.node.value = bytes.subarray(parent.contentStart, tlvOffset)
      parent.node.byteLength = pos - parent.node.offset
      if (checkSetOrder && parent.isSet && parent.children.length >= 2) {
        assertDerSetOrder(bytes, parent.children)
      }
      continue
    }

    // Validate universal constructed/primitive rules
    if (tagClass === 0 && tagNumber < 31) {
      const bit = 1 << tagNumber
      if (tagNumber === Tag.SEQUENCE || tagNumber === Tag.SET) {
        if (!constructed) {
          throw new Asn1Error(
            'ERR_ASN1_INVALID_CONSTRUCTED',
            'SEQUENCE/SET must be constructed',
            { offset: tlvOffset }
          )
        }
      } else if (constructed && (UNIVERSAL_PRIMITIVE_ONLY_MASK & bit) !== 0) {
        throw new Asn1Error(
          'ERR_ASN1_INVALID_CONSTRUCTED',
          'Universal primitive cannot be constructed',
          { offset: tlvOffset }
        )
      } else if (
        strict &&
        constructed &&
        (UNIVERSAL_DER_PRIMITIVE_STRING_MASK & bit) !== 0
      ) {
        throw new Asn1Error(
          'ERR_ASN1_CONSTRUCTED_STRING_IN_DER',
          'Constructed string in DER',
          { offset: tlvOffset }
        )
      }
    }

    nodeCount++
    if (nodeCount > maxNodes) {
      throw new Asn1Error('ERR_ASN1_MAX_NODES_EXCEEDED', 'Exceeded maxNodes', {
        offset: tlvOffset,
      })
    }

    const contentStart = pos
    const headerLength = contentStart - tlvOffset
    const contentEnd = indefinite ? limit : contentStart + contentLen
    if (!indefinite && contentEnd > limit) {
      throw new Asn1Error(
        'ERR_ASN1_LENGTH_EXCEEDS_PARENT',
        'Length exceeds parent',
        { offset: lenOffset }
      )
    }

    if (constructed) {
      if (stack.length >= maxDepth) {
        throw new Asn1Error(
          'ERR_ASN1_MAX_DEPTH_EXCEEDED',
          'Exceeded maxDepth',
          { offset: tlvOffset }
        )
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
 * @param {Uint8Array} bytes
 * @param {DecodeOptions} [options]
 * @returns {Asn1Node}
 */
export function decode(bytes, options) {
  const { node, nextOffset } = decodeFirst(bytes, 0, options)
  if (nextOffset !== bytes.length) {
    throw new Asn1Error(
      'ERR_ASN1_TRAILING_DATA',
      'Trailing bytes after root TLV',
      { offset: nextOffset }
    )
  }
  return node
}
