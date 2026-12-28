/**
 * Structured, privacy-safe CSV error class.
 *
 * @module
 */

/**
 * @import { CsvErrorCode } from './types.js'
 */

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
