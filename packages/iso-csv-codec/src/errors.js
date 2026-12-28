/**
 * Structured, privacy-safe CSV error class and shared error factory.
 *
 * @module
 */

/**
 * @import { CsvErrorCode } from './types.js'
 */

/** @type {Readonly<Record<CsvErrorCode, string>>} */
const ERROR_MESSAGES = {
  'invalid-utf8': 'CSV input is not valid UTF-8',
  'max-bytes': 'CSV input exceeds maximum byte length',
  'max-rows': 'CSV input exceeds maximum row count',
  'max-columns': 'CSV row exceeds maximum column count',
  'max-cells': 'CSV input exceeds maximum cell count',
  'max-field-length': 'CSV field exceeds maximum length',
  'unclosed-quote': 'Unclosed quoted CSV field',
  'unexpected-quote': 'Unexpected quote character inside unquoted CSV field',
  'invalid-closing-quote':
    'Unexpected character after closing quote in CSV field',
  'column-mismatch':
    'CSV row column count does not match expected column count',
  'duplicate-header': 'Duplicate CSV header column detected',
  'invalid-options': 'Invalid CSV option',
  'serialization-error': 'CSV serialization error',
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
}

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
