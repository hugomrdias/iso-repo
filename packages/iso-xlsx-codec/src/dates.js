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
 *   XlsxFormatKind,
 * } from './types.js'
 */

/** Milliseconds per 24-hour day. */
export const MS_PER_DAY = 86_400_000
const MAX_DATE_MS = 8_640_000_000_000_000
const EPOCH_1900_MS = Date.UTC(1899, 11, 30)
const EPOCH_1900_PRE_BUG_MS = Date.UTC(1899, 11, 31)
const FEB_28_1900_MS = Date.UTC(1900, 1, 28)
const MAR_1_1900_MS = Date.UTC(1900, 2, 1)
const EPOCH_1904_MS = Date.UTC(1904, 0, 1)

/** Exclusive upper bound for valid Excel 1900 calendar serials (`< 10000-01-01`). */
export const EXCEL_MAX_DATE_SERIAL_1900 = 2_958_466
/** Exclusive upper bound for valid Excel 1904 calendar serials (`< 10000-01-01`). */
export const EXCEL_MAX_DATE_SERIAL_1904 = 2_957_004

/** Compact numeric format-kind codes for per-`xf` `Uint8Array` lookup tables. */
export const FMT_NONE = 0
export const FMT_DATE = 1
export const FMT_DATETIME = 2
export const FMT_TIME = 3
export const FMT_DURATION = 4
/** Sentinel code for heterogeneous multi-section / conditional number formats. */
export const FMT_MULTI = 5

/** @type {readonly XlsxFormatKind[]} */
export const FORMAT_KINDS = Object.freeze([
  'none',
  'date',
  'datetime',
  'time',
  'duration',
])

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
 * Classify a built-in ECMA-376 / Excel `numFmtId` into a compact `FMT_*` code.
 *
 * - `14–17`, `27–31`, `34–36`, `50–58`: `FMT_DATE` (East Asian 34–35 & 55–56
 *   vary by locale; explicit `<numFmt>` overrides in `styles.xml` take precedence)
 * - `22`: `FMT_DATETIME`
 * - `18–21`, `32–33`, `45`, `47`: `FMT_TIME`
 * - `46`: `FMT_DURATION` (`[h]:mm:ss`)
 *
 * @internal
 * @param {number} id
 * @returns {number}
 */
export function classifyNumFmtIdCode(id) {
  if (!Number.isInteger(id)) return FMT_NONE
  if (id === 22) return FMT_DATETIME
  if (id === 46) return FMT_DURATION
  if (
    (id >= 18 && id <= 21) ||
    id === 32 ||
    id === 33 ||
    id === 45 ||
    id === 47
  ) {
    return FMT_TIME
  }
  if (
    (id >= 14 && id <= 17) ||
    (id >= 27 && id <= 31) ||
    (id >= 34 && id <= 36) ||
    (id >= 50 && id <= 58)
  ) {
    return FMT_DATE
  }
  return FMT_NONE
}

/**
 * Classify a built-in ECMA-376 / Excel `numFmtId` into `'none' | 'date' |
 * 'datetime' | 'time' | 'duration'`.
 *
 * @param {number} id
 * @returns {XlsxFormatKind}
 */
export function classifyNumFmtId(id) {
  return FORMAT_KINDS[classifyNumFmtIdCode(id)]
}

/**
 * Returns `true` when a built-in Excel `numFmtId` represents a calendar date
 * or datetime (`'date'` or `'datetime'`), excluding time-only and
 * elapsed-duration formats.
 *
 * @param {number} id
 * @returns {boolean}
 */
export function isDateNumFmtId(id) {
  const code = classifyNumFmtIdCode(id)
  return code === FMT_DATE || code === FMT_DATETIME
}

/**
 * Check whether `formatCode[start..end)` is an elapsed time bracket token
 * (`[h]`, `[hh]`, `[m]`, `[mm]`, `[s]`, `[ss]`, case-insensitive).
 * Returns the lowercased char code (`104` / `109` / `115`) or `0`.
 *
 * @param {string} formatCode
 * @param {number} start
 * @param {number} end
 * @returns {number}
 */
function elapsedBracketChar(formatCode, start, end) {
  if (end <= start) return 0
  const first = formatCode.charCodeAt(start) | 32
  if (first !== 104 && first !== 109 && first !== 115) return 0
  for (let k = start + 1; k < end; k++) {
    if ((formatCode.charCodeAt(k) | 32) !== first) return 0
  }
  return first
}

/**
 * @typedef {{ op: 1 | 2 | 3 | 4 | 5 | 6, threshold: number }} FormatCondition
 * @typedef {{ kind: number, cond: FormatCondition | null }} ParsedFormatSection
 * @typedef {{ hasCond: boolean, sections: readonly ParsedFormatSection[] }} MultiSectionFormatRule
 */

/**
 * Parse a conditional bracket expression (`[<1]`, `[>=100]`, `[<>0]`, etc.)
 * inside `formatCode[start..end)`. Returns `null` if not a numeric condition.
 *
 * @param {string} formatCode
 * @param {number} start
 * @param {number} end
 * @returns {FormatCondition | null}
 */
function parseConditionBracket(formatCode, start, end) {
  let pos = start
  while (pos < end && formatCode.charCodeAt(pos) === 32) pos++
  if (pos >= end) return null
  const c0 = formatCode.charCodeAt(pos)
  /** @type {1 | 2 | 3 | 4 | 5 | 6} */
  let op
  if (c0 === 60) {
    // '<', '<=', '<>'
    const c1 = pos + 1 < end ? formatCode.charCodeAt(pos + 1) : 0
    if (c1 === 61) {
      op = 2
      pos += 2
    } else if (c1 === 62) {
      op = 6
      pos += 2
    } else {
      op = 1
      pos += 1
    }
  } else if (c0 === 62) {
    // '>', '>='
    const c1 = pos + 1 < end ? formatCode.charCodeAt(pos + 1) : 0
    if (c1 === 61) {
      op = 4
      pos += 2
    } else {
      op = 3
      pos += 1
    }
  } else if (c0 === 61) {
    // '='
    op = 5
    pos += 1
  } else {
    return null
  }
  const raw = formatCode.slice(pos, end).trim()
  if (raw.length === 0) return null
  const threshold = Number(raw)
  if (!Number.isFinite(threshold)) return null
  return { op, threshold }
}

/**
 * Scan a single `;`-delimited section starting at `start` in linear O(section)
 * time, classifying its `FMT_*` kind and extracting any conditional bracket.
 *
 * @param {string} formatCode
 * @param {number} start
 * @returns {{ kind: number, cond: FormatCondition | null, hasAt: boolean, hadSemi: boolean, nextPos: number }}
 */
function scanFormatSection(formatCode, start) {
  const len = formatCode.length
  let hasDate = false
  let hasTime = false
  let hasElapsed = false
  let hasNum = false
  let hasAt = false
  let inFrac = false
  let lastWasS = false
  /** 0 = none, 1 = h/[h], 2 = other date/time token */
  let lastToken = 0
  let pendingM = false
  /** @type {FormatCondition | null} */
  let cond = null
  let hadSemi = false
  let i = start

  for (; i < len; i++) {
    const c = formatCode.charCodeAt(i)
    if (c === 59) {
      hadSemi = true
      i++
      break
    }
    if (c === 46) {
      inFrac = lastWasS
      lastWasS = false
      continue
    }
    if (c === 48) {
      if (!inFrac) hasNum = true
      lastWasS = false
      continue
    }
    inFrac = false
    lastWasS = false
    if (c === 34) {
      i++
      while (i < len && formatCode.charCodeAt(i) !== 34) i++
      continue
    }
    if (c === 92 || c === 95 || c === 42) {
      i++
      continue
    }
    if (c === 91) {
      const close = formatCode.indexOf(']', i + 1)
      if (close === -1) {
        i = len
        break
      }
      const elapsed = elapsedBracketChar(formatCode, i + 1, close)
      if (elapsed !== 0) {
        hasElapsed = true
        if (pendingM) {
          if (elapsed === 115) hasTime = true
          else hasDate = true
          pendingM = false
        }
        lastToken = elapsed === 104 ? 1 : 2
        if (elapsed === 115) lastWasS = true
      } else if (cond === null) {
        cond = parseConditionBracket(formatCode, i + 1, close)
      }
      i = close
      continue
    }
    if (c === 64) {
      hasAt = true
      continue
    }
    if (c === 35 || c === 63) {
      hasNum = true
      continue
    }
    const lc = c >= 65 && c <= 90 ? c + 32 : c
    if (lc === 97) {
      // Skip AM/PM and A/P as whole tokens so the 'M' is never read as month
      if (
        i + 4 < len &&
        (formatCode.charCodeAt(i + 1) | 32) === 109 &&
        formatCode.charCodeAt(i + 2) === 47 &&
        (formatCode.charCodeAt(i + 3) | 32) === 112 &&
        (formatCode.charCodeAt(i + 4) | 32) === 109
      ) {
        if (pendingM) {
          hasDate = true
          pendingM = false
        }
        hasTime = true
        lastToken = 2
        i += 4
        continue
      }
      if (
        i + 2 < len &&
        formatCode.charCodeAt(i + 1) === 47 &&
        (formatCode.charCodeAt(i + 2) | 32) === 112
      ) {
        if (pendingM) {
          hasDate = true
          pendingM = false
        }
        hasTime = true
        lastToken = 2
        i += 2
        continue
      }
      continue
    }
    if (lc === 121 || lc === 100 || lc === 104 || lc === 115 || lc === 109) {
      let runEnd = i + 1
      while (runEnd < len && (formatCode.charCodeAt(runEnd) | 32) === lc) {
        runEnd++
      }
      const runLen = runEnd - i
      i = runEnd - 1

      if (lc === 121 || lc === 100) {
        if (pendingM) {
          hasDate = true
          pendingM = false
        }
        hasDate = true
        lastToken = 2
      } else if (lc === 104) {
        if (pendingM) {
          hasDate = true
          pendingM = false
        }
        hasTime = true
        lastToken = 1
      } else if (lc === 115) {
        if (pendingM) {
          hasTime = true
          pendingM = false
        }
        hasTime = true
        lastToken = 2
        lastWasS = true
      } else {
        // lc === 109 ('m'): month unless 1-2 chars after h or before s
        if (pendingM) {
          hasDate = true
          pendingM = false
        }
        if (runLen >= 3) {
          hasDate = true
        } else if (lastToken === 1) {
          hasTime = true
        } else {
          pendingM = true
        }
        lastToken = 2
      }
    }
  }

  if (pendingM) hasDate = true
  let kind = FMT_NONE
  if (!hasNum) {
    if (hasElapsed) kind = FMT_DURATION
    else if (hasDate && hasTime) kind = FMT_DATETIME
    else if (hasDate) kind = FMT_DATE
    else if (hasTime) kind = FMT_TIME
  }
  return { kind, cond, hasAt, hadSemi, nextPos: i }
}

/**
 * Parse a custom Excel number format into either a static `FMT_*` kind (for
 * all single-section unconditional and homogeneous multi-section formats) or a
 * heterogeneous {@link MultiSectionFormatRule} for per-value dispatch.
 *
 * @internal
 * @param {string} formatCode
 * @returns {{ kind: number, rule: MultiSectionFormatRule | null }}
 */
export function parseFormatCodeRule(formatCode) {
  if (typeof formatCode !== 'string' || formatCode.length === 0) {
    return { kind: FMT_NONE, rule: null }
  }
  const s0 = scanFormatSection(formatCode, 0)
  if (!s0.hadSemi && s0.cond === null) {
    return { kind: s0.kind, rule: null }
  }

  /** @type {ParsedFormatSection[]} */
  const sections = [{ kind: s0.kind, cond: s0.cond }]
  let hadSemi = s0.hadSemi
  let pos = s0.nextPos
  let lastHasAt = s0.hasAt
  // Numeric values only ever match sections 0..2 (section 3 is text-only)
  while (hadSemi && sections.length < 3) {
    const next = scanFormatSection(formatCode, pos)
    sections.push({ kind: next.kind, cond: next.cond })
    lastHasAt = next.hasAt
    hadSemi = next.hadSemi
    pos = next.nextPos
  }

  // Drop a trailing unconditional `@` text section (e.g. `yyyy-mm-dd;@`,
  // `[h]:mm:ss;@`, `[h]:mm;-[h]:mm;@`) so numeric values never dispatch to text.
  if (
    !hadSemi &&
    sections.length > 1 &&
    lastHasAt &&
    sections[sections.length - 1].cond === null
  ) {
    sections.pop()
  }

  let hasCond = false
  for (let i = 0; i < sections.length; i++) {
    if (sections[i].cond !== null) {
      hasCond = true
      break
    }
  }

  if (hasCond) {
    // Check all sections: conditional sections are tested before any fallback
    let hasFallback = false
    let allSame = true
    for (let i = 0; i < sections.length; i++) {
      if (sections[i].kind !== s0.kind) allSame = false
      if (sections[i].cond === null) hasFallback = true
    }
    if (hasFallback && allSame) return { kind: s0.kind, rule: null }
    if (!hasFallback && allSame && s0.kind === FMT_NONE) {
      return { kind: FMT_NONE, rule: null }
    }
  } else {
    let homogeneous = true
    for (let i = 1; i < sections.length; i++) {
      if (sections[i].kind !== s0.kind) {
        homogeneous = false
        break
      }
    }
    if (homogeneous) return { kind: s0.kind, rule: null }
  }

  return { kind: s0.kind, rule: { hasCond, sections } }
}

/**
 * @param {FormatCondition} c
 * @param {number} v
 */
function matchesCondition(c, v) {
  switch (c.op) {
    case 1:
      return v < c.threshold
    case 2:
      return v <= c.threshold
    case 3:
      return v > c.threshold
    case 4:
      return v >= c.threshold
    case 5:
      return v === c.threshold
    case 6:
      return v !== c.threshold
  }
}

/**
 * Resolve the effective `FMT_*` kind for a numeric value against a
 * heterogeneous multi-section or conditional format rule.
 *
 * @internal
 * @param {MultiSectionFormatRule} rule
 * @param {number} value
 * @returns {number}
 */
export function resolveFormatRule(rule, value) {
  const { hasCond, sections } = rule
  if (hasCond) {
    /** @type {number} */
    let fallbackKind = FMT_NONE
    let hasFallback = false
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i]
      if (s.cond !== null) {
        if (matchesCondition(s.cond, value)) return s.kind
      } else if (!hasFallback) {
        fallbackKind = s.kind
        hasFallback = true
      }
    }
    return fallbackKind
  }
  if (sections.length === 2) {
    return value < 0 ? sections[1].kind : sections[0].kind
  }
  if (value > 0) return sections[0].kind
  if (value < 0) return sections[1].kind
  return sections[2].kind
}

/**
 * Linear-time O(n) classification of a custom Excel number format string into
 * compact numeric format-kind codes (`FMT_*`) using its primary section.
 *
 * @internal
 * @param {string} formatCode
 * @returns {number}
 */
export function classifyFormatCodeCode(formatCode) {
  if (typeof formatCode !== 'string' || formatCode.length === 0) return FMT_NONE
  return scanFormatSection(formatCode, 0).kind
}

/**
 * Linear-time O(n) classification of a custom Excel number format string into
 * `'none' | 'date' | 'datetime' | 'time' | 'duration'`.
 *
 * @param {string} formatCode
 * @returns {XlsxFormatKind}
 */
export function classifyFormatCode(formatCode) {
  return FORMAT_KINDS[classifyFormatCodeCode(formatCode)]
}

/**
 * Returns `true` when a custom Excel number format string represents a
 * calendar date or datetime (`'date'` or `'datetime'`), excluding time-only
 * and elapsed-duration formats.
 *
 * @param {string} formatCode
 * @returns {boolean}
 */
export function isDateFormatCode(formatCode) {
  const code = classifyFormatCodeCode(formatCode)
  return code === FMT_DATE || code === FMT_DATETIME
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
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, iso.indexOf('T')) : iso
}

/**
 * Format an Excel time-of-day serial (fraction of a day, modulo 24h) as
 * `HH:mm:ss` (or `HH:mm:ss.SSS` when sub-second milliseconds are non-zero).
 *
 * @param {number} serial
 * @returns {string}
 */
export function formatExcelTime(serial) {
  const totalMs = Math.round(serial * MS_PER_DAY)
  if (!Number.isSafeInteger(totalMs)) return String(serial)
  const dayMs = ((totalMs % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY
  const ms = dayMs % 1000
  const totalSec = (dayMs - ms) / 1000
  const sec = totalSec % 60
  const totalMin = (totalSec - sec) / 60
  const min = totalMin % 60
  const hour = (totalMin - min) / 60
  const base =
    `${String(hour).padStart(2, '0')}:` +
    `${String(min).padStart(2, '0')}:` +
    `${String(sec).padStart(2, '0')}`
  return ms === 0 ? base : `${base}.${String(ms).padStart(3, '0')}`
}

/**
 * Format an Excel elapsed-duration serial (days, signed) as `[-]HH:mm:ss`
 * (or `[-]HH:mm:ss.SSS` when sub-second milliseconds are non-zero).
 *
 * @param {number} serial
 * @returns {string}
 */
export function formatExcelDuration(serial) {
  const roundedMs = Math.round(serial * MS_PER_DAY)
  if (!Number.isSafeInteger(roundedMs)) return String(serial)
  const neg = roundedMs < 0
  const absMs = neg ? -roundedMs : roundedMs
  const ms = absMs % 1000
  const totalSec = (absMs - ms) / 1000
  const sec = totalSec % 60
  const totalMin = (totalSec - sec) / 60
  const min = totalMin % 60
  const hour = (totalMin - min) / 60
  const base =
    `${neg ? '-' : ''}${String(hour).padStart(2, '0')}:` +
    `${String(min).padStart(2, '0')}:` +
    `${String(sec).padStart(2, '0')}`
  return ms === 0 ? base : `${base}.${String(ms).padStart(3, '0')}`
}
