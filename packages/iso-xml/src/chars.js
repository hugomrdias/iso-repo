/**
 * XML 1.0 (Fifth Edition) character classification tables and helpers.
 *
 * Uses a 128-byte ASCII bitmask table for O(1) hot-path checks and exact
 * Unicode range checks for non-ASCII code points. Zero regular expressions.
 *
 * @module
 */

/** Valid XML 1.0 §2.2 `Char` (ASCII). */
export const FLAG_XML_CHAR = 1
/** XML 1.0 §2.3 `S` whitespace (`#x20 | #x9 | #xD | #xA`). */
export const FLAG_WS = 2
/** XML 1.0 §2.3 `NameStartChar` (ASCII). */
export const FLAG_NAME_START = 4
/** XML 1.0 §2.3 `NameChar` (ASCII). */
export const FLAG_NAME_CHAR = 8
/** XML 1.0 §4.3.3 `EncName` start char (`[A-Za-z]`). */
export const FLAG_ENC_START = 16
/** XML 1.0 §4.3.3 `EncName` continuation char (`[A-Za-z0-9._-]`). */
export const FLAG_ENC_CHAR = 32
/**
 * Safe plain-text ASCII XML char: valid XML Char and NOT `<`, `&`, `]`, `\r`.
 * Enables single-lookup hot-path validation of element text runs.
 */
export const FLAG_PLAIN_TEXT = 64

/** @type {Uint8Array} */
export const ASCII_FLAGS = new Uint8Array(128)

// Populate ASCII_FLAGS once at module load.
for (let c = 0; c < 128; c++) {
  let f = 0
  if (c === 0x09 || c === 0x0a || c === 0x0d || c >= 0x20) {
    f |= FLAG_XML_CHAR
  }
  if (c === 0x09 || c === 0x0a || c === 0x0d || c === 0x20) {
    f |= FLAG_WS
  }
  // NameStartChar: ":" | [A-Z] | "_" | [a-z]
  if (c === 58 || c === 95 || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
    f |= FLAG_NAME_START | FLAG_NAME_CHAR
  }
  // NameChar additions: "-" | "." | [0-9]
  if (c === 45 || c === 46 || (c >= 48 && c <= 57)) {
    f |= FLAG_NAME_CHAR
  }
  // EncName: [A-Za-z] start, [A-Za-z0-9._-] continuation
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
    f |= FLAG_ENC_START | FLAG_ENC_CHAR
  } else if (c === 45 || c === 46 || c === 95 || (c >= 48 && c <= 57)) {
    f |= FLAG_ENC_CHAR
  }
  // Plain text: valid XML char except '<' (60), '&' (38), ']' (93), '\r' (13)
  if (
    (f & FLAG_XML_CHAR) !== 0 &&
    c !== 60 &&
    c !== 38 &&
    c !== 93 &&
    c !== 13
  ) {
    f |= FLAG_PLAIN_TEXT
  }
  ASCII_FLAGS[c] = f
}

/**
 * Test whether a Unicode code point is a valid XML 1.0 §2.2 `Char`.
 *
 * `Char ::= #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF]`
 *
 * @param {number} cp
 * @returns {boolean}
 */
export function isXmlChar(cp) {
  if (cp < 0x80) return (ASCII_FLAGS[cp] & FLAG_XML_CHAR) !== 0
  return (
    cp <= 0xd7ff ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  )
}

/**
 * Test whether a UTF-16 code unit is XML 1.0 whitespace (`S`).
 *
 * @param {number} c
 * @returns {boolean}
 */
export function isXmlWhitespace(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d
}

/**
 * Test whether a Unicode code point is a valid XML 1.0 5th Ed `NameStartChar`.
 *
 * @param {number} cp
 * @returns {boolean}
 */
export function isNameStartChar(cp) {
  if (cp < 0x80) return (ASCII_FLAGS[cp] & FLAG_NAME_START) !== 0
  return (
    (cp >= 0xc0 && cp <= 0xd6) ||
    (cp >= 0xd8 && cp <= 0xf6) ||
    (cp >= 0xf8 && cp <= 0x2ff) ||
    (cp >= 0x370 && cp <= 0x37d) ||
    (cp >= 0x37f && cp <= 0x1fff) ||
    (cp >= 0x200c && cp <= 0x200d) ||
    (cp >= 0x2070 && cp <= 0x218f) ||
    (cp >= 0x2c00 && cp <= 0x2fef) ||
    (cp >= 0x3001 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfdcf) ||
    (cp >= 0xfdf0 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0xeffff)
  )
}

/**
 * Test whether a Unicode code point is a valid XML 1.0 5th Ed `NameChar`.
 *
 * @param {number} cp
 * @returns {boolean}
 */
export function isNameChar(cp) {
  if (cp < 0x80) return (ASCII_FLAGS[cp] & FLAG_NAME_CHAR) !== 0
  return (
    cp === 0xb7 ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x203f && cp <= 0x2040) ||
    isNameStartChar(cp)
  )
}

/**
 * Validate a complete XML 1.0 `Name` string.
 *
 * @param {string} name
 * @returns {boolean}
 */
export function isValidXmlName(name) {
  const len = name.length
  if (len === 0) return false
  let i = 0
  const first = name.charCodeAt(0)
  if (first < 0x80) {
    if ((ASCII_FLAGS[first] & FLAG_NAME_START) === 0) return false
    i = 1
  } else if (first >= 0xd800 && first <= 0xdbff) {
    if (len < 2) return false
    const lo = name.charCodeAt(1)
    if (lo < 0xdc00 || lo > 0xdfff) return false
    const cp = ((first - 0xd800) << 10) + (lo - 0xdc00) + 0x10000
    if (!isNameStartChar(cp)) return false
    i = 2
  } else {
    if (!isNameStartChar(first)) return false
    i = 1
  }
  while (i < len) {
    const c = name.charCodeAt(i)
    if (c < 0x80) {
      if ((ASCII_FLAGS[c] & FLAG_NAME_CHAR) === 0) return false
      i++
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= len) return false
      const lo = name.charCodeAt(i + 1)
      if (lo < 0xdc00 || lo > 0xdfff) return false
      const cp = ((c - 0xd800) << 10) + (lo - 0xdc00) + 0x10000
      if (!isNameChar(cp)) return false
      i += 2
    } else {
      if (!isNameChar(c)) return false
      i++
    }
  }
  return true
}

/**
 * Validate an XML 1.0 `EncName` (`[A-Za-z][A-Za-z0-9._-]*`).
 *
 * @param {string} enc
 * @returns {boolean}
 */
export function isValidEncodingName(enc) {
  const len = enc.length
  if (len === 0) return false
  const c0 = enc.charCodeAt(0)
  if (c0 >= 0x80 || (ASCII_FLAGS[c0] & FLAG_ENC_START) === 0) return false
  for (let i = 1; i < len; i++) {
    const c = enc.charCodeAt(i)
    if (c >= 0x80 || (ASCII_FLAGS[c] & FLAG_ENC_CHAR) === 0) return false
  }
  return true
}

/**
 * Validate that every code point in `str` is a valid XML 1.0 `Char`.
 * Returns the 0-based index of the first invalid code unit, or `-1` if valid.
 *
 * @param {string} str
 * @returns {number}
 */
export function findInvalidXmlChar(str) {
  const len = str.length
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x80) {
      if ((ASCII_FLAGS[c] & FLAG_XML_CHAR) === 0) return i
    } else if (c >= 0xd800 && c <= 0xdfff) {
      if (c <= 0xdbff && i + 1 < len) {
        const lo = str.charCodeAt(i + 1)
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          i++
          continue
        }
      }
      return i
    } else if (c === 0xfffe || c === 0xffff) {
      return i
    }
  }
  return -1
}

/**
 * Normalize XML 1.0 line endings (`\r\n` and standalone `\r` -> `\n`).
 * Fast-paths when no `\r` is present (returns `str` directly, zero allocation).
 *
 * @param {string} str
 * @returns {string}
 */
export function normalizeLineEndings(str) {
  const firstCr = str.indexOf('\r')
  if (firstCr === -1) return str
  let out = str.slice(0, firstCr)
  const len = str.length
  let start = firstCr
  for (let i = firstCr; i < len; i++) {
    if (str.charCodeAt(i) === 13) {
      if (i > start) out += str.slice(start, i)
      out += '\n'
      if (i + 1 < len && str.charCodeAt(i + 1) === 10) {
        i++
      }
      start = i + 1
    }
  }
  if (start < len) out += str.slice(start)
  return out
}

/**
 * Trim XML 1.0 whitespace (`S`: `#x20 | #x9 | #xD | #xA`) from both ends of `str`.
 * Unlike `String.prototype.trim()`, this does NOT trim Unicode spaces like U+00A0.
 *
 * @param {string} str
 * @returns {string}
 */
export function trimXmlWhitespace(str) {
  let start = 0
  let end = str.length
  while (start < end && isXmlWhitespace(str.charCodeAt(start))) start++
  while (end > start && isXmlWhitespace(str.charCodeAt(end - 1))) end--
  if (start === 0 && end === str.length) return str
  return str.slice(start, end)
}
