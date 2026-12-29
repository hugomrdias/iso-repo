/**
 * Structured, privacy-safe Protocol Buffers error class.
 *
 * @module
 */

/**
 * @import { ProtobufErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/protobuf-error')

/**
 * Error thrown on malformed wire input, security limit violations, or invalid
 * encoder values/schemas.
 *
 * Error messages intentionally never interpolate raw untrusted payload bytes,
 * string values, or map keys so logs cannot leak sensitive data.
 */
export class ProtobufError extends Error {
  /** @type {ProtobufErrorCode} */
  code
  /** @type {number} */
  offset

  /**
   * @param {ProtobufErrorCode} code
   * @param {string} message
   * @param {{ offset?: number, cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'ProtobufError'
    this.code = code
    this.offset = details?.offset ?? -1
  }

  /**
   * Check if a value is a {@link ProtobufError}, safely handling cross-realm
   * and dual-package instances.
   *
   * @param {unknown} value
   * @returns {value is ProtobufError}
   */
  static is(value) {
    return (
      value instanceof ProtobufError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(ProtobufError.prototype, symbol, { value: true })

/**
 * Throw a structured {@link ProtobufError}.
 *
 * @internal
 * @param {ProtobufErrorCode} code
 * @param {string} message
 * @param {number} [offset=-1]
 * @param {unknown} [cause=undefined]
 * @returns {never}
 */
export function fail(code, message, offset = -1, cause = undefined) {
  throw new ProtobufError(code, message, { offset, cause })
}
