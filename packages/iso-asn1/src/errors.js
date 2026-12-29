/**
 * Structured, privacy-safe ASN.1 error class.
 *
 * @module
 */

/**
 * @import { Asn1ErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/asn1-error')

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
   * @param {{ offset?: number, cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'Asn1Error'
    this.code = code
    this.offset = details?.offset ?? 0
  }

  /**
   * Cross-realm and dual-package-safe check for {@link Asn1Error}.
   *
   * @param {unknown} value
   * @returns {value is Asn1Error}
   */
  static is(value) {
    return (
      value instanceof Asn1Error ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(Asn1Error.prototype, symbol, { value: true })
