/**
 * Structured UCAN domain and protocol error class.
 *
 * @module
 */

/**
 * @import { UcanErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/ucan-error')

/**
 * Error thrown on UCAN verification, delegation chain, replay, revocation,
 * store, or RPC protocol failures.
 */
export class UcanError extends Error {
  /** @type {UcanErrorCode} */
  code

  /**
   * @param {UcanErrorCode} code
   * @param {string} message
   * @param {{ cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'UcanError'
    this.code = code
  }

  /**
   * Check if a value is a {@link UcanError}.
   *
   * @param {unknown} value
   * @returns {value is UcanError}
   */
  static is(value) {
    return (
      value instanceof UcanError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(UcanError.prototype, symbol, { value: true })
