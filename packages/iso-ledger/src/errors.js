/**
 * Structured Ledger hardware device error class.
 *
 * @module
 */

/**
 * @import { LedgerErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/ledger-error')

/**
 * Error thrown on Ledger transport, device state, or signature failures.
 */
export class LedgerError extends Error {
  /** @type {LedgerErrorCode} */
  code

  /**
   * @param {LedgerErrorCode} code
   * @param {string} message
   * @param {{ cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'LedgerError'
    this.code = code
  }

  /**
   * Check if a value is a {@link LedgerError}.
   *
   * @param {unknown} value
   * @returns {value is LedgerError}
   */
  static is(value) {
    return (
      value instanceof LedgerError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(LedgerError.prototype, symbol, { value: true })
