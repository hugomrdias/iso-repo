/**
 * Strict UTF-8 / YAML 1.2 §5.2 character encoding utilities.
 *
 * Uses only standard Web/JS APIs (`TextDecoder`, `String.fromCodePoint`) with
 * zero Node-specific dependencies.
 *
 * @module
 */

import { YamlError } from './errors.js'

const fatalUtf8Decoder = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
})
const lenientUtf8Decoder = new TextDecoder('utf-8', {
  fatal: false,
  ignoreBOM: true,
})

/**
 * Compute exact UTF-8 byte length of a JS string without allocating.
 *
 * @param {string} str
 * @returns {number}
 */
export function utf8ByteLength(str) {
  const len = str.length
  let bytes = 0
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x80) {
      bytes += 1
    } else if (c < 0x800) {
      bytes += 2
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * Decode a `Uint8Array` as UTF-32 (BE or LE) per YAML 1.2 §5.2.
 *
 * @param {Uint8Array} bytes
 * @param {boolean} littleEndian
 * @returns {string}
 */
function decodeUtf32(bytes, littleEndian) {
  if (bytes.byteLength % 4 !== 0) {
    throw new YamlError(
      'ERR_YAML_INVALID_UTF8',
      'Truncated UTF-32 byte sequence',
      { line: 1, column: 1, offset: 0 }
    )
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let out = ''
  for (let i = 0; i < bytes.byteLength; i += 4) {
    const cp = view.getUint32(i, littleEndian)
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      throw new YamlError(
        'ERR_YAML_INVALID_UTF8',
        'Invalid Unicode scalar value in UTF-32 input',
        { line: 1, column: 1, offset: i }
      )
    }
    out += String.fromCodePoint(cp)
  }
  return out
}

/**
 * Decode a `Uint8Array` (UTF-8 default, plus UTF-16/UTF-32 BOM detection per
 * YAML 1.2 §5.2) into a JS string, enforcing `maxBytes` upfront in O(1).
 *
 * @param {Uint8Array} bytes
 * @param {number} maxBytes
 * @param {boolean} rejectInvalidUtf8
 * @returns {string}
 */
export function decodeBytes(bytes, maxBytes, rejectInvalidUtf8) {
  const len = bytes.byteLength
  if (len > maxBytes) {
    throw new YamlError(
      'ERR_YAML_MAX_BYTES',
      `Input exceeds maximum byte length (${maxBytes})`,
      { line: 1, column: 1, offset: 0 }
    )
  }
  if (len === 0) return ''

  // Detect BOM per YAML 1.2 §5.2
  if (len >= 4) {
    const b0 = bytes[0]
    const b1 = bytes[1]
    const b2 = bytes[2]
    const b3 = bytes[3]
    if (b0 === 0x00 && b1 === 0x00 && b2 === 0xfe && b3 === 0xff) {
      return decodeUtf32(bytes.subarray(4), false)
    }
    if (b0 === 0xff && b1 === 0xfe && b2 === 0x00 && b3 === 0x00) {
      return decodeUtf32(bytes.subarray(4), true)
    }
  }
  if (len >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bytes = bytes.subarray(3)
  } else if (len >= 2) {
    const b0 = bytes[0]
    const b1 = bytes[1]
    if (b0 === 0xfe && b1 === 0xff) {
      try {
        return new TextDecoder('utf-16be', {
          fatal: rejectInvalidUtf8,
          ignoreBOM: true,
        }).decode(bytes.subarray(2))
      } catch (cause) {
        throw new YamlError(
          'ERR_YAML_INVALID_UTF8',
          'Invalid UTF-16BE byte sequence',
          { line: 1, column: 1, offset: 0, cause }
        )
      }
    }
    if (b0 === 0xff && b1 === 0xfe) {
      try {
        return new TextDecoder('utf-16le', {
          fatal: rejectInvalidUtf8,
          ignoreBOM: true,
        }).decode(bytes.subarray(2))
      } catch (cause) {
        throw new YamlError(
          'ERR_YAML_INVALID_UTF8',
          'Invalid UTF-16LE byte sequence',
          { line: 1, column: 1, offset: 0, cause }
        )
      }
    }
  }

  try {
    return (rejectInvalidUtf8 ? fatalUtf8Decoder : lenientUtf8Decoder).decode(
      bytes
    )
  } catch (cause) {
    throw new YamlError(
      'ERR_YAML_INVALID_UTF8',
      'Invalid UTF-8 byte sequence',
      {
        line: 1,
        column: 1,
        offset: 0,
        cause,
      }
    )
  }
}

/**
 * Validate and normalize `string | Uint8Array` input for parsing, enforcing
 * `maxBytes` before decoding.
 *
 * @param {string | Uint8Array} input
 * @param {number} maxBytes
 * @param {boolean} rejectInvalidUtf8
 * @returns {string}
 */
export function normalizeInput(input, maxBytes, rejectInvalidUtf8) {
  if (typeof input === 'string') {
    if (maxBytes !== Number.POSITIVE_INFINITY) {
      if (input.length > maxBytes) {
        throw new YamlError(
          'ERR_YAML_MAX_BYTES',
          `Input exceeds maximum byte length (${maxBytes})`,
          { line: 1, column: 1, offset: 0 }
        )
      }
      if (input.length * 3 > maxBytes && utf8ByteLength(input) > maxBytes) {
        throw new YamlError(
          'ERR_YAML_MAX_BYTES',
          `Input exceeds maximum byte length (${maxBytes})`,
          { line: 1, column: 1, offset: 0 }
        )
      }
    }
    return input
  }
  if (input instanceof Uint8Array) {
    return decodeBytes(input, maxBytes, rejectInvalidUtf8)
  }
  throw new YamlError(
    'ERR_YAML_UNSUPPORTED_TYPE',
    'YAML input must be a string or Uint8Array'
  )
}
