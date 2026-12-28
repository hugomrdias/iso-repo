/**
 * RFC4648 codec factory and predefines `base2`, `base8`, `hex`, `base16`, `base32`, `base32hex`, `base64` and `base64url` alphabets and {@link Codec | Codecs}.
 *
 * @module
 */

/** @typedef {import('../types.js').Codec} Codec */

import { utf8 } from '../utf8.js'
import { isUint8Array, u8 } from '../utils.js'
import { bases } from './lookup.js'

const textDecoder = new TextDecoder()

/**
 * Build a 128-entry ASCII lookup table from an alphabet string.
 *
 * @param {string} alphabet
 * @returns {Int8Array}
 */
function buildDecodeTable(alphabet) {
  const table = new Int8Array(128).fill(-1)
  for (let i = 0; i < alphabet.length; i++) {
    table[alphabet.charCodeAt(i)] = i
  }
  return table
}

/**
 * Build an ASCII char-code table from an alphabet string.
 *
 * @param {string} alphabet
 * @returns {Uint8Array}
 */
function buildEncodeTable(alphabet) {
  const table = new Uint8Array(alphabet.length)
  for (let i = 0; i < alphabet.length; i++) {
    table[i] = alphabet.charCodeAt(i)
  }
  return table
}

/**
 * Strip trailing '=' padding characters and return effective length.
 *
 * @param {string} string
 * @returns {number}
 */
function stripPadding(string) {
  let end = string.length
  while (end > 0 && string.charCodeAt(end - 1) === 61) {
    --end
  }
  return end
}

/**
 * Decode 4-bit (hex / base16) string using lookup table.
 *
 * @param {string} string
 * @param {Int8Array} table
 * @param {boolean} allowPadding
 * @returns {Uint8Array}
 */
function decode4(string, table, allowPadding) {
  const end = allowPadding ? stripPadding(string) : string.length
  const pairs = end >> 1
  const out = new Uint8Array(pairs)
  const evenEnd = pairs << 1

  for (let i = 0, o = 0; i < evenEnd; i += 2, o++) {
    const c0 = string.charCodeAt(i)
    const c1 = string.charCodeAt(i + 1)
    const hi = c0 < 128 ? table[c0] : -1
    const lo = c1 < 128 ? table[c1] : -1
    if ((hi | lo) < 0) {
      throw new SyntaxError(`Invalid character ${string[hi < 0 ? i : i + 1]}`)
    }
    out[o] = (hi << 4) | lo
  }

  if (end & 1) {
    const c = string.charCodeAt(evenEnd)
    if (c >= 128 || table[c] < 0) {
      throw new SyntaxError(`Invalid character ${string[evenEnd]}`)
    }
    throw new SyntaxError('Unexpected end of data')
  }

  return out
}

/**
 * Encode 4-bit (hex / base16) data using char-code table.
 *
 * @param {Uint8Array} data
 * @param {Uint8Array} encodeTable
 * @returns {string}
 */
function encode4(data, encodeTable) {
  const len = data.length
  if (len === 0) {
    return ''
  }
  const out = new Uint8Array(len << 1)
  for (let i = 0, o = 0; i < len; i++, o += 2) {
    const b = data[i]
    out[o] = encodeTable[b >> 4]
    out[o + 1] = encodeTable[b & 15]
  }
  return textDecoder.decode(out)
}

/**
 * Decode 5-bit (base32 / base32lower / base32hex) string using lookup table.
 *
 * @param {string} string
 * @param {Int8Array} table
 * @param {boolean} allowPadding
 * @returns {Uint8Array}
 */
function decode5(string, table, allowPadding) {
  const end = allowPadding ? stripPadding(string) : string.length
  const out = new Uint8Array(((end * 5) / 8) | 0)
  const end8 = end & ~7
  let i = 0
  let o = 0

  while (i < end8) {
    const c0 = string.charCodeAt(i)
    const c1 = string.charCodeAt(i + 1)
    const c2 = string.charCodeAt(i + 2)
    const c3 = string.charCodeAt(i + 3)
    const c4 = string.charCodeAt(i + 4)
    const c5 = string.charCodeAt(i + 5)
    const c6 = string.charCodeAt(i + 6)
    const c7 = string.charCodeAt(i + 7)
    const v0 = c0 < 128 ? table[c0] : -1
    const v1 = c1 < 128 ? table[c1] : -1
    const v2 = c2 < 128 ? table[c2] : -1
    const v3 = c3 < 128 ? table[c3] : -1
    const v4 = c4 < 128 ? table[c4] : -1
    const v5 = c5 < 128 ? table[c5] : -1
    const v6 = c6 < 128 ? table[c6] : -1
    const v7 = c7 < 128 ? table[c7] : -1

    if ((v0 | v1 | v2 | v3 | v4 | v5 | v6 | v7) < 0) {
      for (let k = i; k < i + 8; k++) {
        const cc = string.charCodeAt(k)
        if (cc >= 128 || table[cc] < 0) {
          throw new SyntaxError(`Invalid character ${string[k]}`)
        }
      }
    }

    out[o] = (v0 << 3) | (v1 >> 2)
    out[o + 1] = ((v1 & 3) << 6) | (v2 << 1) | (v3 >> 4)
    out[o + 2] = ((v3 & 15) << 4) | (v4 >> 1)
    out[o + 3] = ((v4 & 1) << 7) | (v5 << 2) | (v6 >> 3)
    out[o + 4] = ((v6 & 7) << 5) | v7
    i += 8
    o += 5
  }

  let bits = 0
  let buffer = 0
  for (; i < end; i++) {
    const cc = string.charCodeAt(i)
    const value = cc < 128 ? table[cc] : -1
    if (value < 0) {
      throw new SyntaxError(`Invalid character ${string[i]}`)
    }
    buffer = (buffer << 5) | value
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out[o++] = (buffer >> bits) & 0xff
    }
  }

  if (bits >= 5 || (buffer << (8 - bits)) & 0xff) {
    throw new SyntaxError('Unexpected end of data')
  }

  return out
}

/**
 * Encode 5-bit (base32 / base32hex) data using char-code table.
 *
 * @param {Uint8Array} data
 * @param {Uint8Array} encodeTable
 * @param {boolean} pad
 * @returns {string}
 */
function encode5(data, encodeTable, pad) {
  const len = data.length
  if (len === 0) {
    return ''
  }

  const charLen = Math.ceil((len * 8) / 5)
  const totalLen = pad ? (charLen + 7) & ~7 : charLen
  const out = new Uint8Array(totalLen)
  const full = len - (len % 5)
  let i = 0
  let o = 0

  while (i < full) {
    const a = data[i]
    const b = data[i + 1]
    const c = data[i + 2]
    const d = data[i + 3]
    const e = data[i + 4]
    out[o] = encodeTable[a >> 3]
    out[o + 1] = encodeTable[((a & 7) << 2) | (b >> 6)]
    out[o + 2] = encodeTable[(b >> 1) & 31]
    out[o + 3] = encodeTable[((b & 1) << 4) | (c >> 4)]
    out[o + 4] = encodeTable[((c & 15) << 1) | (d >> 7)]
    out[o + 5] = encodeTable[(d >> 2) & 31]
    out[o + 6] = encodeTable[((d & 3) << 3) | (e >> 5)]
    out[o + 7] = encodeTable[e & 31]
    i += 5
    o += 8
  }

  let bits = 0
  let buffer = 0
  for (; i < len; i++) {
    buffer = (buffer << 8) | data[i]
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out[o++] = encodeTable[(buffer >> bits) & 31]
    }
  }
  if (bits > 0) {
    out[o++] = encodeTable[(buffer << (5 - bits)) & 31]
  }
  while (o < totalLen) {
    out[o++] = 61 // '='
  }

  return textDecoder.decode(out)
}

/**
 * Decode 6-bit (base64 / base64url) string using lookup table.
 *
 * @param {string} string
 * @param {Int8Array} table
 * @param {boolean} allowPadding
 * @returns {Uint8Array}
 */
function decode6(string, table, allowPadding) {
  const end = allowPadding ? stripPadding(string) : string.length
  const out = new Uint8Array(((end * 6) / 8) | 0)
  const end4 = end & ~3
  let i = 0
  let o = 0

  while (i < end4) {
    const c0 = string.charCodeAt(i)
    const c1 = string.charCodeAt(i + 1)
    const c2 = string.charCodeAt(i + 2)
    const c3 = string.charCodeAt(i + 3)
    const v0 = c0 < 128 ? table[c0] : -1
    const v1 = c1 < 128 ? table[c1] : -1
    const v2 = c2 < 128 ? table[c2] : -1
    const v3 = c3 < 128 ? table[c3] : -1

    if ((v0 | v1 | v2 | v3) < 0) {
      for (let k = i; k < i + 4; k++) {
        const cc = string.charCodeAt(k)
        if (cc >= 128 || table[cc] < 0) {
          throw new SyntaxError(`Invalid character ${string[k]}`)
        }
      }
    }

    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3
    out[o] = n >> 16
    out[o + 1] = (n >> 8) & 0xff
    out[o + 2] = n & 0xff
    i += 4
    o += 3
  }

  let bits = 0
  let buffer = 0
  for (; i < end; i++) {
    const cc = string.charCodeAt(i)
    const value = cc < 128 ? table[cc] : -1
    if (value < 0) {
      throw new SyntaxError(`Invalid character ${string[i]}`)
    }
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[o++] = (buffer >> bits) & 0xff
    }
  }

  if (bits >= 6 || (buffer << (8 - bits)) & 0xff) {
    throw new SyntaxError('Unexpected end of data')
  }

  return out
}

/**
 * Encode 6-bit (base64 / base64url) data using char-code table.
 *
 * @param {Uint8Array} data
 * @param {Uint8Array} encodeTable
 * @param {boolean} pad
 * @returns {string}
 */
function encode6(data, encodeTable, pad) {
  const len = data.length
  if (len === 0) {
    return ''
  }

  const charLen = Math.ceil((len * 8) / 6)
  const totalLen = pad ? (charLen + 3) & ~3 : charLen
  const out = new Uint8Array(totalLen)
  const full = len - (len % 3)
  let i = 0
  let o = 0

  while (i < full) {
    const n = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]
    out[o] = encodeTable[(n >> 18) & 63]
    out[o + 1] = encodeTable[(n >> 12) & 63]
    out[o + 2] = encodeTable[(n >> 6) & 63]
    out[o + 3] = encodeTable[n & 63]
    i += 3
    o += 4
  }

  const rem = len - full
  if (rem === 1) {
    const a = data[i]
    out[o++] = encodeTable[a >> 2]
    out[o++] = encodeTable[(a & 3) << 4]
  } else if (rem === 2) {
    const a = data[i]
    const b = data[i + 1]
    out[o++] = encodeTable[a >> 2]
    out[o++] = encodeTable[((a & 3) << 4) | (b >> 4)]
    out[o++] = encodeTable[(b & 15) << 2]
  }

  while (o < totalLen) {
    out[o++] = 61 // '='
  }

  return textDecoder.decode(out)
}

/**
 * Generic RFC4648 decode using Int8Array ASCII lookup table.
 *
 * @param {string} string - Encoded string
 * @param {number} bitsPerChar - Bits per character
 * @param {Int8Array} table - Character lookup table
 * @param {boolean} allowPadding - Whether to strip trailing '=' padding
 * @returns {Uint8Array} - Decoded data
 */
function decodeGeneric(string, bitsPerChar, table, allowPadding) {
  const end = allowPadding ? stripPadding(string) : string.length
  const out = new Uint8Array(((end * bitsPerChar) / 8) | 0)

  let bits = 0
  let buffer = 0
  let written = 0
  for (let i = 0; i < end; ++i) {
    const cc = string.charCodeAt(i)
    const value = cc < 128 ? table[cc] : -1
    if (value < 0) {
      throw new SyntaxError(`Invalid character ${string[i]}`)
    }

    buffer = (buffer << bitsPerChar) | value
    bits += bitsPerChar

    if (bits >= 8) {
      bits -= 8
      out[written++] = 0xff & (buffer >> bits)
    }
  }

  if (bits >= bitsPerChar || 0xff & (buffer << (8 - bits))) {
    throw new SyntaxError('Unexpected end of data')
  }

  return out
}

/**
 * Generic RFC4648 encode using Uint8Array ASCII char-code buffer.
 *
 * @param {Uint8Array} data - Data to encode
 * @param {Uint8Array} encodeTable - Alphabet char-code table
 * @param {number} bitsPerChar - Bits per character
 * @param {boolean} pad - Pad
 */
function encodeGeneric(data, encodeTable, bitsPerChar, pad) {
  const len = data.length
  if (len === 0) {
    return ''
  }

  const mask = (1 << bitsPerChar) - 1
  const charLen = Math.ceil((len * 8) / bitsPerChar)
  let totalLen = charLen
  if (pad) {
    while ((totalLen * bitsPerChar) & 7) {
      totalLen++
    }
  }

  const out = new Uint8Array(totalLen)
  let o = 0
  let bits = 0
  let buffer = 0
  for (let i = 0; i < len; i++) {
    buffer = (buffer << 8) | data[i]
    bits += 8

    while (bits >= bitsPerChar) {
      bits -= bitsPerChar
      out[o++] = encodeTable[mask & (buffer >> bits)]
    }
  }

  if (bits > 0) {
    out[o++] = encodeTable[mask & (buffer << (bitsPerChar - bits))]
  }

  while (o < totalLen) {
    out[o++] = 61 // '='
  }

  return textDecoder.decode(out)
}

/**
 * Has Native Hex Support
 * @see https://caniuse.com/mdn-javascript_builtins_uint8array_fromhex
 */
export const HAS_NATIVE_HEX_SUPPORT = 'fromHex' in Uint8Array
export const HAS_NATIVE_BASE64_SUPPORT = 'fromBase64' in Uint8Array

/**
 * RFC4648 Factory
 *
 * @param {string} base - Base
 * @param {boolean} [padding] - Padding
 * @param {((str: string) => string)} [normalize] - Normalize
 * @param {boolean} [allowPadding] - Whether decode strips trailing '=' padding (defaults to true)
 * @returns {Codec} - Codec
 */

// biome-ignore lint/style/useDefaultParameterLast: needed
export function rfc4648(base, padding = false, normalize, allowPadding = true) {
  const [bits, alphabet] = bases[base]
  const decodeTable = buildDecodeTable(alphabet)
  const encodeTable = buildEncodeTable(alphabet)

  /** @type {(data: Uint8Array, pad: boolean) => string} */
  let encodeFn
  /** @type {(str: string) => Uint8Array} */
  let decodeFn

  if (bits === 4) {
    encodeFn =
      base === 'base16' && HAS_NATIVE_HEX_SUPPORT
        ? (data) => data.toHex().toUpperCase()
        : (data) => encode4(data, encodeTable)
    decodeFn = (str) => decode4(str, decodeTable, allowPadding)
  } else if (bits === 5) {
    encodeFn = (data, pad) => encode5(data, encodeTable, pad)
    decodeFn = (str) => decode5(str, decodeTable, allowPadding)
  } else if (bits === 6) {
    encodeFn = (data, pad) => encode6(data, encodeTable, pad)
    decodeFn = (str) => decode6(str, decodeTable, allowPadding)
  } else {
    encodeFn = (data, pad) => encodeGeneric(data, encodeTable, bits, pad)
    decodeFn = (str) => decodeGeneric(str, bits, decodeTable, allowPadding)
  }

  return {
    encode(input, pad) {
      if (typeof input === 'string') {
        input = utf8.decode(input)
      }

      return encodeFn(u8(input), pad ?? padding)
    },
    decode(input) {
      if (typeof input !== 'string' && isUint8Array(input)) {
        input = utf8.encode(input)
      }

      if (normalize) {
        input = normalize(input)
      }

      return decodeFn(input)
    },
  }
}

/**
 * Native Hex Support
 * @type {Codec}
 */
export const nativeHex = {
  encode(input) {
    if (typeof input === 'string') {
      input = utf8.decode(input)
    }

    return input.toHex()
  },
  decode(input) {
    if (typeof input !== 'string' && isUint8Array(input)) {
      input = utf8.encode(input)
    }
    return Uint8Array.fromHex(input)
  },
}

// ASCII whitespace is U+0009 TAB, U+000A LF, U+000C FF, U+000D CR, or U+0020 SPACE
const ASCII_WHITESPACE = /[\t\n\f\r ]/

/**
 * Native Base64 Support
 *
 * Always validates canonical trailing pad bits (`lastChunkHandling: 'strict'`).
 *
 * @see https://caniuse.com/mdn-javascript_builtins_uint8array_frombase64
 * @param {'base64' | 'base64url'} base - Base
 * @param {boolean} [padding=false] - Emit padding on encode and require padding on decode
 * @param {boolean} [allowPadding=true] - When unpadded (`padding=false`), whether decode accepts padded input
 * @returns {Codec}
 */
export function nativeBase64(base, padding = false, allowPadding = true) {
  /** @type {{ alphabet: 'base64' | 'base64url', omitPadding: boolean }} */
  const encodeOptsPad = { alphabet: base, omitPadding: false }
  /** @type {{ alphabet: 'base64' | 'base64url', omitPadding: boolean }} */
  const encodeOptsNoPad = { alphabet: base, omitPadding: true }
  /** @type {{ alphabet: 'base64' | 'base64url', lastChunkHandling: 'strict' }} */
  const decodeOpts = {
    alphabet: base,
    lastChunkHandling: 'strict',
  }

  return {
    encode(input, pad) {
      if (typeof input === 'string') {
        input = utf8.decode(input)
      }
      return input.toBase64((pad ?? padding) ? encodeOptsPad : encodeOptsNoPad)
    },
    decode(input) {
      if (typeof input !== 'string' && isUint8Array(input)) {
        input = utf8.encode(input)
      }
      if (input.length > 0 && ASCII_WHITESPACE.test(input)) {
        throw new SyntaxError('invalid base64')
      }
      if (padding) {
        return Uint8Array.fromBase64(input, decodeOpts)
      }
      if (input.includes('=')) {
        if (!allowPadding) {
          throw new SyntaxError('invalid base64')
        }
        return Uint8Array.fromBase64(input, decodeOpts)
      }
      const rem = input.length & 3
      if (rem === 1) {
        throw new SyntaxError('invalid base64')
      }
      const padded = rem === 2 ? `${input}==` : rem === 3 ? `${input}=` : input
      return Uint8Array.fromBase64(padded, decodeOpts)
    },
  }
}
