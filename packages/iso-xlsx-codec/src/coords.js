/**
 * Zero-regex A1 cell reference encoding/decoding, sheet name validation,
 * and OOXML ST_Xstring `_xHHHH_` + XML 1.0 escaping utilities.
 *
 * @module
 */

import {
  EXCEL_MAX_COLUMNS,
  EXCEL_MAX_ROWS,
  EXCEL_MAX_SHEET_NAME_CHARS,
} from './constants.js'
import { xlsxError } from './errors.js'

/**
 * @import { XlsxCellCoords, XlsxMergeRange } from './types.js'
 */

const COL_CACHE_SIZE = 1024
/** @type {string[]} */
const COL_CACHE = new Array(COL_CACHE_SIZE)

/**
 * Compute Excel column letters for a 0-based column index (`0 -> 'A'`, `26 -> 'AA'`).
 *
 * @param {number} col
 * @returns {string}
 */
function computeColLetters(col) {
  let n = col + 1
  let s = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    s = String.fromCharCode(65 + rem) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

for (let i = 0; i < COL_CACHE_SIZE; i++) {
  COL_CACHE[i] = computeColLetters(i)
}

/**
 * Encode a 0-based column index (`0..16_383`) into Excel A1 letters (`'A'..'XFD'`).
 *
 * @param {number} col
 * @returns {string}
 */
export function encodeCol(col) {
  if (!Number.isInteger(col) || col < 0 || col >= EXCEL_MAX_COLUMNS) {
    throw xlsxError(
      'ERR_XLSX_INVALID_CELL_REF',
      { column: typeof col === 'number' ? col : undefined },
      'Column index out of Excel bounds (0..16383)'
    )
  }
  return col < COL_CACHE_SIZE ? COL_CACHE[col] : computeColLetters(col)
}

/**
 * Decode Excel A1 column letters (`'A'..'XFD'`) into a 0-based column index.
 *
 * @param {string} letters
 * @returns {number}
 */
export function decodeCol(letters) {
  if (
    typeof letters !== 'string' ||
    letters.length === 0 ||
    letters.length > 3
  ) {
    throw xlsxError(
      'ERR_XLSX_INVALID_CELL_REF',
      undefined,
      'Invalid column reference'
    )
  }
  let col = 0
  for (let i = 0; i < letters.length; i++) {
    let c = letters.charCodeAt(i)
    if (c >= 97 && c <= 122) c -= 32
    if (c < 65 || c > 90) {
      throw xlsxError(
        'ERR_XLSX_INVALID_CELL_REF',
        undefined,
        'Invalid column reference'
      )
    }
    col = col * 26 + (c - 64)
  }
  const index = col - 1
  if (index < 0 || index >= EXCEL_MAX_COLUMNS) {
    throw xlsxError(
      'ERR_XLSX_INVALID_CELL_REF',
      { column: index },
      'Column reference out of Excel bounds'
    )
  }
  return index
}

/**
 * Encode 0-based `{ row, col }` coordinates into an Excel A1 reference (`'A1'`).
 *
 * @param {number} row - Zero-based row index (`0..1_048_575`).
 * @param {number} col - Zero-based column index (`0..16_383`).
 * @returns {string}
 */
export function encodeCellRef(row, col) {
  if (!Number.isInteger(row) || row < 0 || row >= EXCEL_MAX_ROWS) {
    throw xlsxError(
      'ERR_XLSX_INVALID_CELL_REF',
      { row: typeof row === 'number' ? row : undefined },
      'Row index out of Excel bounds (0..1048575)'
    )
  }
  return `${encodeCol(col)}${row + 1}`
}

/**
 * Decode an Excel A1 cell reference (e.g. `'AA10'`, `'$B$2'`) into 0-based
 * `{ row, col }` coordinates.
 *
 * @param {string} ref
 * @returns {XlsxCellCoords}
 */
export function decodeCellRef(ref) {
  if (typeof ref !== 'string' || ref.length < 2 || ref.length > 12) {
    throw xlsxError(
      'ERR_XLSX_INVALID_CELL_REF',
      undefined,
      'Invalid A1 cell reference'
    )
  }
  const len = ref.length
  let i = 0
  if (ref.charCodeAt(i) === 36) i++ // optional leading '$'

  let col = 0
  let colChars = 0
  while (i < len) {
    let c = ref.charCodeAt(i)
    if (c >= 97 && c <= 122) c -= 32
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64)
      colChars++
      if (colChars > 3) {
        throw xlsxError(
          'ERR_XLSX_INVALID_CELL_REF',
          undefined,
          'Invalid A1 cell reference'
        )
      }
      i++
    } else {
      break
    }
  }
  if (colChars === 0 || i >= len) {
    throw xlsxError(
      'ERR_XLSX_INVALID_CELL_REF',
      undefined,
      'Invalid A1 cell reference'
    )
  }

  if (ref.charCodeAt(i) === 36) i++ // optional row '$'
  if (i >= len) {
    throw xlsxError(
      'ERR_XLSX_INVALID_CELL_REF',
      undefined,
      'Invalid A1 cell reference'
    )
  }

  // Row number must start with 1..9 (reject '0' or leading zeros like 'A01')
  const firstDigit = ref.charCodeAt(i)
  if (firstDigit < 49 || firstDigit > 57) {
    throw xlsxError(
      'ERR_XLSX_INVALID_CELL_REF',
      undefined,
      'Invalid A1 cell reference'
    )
  }

  let rowNum = firstDigit - 48
  i++
  while (i < len) {
    const c = ref.charCodeAt(i)
    if (c < 48 || c > 57) {
      throw xlsxError(
        'ERR_XLSX_INVALID_CELL_REF',
        undefined,
        'Invalid A1 cell reference'
      )
    }
    rowNum = rowNum * 10 + (c - 48)
    if (rowNum > EXCEL_MAX_ROWS) {
      throw xlsxError(
        'ERR_XLSX_INVALID_CELL_REF',
        undefined,
        'Cell reference row exceeds Excel limit'
      )
    }
    i++
  }

  const colIndex = col - 1
  if (colIndex >= EXCEL_MAX_COLUMNS) {
    throw xlsxError(
      'ERR_XLSX_INVALID_CELL_REF',
      { column: colIndex },
      'Cell reference column exceeds Excel limit'
    )
  }
  return { row: rowNum - 1, col: colIndex }
}

/**
 * Validate and normalize an A1 range string or {@link XlsxMergeRange} object
 * into canonical `'A1:C3'` notation.
 *
 * @param {string | XlsxMergeRange} range
 * @returns {string}
 */
export function normalizeRangeRef(range) {
  if (typeof range === 'string') {
    const colon = range.indexOf(':')
    if (colon <= 0 || colon !== range.lastIndexOf(':')) {
      throw xlsxError(
        'ERR_XLSX_INVALID_CELL_REF',
        undefined,
        'Invalid A1 range reference'
      )
    }
    const start = decodeCellRef(range.slice(0, colon))
    const end = decodeCellRef(range.slice(colon + 1))
    if (start.row > end.row || start.col > end.col) {
      throw xlsxError(
        'ERR_XLSX_INVALID_CELL_REF',
        undefined,
        'Range start must not exceed range end'
      )
    }
    return `${encodeCellRef(start.row, start.col)}:${encodeCellRef(end.row, end.col)}`
  }
  if (typeof range === 'object' && range !== null) {
    const { startRow, startCol, endRow, endCol } = range
    if (startRow > endRow || startCol > endCol) {
      throw xlsxError(
        'ERR_XLSX_INVALID_CELL_REF',
        undefined,
        'Range start must not exceed range end'
      )
    }
    return `${encodeCellRef(startRow, startCol)}:${encodeCellRef(endRow, endCol)}`
  }
  throw xlsxError(
    'ERR_XLSX_INVALID_CELL_REF',
    undefined,
    'Invalid range reference'
  )
}

/**
 * Validate an Excel worksheet name per ECMA-376 / Excel rules:
 * - Non-empty string, 1..31 UTF-16 code units
 * - Must not contain `\`, `/`, `?`, `*`, `[`, `]`, `:`
 * - Must not begin or end with `'`
 * - Must not contain ASCII control characters or lone surrogates
 *
 * @param {string} name
 * @param {number} [sheetIndex]
 */
export function validateSheetName(name, sheetIndex) {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > EXCEL_MAX_SHEET_NAME_CHARS
  ) {
    throw xlsxError(
      'ERR_XLSX_INVALID_SHEET_NAME',
      { sheetIndex },
      'Worksheet name must be 1 to 31 characters'
    )
  }
  if (name.charCodeAt(0) === 39 || name.charCodeAt(name.length - 1) === 39) {
    throw xlsxError(
      'ERR_XLSX_INVALID_SHEET_NAME',
      { sheetIndex },
      'Worksheet name cannot start or end with an apostrophe'
    )
  }
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i)
    if (
      c < 0x20 ||
      c === 58 || // :
      c === 92 || // \
      c === 47 || // /
      c === 63 || // ?
      c === 42 || // *
      c === 91 || // [
      c === 93 // ]
    ) {
      throw xlsxError(
        'ERR_XLSX_INVALID_SHEET_NAME',
        { sheetIndex },
        'Worksheet name contains forbidden characters'
      )
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < name.length ? name.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) {
        throw xlsxError(
          'ERR_XLSX_INVALID_SHEET_NAME',
          { sheetIndex },
          'Worksheet name contains unpaired surrogate'
        )
      }
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      throw xlsxError(
        'ERR_XLSX_INVALID_SHEET_NAME',
        { sheetIndex },
        'Worksheet name contains unpaired surrogate'
      )
    }
  }
}

/**
 * Parse a 4-digit hex code starting at `str[pos]`, returning `-1` if invalid.
 *
 * @param {string} str
 * @param {number} pos
 * @returns {number}
 */
function parseHex4(str, pos) {
  let val = 0
  for (let k = 0; k < 4; k++) {
    const c = str.charCodeAt(pos + k)
    let digit = -1
    if (c >= 48 && c <= 57) digit = c - 48
    else if (c >= 65 && c <= 70) digit = c - 55
    else if (c >= 97 && c <= 102) digit = c - 87
    else return -1
    val = (val << 4) | digit
  }
  return val
}

/**
 * Decode OOXML ST_Xstring `_xHHHH_` escape sequences (ECMA-376 §22.9.2.19).
 *
 * Fast-paths strings without `_x` in O(1) allocation.
 *
 * @param {string} str
 * @returns {string}
 */
export function unescapeOoxmlString(str) {
  let idx = str.indexOf('_x')
  if (idx === -1) return str
  const len = str.length
  let out = ''
  let last = 0
  while (idx !== -1 && idx + 6 < len) {
    if (str.charCodeAt(idx + 6) === 95) {
      const code = parseHex4(str, idx + 2)
      if (code !== -1) {
        if (idx > last) out += str.slice(last, idx)
        out += String.fromCharCode(code)
        last = idx + 7
        idx = str.indexOf('_x', last)
        continue
      }
    }
    idx = str.indexOf('_x', idx + 2)
  }
  if (last === 0) return str
  if (last < len) out += str.slice(last)
  return out
}

const HEX = '0123456789ABCDEF'

/**
 * Format a 16-bit code unit as OOXML `_xHHHH_`.
 *
 * @param {number} code
 * @returns {string}
 */
function toOoxmlHex(code) {
  return (
    '_x' +
    HEX[(code >>> 12) & 0xf] +
    HEX[(code >>> 8) & 0xf] +
    HEX[(code >>> 4) & 0xf] +
    HEX[code & 0xf] +
    '_'
  )
}

/**
 * Check whether the character at `str[idx]` will itself be encoded as
 * `_xHHHH_` by {@link escapeOoxmlText} (introducing a leading `_`).
 *
 * @param {string} str
 * @param {number} idx
 * @returns {boolean}
 */
function isOoxmlHexEncodedAt(str, idx) {
  const c = str.charCodeAt(idx)
  if (
    (c < 0x20 && c !== 9 && c !== 10 && c !== 13) ||
    c === 0xfffe ||
    c === 0xffff
  ) {
    return true
  }
  if (c >= 0xd800 && c <= 0xdbff) {
    const next = idx + 1 < str.length ? str.charCodeAt(idx + 1) : 0
    return next < 0xdc00 || next > 0xdfff
  }
  return c >= 0xdc00 && c <= 0xdfff
}

/**
 * Single-pass XML 1.0 text + OOXML ST_Xstring escaper.
 *
 * - Escapes XML special chars (`&`, `<`, `>`, `\r`).
 * - Escapes XML 1.0 forbidden control chars (`0x00..0x08`, `0x0B`, `0x0C`,
 *   `0x0E..0x1F`, `0xFFFE`, `0xFFFF`, lone surrogates) as `_xHHHH_`.
 * - Escapes literal `_xHHHH_` sequences (and `_xHHHH` immediately followed by
 *   an `_xHHHH_`-encoded character) as `_x005F_xHHHH...` so round-trip
 *   decoding via {@link unescapeOoxmlString} is always lossless.
 *
 * Fast-paths clean strings without allocating a new string.
 *
 * @param {string} str
 * @returns {string}
 */
export function escapeOoxmlText(str) {
  const len = str.length
  let out = ''
  let last = 0
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    let rep = ''
    if (c === 38) {
      rep = '&amp;'
    } else if (c === 60) {
      rep = '&lt;'
    } else if (c === 62) {
      rep = '&gt;'
    } else if (c === 13) {
      rep = '&#xD;'
    } else if (c === 95) {
      // Literal `_xHHHH_` (or `_xHHHH` before an `_xHHHH_`-encoded char) -> `_x005F_`
      if (
        i + 6 < len &&
        str.charCodeAt(i + 1) === 120 &&
        parseHex4(str, i + 2) !== -1 &&
        (str.charCodeAt(i + 6) === 95 || isOoxmlHexEncodedAt(str, i + 6))
      ) {
        rep = '_x005F_'
      } else {
        continue
      }
    } else if (
      (c < 0x20 && c !== 9 && c !== 10) ||
      c === 0xfffe ||
      c === 0xffff
    ) {
      rep = toOoxmlHex(c)
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < len ? str.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++ // valid surrogate pair
        continue
      }
      rep = toOoxmlHex(c)
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      rep = toOoxmlHex(c)
    } else {
      continue
    }
    if (i > last) out += str.slice(last, i)
    out += rep
    last = i + 1
  }
  if (last === 0) return str
  if (last < len) out += str.slice(last)
  return out
}

/**
 * Escape an XML attribute value (double-quoted) while also encoding any
 * XML 1.0 illegal characters via `_xHHHH_`.
 *
 * @param {string} str
 * @returns {string}
 */
export function escapeOoxmlAttr(str) {
  const len = str.length
  let out = ''
  let last = 0
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    let rep = ''
    if (c === 38) rep = '&amp;'
    else if (c === 60) rep = '&lt;'
    else if (c === 62) rep = '&gt;'
    else if (c === 34) rep = '&quot;'
    else if (c === 9) rep = '&#x9;'
    else if (c === 10) rep = '&#xA;'
    else if (c === 13) rep = '&#xD;'
    else if (c < 0x20 || c === 0xfffe || c === 0xffff) rep = toOoxmlHex(c)
    else if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < len ? str.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++
        continue
      }
      rep = toOoxmlHex(c)
    } else if (c >= 0xdc00 && c <= 0xdfff) rep = toOoxmlHex(c)
    else continue

    if (i > last) out += str.slice(last, i)
    out += rep
    last = i + 1
  }
  if (last === 0) return str
  if (last < len) out += str.slice(last)
  return out
}

/**
 * Check whether an OOXML `<t>` element needs `xml:space="preserve"`.
 *
 * @param {string} str
 * @returns {boolean}
 */
export function needsXmlSpacePreserve(str) {
  const len = str.length
  if (len === 0) return false
  const first = str.charCodeAt(0)
  const last = str.charCodeAt(len - 1)
  return (
    first === 32 ||
    first === 9 ||
    first === 10 ||
    first === 13 ||
    last === 32 ||
    last === 9 ||
    last === 10 ||
    last === 13
  )
}
