/**
 * Fast pure-JS ASCII/UTF-8 encoding, decoding, and canonical string-key sorting.
 *
 * Uses only standard Web/JS APIs (`String.fromCharCode`, `TextEncoder`,
 * `TextDecoder`) with zero Node-specific dependencies.
 *
 * @module
 */

import { CborError } from './errors.js'

const textEncoder = new TextEncoder()
const fatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const lenientDecoder = new TextDecoder('utf-8', {
  fatal: false,
  ignoreBOM: true,
})
const fromCharCode = String.fromCharCode

/**
 * Fast check whether a JS string contains only 7-bit ASCII characters.
 *
 * @param {string} str
 * @returns {boolean}
 */
export function isAscii(str) {
  const len = str.length
  let i = 0
  for (; i + 3 < len; i += 4) {
    if (
      (str.charCodeAt(i) |
        str.charCodeAt(i + 1) |
        str.charCodeAt(i + 2) |
        str.charCodeAt(i + 3)) &
      0xff80
    ) {
      return false
    }
  }
  for (; i < len; i++) {
    if (str.charCodeAt(i) > 0x7f) return false
  }
  return true
}

/**
 * Compute exact UTF-8 byte length of `str` without allocating.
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
 * Encode `str` into `target` starting at `offset`, returning the number of
 * UTF-8 bytes written.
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
 * Encode `str` to a new `Uint8Array`.
 *
 * @param {string} str
 * @returns {Uint8Array}
 */
export function encodeUtf8(str) {
  return textEncoder.encode(str)
}

/**
 * Fully unrolled single-allocation ASCII decoder for strings of length `1..24`.
 * Produces a single flat V8 SeqOneByteString with zero `ConsString` overhead.
 * Returns `null` if any byte has its high bit set (`>= 0x80`).
 *
 * @param {Uint8Array} b
 * @param {number} p
 * @param {number} len - Must be in `1..24`.
 * @returns {string | null}
 */
export function decodeShortAscii(b, p, len) {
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
    if ((c0 | c1 | c2 | c3) & 0x80) return null
    if (len === 4) return fromCharCode(c0, c1, c2, c3)
    const c4 = b[p + 4]
    if (len === 5) return c4 & 0x80 ? null : fromCharCode(c0, c1, c2, c3, c4)
    const c5 = b[p + 5]
    if (len === 6) {
      return (c4 | c5) & 0x80 ? null : fromCharCode(c0, c1, c2, c3, c4, c5)
    }
    const c6 = b[p + 6]
    if (len === 7) {
      return (c4 | c5 | c6) & 0x80
        ? null
        : fromCharCode(c0, c1, c2, c3, c4, c5, c6)
    }
    const c7 = b[p + 7]
    return (c4 | c5 | c6 | c7) & 0x80
      ? null
      : fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7)
  }

  const c0 = b[p]
  const c1 = b[p + 1]
  const c2 = b[p + 2]
  const c3 = b[p + 3]
  const c4 = b[p + 4]
  const c5 = b[p + 5]
  const c6 = b[p + 6]
  const c7 = b[p + 7]
  if ((c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7) & 0x80) return null

  if (len <= 16) {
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
    if ((c8 | c9 | c10 | c11) & 0x80) return null
    if (len === 12) {
      return fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11)
    }
    const c12 = b[p + 12]
    if (len === 13) {
      return c12 & 0x80
        ? null
        : fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12)
    }
    const c13 = b[p + 13]
    if (len === 14) {
      return (c12 | c13) & 0x80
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
      return (c12 | c13 | c14) & 0x80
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
    return (c12 | c13 | c14 | c15) & 0x80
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

  const c8 = b[p + 8]
  const c9 = b[p + 9]
  const c10 = b[p + 10]
  const c11 = b[p + 11]
  const c12 = b[p + 12]
  const c13 = b[p + 13]
  const c14 = b[p + 14]
  const c15 = b[p + 15]
  if ((c8 | c9 | c10 | c11 | c12 | c13 | c14 | c15) & 0x80) return null

  const c16 = b[p + 16]
  if (len === 17) {
    return c16 & 0x80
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
          c15,
          c16
        )
  }
  const c17 = b[p + 17]
  if (len === 18) {
    return (c16 | c17) & 0x80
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
          c15,
          c16,
          c17
        )
  }
  const c18 = b[p + 18]
  if (len === 19) {
    return (c16 | c17 | c18) & 0x80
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
          c15,
          c16,
          c17,
          c18
        )
  }
  const c19 = b[p + 19]
  if ((c16 | c17 | c18 | c19) & 0x80) return null
  if (len === 20) {
    return fromCharCode(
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
      c15,
      c16,
      c17,
      c18,
      c19
    )
  }
  const c20 = b[p + 20]
  if (len === 21) {
    return c20 & 0x80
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
          c15,
          c16,
          c17,
          c18,
          c19,
          c20
        )
  }
  const c21 = b[p + 21]
  if (len === 22) {
    return (c20 | c21) & 0x80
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
          c15,
          c16,
          c17,
          c18,
          c19,
          c20,
          c21
        )
  }
  const c22 = b[p + 22]
  if (len === 23) {
    return (c20 | c21 | c22) & 0x80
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
          c15,
          c16,
          c17,
          c18,
          c19,
          c20,
          c21,
          c22
        )
  }
  const c23 = b[p + 23]
  return (c20 | c21 | c22 | c23) & 0x80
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
        c15,
        c16,
        c17,
        c18,
        c19,
        c20,
        c21,
        c22,
        c23
      )
}

/**
 * Decode UTF-8 from `bytes[start..end]` directly via `TextDecoder`, skipping
 * the ASCII fast-path (used when `decodeShortAscii` already detected a byte >= 0x80).
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {boolean} rejectInvalidUtf8
 * @returns {string}
 */
export function decodeUtf8Slow(bytes, start, end, rejectInvalidUtf8) {
  const slice = bytes.subarray(start, end)
  if (rejectInvalidUtf8) {
    try {
      return fatalDecoder.decode(slice)
    } catch (err) {
      throw new CborError(
        'ERR_CBOR_INVALID_UTF8',
        'Invalid UTF-8 in CBOR text string',
        { cause: err }
      )
    }
  }
  return lenientDecoder.decode(slice)
}

/**
 * Decode UTF-8 from `bytes[start..end]`, using an unrolled ASCII fast-path for
 * strings up to 64 bytes and `TextDecoder` for longer or non-ASCII strings.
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
  } else if (len <= 64) {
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

  return decodeUtf8Slow(bytes, start, end, rejectInvalidUtf8)
}

/**
 * Compare two ASCII strings in CBOR canonical text-string order
 * (shorter first, then lexicographical).
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareAsciiKey(a, b) {
  const diff = a.length - b.length
  if (diff !== 0) return diff
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Sort an array of object string keys in canonical CBOR text-string order
 * in-place. Returns `true` when all keys were verified 7-bit ASCII (allowing
 * the encoder to skip per-character ASCII checks when writing those keys).
 *
 * @param {string[]} keys
 * @returns {boolean} `true` if all keys are pure ASCII.
 */
export function sortObjectKeys(keys) {
  const len = keys.length
  if (len === 0) return true
  if (len === 1) return isAscii(keys[0])

  let allAscii = true
  for (let i = 0; i < len; i++) {
    if (!isAscii(keys[i])) {
      allAscii = false
      break
    }
  }

  if (allAscii) {
    if (len <= 16) {
      for (let i = 1; i < len; i++) {
        const cur = keys[i]
        const curLen = cur.length
        let j = i - 1
        while (j >= 0) {
          const prev = keys[j]
          const diff = prev.length - curLen
          if (diff < 0 || (diff === 0 && prev <= cur)) break
          keys[j + 1] = prev
          j--
        }
        keys[j + 1] = cur
      }
    } else {
      keys.sort(compareAsciiKey)
    }
    return true
  }

  /** @type {Map<string, Uint8Array>} */
  const encoded = new Map()
  for (let i = 0; i < len; i++) {
    const k = keys[i]
    encoded.set(k, textEncoder.encode(k))
  }
  keys.sort((a, b) => {
    const ba = /** @type {Uint8Array} */ (encoded.get(a))
    const bb = /** @type {Uint8Array} */ (encoded.get(b))
    if (ba.length !== bb.length) return ba.length - bb.length
    for (let i = 0; i < ba.length; i++) {
      const diff = ba[i] - bb[i]
      if (diff !== 0) return diff
    }
    return 0
  })
  // Lone surrogates in distinct JS keys normalize to identical U+FFFD UTF-8 bytes.
  for (let i = 1; i < len; i++) {
    const prev = /** @type {Uint8Array} */ (encoded.get(keys[i - 1]))
    const cur = /** @type {Uint8Array} */ (encoded.get(keys[i]))
    if (prev.length === cur.length) {
      let same = true
      for (let j = 0; j < prev.length; j++) {
        if (prev[j] !== cur[j]) {
          same = false
          break
        }
      }
      if (same) {
        throw new CborError(
          'ERR_CBOR_DUPLICATE_KEY',
          'Object contains keys with identical UTF-8 encodings'
        )
      }
    }
  }
  return false
}
