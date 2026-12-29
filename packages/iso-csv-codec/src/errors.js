/**
 * Structured, privacy-safe CSV error class and shared error factory.
 *
 * @module
 */

/**
 * @import { CsvErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/csv-error')

/** @type {Readonly<Record<CsvErrorCode, string>>} */
const ERROR_MESSAGES = {
  ERR_CSV_INVALID_UTF8: 'CSV input is not valid UTF-8',
  ERR_CSV_MAX_BYTES: 'CSV input exceeds maximum byte length',
  ERR_CSV_MAX_ROWS: 'CSV input exceeds maximum row count',
  ERR_CSV_MAX_COLUMNS: 'CSV row exceeds maximum column count',
  ERR_CSV_MAX_CELLS: 'CSV input exceeds maximum cell count',
  ERR_CSV_MAX_FIELD_LENGTH: 'CSV field exceeds maximum length',
  ERR_CSV_UNCLOSED_QUOTE: 'Unclosed quoted CSV field',
  ERR_CSV_UNEXPECTED_QUOTE:
    'Unexpected quote character inside unquoted CSV field',
  ERR_CSV_INVALID_CLOSING_QUOTE:
    'Unexpected character after closing quote in CSV field',
  ERR_CSV_COLUMN_MISMATCH:
    'CSV row column count does not match expected column count',
  ERR_CSV_DUPLICATE_HEADER: 'Duplicate CSV header column detected',
  ERR_CSV_INVALID_OPTIONS: 'Invalid CSV option',
  ERR_CSV_SERIALIZATION_ERROR: 'CSV serialization error',
}

/**
 * Error thrown on malformed, disallowed, or resource-exceeding CSV input/output.
 *
 * Error messages intentionally never interpolate untrusted cell values, header
 * names, or raw document snippets so logs cannot leak private data.
 */
export class CsvError extends Error {
  /** @type {CsvErrorCode} */
  code
  /** @type {number} */
  row
  /** @type {number} */
  column
  /** @type {number} */
  offset

  /**
   * @param {CsvErrorCode} code
   * @param {string} message
   * @param {{ row?: number, column?: number, offset?: number, cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'CsvError'
    this.code = code
    this.row = details?.row ?? 1
    this.column = details?.column ?? 1
    this.offset = details?.offset ?? 0
  }

  /**
   * Cross-realm and dual-package-safe type guard for {@link CsvError}.
   *
   * @param {unknown} value
   * @returns {value is CsvError}
   */
  static is(value) {
    return (
      value instanceof CsvError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(CsvError.prototype, symbol, { value: true })

/**
 * Create a {@link CsvError} using the canonical privacy-safe message for `code`.
 *
 * @param {CsvErrorCode} code
 * @param {number} [row]
 * @param {number} [column]
 * @param {number} [offset]
 * @param {unknown} [cause]
 * @returns {CsvError}
 */
export function csvError(code, row, column, offset, cause) {
  return new CsvError(code, ERROR_MESSAGES[code], {
    row,
    column,
    offset,
    cause,
  })
}
