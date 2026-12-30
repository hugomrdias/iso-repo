/**
 * Excel 1900 and 1904 serial date conversions and date number-format detection.
 *
 * @module
 */

import { xlsxError } from './errors.js'

/**
 * @import {
 *   DateToExcelSerialOptions,
 *   ExcelSerialToDateOptions,
 * } from './types.js'
 */

const MS_PER_DAY = 86_400_000
/** Maximum valid ECMAScript Date timestamp magnitude (`±8.64e15` ms). */
const MAX_DATE_MS = 8_640_000_000_000_000

/**
 * Construct a `Date` from UTC milliseconds after validating ECMA-262 bounds.
 *
 * @param {number} ms
 * @returns {Date}
 */
function makeValidatedDate(ms) {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Excel date serial is outside valid Date range'
    )
  }
  return new Date(ms)
}
/** UTC timestamp of `1899-12-30T00:00:00.000Z` (base for 1900 serials >= 61). */
const EPOCH_1900_MS = Date.UTC(1899, 11, 30)
/** UTC timestamp of `1899-12-31T00:00:00.000Z` (base for 1900 serials < 60). */
const EPOCH_1900_PRE_BUG_MS = Date.UTC(1899, 11, 31)
/** UTC timestamp of `1900-03-01T00:00:00.000Z` (serial 61 in 1900 system). */
const MAR_1_1900_MS = Date.UTC(1900, 2, 1)
/** UTC timestamp of `1900-02-28T00:00:00.000Z` (serial 59 in 1900 system). */
const FEB_28_1900_MS = Date.UTC(1900, 1, 28)
/** UTC timestamp of `1900-01-01T00:00:00.000Z` (minimum valid 1900 date). */
const JAN_1_1900_MS = Date.UTC(1900, 0, 1)
/** UTC timestamp of `1904-01-01T00:00:00.000Z` (base for 1904 serials). */
const EPOCH_1904_MS = Date.UTC(1904, 0, 1)

/**
 * Convert a JS `Date` to an Excel serial day number.
 *
 * - In the 1900 date system (default):
 *   - Dates on or after `1900-03-01T00:00:00Z` use the standard `1899-12-30`
 *     epoch (`1900-03-01` -> `61`, `1970-01-01` -> `25569`).
 *   - Dates in `[1900-01-01, 1900-03-01)` account for Excel's Lotus 1-2-3 leap
 *     year bug (`1900-01-01` -> `1`, `1900-02-28` -> `59`), never emitting the
 *     fictitious serial `60`.
 *   - Dates before `1900-01-01T00:00:00Z` throw `ERR_XLSX_INVALID_VALUE`
 *     (Excel's 1900 date system cannot represent negative serials).
 * - In the 1904 date system (`date1904: true`):
 *   - `1904-01-01T00:00:00Z` -> `0`; earlier dates throw `ERR_XLSX_INVALID_VALUE`.
 *
 * @param {Date} date
 * @param {DateToExcelSerialOptions} [options]
 * @returns {number}
 */
export function dateToExcelSerial(date, options) {
  if (!(date instanceof Date)) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Expected a valid Date instance'
    )
  }
  const ms = date.getTime()
  if (!Number.isFinite(ms)) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Date value is invalid (NaN)'
    )
  }
  if (options?.date1904) {
    if (ms < EPOCH_1904_MS) {
      throw xlsxError(
        'ERR_XLSX_INVALID_VALUE',
        undefined,
        'Date precedes Excel 1904 epoch (1904-01-01)'
      )
    }
    return (ms - EPOCH_1904_MS) / MS_PER_DAY
  }
  if (ms < JAN_1_1900_MS) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Date precedes Excel 1900 epoch (1900-01-01)'
    )
  }
  if (ms >= MAR_1_1900_MS) {
    return (ms - EPOCH_1900_MS) / MS_PER_DAY
  }
  return (ms - EPOCH_1900_PRE_BUG_MS) / MS_PER_DAY
}

/**
 * Convert an Excel serial day number to a UTC JS `Date`.
 *
 * Preserves fractional day precision rounded to the nearest millisecond to
 * avoid IEEE-754 1 ms drift.
 *
 * **Excel 1900 serial `60` (`1900-02-29`):** Excel inherited Lotus 1-2-3's
 * fictitious leap day `1900-02-29` as serial `60` (`60 <= serial < 61`). By
 * default (`serial60: 'error'`), `excelSerialToDate` throws an `XlsxError`
 * rather than silently shifting the date. Pass `serial60: 'null'`, `'feb28'`,
 * or `'mar1'` for explicit alternative handling.
 *
 * @overload
 * @param {number} serial
 * @param {ExcelSerialToDateOptions & { serial60: 'null' }} options
 * @returns {Date | null}
 */
/**
 * @overload
 * @param {number} serial
 * @param {ExcelSerialToDateOptions & { serial60?: 'error' | 'feb28' | 'mar1' }} [options]
 * @returns {Date}
 */
/**
 * @overload
 * @param {number} serial
 * @param {ExcelSerialToDateOptions} [options]
 * @returns {Date | null}
 */
/**
 * @param {number} serial
 * @param {ExcelSerialToDateOptions} [options]
 * @returns {Date | null}
 */
export function excelSerialToDate(serial, options) {
  if (typeof serial !== 'number' || !Number.isFinite(serial)) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Excel date serial must be a finite number'
    )
  }

  if (options?.date1904) {
    const ms = EPOCH_1904_MS + Math.round(serial * MS_PER_DAY)
    return makeValidatedDate(ms)
  }

  // Handle Lotus 1-2-3 fictitious 1900-02-29 (serial in [60, 61))
  if (serial >= 60 && serial < 61) {
    const policy = options?.serial60 ?? 'error'
    if (policy === 'error') {
      throw xlsxError(
        'ERR_XLSX_INVALID_VALUE',
        undefined,
        'Excel 1900 date serial 60 represents non-existent date 1900-02-29'
      )
    }
    if (policy === 'null') return null
    const fracMs = Math.round((serial - 60) * MS_PER_DAY)
    if (policy === 'feb28') return new Date(FEB_28_1900_MS + fracMs)
    if (policy === 'mar1') return new Date(MAR_1_1900_MS + fracMs)
    throw xlsxError(
      'ERR_XLSX_INVALID_OPTIONS',
      undefined,
      'Invalid serial60 option'
    )
  }

  if (serial >= 61) {
    const ms = EPOCH_1900_MS + Math.round(serial * MS_PER_DAY)
    return makeValidatedDate(ms)
  }

  // serial < 60 (1900-01-01 = 1 .. 1900-02-28 = 59, or time-only 0.x)
  const ms = EPOCH_1900_PRE_BUG_MS + Math.round(serial * MS_PER_DAY)
  return makeValidatedDate(ms)
}

/**
 * Built-in ECMA-376 / Excel date and time `numFmtId` values:
 * - `14..22`: standard date / time / datetime formats
 * - `27..36`: East Asian locale date formats
 * - `45..47`: `mm:ss`, `[h]:mm:ss`, `mmss.0`
 * - `50..58`: East Asian locale date formats
 *
 * @param {number} numFmtId
 * @returns {boolean}
 */
export function isDateNumFmtId(numFmtId) {
  return (
    (numFmtId >= 14 && numFmtId <= 22) ||
    (numFmtId >= 45 && numFmtId <= 47) ||
    (numFmtId >= 27 && numFmtId <= 36) ||
    (numFmtId >= 50 && numFmtId <= 58)
  )
}

/**
 * Detect whether a custom Excel number format string represents a date or time.
 *
 * Strips quoted string literals (`"..."`), backslash escapes (`\x`), spacing/fill
 * directives (`_x`, `*x`), and non-elapsed-time bracket tokens (`[Red]`,
 * `[$-409]`, `[$USD]`), while preserving elapsed-time brackets (`[h]`, `[m]`,
 * `[s]`). Evaluates only the positive/first format section before `;`.
 *
 * @param {string} formatCode
 * @returns {boolean}
 */
export function isDateFormatCode(formatCode) {
  if (typeof formatCode !== 'string' || formatCode.length === 0) return false
  const len = formatCode.length
  let hasDateToken = false
  let hasNumericPlaceholder = false
  let inFrac = false

  for (let i = 0; i < len; i++) {
    const c = formatCode.charCodeAt(i)
    // Only inspect the first section of multi-section formats
    if (c === 59) break // ';'

    // Fractional decimal point '.' enables fractional-second zeros (.0, .00, .000)
    if (c === 46) {
      inFrac = true
      continue
    }

    // '0' is numeric unless inside fractional zeros immediately after '.'
    if (c === 48) {
      if (!inFrac) hasNumericPlaceholder = true
      continue
    }

    inFrac = false

    // Skip quoted literal "..."
    if (c === 34) {
      i++
      while (i < len && formatCode.charCodeAt(i) !== 34) i++
      continue
    }

    // Skip escaped single char \x, spacing _x, fill *x
    if (c === 92 || c === 95 || c === 42) {
      i++
      continue
    }

    // Bracketed token [...]
    if (c === 91) {
      const close = formatCode.indexOf(']', i + 1)
      if (close === -1) break
      const inner = formatCode.slice(i + 1, close)
      // Elapsed time tokens: [h], [hh], [m], [mm], [s], [ss]
      if (inner.length === 1 || inner.length === 2) {
        const lower = inner.toLowerCase()
        if (
          lower === 'h' ||
          lower === 'hh' ||
          lower === 'm' ||
          lower === 'mm' ||
          lower === 's' ||
          lower === 'ss'
        ) {
          hasDateToken = true
        }
      }
      i = close
      continue
    }

    // Numeric placeholder '#' or '?'
    if (c === 35 || c === 63) {
      hasNumericPlaceholder = true
      continue
    }

    // Lowercase ASCII letter
    const lc = c >= 65 && c <= 90 ? c + 32 : c
    // y=121, m=109, d=100, h=104, s=115
    if (lc === 121 || lc === 109 || lc === 100 || lc === 104 || lc === 115) {
      hasDateToken = true
    }
  }

  return hasDateToken && !hasNumericPlaceholder
}

/**
 * Parse `len` ASCII digits starting at `str[pos]`, returning `-1` if invalid.
 *
 * @param {string} str
 * @param {number} pos
 * @param {number} len
 * @returns {number}
 */
function parseAsciiDigits(str, pos, len) {
  if (pos + len > str.length) return -1
  let n = 0
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(pos + i)
    if (c < 48 || c > 57) return -1
    n = n * 10 + (c - 48)
  }
  return n
}

/**
 * Parse an OOXML ISO 8601 `t="d"` cell date string into a UTC `Date`.
 *
 * Validates calendar dates strictly (rejecting rollover dates like
 * `2025-02-29`) and treats timezone-less timestamps consistently as UTC.
 *
 * @param {string} str
 * @returns {Date}
 */
export function parseIsoDateCell(str) {
  const s = str.trim()
  const len = s.length
  if (len < 10) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Invalid ISO date cell value'
    )
  }

  if (s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Invalid ISO date cell value'
    )
  }
  const year = parseAsciiDigits(s, 0, 4)
  const month = parseAsciiDigits(s, 5, 2)
  const day = parseAsciiDigits(s, 8, 2)
  if (year < 0 || month < 1 || month > 12 || day < 1 || day > 31) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Invalid ISO date cell value'
    )
  }

  // Validate exact calendar date (prevents Feb 29 non-leap rollover to Mar 1)
  const baseDate = new Date(Date.UTC(year, month - 1, day))
  if (
    baseDate.getUTCFullYear() !== year ||
    baseDate.getUTCMonth() !== month - 1 ||
    baseDate.getUTCDate() !== day
  ) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Invalid ISO calendar date'
    )
  }

  if (len === 10) return baseDate

  let pos = 10
  const sep = s.charCodeAt(pos)
  if (sep !== 84 && sep !== 116 && sep !== 32) {
    // 'T', 't', or ' '
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Invalid ISO date cell value'
    )
  }
  pos++

  const hour = parseAsciiDigits(s, pos, 2)
  pos += 2
  if (pos >= len || s.charCodeAt(pos) !== 58) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Invalid ISO date cell value'
    )
  }
  pos++
  const minute = parseAsciiDigits(s, pos, 2)
  pos += 2
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Invalid ISO time value'
    )
  }

  let second = 0
  let ms = 0
  if (pos < len && s.charCodeAt(pos) === 58) {
    pos++
    second = parseAsciiDigits(s, pos, 2)
    pos += 2
    if (second < 0 || second > 59) {
      throw xlsxError(
        'ERR_XLSX_INVALID_VALUE',
        undefined,
        'Invalid ISO time value'
      )
    }
    if (pos < len && s.charCodeAt(pos) === 46) {
      pos++
      const fracStart = pos
      while (pos < len) {
        const c = s.charCodeAt(pos)
        if (c < 48 || c > 57) break
        pos++
      }
      const fracLen = pos - fracStart
      if (fracLen === 0) {
        throw xlsxError(
          'ERR_XLSX_INVALID_VALUE',
          undefined,
          'Invalid ISO fractional seconds'
        )
      }
      const fracStr = s.slice(fracStart, fracStart + Math.min(fracLen, 3))
      ms = Number.parseInt(fracStr.padEnd(3, '0'), 10)
    }
  }

  let tzOffsetMs = 0
  if (pos < len) {
    const tzChar = s.charCodeAt(pos)
    if (tzChar === 90 || tzChar === 122) {
      // 'Z' or 'z'
      pos++
    } else if (tzChar === 43 || tzChar === 45) {
      // '+' or '-'
      const sign = tzChar === 43 ? 1 : -1
      pos++
      const tzH = parseAsciiDigits(s, pos, 2)
      pos += 2
      if (pos < len && s.charCodeAt(pos) === 58) pos++
      const tzM = parseAsciiDigits(s, pos, 2)
      pos += 2
      if (tzH < 0 || tzH > 23 || tzM < 0 || tzM > 59) {
        throw xlsxError(
          'ERR_XLSX_INVALID_VALUE',
          undefined,
          'Invalid ISO timezone offset'
        )
      }
      tzOffsetMs = sign * (tzH * 60 + tzM) * 60_000
    }
  }

  if (pos !== len) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Invalid ISO date cell value'
    )
  }

  return new Date(
    Date.UTC(year, month - 1, day, hour, minute, second, ms) - tzOffsetMs
  )
}

/**
 * Format a JS `Date` as ISO 8601 for CSV export: `YYYY-MM-DD` when exact UTC
 * midnight, otherwise full `.toISOString()`.
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatDateIso(date) {
  const iso = date.toISOString()
  if (iso.endsWith('T00:00:00.000Z')) {
    return iso.slice(0, 10)
  }
  return iso
}
