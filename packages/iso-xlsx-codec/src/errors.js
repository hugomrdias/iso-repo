/**
 * Structured, privacy-safe XLSX error class, limits normalization, and
 * cross-realm codec error wrapping.
 *
 * @module
 */

import {
  DEFAULT_XLSX_LIMITS,
  EXCEL_MAX_CELL_CHARS,
  EXCEL_MAX_COLUMNS,
  EXCEL_MAX_ROWS,
  EXCEL_MAX_STYLES,
} from './constants.js'

/**
 * @import { XlsxErrorCode, XlsxErrorDetails, XlsxLimits } from './types.js'
 */

const symbol = Symbol.for('iso-repo/xlsx-error')
const zipErrSym = Symbol.for('iso-repo/zip-error')
const xmlErrSym = Symbol.for('iso-repo/xml-error')
const csvErrSym = Symbol.for('iso-repo/csv-error')

/** @type {Readonly<Record<XlsxErrorCode, string>>} */
const ERROR_MESSAGES = {
  ERR_XLSX_INVALID_ARCHIVE: 'Invalid XLSX archive',
  ERR_XLSX_INVALID_ZIP: 'Invalid ZIP container',
  ERR_XLSX_INVALID_XML: 'Invalid OOXML document',
  ERR_XLSX_INVALID_RELATIONSHIP: 'Invalid OOXML relationship',
  ERR_XLSX_INVALID_CELL_REF: 'Invalid cell reference',
  ERR_XLSX_INVALID_SHEET_NAME: 'Invalid worksheet name',
  ERR_XLSX_SHEET_NOT_FOUND: 'Worksheet not found',
  ERR_XLSX_INVALID_VALUE: 'Invalid cell value',
  ERR_XLSX_INVALID_OPTIONS: 'Invalid option',
  ERR_XLSX_INVALID_STATE: 'Invalid writer or stream state',
  ERR_XLSX_LIMIT_EXCEEDED: 'XLSX limit exceeded',
  ERR_XLSX_UNSUPPORTED: 'Unsupported XLSX feature or layout',
  ERR_XLSX_ABORTED: 'Operation aborted',
}

/**
 * Error thrown on malformed, unsafe, unsupported, or limit-exceeding XLSX
 * workbooks and operations. Never interpolates untrusted names or cell values.
 */
export class XlsxError extends Error {
  /**
   * @param {XlsxErrorCode} code
   * @param {string} [message]
   * @param {XlsxErrorDetails} [details]
   */
  constructor(code, message, details) {
    super(
      message ?? ERROR_MESSAGES[code],
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'XlsxError'
    /** @type {XlsxErrorCode} */
    this.code = code
    /** @type {number | undefined} */
    this.sheetIndex = details?.sheetIndex
    /** @type {number | undefined} */
    this.row = details?.row
    /** @type {number | undefined} */
    this.column = details?.column
    /** @type {keyof XlsxLimits | undefined} */
    this.limit = details?.limit
  }

  /**
   * Cross-realm and dual-package-safe type guard for {@link XlsxError}.
   *
   * @param {unknown} value
   * @returns {value is XlsxError}
   */
  static is(value) {
    return (
      value instanceof XlsxError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(XlsxError.prototype, symbol, { value: true })

/**
 * Create an {@link XlsxError} with the canonical privacy-safe message for `code`.
 *
 * @param {XlsxErrorCode} code
 * @param {XlsxErrorDetails} [details]
 * @param {string} [message]
 * @returns {XlsxError}
 */
export function xlsxError(code, details, message) {
  return new XlsxError(code, message, details)
}

/**
 * Throw `ERR_XLSX_ABORTED` if `signal` is already aborted.
 *
 * @param {AbortSignal | undefined} signal
 */
export function checkAborted(signal) {
  if (signal?.aborted) {
    throw new XlsxError('ERR_XLSX_ABORTED', undefined, { cause: signal.reason })
  }
}

/**
 * Validate and normalize {@link XlsxLimits} merging user overrides with defaults.
 *
 * @param {Partial<XlsxLimits> | undefined} overrides
 * @returns {XlsxLimits}
 */
export function resolveXlsxLimits(overrides) {
  if (overrides === undefined) return DEFAULT_XLSX_LIMITS
  if (typeof overrides !== 'object' || overrides === null) {
    throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
  }
  const MAX = Number.MAX_SAFE_INTEGER
  /** @param {number | undefined} val @param {number} def @param {number} cap */
  const bound = (val, def, cap) => {
    if (val === undefined) return def
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
      throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
    }
    return Math.min(val, cap)
  }
  return {
    maxSheets: bound(overrides.maxSheets, DEFAULT_XLSX_LIMITS.maxSheets, MAX),
    maxRows: bound(
      overrides.maxRows,
      DEFAULT_XLSX_LIMITS.maxRows,
      EXCEL_MAX_ROWS
    ),
    maxColumns: bound(
      overrides.maxColumns,
      DEFAULT_XLSX_LIMITS.maxColumns,
      EXCEL_MAX_COLUMNS
    ),
    maxCells: bound(overrides.maxCells, DEFAULT_XLSX_LIMITS.maxCells, MAX),
    maxSharedStrings: bound(
      overrides.maxSharedStrings,
      DEFAULT_XLSX_LIMITS.maxSharedStrings,
      MAX
    ),
    maxCellChars: bound(
      overrides.maxCellChars,
      DEFAULT_XLSX_LIMITS.maxCellChars,
      EXCEL_MAX_CELL_CHARS
    ),
    maxStyles: bound(
      overrides.maxStyles,
      DEFAULT_XLSX_LIMITS.maxStyles,
      EXCEL_MAX_STYLES
    ),
    maxXmlChunkBytes: bound(
      overrides.maxXmlChunkBytes,
      DEFAULT_XLSX_LIMITS.maxXmlChunkBytes,
      16 * 1024 * 1024
    ),
    maxArchiveBytes: bound(
      overrides.maxArchiveBytes,
      DEFAULT_XLSX_LIMITS.maxArchiveBytes,
      MAX
    ),
  }
}

const CSV_LIMIT_CODES = new Set([
  'ERR_CSV_MAX_BYTES',
  'ERR_CSV_MAX_ROWS',
  'ERR_CSV_MAX_COLUMNS',
  'ERR_CSV_MAX_CELLS',
  'ERR_CSV_MAX_FIELD_LENGTH',
])

const XML_LIMIT_CODES = new Set([
  'ERR_XML_MAX_BYTES',
  'ERR_XML_MAX_DEPTH',
  'ERR_XML_MAX_NODES',
  'ERR_XML_MAX_ATTRIBUTES',
  'ERR_XML_ENTITY_EXPANSION_LIMIT',
])

/**
 * Wrap a ZIP, XML, or CSV error into a structured {@link XlsxError}, unwrapping
 * any nested {@link XlsxError} or `CsvError` from `iso-zip-codec` streams.
 *
 * @param {unknown} err
 * @returns {XlsxError}
 */
export function wrapCodecError(err) {
  /** @type {{ code?: unknown } | null} */
  let nestedCsv = null
  let cur = err
  for (let d = 0; d < 8 && cur !== null && typeof cur === 'object'; d++) {
    if (XlsxError.is(cur)) return cur
    if (nestedCsv === null && csvErrSym in cur) {
      nestedCsv = /** @type {{ code?: unknown }} */ (cur)
    }
    cur = /** @type {{ cause?: unknown }} */ (cur).cause
  }

  if (nestedCsv !== null) {
    const code = String(nestedCsv.code ?? '')
    if (CSV_LIMIT_CODES.has(code)) {
      return xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { cause: nestedCsv })
    }
    if (code === 'ERR_CSV_INVALID_OPTIONS') {
      return xlsxError('ERR_XLSX_INVALID_OPTIONS', { cause: nestedCsv })
    }
    return xlsxError('ERR_XLSX_INVALID_VALUE', { cause: nestedCsv })
  }

  if (typeof err === 'object' && err !== null) {
    const code = String(/** @type {{ code?: unknown }} */ (err).code ?? '')
    if (zipErrSym in err) {
      if (code === 'ERR_ZIP_ABORTED') {
        return xlsxError('ERR_XLSX_ABORTED', { cause: err })
      }
      if (code === 'ERR_ZIP_LIMIT_EXCEEDED') {
        return xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { cause: err })
      }
      return xlsxError('ERR_XLSX_INVALID_ZIP', { cause: err })
    }
    if (xmlErrSym in err) {
      return xlsxError(
        XML_LIMIT_CODES.has(code)
          ? 'ERR_XLSX_LIMIT_EXCEEDED'
          : 'ERR_XLSX_INVALID_XML',
        { cause: err }
      )
    }
  }
  return xlsxError('ERR_XLSX_INVALID_ARCHIVE', { cause: err })
}
