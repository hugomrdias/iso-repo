/**
 * Structured, redacted-by-default XML error class and lazy source location helper.
 *
 * @module
 */

/**
 * @import { XmlErrorCode, XmlLocation } from './types.js'
 */

/**
 * Compute 1-based `{ offset, line, column }` for `offset` inside `source`.
 * Treats `\r\n`, `\r`, and `\n` as single line breaks per XML 1.0 §2.11.
 *
 * Only called on the error path or when `includeLocations: true`, keeping the
 * hot parser loop free of per-character line/column tracking.
 *
 * @param {string} source
 * @param {number} offset
 * @returns {XmlLocation}
 */
export function computeLocation(source, offset) {
  const end = Math.min(Math.max(0, offset), source.length)
  let line = 1
  let lineStart = 0
  for (let i = 0; i < end; i++) {
    const c = source.charCodeAt(i)
    if (c === 10) {
      line++
      lineStart = i + 1
    } else if (c === 13) {
      line++
      if (i + 1 < end && source.charCodeAt(i + 1) === 10) {
        i++
      }
      lineStart = i + 1
    }
  }
  return { offset: end, line, column: end - lineStart + 1 }
}

/**
 * Error thrown on malformed, disallowed, or resource-exceeding XML input/output.
 *
 * Error messages intentionally never interpolate untrusted XML tag names,
 * attribute values, text content, or unknown entity names so logs cannot leak
 * private document data or inject attacker-controlled text.
 */
export class XmlError extends Error {
  /** @type {XmlErrorCode} */
  code
  /** @type {number} */
  offset
  /** @type {number} */
  line
  /** @type {number} */
  column

  /**
   * @param {XmlErrorCode} code
   * @param {string} message
   * @param {{ offset?: number, line?: number, column?: number, cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'XmlError'
    this.code = code
    this.offset = details?.offset ?? 0
    this.line = details?.line ?? 1
    this.column = details?.column ?? 1
  }
}

/**
 * Create an {@link XmlError} computing 1-based line/column lazily from `source`.
 *
 * @param {XmlErrorCode} code
 * @param {string} message
 * @param {string} source
 * @param {number} offset
 * @returns {XmlError}
 */
export function xmlErrorAt(code, message, source, offset) {
  const loc = computeLocation(source, offset)
  return new XmlError(code, message, loc)
}
