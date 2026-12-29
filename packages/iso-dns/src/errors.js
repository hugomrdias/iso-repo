/**
 * Privacy-safe structured DNS wire codec error class.
 *
 * @module
 */

/**
 * @import { DnsErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/dns-error')

/**
 * Error thrown on malformed, truncated, or limit-exceeding DNS wire packets.
 *
 * Error messages intentionally never interpolate untrusted domain names,
 * labels, or raw RDATA bytes so logs cannot leak or inject attacker-controlled
 * strings.
 */
export class DnsError extends Error {
  /** @type {DnsErrorCode} */
  code
  /** @type {number} */
  offset

  /**
   * @param {DnsErrorCode} code
   * @param {string} message
   * @param {{ offset?: number, cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'DnsError'
    this.code = code
    this.offset = details?.offset ?? 0
  }

  /**
   * Cross-realm and dual-package-safe type guard for {@link DnsError}.
   *
   * @param {unknown} value
   * @returns {value is DnsError}
   */
  static is(value) {
    return (
      value instanceof DnsError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(DnsError.prototype, symbol, { value: true })
