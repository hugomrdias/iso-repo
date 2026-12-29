/**
 * Structured, redacted-by-default XML error class and lazy source location helper.
 *
 * @module
 */

/**
 * @import { XmlErrorCode, XmlLocation } from './types.js'
 */

const symbol = Symbol.for('iso-repo/xml-error')

/**
 * Mutable running cursor for O(n) monotonic location tracking when
 * `includeLocations: true`.
 *
 * @typedef {{ offset: number, line: number, column: number }} LocationCursor
 */

/**
 * Advance a running {@link LocationCursor} monotonically to `targetOffset`
 * inside `source` and return an immutable {@link XmlLocation} snapshot.
 *
 * @param {string} source
 * @param {number} targetOffset
 * @param {LocationCursor} cursor
 * @returns {XmlLocation}
 */
export function advanceLocationCursor(source, targetOffset, cursor) {
  const end = Math.min(Math.max(cursor.offset, targetOffset), source.length)
  let line = cursor.line
  let col = cursor.column
  for (let i = cursor.offset; i < end; i++) {
    const c = source.charCodeAt(i)
    if (c === 10) {
      line++
      col = 1
    } else if (c === 13) {
      line++
      col = 1
      if (i + 1 < end && source.charCodeAt(i + 1) === 10) {
        i++
      }
    } else {
      col++
    }
  }
  cursor.offset = end
  cursor.line = line
  cursor.column = col
  return { offset: end, line, column: col }
}

/**
 * Compute 1-based `{ offset, line, column }` for `offset` inside `source`.
 * Treats `\r\n`, `\r`, and `\n` as single line breaks per XML 1.0 §2.11.
 *
 * Only called on the error path; `includeLocations: true` uses
 * {@link advanceLocationCursor} for O(n) tracking.
 *
 * @param {string} source
 * @param {number} offset
 * @returns {XmlLocation}
 */
export function computeLocation(source, offset) {
  return advanceLocationCursor(source, offset, {
    offset: 0,
    line: 1,
    column: 1,
  })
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

  /**
   * Cross-realm and dual-package-safe check for {@link XmlError} instances.
   *
   * @param {unknown} value
   * @returns {value is XmlError}
   */
  static is(value) {
    return (
      value instanceof XmlError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(XmlError.prototype, symbol, { value: true })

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
