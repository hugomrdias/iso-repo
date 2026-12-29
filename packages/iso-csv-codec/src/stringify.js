/**
 * Standalone RFC 4180 CSV/TSV serializer and streaming {@link CsvWriter}.
 *
 * Zero-regex hot path with optional CSV formula-injection neutralization
 * (`escapeFormulas` for `=`, `+`, `-`, `@`, `\t`, `\n`, `\r`; native JS
 * `number` and `bigint` values stay numeric unless transformed by `formatValue`).
 *
 * @module
 */

import { CsvError } from './errors.js'
import { assertStringArray, normalizeStringifyOptions } from './options.js'
import { encodeUtf8 } from './utf8.js'

/**
 * @import {
 *   CsvFormatValueFn,
 *   CsvStringifyObjectsOptions,
 *   CsvStringifyOptions,
 * } from './types.js'
 * @import { ResolvedStringifyConfig } from './options.js'
 */

/**
 * Convert an arbitrary JS cell value to a string.
 *
 * @param {unknown} value
 * @returns {string}
 */
function coerceCellString(value) {
  if (value === null || value === undefined) return ''
  const t = typeof value
  if (t === 'string') return /** @type {string} */ (value)
  if (t === 'number' || t === 'bigint' || t === 'boolean') return String(value)
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new CsvError(
        'ERR_CSV_SERIALIZATION_ERROR',
        'Cannot serialize invalid Date value'
      )
    }
    return value.toISOString()
  }
  if (t === 'symbol') {
    throw new CsvError(
      'ERR_CSV_SERIALIZATION_ERROR',
      'Cannot serialize symbol value'
    )
  }
  return String(value)
}

/**
 * Escape all occurrences of `quoteChar` inside `str` by doubling them (zero regex).
 *
 * @param {string} str
 * @param {string} quoteChar
 * @param {number} firstQuoteIdx
 * @returns {string}
 */
function doubleQuotes(str, quoteChar, firstQuoteIdx) {
  let out = str.slice(0, firstQuoteIdx)
  let pos = firstQuoteIdx
  while (true) {
    out += quoteChar + quoteChar
    const next = str.indexOf(quoteChar, pos + 1)
    if (next === -1) return out + str.slice(pos + 1)
    out += str.slice(pos + 1, next)
    pos = next
  }
}

/**
 * Format and RFC 4180 quote a single cell string with zero regexes.
 *
 * @param {string} raw
 * @param {ResolvedStringifyConfig} cfg
 * @param {boolean} [skipFormulaEscape]
 * @returns {string}
 */
export function formatCellString(raw, cfg, skipFormulaEscape = false) {
  let str = raw

  if (cfg.escapeFormulas && !skipFormulaEscape && str.length > 0) {
    let idx = 0
    while (idx < str.length && str.charCodeAt(idx) === 0xfeff) idx++
    if (idx < str.length) {
      const c0 = str.charCodeAt(idx)
      // '=', '+', '-', '@', '\t', '\n', '\r'
      if (
        c0 === 61 ||
        c0 === 43 ||
        c0 === 45 ||
        c0 === 64 ||
        c0 === 9 ||
        c0 === 10 ||
        c0 === 13
      ) {
        str = `'${str}`
      }
    }
  }

  const len = str.length
  const delimCode = cfg.delimCode
  const quoteCode = cfg.quoteCode

  if (!cfg.hasQuote) {
    for (let i = 0; i < len; i++) {
      const c = str.charCodeAt(i)
      if (c === delimCode || c === 10 || c === 13) {
        throw new CsvError(
          'ERR_CSV_SERIALIZATION_ERROR',
          'Field contains delimiter or newline while quoting is disabled'
        )
      }
    }
    return str
  }

  const quoteChar = cfg.quote
  if (cfg.quoteAll) {
    const q = str.indexOf(quoteChar)
    return q === -1
      ? quoteChar + str + quoteChar
      : quoteChar + doubleQuotes(str, quoteChar, q) + quoteChar
  }

  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c === quoteCode) {
      return quoteChar + doubleQuotes(str, quoteChar, i) + quoteChar
    }
    if (c === delimCode || c === 10 || c === 13) {
      const q = str.indexOf(quoteChar, i + 1)
      return q === -1
        ? quoteChar + str + quoteChar
        : quoteChar + doubleQuotes(str, quoteChar, q) + quoteChar
    }
  }
  return str
}

/**
 * Format a single arbitrary cell value using optional `formatValue` and RFC 4180 quoting.
 *
 * @param {unknown} val
 * @param {ResolvedStringifyConfig} cfg
 * @param {CsvFormatValueFn | undefined} fmt
 * @param {number} rowIndex
 * @param {number} colIndex
 * @param {string | undefined} header
 * @returns {string}
 */
function formatCell(val, cfg, fmt, rowIndex, colIndex, header) {
  if (fmt === undefined) {
    if (typeof val === 'string') return formatCellString(val, cfg, false)
    return formatCellString(
      coerceCellString(val),
      cfg,
      typeof val === 'number' || typeof val === 'bigint'
    )
  }
  return formatCellString(
    fmt(val, { row: rowIndex, column: colIndex, header }),
    cfg,
    false
  )
}

/**
 * Guard cell (0, 0) against leading BOM stripping and singleton empty rows against loss.
 *
 * @param {string} firstCell
 * @param {number} len
 * @param {ResolvedStringifyConfig} cfg
 * @param {boolean} isFirstRow
 * @returns {string}
 */
function finalizeFirstCell(firstCell, len, cfg, isFirstRow) {
  if (
    isFirstRow &&
    !cfg.bom &&
    cfg.hasQuote &&
    firstCell.length > 0 &&
    firstCell.charCodeAt(0) === 0xfeff
  ) {
    return cfg.quote + firstCell + cfg.quote
  }
  if (len === 1 && firstCell.length === 0 && cfg.hasQuote) {
    return cfg.quote + cfg.quote
  }
  return firstCell
}

/**
 * Join serialized CSV lines with optional UTF-8 BOM and trailing newline.
 *
 * @param {string[]} lines
 * @param {ResolvedStringifyConfig} cfg
 * @returns {string}
 */
function finishLines(lines, cfg) {
  if (lines.length === 0) return ''
  const body = lines.join(cfg.newline)
  const prefix = cfg.bom ? '\uFEFF' : ''
  return cfg.trailingNewline ? prefix + body + cfg.newline : prefix + body
}

/**
 * Serialize a single array row into a CSV line (without trailing newline).
 *
 * @param {readonly unknown[]} row
 * @param {ResolvedStringifyConfig} cfg
 * @param {number} rowIndex
 * @param {readonly string[] | undefined} headers
 * @param {boolean} isHeader
 * @param {boolean} [isFirstRow]
 * @returns {string}
 */
export function formatRowLine(
  row,
  cfg,
  rowIndex,
  headers,
  isHeader,
  isFirstRow = false
) {
  const len = row.length
  if (len === 0) return ''
  const delim = cfg.delimiter
  const fmt = isHeader ? undefined : cfg.formatValue
  let line = finalizeFirstCell(
    formatCell(row[0], cfg, fmt, rowIndex, 0, headers?.[0]),
    len,
    cfg,
    isFirstRow
  )
  for (let i = 1; i < len; i++) {
    line += delim + formatCell(row[i], cfg, fmt, rowIndex, i, headers?.[i])
  }
  return line
}

/**
 * Serialize a single object record into a CSV line (without trailing newline).
 *
 * @param {Record<string, unknown>} record
 * @param {readonly string[]} columns
 * @param {ResolvedStringifyConfig} cfg
 * @param {number} rowIndex
 * @param {boolean} [isFirstRow]
 * @returns {string}
 */
export function formatObjectLine(
  record,
  columns,
  cfg,
  rowIndex,
  isFirstRow = false
) {
  const len = columns.length
  if (len === 0) return ''
  const delim = cfg.delimiter
  const fmt = cfg.formatValue
  const key0 = columns[0]
  let line = finalizeFirstCell(
    formatCell(
      Object.hasOwn(record, key0) ? record[key0] : undefined,
      cfg,
      fmt,
      rowIndex,
      0,
      key0
    ),
    len,
    cfg,
    isFirstRow
  )
  for (let i = 1; i < len; i++) {
    const key = columns[i]
    line +=
      delim +
      formatCell(
        Object.hasOwn(record, key) ? record[key] : undefined,
        cfg,
        fmt,
        rowIndex,
        i,
        key
      )
  }
  return line
}

/**
 * Serialize an iterable of row arrays into an RFC 4180 CSV/TSV string.
 *
 * @param {Iterable<readonly unknown[]>} rows
 * @param {CsvStringifyOptions} [options]
 * @returns {string}
 */
export function stringify(rows, options) {
  const cfg = normalizeStringifyOptions(options, false)
  /** @type {string[]} */
  const lines = []
  let dataRow = 0

  if (cfg.header && cfg.columns !== undefined) {
    lines.push(formatRowLine(cfg.columns, cfg, -1, cfg.columns, true, true))
  }

  for (const row of rows) {
    if (!Array.isArray(row)) {
      throw new CsvError(
        'ERR_CSV_SERIALIZATION_ERROR',
        'Each CSV row must be an array'
      )
    }
    lines.push(
      formatRowLine(row, cfg, dataRow, cfg.columns, false, lines.length === 0)
    )
    dataRow++
  }

  return finishLines(lines, cfg)
}

/**
 * Serialize an iterable of record objects into an RFC 4180 CSV/TSV string.
 *
 * @param {Iterable<Record<string, unknown>>} records
 * @param {CsvStringifyObjectsOptions} [options]
 * @returns {string}
 */
export function stringifyObjects(records, options) {
  const cfg = normalizeStringifyOptions(options, true)
  /** @type {readonly string[] | undefined} */
  let columns = cfg.columns
  /** @type {string[]} */
  const lines = []
  let headerWritten = false
  let dataRow = 0

  if (columns !== undefined && cfg.header) {
    lines.push(formatRowLine(columns, cfg, -1, columns, true, true))
    headerWritten = true
  }

  for (const record of records) {
    if (record === null || typeof record !== 'object') {
      throw new CsvError(
        'ERR_CSV_SERIALIZATION_ERROR',
        'Each CSV record must be an object'
      )
    }
    if (columns === undefined) {
      columns = Object.keys(record)
      if (cfg.header && !headerWritten) {
        lines.push(
          formatRowLine(columns, cfg, -1, columns, true, lines.length === 0)
        )
        headerWritten = true
      }
    }
    lines.push(
      formatObjectLine(record, columns, cfg, dataRow, lines.length === 0)
    )
    dataRow++
  }

  return finishLines(lines, cfg)
}

/**
 * Incremental CSV/TSV serializer with chainable row/object writes and
 * string or UTF-8 `Uint8Array` output.
 */
export class CsvWriter {
  /** @type {ResolvedStringifyConfig} */
  #cfg
  /** @type {string[]} */
  #lines = []
  /** @type {readonly string[] | undefined} */
  #columns
  /** @type {boolean} */
  #headerWritten = false
  /** @type {number} */
  #dataRow = 0

  /**
   * @param {CsvStringifyOptions} [options]
   */
  constructor(options) {
    this.#cfg = normalizeStringifyOptions(options, false)
    this.#columns = this.#cfg.columns
  }

  #ensureHeader() {
    if (
      !this.#headerWritten &&
      this.#cfg.header &&
      this.#columns !== undefined
    ) {
      this.#lines.push(
        formatRowLine(
          this.#columns,
          this.#cfg,
          -1,
          this.#columns,
          true,
          this.#lines.length === 0
        )
      )
      this.#headerWritten = true
    }
  }

  /**
   * Explicitly write a header row.
   *
   * @param {readonly string[]} columns
   * @returns {this}
   */
  writeHeader(columns) {
    this.#columns = assertStringArray(columns, 'columns')
    this.#lines.push(
      formatRowLine(
        this.#columns,
        this.#cfg,
        -1,
        this.#columns,
        true,
        this.#lines.length === 0
      )
    )
    this.#headerWritten = true
    return this
  }

  /**
   * Append a single array row.
   *
   * @param {readonly unknown[]} row
   * @returns {this}
   */
  writeRow(row) {
    if (!Array.isArray(row)) {
      throw new CsvError(
        'ERR_CSV_SERIALIZATION_ERROR',
        'Each CSV row must be an array'
      )
    }
    this.#ensureHeader()
    this.#lines.push(
      formatRowLine(
        row,
        this.#cfg,
        this.#dataRow,
        this.#columns,
        false,
        this.#lines.length === 0
      )
    )
    this.#dataRow++
    return this
  }

  /**
   * Append multiple array rows.
   *
   * @param {Iterable<readonly unknown[]>} rows
   * @returns {this}
   */
  writeRows(rows) {
    for (const row of rows) this.writeRow(row)
    return this
  }

  /**
   * Append a single record object.
   *
   * @param {Record<string, unknown>} record
   * @returns {this}
   */
  writeObject(record) {
    if (record === null || typeof record !== 'object') {
      throw new CsvError(
        'ERR_CSV_SERIALIZATION_ERROR',
        'Each CSV record must be an object'
      )
    }
    if (this.#columns === undefined) this.#columns = Object.keys(record)
    this.#ensureHeader()
    this.#lines.push(
      formatObjectLine(
        record,
        this.#columns,
        this.#cfg,
        this.#dataRow,
        this.#lines.length === 0
      )
    )
    this.#dataRow++
    return this
  }

  /**
   * Append multiple record objects.
   *
   * @param {Iterable<Record<string, unknown>>} records
   * @returns {this}
   */
  writeObjects(records) {
    for (const record of records) this.writeObject(record)
    return this
  }

  /**
   * Return the serialized CSV document as a string.
   *
   * @returns {string}
   */
  toString() {
    return finishLines(this.#lines, this.#cfg)
  }

  /**
   * Return the serialized CSV document encoded as UTF-8 bytes.
   *
   * @returns {Uint8Array}
   */
  toBytes() {
    return encodeUtf8(this.toString())
  }

  /**
   * Reset all buffered lines so the writer can be reused.
   *
   * @returns {this}
   */
  reset() {
    this.#lines = []
    this.#columns = this.#cfg.columns
    this.#headerWritten = false
    this.#dataRow = 0
    return this
  }
}
