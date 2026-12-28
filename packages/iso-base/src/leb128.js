/**
 * Unsigned LEB128 encoding and decoding.
 *
 * Thin wrapper around `iso-base/varint`. Prefer importing `iso-base/varint`
 * directly for new code (`encode`, `write`, `encodingLength`, `decode`,
 * `tryDecode`, `decodeBigInt`, `tryDecodeBigInt`).
 *
 * @see https://en.wikipedia.org/wiki/LEB128
 * @deprecated Use `iso-base/varint` instead.
 * @module
 */

import {
  decodeBigInt,
  encode,
  tryDecodeBigInt,
  encodingLength as varintEncodingLength,
  write,
} from './varint.js'

/** @typedef {import('./varint.js').VarintDecodeOptions} Leb128DecodeOptions */

/**
 * Normalize `number | string | bigint` to a validated non-negative `number | bigint`.
 *
 * @param {number | string | bigint} num
 * @returns {number | bigint}
 */
function normalizeUnsigned(num) {
  if (typeof num === 'number' && Number.isSafeInteger(num)) {
    if (num < 0) {
      throw new Error(`An unsigned number must NOT be negative, ${num} is!`)
    }
    return num
  }
  const n = BigInt(num)
  if (n < 0n) {
    throw new Error(`An unsigned number must NOT be negative, ${num} is!`)
  }
  return n
}

/**
 * @deprecated Use `iso-base/varint` instead.
 */
export const unsigned = {
  /**
   * Decode a Uint8Array into a bigint.
   *
   * @param {Uint8Array} buf - Uint8Array containing the representation in LEB128
   * @param {number} [offset=0] - Offset to read from
   * @param {Leb128DecodeOptions} [options] - Optional strict/bounded decoding rules
   * @returns {[bigint, number]} - The decoded number and the number of bytes read
   */
  decode(buf, offset, options) {
    return decodeBigInt(buf, offset, options)
  },

  /**
   * Streaming-friendly unsigned LEB128 decoder.
   *
   * @param {Uint8Array} buf
   * @param {number} [offset=0]
   * @param {Leb128DecodeOptions} [options]
   * @returns {[bigint, number] | undefined}
   */
  tryDecode(buf, offset, options) {
    return tryDecodeBigInt(buf, offset, options)
  },

  /**
   * Compute the encoded LEB128 byte length of an unsigned integer before encoding.
   *
   * @param {number | string | bigint} num
   * @returns {number}
   */
  byteLength(num) {
    return varintEncodingLength(normalizeUnsigned(num))
  },

  /**
   * Write an unsigned LEB128 integer directly into `buf` starting at `offset`.
   *
   * @param {number | string | bigint} num - Unsigned integer to encode
   * @param {Uint8Array} buf - Destination buffer
   * @param {number} [offset=0] - Starting byte offset
   * @returns {number} Byte offset immediately after the written LEB128 bytes
   */
  write(num, buf, offset = 0) {
    return write(normalizeUnsigned(num), buf, offset)
  },

  /**
   * Create a LEB128 Uint8Array from a number.
   *
   * @param {number | string | bigint} num - Number to convert from
   */
  encode(num) {
    return encode(normalizeUnsigned(num))[0]
  },

  /**
   * Measure the encoded byte length of a LEB128 integer stored in `buf` at `offset`.
   *
   * @param {Uint8Array} buf
   * @param {number} [offset=0]
   */
  encodingLength(buf, offset = 0) {
    const len = buf.byteLength
    let count = offset
    while (true) {
      if (count >= len) {
        throw new RangeError(
          'This is not a LEB128-encoded Uint8Array, no ending found!'
        )
      }
      if ((buf[count++] & 0x80) === 0) {
        return count - offset
      }
    }
  },
}
