/**
 * Fast lowercase hexadecimal formatting helpers.
 *
 * @module
 */

/** @type {readonly string[]} */
const HEX_BYTE = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0')
)

/**
 * Format an unsigned 32-bit integer as an 8-character lowercase hex string.
 *
 * @param {number} v
 * @returns {string}
 */
export function hex32(v) {
  return (
    HEX_BYTE[(v >>> 24) & 0xff] +
    HEX_BYTE[(v >>> 16) & 0xff] +
    HEX_BYTE[(v >>> 8) & 0xff] +
    HEX_BYTE[v & 0xff]
  )
}

/**
 * Format a split 64-bit integer `(hi, lo)` as a 16-character lowercase hex string.
 *
 * @param {number} hi
 * @param {number} lo
 * @param {'le' | 'be'} [byteOrder='be']
 * @returns {string}
 */
export function hex64(hi, lo, byteOrder = 'be') {
  if (byteOrder === 'le') {
    return (
      HEX_BYTE[lo & 0xff] +
      HEX_BYTE[(lo >>> 8) & 0xff] +
      HEX_BYTE[(lo >>> 16) & 0xff] +
      HEX_BYTE[(lo >>> 24) & 0xff] +
      HEX_BYTE[hi & 0xff] +
      HEX_BYTE[(hi >>> 8) & 0xff] +
      HEX_BYTE[(hi >>> 16) & 0xff] +
      HEX_BYTE[(hi >>> 24) & 0xff]
    )
  }
  return (
    HEX_BYTE[(hi >>> 24) & 0xff] +
    HEX_BYTE[(hi >>> 16) & 0xff] +
    HEX_BYTE[(hi >>> 8) & 0xff] +
    HEX_BYTE[hi & 0xff] +
    HEX_BYTE[(lo >>> 24) & 0xff] +
    HEX_BYTE[(lo >>> 16) & 0xff] +
    HEX_BYTE[(lo >>> 8) & 0xff] +
    HEX_BYTE[lo & 0xff]
  )
}

/**
 * Format a `Uint8Array` as a lowercase hex string.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += HEX_BYTE[bytes[i]]
  }
  return out
}
