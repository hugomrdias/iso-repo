/**
 * Fast, zero-allocation UTF-8 bounding, strict decoding, and BOM handling.
 *
 * Uses only standard Web APIs (`TextDecoder`, `TextEncoder`) with zero
 * Node-specific dependencies.
 *
 * @module
 */

import { CsvError, csvError } from './errors.js'

const utf8StripBomDecoder = /* @__PURE__ */ new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: false,
})
const utf8KeepBomDecoder = /* @__PURE__ */ new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
})
const textEncoder = /* @__PURE__ */ new TextEncoder()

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
    if (c < 0x80) bytes += 1
    else if (c < 0x800) bytes += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else bytes += 3
  }
  return bytes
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
    if (maxBytes !== Number.POSITIVE_INFINITY) {
      const len = input.length
      if (
        len > maxBytes ||
        (len * 3 > maxBytes && utf8Length(input) > maxBytes)
      ) {
        throw csvError('ERR_CSV_MAX_BYTES')
      }
    }
    return stripBom && input.length > 0 && input.charCodeAt(0) === 0xfeff
      ? input.slice(1)
      : input
  }

  if (!(input instanceof Uint8Array)) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      'CSV input must be a string or Uint8Array'
    )
  }

  if (input.byteLength > maxBytes) {
    throw csvError('ERR_CSV_MAX_BYTES')
  }

  try {
    return (stripBom ? utf8StripBomDecoder : utf8KeepBomDecoder).decode(input)
  } catch (cause) {
    throw csvError('ERR_CSV_INVALID_UTF8', 1, 1, 0, cause)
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
