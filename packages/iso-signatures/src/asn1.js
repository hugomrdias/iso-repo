import {
  Asn1Error,
  asn1BitString,
  asn1Integer,
  asn1OctetString,
  decodeBitString,
  decodeFirst,
  decodeIntegerBytes,
  decodeOctetString,
  encode,
} from 'iso-asn1'
import {
  lengthByteLength,
  readLength,
  readTag,
  Tag,
  TagClass,
  tlvLength,
  writeLength,
  writeTag,
} from 'iso-asn1/primitives'

/**
 * ASN1 Tags as per https://luca.ntop.org/Teaching/Appunti/asn1.html
 */
export const INT_TAG = 0x02
export const BITSTRING_TAG = 0x03
export const OCTET_STRING_TAG = 0x04
export const NULL_TAG = 0x05
export const OBJECT_TAG = 0x06
export const SEQUENCE_TAG = 0x30

export const UNUSED_BIT_PAD = 0x00

const MAX_DER_LENGTH = 0x7fffffff

/**
 * Normalize Uint8Array subclasses (e.g. Node Buffer) to a zero-copy plain
 * Uint8Array view so returned slices always have `constructor === Uint8Array`.
 *
 * @param {Uint8Array} bytes
 */
function toPlainU8(bytes) {
  return bytes instanceof Uint8Array && bytes.constructor !== Uint8Array
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : bytes
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} expectedTagNumber
 * @param {boolean} expectedConstructed
 * @param {number} expectedTagByte
 */
function decodeUniversal(
  bytes,
  offset,
  expectedTagNumber,
  expectedConstructed,
  expectedTagByte
) {
  const result = decodeFirst(bytes, offset)
  const { node } = result
  if (
    node.tagClass !== TagClass.UNIVERSAL ||
    node.constructed !== expectedConstructed ||
    node.tagNumber !== expectedTagNumber
  ) {
    throw new Asn1Error(
      'ERR_ASN1_UNEXPECTED_TAG',
      `ASN parsing error: Expected tag 0x${expectedTagByte.toString(
        16
      )} at position ${offset}, but got 0x${bytes[offset].toString(16)}.`,
      { offset }
    )
  }
  return result
}

/**
 * @param {number} length
 */
export const encodeDERLength = (length) => {
  const bytes = new Uint8Array(lengthByteLength(length))
  writeLength(bytes, 0, length)
  return bytes
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 */
export const readDERLength = (bytes, offset = 0) => {
  if (
    !(bytes instanceof Uint8Array) ||
    !Number.isInteger(offset) ||
    offset < 0
  ) {
    throw new Asn1Error('ERR_ASN1_INVALID_INPUT', 'Invalid input or offset', {
      offset: 0,
    })
  }
  const { length, byteLength } = readLength(bytes, offset, bytes.length, {
    strict: true,
    maxLength: MAX_DER_LENGTH,
  })
  return { number: length, consumed: byteLength }
}

/**
 * @param {Uint8Array} input
 * @param {number} expectedTag
 * @param {number} position
 */
export const skip = (input, expectedTag, position) => {
  const parsed = into(input, expectedTag, position)
  return parsed.position + parsed.length
}

/**
 * @param {Uint8Array} input
 * @param {number} expectedTag
 * @param {number} offset
 */
export const into = (input, expectedTag, offset) => {
  if (
    !(input instanceof Uint8Array) ||
    !Number.isInteger(offset) ||
    offset < 0
  ) {
    throw new Asn1Error('ERR_ASN1_INVALID_INPUT', 'Invalid input or offset', {
      offset: 0,
    })
  }
  const tag = readTag(input, offset, input.length, true)
  const actualTag = input[offset]
  if (tag.byteLength !== 1 || actualTag !== expectedTag) {
    throw new Asn1Error(
      'ERR_ASN1_UNEXPECTED_TAG',
      `ASN parsing error: Expected tag 0x${expectedTag.toString(
        16
      )} at position ${offset}, but got 0x${actualTag.toString(16)}.`,
      { offset }
    )
  }

  const { length, nextOffset } = readLength(
    input,
    tag.nextOffset,
    input.length,
    { strict: true }
  )

  return { position: nextOffset, length }
}

/**
 * @param {Uint8Array} input
 */
export const encodeBitString = (input) => encode(asn1BitString(input, 0))

/**
 * @param {Uint8Array} input
 */
export const encodeOctetString = (input) => encode(asn1OctetString(input))

/**
 * @param {Uint8Array[]} sequence
 */
export const encodeSequence = (sequence) => {
  let byteLength = 0
  for (const item of sequence) {
    byteLength += item.byteLength
  }

  const bytes = new Uint8Array(tlvLength(Tag.SEQUENCE, byteLength))
  let byteOffset = writeTag(bytes, 0, TagClass.UNIVERSAL, true, Tag.SEQUENCE)
  byteOffset = writeLength(bytes, byteOffset, byteLength)

  for (const item of sequence) {
    bytes.set(item, byteOffset)
    byteOffset += item.byteLength
  }

  return bytes
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 */
export const readSequence = (bytes, offset = 0) =>
  decodeUniversal(toPlainU8(bytes), offset, Tag.SEQUENCE, true, SEQUENCE_TAG)
    .node.value

/**
 * @param {Uint8Array} input
 */
export const encodeInt = (input) => encode(asn1Integer(input))

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 */
export const enterSequence = (bytes, offset = 0) => {
  const { node } = decodeUniversal(
    bytes,
    offset,
    Tag.SEQUENCE,
    true,
    SEQUENCE_TAG
  )
  return node.offset + node.headerLength
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 */
export const skipSequence = (bytes, offset = 0) =>
  decodeUniversal(bytes, offset, Tag.SEQUENCE, true, SEQUENCE_TAG).nextOffset

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 */
export const skipInt = (bytes, offset = 0) =>
  decodeUniversal(bytes, offset, Tag.INTEGER, false, INT_TAG).nextOffset

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 */
export const readBitString = (bytes, offset = 0) => {
  const { node } = decodeFirst(toPlainU8(bytes), offset)
  const { bytes: content, unusedBits } = decodeBitString(node, { strict: true })
  if (unusedBits !== UNUSED_BIT_PAD) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_BIT_STRING',
      `Can not read bitstring, expected length to be multiple of 8, but got ${unusedBits} unused bits in last byte.`,
      { offset }
    )
  }
  return content
}

/**
 * @param {Uint8Array} bytes
 * @param {number} byteOffset
 */
export const readInt = (bytes, byteOffset = 0) => {
  const { node } = decodeFirst(toPlainU8(bytes), byteOffset)
  return decodeIntegerBytes(node, { strict: true })
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 */
export const readOctetString = (bytes, offset = 0) => {
  const { node } = decodeFirst(toPlainU8(bytes), offset)
  return decodeOctetString(node, { strict: true })
}

/**
 * @typedef {(bytes:Uint8Array, offset:number) => Uint8Array} Reader
 * @param {[Reader, ...Reader[]]} readers
 * @param {Uint8Array} source
 * @param {number} byteOffset
 */
export const readSequenceWith = (readers, source, byteOffset = 0) => {
  const results = []
  const sequence = readSequence(source, byteOffset)
  let offset = 0
  for (const read of readers) {
    const chunk = read(sequence, offset)
    results.push(chunk)
    offset = chunk.byteOffset + chunk.byteLength - sequence.byteOffset
  }
  return results
}
