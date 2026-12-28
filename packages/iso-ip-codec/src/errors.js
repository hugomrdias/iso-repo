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

/**
 * Error thrown on malformed, non-strict, or out-of-bounds IP/CIDR/wire inputs.
 */
export class IpError extends Error {
  /** @type {IpErrorCode} */
  code

  /**
   * @param {IpErrorCode} code
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, message, options) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause }
    )
    this.name = 'IpError'
    this.code = code
  }
}
