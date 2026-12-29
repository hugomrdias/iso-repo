/**
 * Structured signature and key error class.
 *
 * @module
 */

/**
 * @import { SignatureErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/signature-error')

/**
 * Error thrown on malformed signatures, recovery bytes, or key mismatches.
 */
export class SignatureError extends Error {
  /** @type {SignatureErrorCode} */
  code

  /**
   * @param {SignatureErrorCode} code
   * @param {string} message
   * @param {{ cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'SignatureError'
    this.code = code
  }

  /**
   * Check if a value is a {@link SignatureError}.
   *
   * @param {unknown} value
   * @returns {value is SignatureError}
   */
  static is(value) {
    return (
      value instanceof SignatureError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(SignatureError.prototype, symbol, { value: true })
