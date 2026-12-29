/**
 * Structured, privacy-safe IP error class.
 *
 * Error messages intentionally never interpolate untrusted IP strings, CIDR
 * inputs, or zone identifiers so logs cannot leak private addresses or inject
 * attacker-controlled text.
 *
 * @module
 */

/**
 * @import { IpErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/ip-error')

/**
 * Error thrown on malformed, non-strict, or out-of-bounds IP/CIDR/wire inputs.
 */
export class IpError extends Error {
  /** @type {IpErrorCode} */
  code

  /**
   * @param {IpErrorCode} code
   * @param {string} message
   * @param {{ cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'IpError'
    this.code = code
  }

  /**
   * Check if a value is an {@link IpError}, safely handling cross-realm and
   * dual-package instances.
   *
   * @param {unknown} value
   * @returns {value is IpError}
   */
  static is(value) {
    return (
      value instanceof IpError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(IpError.prototype, symbol, { value: true })
