/**
 * Structured CBOR error class.
 *
 * @module
 */

/**
 * @import { CborErrorCode } from './types.js'
 */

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
   * @param {ErrorOptions} [options]
   */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'CborError'
    this.code = code
  }
}
