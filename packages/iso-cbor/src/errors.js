/**
 * Structured CBOR error class.
 *
 * @module
 */

/**
 * @import { CborErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/cbor-error')

/**
 * Error thrown on malformed, non-canonical, or disallowed CBOR input/output.
 *
 * Error messages intentionally never interpolate untrusted CBOR map key bytes
 * or text so logs cannot leak or inject attacker-controlled strings.
 */
export class CborError extends Error {
  /** @type {CborErrorCode} */
  code

  /**
   * @param {CborErrorCode} code
   * @param {string} message
   * @param {{ cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'CborError'
    this.code = code
  }

  /**
   * Cross-realm and dual-package-safe check for {@link CborError}.
   *
   * @param {unknown} value
   * @returns {value is CborError}
   */
  static is(value) {
    return (
      value instanceof CborError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(CborError.prototype, symbol, { value: true })
