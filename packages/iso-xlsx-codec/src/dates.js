/**
 * Excel 1900 and 1904 serial date conversions, ISO date parsing, and
 * linear-time date number-format detection.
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
const MAX_DATE_MS = 8_640_000_000_000_000
const EPOCH_1900_MS = Date.UTC(1899, 11, 30)
const EPOCH_1900_PRE_BUG_MS = Date.UTC(1899, 11, 31)
const FEB_28_1900_MS = Date.UTC(1900, 1, 28)
const MAR_1_1900_MS = Date.UTC(1900, 2, 1)
const EPOCH_1904_MS = Date.UTC(1904, 0, 1)

/** @param {number} ms */
function makeValidatedDate(ms) {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) {
    throw xlsxError('ERR_XLSX_INVALID_VALUE')
  }
  return new Date(ms)
}

/**
 * Convert a JS `Date` to an Excel serial day number (1900 or 1904 system).
 * Rejects dates producing negative serials (`< 1899-12-31` in 1900 mode,
 * `< 1904-01-01` in 1904 mode) while preserving time-only `[0, 1)` serials.
 *
 * @param {Date} date
 * @param {DateToExcelSerialOptions} [options]
 * @returns {number}
 */
export function dateToExcelSerial(date, options) {
  if (!(date instanceof Date)) throw xlsxError('ERR_XLSX_INVALID_VALUE')
  const ms = date.getTime()
  if (!Number.isFinite(ms)) throw xlsxError('ERR_XLSX_INVALID_VALUE')
  if (options?.date1904) {
    if (ms < EPOCH_1904_MS) throw xlsxError('ERR_XLSX_INVALID_VALUE')
    return (ms - EPOCH_1904_MS) / MS_PER_DAY
  }
  if (ms < EPOCH_1900_PRE_BUG_MS) throw xlsxError('ERR_XLSX_INVALID_VALUE')
  return (
    (ms - (ms >= MAR_1_1900_MS ? EPOCH_1900_MS : EPOCH_1900_PRE_BUG_MS)) /
    MS_PER_DAY
  )
}

/**
 * Convert an Excel serial day number to a UTC JS `Date`, with explicit
 * `serial60` handling for Excel's fictitious `1900-02-29` (`'error'` default).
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
    throw xlsxError('ERR_XLSX_INVALID_VALUE')
  }
  if (options?.date1904) {
    return makeValidatedDate(EPOCH_1904_MS + Math.round(serial * MS_PER_DAY))
  }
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
    throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
  }
  const base = serial >= 61 ? EPOCH_1900_MS : EPOCH_1900_PRE_BUG_MS
  return makeValidatedDate(base + Math.round(serial * MS_PER_DAY))
}

/**
 * Built-in ECMA-376 / Excel date and time `numFmtId` values.
 *
 * @param {number} id
 * @returns {boolean}
 */
export function isDateNumFmtId(id) {
  return (
    (id >= 14 && id <= 22) ||
    (id >= 45 && id <= 47) ||
    (id >= 27 && id <= 36) ||
    (id >= 50 && id <= 58)
  )
}

const ELAPSED_TIME = new Set(['h', 'hh', 'm', 'mm', 's', 'ss'])

/**
 * Linear-time O(n) detection of whether a custom Excel number format string
 * represents a date or time.
 *
 * @param {string} formatCode
 * @returns {boolean}
 */
export function isDateFormatCode(formatCode) {
  if (typeof formatCode !== 'string' || formatCode.length === 0) return false
  const len = formatCode.length
  let hasDate = false
  let hasNum = false
  let inFrac = false

  for (let i = 0; i < len; i++) {
    const c = formatCode.charCodeAt(i)
    if (c === 59) break // ';' first section only
    if (c === 46) {
      inFrac = true
      continue
    }
    if (c === 48) {
      if (!inFrac) hasNum = true
      continue
    }
    inFrac = false
    if (c === 34) {
      for (i++; i < len && formatCode.charCodeAt(i) !== 34; i++) {
        // skip quoted literal
      }
      continue
    }
    if (c === 92 || c === 95 || c === 42) {
      i++
      continue
    }
    if (c === 91) {
      const close = formatCode.indexOf(']', i + 1)
      if (close === -1) break
      if (close - i <= 3) {
        if (ELAPSED_TIME.has(formatCode.slice(i + 1, close).toLowerCase())) {
          hasDate = true
        }
      }
      i = close
      continue
    }
    if (c === 35 || c === 63) {
      hasNum = true
      continue
    }
    const lc = c >= 65 && c <= 90 ? c + 32 : c
    if (lc === 121 || lc === 109 || lc === 100 || lc === 104 || lc === 115) {
      hasDate = true
    }
  }
  return hasDate && !hasNum
}

/** @param {string} s @param {number} pos @param {number} len */
function parseDigits(s, pos, len) {
  if (pos + len > s.length) return -1
  let n = 0
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(pos + i)
    if (c < 48 || c > 57) return -1
    n = n * 10 + (c - 48)
  }
  return n
}

/**
 * Parse a validated `YYYY-MM-DD` prefix into `{ year, month, day, date }`,
 * or `null` when malformed or an invalid calendar date (e.g. `2025-02-29`).
 *
 * @param {string} s
 * @returns {{ year: number, month: number, day: number, date: Date } | null}
 */
function parseCalendarPrefix(s) {
  if (s.length < 10 || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45) {
    return null
  }
  const year = parseDigits(s, 0, 4)
  const month = parseDigits(s, 5, 2)
  const day = parseDigits(s, 8, 2)
  if (year < 0 || month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null
  }
  return { year, month, day, date }
}

/**
 * Parse an exact `YYYY-MM-DD` calendar date (`year >= 1900`) into a UTC `Date`,
 * or `null` if invalid.
 *
 * @param {string} s
 * @returns {Date | null}
 */
export function parseStrictIsoDate(s) {
  if (s.length !== 10) return null
  const p = parseCalendarPrefix(s)
  return p !== null && p.year >= 1900 ? p.date : null
}

/**
 * Parse an OOXML ISO 8601 `t="d"` cell date string into a UTC `Date`,
 * rejecting rollover dates and treating timezone-less values as UTC.
 *
 * @param {string} str
 * @returns {Date}
 */
export function parseIsoDateCell(str) {
  const s = str.trim()
  const len = s.length
  const cal = parseCalendarPrefix(s)
  if (cal === null) throw xlsxError('ERR_XLSX_INVALID_VALUE')
  if (len === 10) return cal.date

  let pos = 10
  const sep = s.charCodeAt(pos++)
  if (sep !== 84 && sep !== 116 && sep !== 32) {
    throw xlsxError('ERR_XLSX_INVALID_VALUE')
  }
  const hour = parseDigits(s, pos, 2)
  pos += 2
  if (pos >= len || s.charCodeAt(pos++) !== 58) {
    throw xlsxError('ERR_XLSX_INVALID_VALUE')
  }
  const minute = parseDigits(s, pos, 2)
  pos += 2
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw xlsxError('ERR_XLSX_INVALID_VALUE')
  }

  let second = 0
  let ms = 0
  if (pos < len && s.charCodeAt(pos) === 58) {
    pos++
    second = parseDigits(s, pos, 2)
    pos += 2
    if (second < 0 || second > 59) throw xlsxError('ERR_XLSX_INVALID_VALUE')
    if (pos < len && s.charCodeAt(pos) === 46) {
      const start = ++pos
      while (pos < len && s.charCodeAt(pos) >= 48 && s.charCodeAt(pos) <= 57) {
        pos++
      }
      if (pos === start) throw xlsxError('ERR_XLSX_INVALID_VALUE')
      ms = Number.parseInt(
        s.slice(start, start + Math.min(pos - start, 3)).padEnd(3, '0'),
        10
      )
    }
  }

  let tzOffsetMs = 0
  if (pos < len) {
    const tz = s.charCodeAt(pos++)
    if (tz === 43 || tz === 45) {
      const tzH = parseDigits(s, pos, 2)
      pos += 2
      if (pos < len && s.charCodeAt(pos) === 58) pos++
      const tzM = parseDigits(s, pos, 2)
      pos += 2
      if (tzH < 0 || tzH > 23 || tzM < 0 || tzM > 59) {
        throw xlsxError('ERR_XLSX_INVALID_VALUE')
      }
      tzOffsetMs = (tz === 43 ? 1 : -1) * (tzH * 60 + tzM) * 60_000
    } else if (tz !== 90 && tz !== 122) {
      throw xlsxError('ERR_XLSX_INVALID_VALUE')
    }
  }
  if (pos !== len) throw xlsxError('ERR_XLSX_INVALID_VALUE')
  return new Date(
    Date.UTC(cal.year, cal.month - 1, cal.day, hour, minute, second, ms) -
      tzOffsetMs
  )
}

/**
 * Format a JS `Date` as ISO 8601 (`YYYY-MM-DD` at UTC midnight, else full ISO).
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatDateIso(date) {
  const iso = date.toISOString()
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso
}
