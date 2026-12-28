/**
 * Fast, zero-allocation UTF-8 bounding, strict decoding, and BOM handling.
 *
 * Uses only standard Web APIs (`TextDecoder`, `TextEncoder`) with zero
 * Node-specific dependencies.
 *
 * @module
 */

import { CsvError } from './errors.js'

const utf8FatalStripBomDecoder = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: false,
})
const utf8FatalKeepBomDecoder = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
})
const textEncoder = new TextEncoder()

/**
 * Compute exact UTF-8 byte length of `str` without allocating a buffer.
 *
 * @param {string} str
 * @returns {number}
 */
export function utf8Length(str) {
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
 * Check that `str` fits within `maxBytes` UTF-8 bytes without allocating.
 * Uses O(1) length bounds whenever possible (`len > maxBytes` or `len * 3 <= maxBytes`).
 *
 * @param {string} str
 * @param {number} maxBytes
 */
export function assertStringMaxBytes(str, maxBytes) {
  if (maxBytes === Number.POSITIVE_INFINITY) return
  const len = str.length
  if (len > maxBytes) {
    throw new CsvError('max-bytes', 'CSV input exceeds maximum byte length')
  }
  if (len * 3 <= maxBytes) return
  if (utf8Length(str) > maxBytes) {
    throw new CsvError('max-bytes', 'CSV input exceeds maximum byte length')
  }
}

/**
 * Decode complete `string | Uint8Array` CSV input with upfront `maxBytes`
 * enforcement, optional UTF-8 BOM stripping, and strict UTF-8 validation.
 *
 * @param {string | Uint8Array} input
 * @param {number} maxBytes
 * @param {boolean} stripBom
 * @returns {string}
 */
export function decodeCsvInput(input, maxBytes, stripBom) {
  if (typeof input === 'string') {
    assertStringMaxBytes(input, maxBytes)
    if (stripBom && input.length > 0 && input.charCodeAt(0) === 0xfeff) {
      return input.slice(1)
    }
    return input
  }

  if (!(input instanceof Uint8Array)) {
    throw new CsvError(
      'invalid-options',
      'CSV input must be a string or Uint8Array'
    )
  }

  if (input.byteLength > maxBytes) {
    throw new CsvError('max-bytes', 'CSV input exceeds maximum byte length')
  }

  try {
    return stripBom
      ? utf8FatalStripBomDecoder.decode(input)
      : utf8FatalKeepBomDecoder.decode(input)
  } catch (cause) {
    throw new CsvError('invalid-utf8', 'CSV input is not valid UTF-8', {
      cause,
    })
  }
}

/**
 * Encode `str` into a UTF-8 `Uint8Array`.
 *
 * @param {string} str
 * @returns {Uint8Array}
 */
export function encodeUtf8(str) {
  return textEncoder.encode(str)
}
