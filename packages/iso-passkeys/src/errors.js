/**
 * Structured WebAuthn / Passkey error class.
 *
 * @module
 */

/**
 * @import { PasskeyErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/passkey-error')

/**
 * Error thrown on WebAuthn support, credential parsing, COSE key, or
 * authentication/registration failures.
 */
export class PasskeyError extends Error {
  /** @type {PasskeyErrorCode} */
  code

  /**
   * @param {PasskeyErrorCode} code
   * @param {string} message
   * @param {{ cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'PasskeyError'
    this.code = code
  }

  /**
   * Check if a value is a {@link PasskeyError}.
   *
   * @param {unknown} value
   * @returns {value is PasskeyError}
   */
  static is(value) {
    return (
      value instanceof PasskeyError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(PasskeyError.prototype, symbol, { value: true })
