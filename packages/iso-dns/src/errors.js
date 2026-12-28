/**
 * Privacy-safe structured DNS wire codec error class.
 *
 * @module
 */

/**
 * @import { DnsErrorCode } from './types.js'
 */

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
   * @param {number} [offset]
   */
  constructor(code, message, offset = 0) {
    super(message)
    this.name = 'DnsError'
    this.code = code
    this.offset = offset
  }
}
