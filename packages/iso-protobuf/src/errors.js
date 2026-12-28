/**
 * Structured, privacy-safe Protocol Buffers error class.
 *
 * @module
 */

/**
 * @import { ProtobufErrorCode } from './types.js'
 */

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
   * @param {number} [offset=-1]
   * @param {ErrorOptions} [options]
   */
  constructor(code, message, offset = -1, options = undefined) {
    super(message, options)
    this.name = 'ProtobufError'
    this.code = code
    this.offset = offset
  }
}

/**
 * Throw a structured {@link ProtobufError}.
 *
 * @internal
 * @param {ProtobufErrorCode} code
 * @param {string} message
 * @param {number} [offset=-1]
 * @param {ErrorOptions} [options]
 * @returns {never}
 */
export function fail(code, message, offset = -1, options = undefined) {
  throw new ProtobufError(code, message, offset, options)
}
