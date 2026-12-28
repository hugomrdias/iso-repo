/**
 * Fast pure-JS ASCII/UTF-8 helpers with strict UTF-8 validation (no BOM strip).
 *
 * Uses only standard Web/JS APIs (`String.fromCharCode`, `TextEncoder`,
 * `TextDecoder`) with zero Node-specific dependencies.
 *
 * @module
 */

import { ProtobufError } from './errors.js'

const textEncoder = new TextEncoder()
const fatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const lenientDecoder = new TextDecoder('utf-8', {
  fatal: false,
  ignoreBOM: true,
})
const fromCharCode = String.fromCharCode

/**
 * Realm-independent check for `Uint8Array` (including Node.js `Buffer` and
 * typed arrays created across realms/iframes).
 *
 * @param {unknown} value
 * @returns {value is Uint8Array}
 */
export function isUint8Array(value) {
  if (value instanceof Uint8Array) return true
  return (
    ArrayBuffer.isView(value) &&
    Object.prototype.toString.call(value) === '[object Uint8Array]'
  )
}

/**
 * Return `value` as a bare same-realm `Uint8Array` view without copying bytes.
 *
 * Subclasses such as Node.js `Buffer` (whose `.slice()` returns a shared view
 * rather than a copy) are normalized to a bare `Uint8Array`.
 *
 * @param {ArrayBufferView} value
 * @returns {Uint8Array}
 */
export function toLocalUint8Array(value) {
  return value.constructor === Uint8Array
    ? value
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
}

/**
 * Compute exact UTF-8 byte length of `str` without allocating.
 * Matches `TextEncoder` for astral pairs and unpaired surrogates.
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
 * Encode `str` into `target` starting at `offset`, returning bytes written.
 *
 * @param {Uint8Array} target
 * @param {number} offset
 * @param {string} str
 * @returns {number}
 */
export function writeUtf8(target, offset, str) {
  const res = textEncoder.encodeInto(str, target.subarray(offset))
  return res.written
}

/**
 * Fast unrolled single-allocation ASCII decoder for lengths `1..24`.
 * Returns `null` if any byte has bit 7 set (`>= 0x80`).
 *
 * @param {Uint8Array} b
 * @param {number} p
 * @param {number} len
 * @returns {string | null}
 */
function decodeShortAscii(b, p, len) {
  if (len <= 8) {
    const c0 = b[p]
    if (len === 1) return c0 & 0x80 ? null : fromCharCode(c0)
    const c1 = b[p + 1]
    if (len === 2) return (c0 | c1) & 0x80 ? null : fromCharCode(c0, c1)
    const c2 = b[p + 2]
    if (len === 3) {
      return (c0 | c1 | c2) & 0x80 ? null : fromCharCode(c0, c1, c2)
    }
    const c3 = b[p + 3]
    if (len === 4) {
      return (c0 | c1 | c2 | c3) & 0x80 ? null : fromCharCode(c0, c1, c2, c3)
    }
    const c4 = b[p + 4]
    if (len === 5) {
      return (c0 | c1 | c2 | c3 | c4) & 0x80
        ? null
        : fromCharCode(c0, c1, c2, c3, c4)
    }
    const c5 = b[p + 5]
    if (len === 6) {
      return (c0 | c1 | c2 | c3 | c4 | c5) & 0x80
        ? null
        : fromCharCode(c0, c1, c2, c3, c4, c5)
    }
    const c6 = b[p + 6]
    if (len === 7) {
      return (c0 | c1 | c2 | c3 | c4 | c5 | c6) & 0x80
        ? null
        : fromCharCode(c0, c1, c2, c3, c4, c5, c6)
    }
    const c7 = b[p + 7]
    return (c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7) & 0x80
      ? null
      : fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7)
  }

  if (len <= 16) {
    const c0 = b[p]
    const c1 = b[p + 1]
    const c2 = b[p + 2]
    const c3 = b[p + 3]
    const c4 = b[p + 4]
    const c5 = b[p + 5]
    const c6 = b[p + 6]
    const c7 = b[p + 7]
    let hi = c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7
    if (hi & 0x80) return null
    const c8 = b[p + 8]
    if (len === 9) {
      return c8 & 0x80 ? null : fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8)
    }
    const c9 = b[p + 9]
    if (len === 10) {
      return (c8 | c9) & 0x80
        ? null
        : fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9)
    }
    const c10 = b[p + 10]
    if (len === 11) {
      return (c8 | c9 | c10) & 0x80
        ? null
        : fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10)
    }
    const c11 = b[p + 11]
    if (len === 12) {
      return (c8 | c9 | c10 | c11) & 0x80
        ? null
        : fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11)
    }
    const c12 = b[p + 12]
    if (len === 13) {
      return (c8 | c9 | c10 | c11 | c12) & 0x80
        ? null
        : fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12)
    }
    const c13 = b[p + 13]
    if (len === 14) {
      return (c8 | c9 | c10 | c11 | c12 | c13) & 0x80
        ? null
        : fromCharCode(
            c0,
            c1,
            c2,
            c3,
            c4,
            c5,
            c6,
            c7,
            c8,
            c9,
            c10,
            c11,
            c12,
            c13
          )
    }
    const c14 = b[p + 14]
    if (len === 15) {
      return (c8 | c9 | c10 | c11 | c12 | c13 | c14) & 0x80
        ? null
        : fromCharCode(
            c0,
            c1,
            c2,
            c3,
            c4,
            c5,
            c6,
            c7,
            c8,
            c9,
            c10,
            c11,
            c12,
            c13,
            c14
          )
    }
    const c15 = b[p + 15]
    hi |= c8 | c9 | c10 | c11 | c12 | c13 | c14 | c15
    return hi & 0x80
      ? null
      : fromCharCode(
          c0,
          c1,
          c2,
          c3,
          c4,
          c5,
          c6,
          c7,
          c8,
          c9,
          c10,
          c11,
          c12,
          c13,
          c14,
          c15
        )
  }

  const a = decodeShortAscii(b, p, 12)
  if (a === null) return null
  const rest = decodeShortAscii(b, p + 12, len - 12)
  return rest === null ? null : a + rest
}

/**
 * Decode UTF-8 bytes in `[start, end)` to a JS string.
 *
 * Uses an unrolled zero-overhead ASCII fast-path for short strings (`<= 72` B)
 * and falls back to strict `TextDecoder` (preserving leading U+FEFF BOM).
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {boolean} rejectInvalidUtf8
 * @returns {string}
 */
export function decodeUtf8Range(bytes, start, end, rejectInvalidUtf8) {
  const len = end - start
  if (len === 0) return ''
  if (len <= 24) {
    const fast = decodeShortAscii(bytes, start, len)
    if (fast !== null) return fast
  } else if (len <= 72) {
    const a = decodeShortAscii(bytes, start, 24)
    if (a !== null) {
      const rem = len - 24
      if (rem <= 24) {
        const b = decodeShortAscii(bytes, start + 24, rem)
        if (b !== null) return a + b
      } else {
        const b = decodeShortAscii(bytes, start + 24, 24)
        if (b !== null) {
          const c = decodeShortAscii(bytes, start + 48, rem - 24)
          if (c !== null) return a + b + c
        }
      }
    }
  }

  const slice = bytes.subarray(start, end)
  if (!rejectInvalidUtf8) {
    return lenientDecoder.decode(slice)
  }
  try {
    return fatalDecoder.decode(slice)
  } catch (error) {
    throw new ProtobufError(
      'invalid-utf8',
      'Invalid UTF-8 byte sequence in string field',
      start,
      { cause: error }
    )
  }
}
