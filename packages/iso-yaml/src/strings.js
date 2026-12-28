/**
 * YAML 1.2 string escape decoding, quoting heuristics, and formatting helpers.
 *
 * @module
 */

import { yamlErrorAt } from './errors.js'
import { isAmbiguousPlainScalar } from './scalars.js'

/**
 * @import { YamlSchema } from './types.js'
 */

/**
 * Decode a single hex digit charCode (`0-9`, `a-f`, `A-F`), or `-1` if invalid.
 *
 * @param {number} c
 * @returns {number}
 */
export function hexDigit(c) {
  if (c >= 0x30 && c <= 0x39) return c - 0x30
  if (c >= 0x61 && c <= 0x66) return c - 0x57
  if (c >= 0x41 && c <= 0x46) return c - 0x37
  return -1
}

/**
 * Parse `count` hex digits starting at `src[pos]`.
 *
 * @param {string} src
 * @param {number} pos
 * @param {number} count
 * @param {number} errOffset
 * @returns {number}
 */
export function readHexCodePoint(src, pos, count, errOffset) {
  if (pos + count > src.length) {
    throw yamlErrorAt(
      'invalid-escape',
      'Truncated hex escape sequence',
      src,
      errOffset
    )
  }
  let val = 0
  for (let i = 0; i < count; i++) {
    const d = hexDigit(src.charCodeAt(pos + i))
    if (d < 0) {
      throw yamlErrorAt(
        'invalid-escape',
        'Invalid hex digit in escape sequence',
        src,
        errOffset
      )
    }
    val = (val << 4) | d
  }
  if (val > 0x10ffff || (val >= 0xd800 && val <= 0xdfff)) {
    throw yamlErrorAt(
      'invalid-escape',
      'Invalid Unicode code point in escape sequence',
      src,
      errOffset
    )
  }
  return val
}

/**
 * Decode a YAML 1.2.2 §5.7 double-quoted escape starting at the character
 * immediately after `\`. Returns `{ char, nextPos }`.
 *
 * @param {string} src
 * @param {number} pos - Index of the character after `\`
 * @returns {{ char: string, nextPos: number }}
 */
export function decodeDoubleEscape(src, pos) {
  const escOffset = pos - 1
  if (pos >= src.length) {
    throw yamlErrorAt(
      'invalid-escape',
      'Unterminated escape sequence',
      src,
      escOffset
    )
  }
  const c = src.charCodeAt(pos)
  switch (c) {
    case 0x30: // \0
      return { char: '\0', nextPos: pos + 1 }
    case 0x61: // \a
      return { char: '\x07', nextPos: pos + 1 }
    case 0x62: // \b
      return { char: '\b', nextPos: pos + 1 }
    case 0x74: // \t
    case 0x09: // \<TAB>
      return { char: '\t', nextPos: pos + 1 }
    case 0x6e: // \n
      return { char: '\n', nextPos: pos + 1 }
    case 0x76: // \v
      return { char: '\v', nextPos: pos + 1 }
    case 0x66: // \f
      return { char: '\f', nextPos: pos + 1 }
    case 0x72: // \r
      return { char: '\r', nextPos: pos + 1 }
    case 0x65: // \e
      return { char: '\x1b', nextPos: pos + 1 }
    case 0x20: // \<SPACE>
      return { char: ' ', nextPos: pos + 1 }
    case 0x22: // \"
      return { char: '"', nextPos: pos + 1 }
    case 0x2f: // \/
      return { char: '/', nextPos: pos + 1 }
    case 0x5c: // \\
      return { char: '\\', nextPos: pos + 1 }
    case 0x4e: // \N (NEL U+0085)
      return { char: '\x85', nextPos: pos + 1 }
    case 0x5f: // \_ (NBSP U+00A0)
      return { char: '\xa0', nextPos: pos + 1 }
    case 0x4c: // \L (LS U+2028)
      return { char: '\u2028', nextPos: pos + 1 }
    case 0x50: // \P (PS U+2029)
      return { char: '\u2029', nextPos: pos + 1 }
    case 0x78: {
      // \xXX
      const cp = readHexCodePoint(src, pos + 1, 2, escOffset)
      return { char: String.fromCharCode(cp), nextPos: pos + 3 }
    }
    case 0x75: {
      // \uXXXX
      const cp = readHexCodePoint(src, pos + 1, 4, escOffset)
      return { char: String.fromCharCode(cp), nextPos: pos + 5 }
    }
    case 0x55: {
      // \UXXXXXXXX
      const cp = readHexCodePoint(src, pos + 1, 8, escOffset)
      return { char: String.fromCodePoint(cp), nextPos: pos + 9 }
    }
    default:
      throw yamlErrorAt(
        'invalid-escape',
        'Invalid escape sequence in double-quoted string',
        src,
        escOffset
      )
  }
}

/**
 * Return `true` if `str` contains characters that require double-quoted
 * escaping (control chars, non-printable C1, lone surrogates, or NEL/LS/PS).
 *
 * @param {string} str
 * @returns {boolean}
 */
export function hasControlOrNonPrintable(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (
      (c < 0x20 && c !== 0x09 && c !== 0x0a) ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0xfeff
    ) {
      return true
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= str.length) return true
      const next = str.charCodeAt(i + 1)
      if (next < 0xdc00 || next > 0xdfff) return true
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true
    }
  }
  return false
}

/**
 * Check whether `str` can safely be emitted as an unquoted single-line YAML
 * 1.2 plain scalar.
 *
 * @param {string} str
 * @param {YamlSchema} schema
 * @param {boolean} inFlow
 * @returns {boolean}
 */
export function canEmitPlain(str, schema, inFlow) {
  const len = str.length
  if (len === 0) return false
  if (isAmbiguousPlainScalar(str, schema)) return false

  const c0 = str.charCodeAt(0)
  const cLast = str.charCodeAt(len - 1)

  // Leading or trailing whitespace
  if (c0 === 0x20 || c0 === 0x09 || cLast === 0x20 || cLast === 0x09) {
    return false
  }

  // Leading indicator characters forbidden at start of a plain scalar
  if (
    c0 === 0x2c || // ,
    c0 === 0x5b || // [
    c0 === 0x5d || // ]
    c0 === 0x7b || // {
    c0 === 0x7d || // }
    c0 === 0x23 || // #
    c0 === 0x26 || // &
    c0 === 0x2a || // *
    c0 === 0x21 || // !
    c0 === 0x7c || // |
    c0 === 0x3e || // >
    c0 === 0x27 || // '
    c0 === 0x22 || // "
    c0 === 0x25 || // %
    c0 === 0x40 || // @
    c0 === 0x60 // `
  ) {
    return false
  }

  // `-`, `?`, `:` at start followed by whitespace or end-of-scalar
  if (c0 === 0x2d || c0 === 0x3f || c0 === 0x3a) {
    if (len === 1) return false
    const c1 = str.charCodeAt(1)
    if (
      c1 === 0x20 ||
      c1 === 0x09 ||
      (inFlow &&
        (c1 === 0x2c ||
          c1 === 0x5b ||
          c1 === 0x5d ||
          c1 === 0x7b ||
          c1 === 0x7d))
    ) {
      return false
    }
  }

  // Document markers at start of line
  if (
    str === '---' ||
    str === '...' ||
    (len > 3 &&
      (str.startsWith('---') || str.startsWith('...')) &&
      (str.charCodeAt(3) === 0x20 || str.charCodeAt(3) === 0x09))
  ) {
    return false
  }

  // Trailing colon
  if (cLast === 0x3a) return false

  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    // Newlines or control chars
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) {
      return false
    }
    if (c === 0xfeff) return false
    // Surrogates
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= len) return false
      const next = str.charCodeAt(i + 1)
      if (next < 0xdc00 || next > 0xdfff) return false
      i++
      continue
    }
    if (c >= 0xdc00 && c <= 0xdfff) return false

    // Flow indicators forbidden in flow context
    if (
      inFlow &&
      (c === 0x2c || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d)
    ) {
      return false
    }

    // `: ` or `:\t` or `:` followed by flow indicator in flow context
    if (c === 0x3a && i + 1 < len) {
      const next = str.charCodeAt(i + 1)
      if (
        next === 0x20 ||
        next === 0x09 ||
        (inFlow &&
          (next === 0x2c ||
            next === 0x5b ||
            next === 0x5d ||
            next === 0x7b ||
            next === 0x7d))
      ) {
        return false
      }
    }

    // ` #` or `\t#` starts a comment
    if (c === 0x23 && i > 0) {
      const prev = str.charCodeAt(i - 1)
      if (prev === 0x20 || prev === 0x09) return false
    }
  }

  return true
}

/**
 * Emit a YAML 1.2 single-quoted string (for single-line printable strings).
 *
 * @param {string} str
 * @returns {string}
 */
export function quoteSingle(str) {
  if (!str.includes("'")) return `'${str}'`
  return `'${str.replace(/'/g, "''")}'`
}

/**
 * Emit a YAML 1.2 double-quoted string with minimal standard escapes.
 *
 * @param {string} str
 * @returns {string}
 */
export function quoteDouble(str) {
  let out = '"'
  let sliceStart = 0
  const len = str.length
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    let esc = ''
    if (c === 0x22) esc = '\\"'
    else if (c === 0x5c) esc = '\\\\'
    else if (c === 0x00) esc = '\\0'
    else if (c === 0x07) esc = '\\a'
    else if (c === 0x08) esc = '\\b'
    else if (c === 0x09) esc = '\\t'
    else if (c === 0x0a) esc = '\\n'
    else if (c === 0x0b) esc = '\\v'
    else if (c === 0x0c) esc = '\\f'
    else if (c === 0x0d) esc = '\\r'
    else if (c === 0x1b) esc = '\\e'
    else if (c === 0x85) esc = '\\N'
    else if (c === 0xa0) esc = '\\_'
    else if (c === 0x2028) esc = '\\L'
    else if (c === 0x2029) esc = '\\P'
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) {
      esc = `\\x${c.toString(16).padStart(2, '0')}`
    } else if (c === 0xfeff) {
      esc = '\\ufeff'
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < len) {
        const next = str.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++
          continue
        }
      }
      esc = `\\u${c.toString(16).padStart(4, '0')}`
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      esc = `\\u${c.toString(16).padStart(4, '0')}`
    } else {
      continue
    }
    if (i > sliceStart) out += str.slice(sliceStart, i)
    out += esc
    sliceStart = i + 1
  }
  if (sliceStart < len) out += str.slice(sliceStart)
  return `${out}"`
}

/**
 * Check whether a multiline string can be cleanly represented as a block
 * literal scalar (`|`, `|-`, `|+`).
 *
 * @param {string} str
 * @returns {boolean}
 */
export function canUseBlockLiteral(str) {
  if (!str.includes('\n')) return false
  if (hasControlOrNonPrintable(str)) return false
  if (str.includes('\r')) return false
  // Strings containing only newlines or trailing space-only lines are clearer
  // and safer as double-quoted strings (avoids ambiguous trailing whitespace).
  let hasNonWs = false
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c !== 0x0a && c !== 0x20 && c !== 0x09) {
      hasNonWs = true
      break
    }
  }
  if (!hasNonWs) return false
  // Check if any trailing empty/space-only line contains spaces
  const trimmed = str.replace(/\n+$/, '')
  const lastNl = trimmed.lastIndexOf('\n')
  if (lastNl >= 0) {
    const lastLine = trimmed.slice(lastNl + 1)
    if (lastLine.length > 0 && lastLine.trim().length === 0) return false
  }
  return true
}
