/**
 * Structured, privacy-safe ASN.1 error class.
 *
 * @module
 */

/**
 * @import { Asn1ErrorCode } from './types.js'
 */

/**
 * Error thrown on malformed, non-canonical, or resource-exceeding ASN.1, PEM,
 * or PKI inputs/outputs.
 *
 * Error messages intentionally never interpolate untrusted payload bytes,
 * private key material, or string values so logs cannot leak secrets or inject
 * attacker-controlled text.
 */
export class Asn1Error extends Error {
  /** @type {Asn1ErrorCode} */
  code
  /** @type {number} */
  offset

  /**
   * @param {Asn1ErrorCode} code
   * @param {string} message
   * @param {number} [offset]
   * @param {ErrorOptions} [options]
   */
  constructor(code, message, offset = 0, options = undefined) {
    super(message, options)
    this.name = 'Asn1Error'
    this.code = code
    this.offset = offset
  }
}
