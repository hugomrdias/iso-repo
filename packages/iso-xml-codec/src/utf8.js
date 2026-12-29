/**
 * Fast, zero-allocation UTF-8 bounding, strict decoding, and BOM handling.
 *
 * Uses only standard Web APIs (`TextDecoder`, `TextEncoder`) with zero
 * Node-specific dependencies.
 *
 * @module
 */

import { XmlError } from './errors.js'

const utf8FatalDecoder = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: false,
})
const utf16leFatalDecoder = new TextDecoder('utf-16le', {
  fatal: true,
  ignoreBOM: false,
})
const utf16beFatalDecoder = new TextDecoder('utf-16be', {
  fatal: true,
  ignoreBOM: false,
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
    throw new XmlError(
      'ERR_XML_MAX_BYTES',
      'XML input exceeds maximum byte length'
    )
  }
  if (len * 3 <= maxBytes) return
  if (utf8Length(str) > maxBytes) {
    throw new XmlError(
      'ERR_XML_MAX_BYTES',
      'XML input exceeds maximum byte length'
    )
  }
}

/**
 * Decode complete `string | Uint8Array` XML input with single-pass `maxBytes`
 * enforcement, BOM detection/stripping, and strict UTF-8 / UTF-16 validation.
 *
 * @param {string | Uint8Array} input
 * @param {number} maxBytes
 * @returns {{ xml: string, detectedEncoding: 'utf-8' | 'utf-16' | undefined }}
 */
export function decodeXmlInput(input, maxBytes) {
  if (typeof input === 'string') {
    assertStringMaxBytes(input, maxBytes)
    // Strip optional leading BOM (U+FEFF) on string input.
    const xml =
      input.length > 0 && input.charCodeAt(0) === 0xfeff
        ? input.slice(1)
        : input
    return { xml, detectedEncoding: undefined }
  }

  if (!(input instanceof Uint8Array)) {
    throw new XmlError(
      'ERR_XML_INVALID_OPTIONS',
      'XML input must be a string or Uint8Array'
    )
  }

  if (input.byteLength > maxBytes) {
    throw new XmlError(
      'ERR_XML_MAX_BYTES',
      'XML input exceeds maximum byte length'
    )
  }

  const len = input.byteLength
  // Detect UTF-16 BOM (FE FF = UTF-16BE, FF FE = UTF-16LE)
  if (len >= 2) {
    const b0 = input[0]
    const b1 = input[1]
    if (b0 === 0xfe && b1 === 0xff) {
      try {
        return {
          xml: utf16beFatalDecoder.decode(input),
          detectedEncoding: 'utf-16',
        }
      } catch (cause) {
        throw new XmlError(
          'ERR_XML_INVALID_ENCODING',
          'Invalid UTF-16BE XML input',
          {
            cause,
          }
        )
      }
    }
    if (b0 === 0xff && b1 === 0xfe) {
      try {
        return {
          xml: utf16leFatalDecoder.decode(input),
          detectedEncoding: 'utf-16',
        }
      } catch (cause) {
        throw new XmlError(
          'ERR_XML_INVALID_ENCODING',
          'Invalid UTF-16LE XML input',
          {
            cause,
          }
        )
      }
    }
  }

  try {
    return {
      xml: utf8FatalDecoder.decode(input),
      detectedEncoding: 'utf-8',
    }
  } catch (cause) {
    throw new XmlError('ERR_XML_INVALID_UTF8', 'XML input is not valid UTF-8', {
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
