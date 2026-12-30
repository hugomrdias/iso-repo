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
const HEX = '0123456789ABCDEF'

/** @param {number} col */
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

for (let i = 0; i < COL_CACHE_SIZE; i++) COL_CACHE[i] = computeColLetters(i)

/**
 * Encode a 0-based column index (`0..16_383`) into Excel A1 letters (`'A'..'XFD'`).
 *
 * @param {number} col
 * @returns {string}
 */
export function encodeCol(col) {
  if (!Number.isInteger(col) || col < 0 || col >= EXCEL_MAX_COLUMNS) {
    throw xlsxError('ERR_XLSX_INVALID_CELL_REF', {
      column: typeof col === 'number' ? col : undefined,
    })
  }
  return col < COL_CACHE_SIZE ? COL_CACHE[col] : computeColLetters(col)
}

/**
 * Encode 0-based `{ row, col }` coordinates into an Excel A1 reference (`'A1'`).
 *
 * @param {number} row
 * @param {number} col
 * @returns {string}
 */
export function encodeCellRef(row, col) {
  if (!Number.isInteger(row) || row < 0 || row >= EXCEL_MAX_ROWS) {
    throw xlsxError('ERR_XLSX_INVALID_CELL_REF', {
      row: typeof row === 'number' ? row : undefined,
    })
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
    throw xlsxError('ERR_XLSX_INVALID_CELL_REF')
  }
  const len = ref.length
  let i = ref.charCodeAt(0) === 36 ? 1 : 0
  let col = 0
  let colChars = 0

  while (i < len) {
    let c = ref.charCodeAt(i)
    if (c >= 97 && c <= 122) c -= 32
    if (c < 65 || c > 90) break
    col = col * 26 + (c - 64)
    if (++colChars > 3) throw xlsxError('ERR_XLSX_INVALID_CELL_REF')
    i++
  }
  if (colChars === 0 || i >= len) throw xlsxError('ERR_XLSX_INVALID_CELL_REF')
  if (ref.charCodeAt(i) === 36) i++
  if (i >= len) throw xlsxError('ERR_XLSX_INVALID_CELL_REF')

  const first = ref.charCodeAt(i)
  if (first < 49 || first > 57) throw xlsxError('ERR_XLSX_INVALID_CELL_REF')

  let rowNum = first - 48
  for (i++; i < len; i++) {
    const c = ref.charCodeAt(i)
    if (c < 48 || c > 57) throw xlsxError('ERR_XLSX_INVALID_CELL_REF')
    rowNum = rowNum * 10 + (c - 48)
    if (rowNum > EXCEL_MAX_ROWS) throw xlsxError('ERR_XLSX_INVALID_CELL_REF')
  }

  const colIndex = col - 1
  if (colIndex >= EXCEL_MAX_COLUMNS) {
    throw xlsxError('ERR_XLSX_INVALID_CELL_REF', { column: colIndex })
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
  let startRow
  let startCol
  let endRow
  let endCol
  if (typeof range === 'string') {
    const colon = range.indexOf(':')
    if (colon <= 0 || colon !== range.lastIndexOf(':')) {
      throw xlsxError('ERR_XLSX_INVALID_CELL_REF')
    }
    const start = decodeCellRef(range.slice(0, colon))
    const end = decodeCellRef(range.slice(colon + 1))
    startRow = start.row
    startCol = start.col
    endRow = end.row
    endCol = end.col
  } else if (typeof range === 'object' && range !== null) {
    ;({ startRow, startCol, endRow, endCol } = range)
  } else {
    throw xlsxError('ERR_XLSX_INVALID_CELL_REF')
  }
  if (startRow > endRow || startCol > endCol) {
    throw xlsxError('ERR_XLSX_INVALID_CELL_REF')
  }
  return `${encodeCellRef(startRow, startCol)}:${encodeCellRef(endRow, endCol)}`
}

/**
 * Return `true` if `str[idx]` is a lone UTF-16 surrogate.
 *
 * @param {string} str
 * @param {number} idx
 */
function isLoneSurrogate(str, idx) {
  const c = str.charCodeAt(idx)
  if (c >= 0xd800 && c <= 0xdbff) {
    const next = idx + 1 < str.length ? str.charCodeAt(idx + 1) : 0
    return next < 0xdc00 || next > 0xdfff
  }
  return c >= 0xdc00 && c <= 0xdfff
}

/**
 * Validate an Excel worksheet name per ECMA-376 / Excel rules.
 *
 * @param {string} name
 * @param {number} [sheetIndex]
 */
export function validateSheetName(name, sheetIndex) {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > EXCEL_MAX_SHEET_NAME_CHARS ||
    name.charCodeAt(0) === 39 ||
    name.charCodeAt(name.length - 1) === 39
  ) {
    throw xlsxError('ERR_XLSX_INVALID_SHEET_NAME', { sheetIndex })
  }
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i)
    if (
      c < 0x20 ||
      c === 42 ||
      c === 47 ||
      c === 58 ||
      c === 63 ||
      c === 91 ||
      c === 92 ||
      c === 93
    ) {
      throw xlsxError('ERR_XLSX_INVALID_SHEET_NAME', { sheetIndex })
    }
    if (c >= 0xd800 && c <= 0xdfff) {
      if (isLoneSurrogate(name, i)) {
        throw xlsxError('ERR_XLSX_INVALID_SHEET_NAME', { sheetIndex })
      }
      i++
    }
  }
}

/** @param {string} str @param {number} pos */
function parseHex4(str, pos) {
  let val = 0
  for (let k = 0; k < 4; k++) {
    const c = str.charCodeAt(pos + k)
    const d =
      c >= 48 && c <= 57
        ? c - 48
        : c >= 65 && c <= 70
          ? c - 55
          : c >= 97 && c <= 102
            ? c - 87
            : -1
    if (d === -1) return -1
    val = (val << 4) | d
  }
  return val
}

/** @param {number} code */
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
 * Decode OOXML ST_Xstring `_xHHHH_` escape sequences (ECMA-376 §22.9.2.19).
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
  return last === 0 ? str : last < len ? out + str.slice(last) : out
}

/**
 * Return `true` if `str[idx]` is encoded as `_xHHHH_` in OOXML text.
 *
 * @param {string} str
 * @param {number} idx
 */
function isOoxmlHexEncodedAt(str, idx) {
  const c = str.charCodeAt(idx)
  return (
    (c < 0x20 && c !== 9 && c !== 10 && c !== 13) ||
    c === 0xfffe ||
    c === 0xffff ||
    (c >= 0xd800 && c <= 0xdfff && isLoneSurrogate(str, idx))
  )
}

/**
 * Single-pass XML 1.0 + OOXML ST_Xstring escaper for text (`isAttr = false`)
 * or double-quoted attributes (`isAttr = true`).
 *
 * @param {string} str
 * @param {boolean} isAttr
 * @returns {string}
 */
function escapeOoxml(str, isAttr) {
  const len = str.length
  let out = ''
  let last = 0
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    let rep = ''
    if (c === 38) rep = '&amp;'
    else if (c === 60) rep = '&lt;'
    else if (c === 62) rep = '&gt;'
    else if (c === 13) rep = '&#xD;'
    else if (isAttr && c === 34) rep = '&quot;'
    else if (isAttr && c === 9) rep = '&#x9;'
    else if (isAttr && c === 10) rep = '&#xA;'
    else if (
      !isAttr &&
      c === 95 &&
      i + 6 < len &&
      str.charCodeAt(i + 1) === 120 &&
      parseHex4(str, i + 2) !== -1 &&
      (str.charCodeAt(i + 6) === 95 || isOoxmlHexEncodedAt(str, i + 6))
    ) {
      rep = '_x005F_'
    } else if (
      (c < 0x20 && c !== 9 && c !== 10) ||
      c === 0xfffe ||
      c === 0xffff
    ) {
      rep = toOoxmlHex(c)
    } else if (c >= 0xd800 && c <= 0xdfff) {
      if (!isLoneSurrogate(str, i)) {
        i++
        continue
      }
      rep = toOoxmlHex(c)
    } else {
      continue
    }
    if (i > last) out += str.slice(last, i)
    out += rep
    last = i + 1
  }
  return last === 0 ? str : last < len ? out + str.slice(last) : out
}

/**
 * Single-pass XML 1.0 text + OOXML ST_Xstring escaper.
 *
 * @param {string} str
 * @returns {string}
 */
export function escapeOoxmlText(str) {
  return escapeOoxml(str, false)
}

/**
 * Escape a double-quoted XML attribute value + OOXML illegal chars.
 *
 * @param {string} str
 * @returns {string}
 */
export function escapeOoxmlAttr(str) {
  return escapeOoxml(str, true)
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
  const a = str.charCodeAt(0)
  const b = str.charCodeAt(len - 1)
  return (
    a === 32 ||
    a === 9 ||
    a === 10 ||
    a === 13 ||
    b === 32 ||
    b === 9 ||
    b === 10 ||
    b === 13
  )
}
