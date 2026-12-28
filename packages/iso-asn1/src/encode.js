/**
 * Iterative (non-recursive) two-pass single-allocation DER TLV encoder.
 *
 * @module
 */

import { Asn1Error } from './errors.js'
import {
  lengthByteLength,
  Tag,
  TagClass,
  tagLength,
  writeLength,
  writeTag,
} from './primitives.js'

/**
 * @import { Asn1NodeInput, EncodeOptions, TagClassValue } from './types.js'
 */

const DEFAULT_MAX_DEPTH = 64
const DEFAULT_MAX_NODES = 100_000
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024

/**
 * Compare two encoded SET / SET OF member spans inside `buf` lexicographically
 * by encoded DER octets (X.690 §11.6).
 *
 * @param {Uint8Array} buf
 * @param {{ start: number, len: number }} a
 * @param {{ start: number, len: number }} b
 * @returns {number}
 */
function compareEncodedSetItems(buf, a, b) {
  const minLen = Math.min(a.len, b.len)
  const aStart = a.start
  const bStart = b.start
  for (let i = 0; i < minLen; i++) {
    const diff = buf[aStart + i] - buf[bStart + i]
    if (diff !== 0) {
      return diff
    }
  }
  return a.len - b.len
}

/**
 * Sort encoded children of a DER `SET` in-place inside `out[contentStart..contentEnd)`
 * only if they are out of canonical order (zero-copy when already sorted).
 *
 * @param {Uint8Array} out
 * @param {number} contentStart
 * @param {number} contentEnd
 * @param {{ start: number, len: number }[]} items
 */
function sortSetRegionInPlace(out, contentStart, contentEnd, items) {
  let sorted = true
  for (let i = 1; i < items.length; i++) {
    if (compareEncodedSetItems(out, items[i - 1], items[i]) > 0) {
      sorted = false
      break
    }
  }
  if (sorted) {
    return
  }

  // Snapshot the unsorted SET content region and copy items back in canonical order
  const snapshot = out.slice(contentStart, contentEnd)
  const relItems = items.map((item) => ({
    start: item.start - contentStart,
    len: item.len,
  }))
  relItems.sort((a, b) => compareEncodedSetItems(snapshot, a, b))

  let writePos = contentStart
  for (let i = 0; i < relItems.length; i++) {
    const item = relItems[i]
    out.set(snapshot.subarray(item.start, item.start + item.len), writePos)
    writePos += item.len
  }
}

/**
 * Encode an ASN.1 node tree into canonical DER bytes.
 *
 * Uses an iterative two-pass algorithm (size pass + single-buffer write pass)
 * with zero recursion and automatic DER `SET` canonical sorting by default.
 *
 * @param {Asn1NodeInput} root
 * @param {EncodeOptions} [options]
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encode(root, options) {
  if (root === null || typeof root !== 'object') {
    throw new Asn1Error('INVALID_INPUT', 'Expected ASN.1 node object to encode')
  }

  const sortSets = options?.sortSets ?? true
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxNodes = options?.maxNodes ?? DEFAULT_MAX_NODES
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES

  /**
   * Flat pre-order list of normalized node records so Pass 2 never re-validates.
   * @type {{
   *   tagClass: TagClassValue,
   *   constructed: boolean,
   *   tagNumber: number,
   *   value: Uint8Array | undefined,
   *   childCount: number,
   *   contentLength: number,
   *   byteLength: number,
   *   parentIndex: number,
   * }[]}
   */
  const records = []

  // Pass 1: iterative pre-order traversal to validate and assign record indices,
  // followed by reverse-order bottom-up length accumulation.
  /** @type {{ node: Asn1NodeInput, parentIndex: number, depth: number }[]} */
  const visitStack = [{ node: root, parentIndex: -1, depth: 0 }]

  while (visitStack.length > 0) {
    const entry =
      /** @type {{ node: Asn1NodeInput, parentIndex: number, depth: number }} */ (
        visitStack.pop()
      )
    const { node, parentIndex, depth } = entry

    if (records.length >= maxNodes) {
      throw new Asn1Error(
        'MAX_NODES_EXCEEDED',
        `ASN.1 structure exceeds maximum node limit (${maxNodes})`
      )
    }

    const tagClass = /** @type {TagClassValue} */ (
      node.tagClass ?? TagClass.UNIVERSAL
    )
    if (tagClass < 0 || tagClass > 3 || (tagClass | 0) !== tagClass) {
      throw new Asn1Error('INVALID_TAG', 'Invalid ASN.1 tag class')
    }

    const tagNumber = node.tagNumber
    const hasChildren = Array.isArray(node.children)
    const constructed = node.constructed ?? hasChildren

    if (tagClass === TagClass.UNIVERSAL) {
      if (
        (tagNumber === Tag.SEQUENCE || tagNumber === Tag.SET) &&
        !constructed
      ) {
        throw new Asn1Error(
          'INVALID_CONSTRUCTED',
          'Universal SEQUENCE/SET must be constructed'
        )
      }
    }

    if (constructed && hasChildren) {
      if (depth >= maxDepth) {
        throw new Asn1Error(
          'MAX_DEPTH_EXCEEDED',
          `ASN.1 nesting exceeds maximum depth (${maxDepth})`
        )
      }
      const children = /** @type {readonly Asn1NodeInput[]} */ (node.children)
      const recIndex = records.length
      records.push({
        tagClass,
        constructed: true,
        tagNumber,
        value: undefined,
        childCount: children.length,
        contentLength: 0,
        byteLength: 0,
        parentIndex,
      })
      // Push children in reverse so pop() visits them in left-to-right order
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i]
        if (child === null || typeof child !== 'object') {
          throw new Asn1Error(
            'INVALID_INPUT',
            'Expected ASN.1 child node object'
          )
        }
        visitStack.push({
          node: child,
          parentIndex: recIndex,
          depth: depth + 1,
        })
      }
    } else {
      const value = node.value
      if (value !== undefined && !(value instanceof Uint8Array)) {
        throw new Asn1Error(
          'INVALID_INPUT',
          'ASN.1 node value must be a Uint8Array'
        )
      }
      const contentLen = value === undefined ? 0 : value.length
      const totalLen =
        tagLength(tagNumber) + lengthByteLength(contentLen) + contentLen
      records.push({
        tagClass,
        constructed,
        tagNumber,
        value,
        childCount: 0,
        contentLength: contentLen,
        byteLength: totalLen,
        parentIndex,
      })
    }
  }

  // Bottom-up length accumulation in reverse pre-order (children always come after parents)
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]
    if (rec.value === undefined && rec.constructed) {
      rec.byteLength =
        tagLength(rec.tagNumber) +
        lengthByteLength(rec.contentLength) +
        rec.contentLength
    }
    if (rec.parentIndex >= 0) {
      const parent = records[rec.parentIndex]
      parent.contentLength += rec.byteLength
      if (parent.contentLength > maxBytes) {
        throw new Asn1Error(
          'MAX_BYTES_EXCEEDED',
          `Encoded ASN.1 output exceeds maximum byte limit (${maxBytes})`
        )
      }
    }
  }

  const totalBytes = records[0].byteLength
  if (totalBytes > maxBytes) {
    throw new Asn1Error(
      'MAX_BYTES_EXCEEDED',
      `Encoded ASN.1 output exceeds maximum byte limit (${maxBytes})`
    )
  }

  // Pass 2: single allocation + sequential pre-order write + post-order SET sorting
  const out = new Uint8Array(totalBytes)
  let pos = 0

  /**
   * Stack of active multi-child SET frames awaiting canonical post-order sort.
   * @type {{
   *   parentIndex: number,
   *   contentStart: number,
   *   contentEnd: number,
   *   items: { start: number, len: number }[],
   * }[]}
   */
  const setStack = []

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    const tlvStart = pos

    // Track direct children of the active SET frame on top of setStack
    if (
      setStack.length > 0 &&
      rec.parentIndex === setStack[setStack.length - 1].parentIndex
    ) {
      setStack[setStack.length - 1].items.push({
        start: tlvStart,
        len: rec.byteLength,
      })
    }

    pos = writeTag(out, pos, rec.tagClass, rec.constructed, rec.tagNumber)
    pos = writeLength(out, pos, rec.contentLength)

    if (rec.value !== undefined) {
      out.set(rec.value, pos)
      pos += rec.contentLength
    } else if (
      sortSets &&
      rec.tagClass === TagClass.UNIVERSAL &&
      rec.tagNumber === Tag.SET &&
      rec.childCount >= 2
    ) {
      setStack.push({
        parentIndex: i,
        contentStart: pos,
        contentEnd: pos + rec.contentLength,
        items: [],
      })
    }

    // Close and sort any completed SET containers (innermost first)
    while (
      setStack.length > 0 &&
      pos === setStack[setStack.length - 1].contentEnd
    ) {
      const setFrame =
        /** @type {{ contentStart: number, contentEnd: number, items: { start: number, len: number }[] }} */ (
          setStack.pop()
        )
      sortSetRegionInPlace(
        out,
        setFrame.contentStart,
        setFrame.contentEnd,
        setFrame.items
      )
    }
  }

  return out
}
