/**
 * UTF-8 codec
 *
 * @module
 */
import { isUint8Array, u8 } from './utils.js'

const textDecoder = new TextDecoder()
const strictTextDecoder = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
})
const textEncoder = new TextEncoder()

/**
 * Encode string to UTF-8 bytes with a fast path for short ASCII strings.
 *
 * @param {Uint8Array | string} input
 * @returns {Uint8Array}
 */
function encodeToBytes(input) {
  if (typeof input !== 'string') {
    if (isUint8Array(input)) {
      return u8(input)
    }
    return textEncoder.encode(input)
  }

  const len = input.length
  if (len === 0) {
    return new Uint8Array(0)
  }

  // Fast path for short ASCII strings avoids TextEncoder C++ boundary overhead
  if (len <= 128) {
    const out = new Uint8Array(len)
    for (let i = 0; i < len; i++) {
      const c = input.charCodeAt(i)
      if (c > 0x7f) {
        return textEncoder.encode(input)
      }
      out[i] = c
    }
    return out
  }

  return textEncoder.encode(input)
}

/**
 * @type {import("./types").Codec}
 */
export const utf8 = {
  encode(input) {
    if (typeof input === 'string') {
      return input
    }

    return textDecoder.decode(input)
  },
  decode: encodeToBytes,
}

/**
 * Strict UTF-8 codec: throws `TypeError` on invalid UTF-8 byte sequences
 * and preserves a leading U+FEFF byte-order mark (`fatal: true, ignoreBOM: true`).
 *
 * @type {import("./types").Codec}
 */
export const utf8Strict = {
  encode(input) {
    if (typeof input === 'string') {
      return input
    }

    return strictTextDecoder.decode(input)
  },
  decode: encodeToBytes,
}
