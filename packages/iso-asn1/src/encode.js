/**
 * Iterative (non-recursive) two-pass single-allocation DER TLV encoder.
 *
 * @module
 */

import { Asn1Error } from './errors.js'
import {
  compareSlices,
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
 * Sort encoded children of a DER `SET` in-place inside `out[contentStart..contentEnd)`
 * only when out of canonical octet order (zero-copy when already sorted).
 *
 * @param {Uint8Array} out
 * @param {number} contentStart
 * @param {number} contentEnd
 * @param {{ start: number, len: number }[]} items
 */
function sortSetRegionInPlace(out, contentStart, contentEnd, items) {
  let sorted = true
  for (let i = 1; i < items.length; i++) {
    const a = items[i - 1]
    const b = items[i]
    if (compareSlices(out, a.start, a.len, out, b.start, b.len) > 0) {
      sorted = false
      break
    }
  }
  if (sorted) {
    return
  }

  const snapshot = out.slice(contentStart, contentEnd)
  const relItems = items.map((item) => ({
    start: item.start - contentStart,
    len: item.len,
  }))
  relItems.sort((a, b) =>
    compareSlices(snapshot, a.start, a.len, snapshot, b.start, b.len)
  )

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
 * @param {Asn1NodeInput} root
 * @param {EncodeOptions} [options]
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encode(root, options) {
  if (root === null || typeof root !== 'object') {
    throw new Asn1Error('ERR_ASN1_INVALID_INPUT', 'Expected ASN.1 node')
  }

  const sortSets = options?.sortSets ?? true
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxNodes = options?.maxNodes ?? DEFAULT_MAX_NODES
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES

  /**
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
  /** @type {{ node: Asn1NodeInput, parentIndex: number, depth: number }[]} */
  const visitStack = [{ node: root, parentIndex: -1, depth: 0 }]

  while (visitStack.length > 0) {
    const { node, parentIndex, depth } =
      /** @type {{ node: Asn1NodeInput, parentIndex: number, depth: number }} */ (
        visitStack.pop()
      )
    if (records.length >= maxNodes) {
      throw new Asn1Error('ERR_ASN1_MAX_NODES_EXCEEDED', 'Exceeded maxNodes')
    }

    const tagClass = /** @type {TagClassValue} */ (
      node.tagClass ?? TagClass.UNIVERSAL
    )
    if (tagClass < 0 || tagClass > 3 || (tagClass | 0) !== tagClass) {
      throw new Asn1Error('ERR_ASN1_INVALID_TAG', 'Invalid tag class')
    }

    const tagNumber = node.tagNumber
    const hasChildren = Array.isArray(node.children)
    const constructed = node.constructed ?? hasChildren

    if (
      tagClass === TagClass.UNIVERSAL &&
      !constructed &&
      (tagNumber === Tag.SEQUENCE || tagNumber === Tag.SET)
    ) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_CONSTRUCTED',
        'SEQUENCE/SET must be constructed'
      )
    }

    if (constructed && hasChildren) {
      if (depth >= maxDepth) {
        throw new Asn1Error('ERR_ASN1_MAX_DEPTH_EXCEEDED', 'Exceeded maxDepth')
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
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i]
        if (child === null || typeof child !== 'object') {
          throw new Asn1Error(
            'ERR_ASN1_INVALID_INPUT',
            'Expected ASN.1 child node'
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
          'ERR_ASN1_INVALID_INPUT',
          'Node value must be Uint8Array'
        )
      }
      const contentLength = value === undefined ? 0 : value.length
      records.push({
        tagClass,
        constructed,
        tagNumber,
        value,
        childCount: 0,
        contentLength,
        byteLength:
          tagLength(tagNumber) +
          lengthByteLength(contentLength) +
          contentLength,
        parentIndex,
      })
    }
  }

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
          'ERR_ASN1_MAX_BYTES_EXCEEDED',
          'Output exceeds maxBytes'
        )
      }
    }
  }

  const totalBytes = records[0].byteLength
  if (totalBytes > maxBytes) {
    throw new Asn1Error(
      'ERR_ASN1_MAX_BYTES_EXCEEDED',
      'Output exceeds maxBytes'
    )
  }

  const out = new Uint8Array(totalBytes)
  let pos = 0
  /** @type {{ parentIndex: number, contentStart: number, contentEnd: number, items: { start: number, len: number }[] }[]} */
  const setStack = []

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (
      setStack.length > 0 &&
      rec.parentIndex === setStack[setStack.length - 1].parentIndex
    ) {
      setStack[setStack.length - 1].items.push({
        start: pos,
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

    while (
      setStack.length > 0 &&
      pos === setStack[setStack.length - 1].contentEnd
    ) {
      const frame =
        /** @type {{ contentStart: number, contentEnd: number, items: { start: number, len: number }[] }} */ (
          setStack.pop()
        )
      sortSetRegionInPlace(
        out,
        frame.contentStart,
        frame.contentEnd,
        frame.items
      )
    }
  }

  return out
}
