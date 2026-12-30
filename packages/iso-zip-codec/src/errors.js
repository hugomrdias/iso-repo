/**
 * Structured, privacy-safe ZIP codec error class.
 *
 * @module
 */

/**
 * @import { ZipErrorCode, ZipErrorDetails, ZipLimits } from './types.js'
 */

const symbol = Symbol.for('iso-repo/zip-error')

/** @type {Readonly<Record<ZipErrorCode, string>>} */
const ERROR_MESSAGES = {
  ERR_ZIP_INVALID_ARCHIVE: 'Invalid archive',
  ERR_ZIP_TRUNCATED: 'Truncated archive',
  ERR_ZIP_UNSUPPORTED_METHOD: 'Unsupported method',
  ERR_ZIP_UNSUPPORTED_ENCRYPTION: 'Encrypted entries unsupported',
  ERR_ZIP_UNSUPPORTED_MULTIDISK: 'Multi-disk unsupported',
  ERR_ZIP_UNSUPPORTED_STREAM_DESCRIPTOR:
    'Bit-3 descriptor unsupported in stream',
  ERR_ZIP_CODEC_UNAVAILABLE: 'Web deflate-raw unavailable',
  ERR_ZIP_CODEC_ERROR: 'Codec error',
  ERR_ZIP_CRC_MISMATCH: 'CRC-32 mismatch',
  ERR_ZIP_SIZE_MISMATCH: 'Size mismatch',
  ERR_ZIP_HEADER_MISMATCH: 'Header mismatch',
  ERR_ZIP_OVERLAPPING_ENTRIES: 'Overlapping entries',
  ERR_ZIP_INVALID_NAME: 'Invalid entry name',
  ERR_ZIP_DUPLICATE_ENTRY: 'Duplicate entry name',
  ERR_ZIP_LIMIT_EXCEEDED: 'Limit exceeded',
  ERR_ZIP_INVALID_OPTIONS: 'Invalid option',
  ERR_ZIP_INVALID_STATE: 'Invalid state',
  ERR_ZIP_ABORTED: 'Operation aborted',
}

/**
 * Error thrown on malformed, unsafe, unsupported, or limit-exceeding ZIP
 * archives and operations.
 *
 * Error messages intentionally never interpolate untrusted filenames,
 * comments, or payload bytes so logs cannot leak private data or suffer from
 * log injection.
 */
export class ZipError extends Error {
  /**
   * @param {ZipErrorCode} code
   * @param {string} [message]
   * @param {ZipErrorDetails} [details]
   */
  constructor(code, message, details) {
    super(
      message ?? ERROR_MESSAGES[code],
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'ZipError'
    /** @type {ZipErrorCode} */
    this.code = code
    /** @type {number | undefined} */
    this.offset = undefined
    /** @type {number | undefined} */
    this.entryIndex = undefined
    /** @type {keyof ZipLimits | undefined} */
    this.limit = undefined
    if (details?.offset !== undefined) this.offset = details.offset
    if (details?.entryIndex !== undefined) this.entryIndex = details.entryIndex
    if (details?.limit !== undefined) this.limit = details.limit
  }

  /**
   * Cross-realm and dual-package-safe type guard for {@link ZipError}.
   *
   * @param {unknown} value
   * @returns {value is ZipError}
   */
  static is(value) {
    return (
      value instanceof ZipError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(ZipError.prototype, symbol, { value: true })

/**
 * Create a {@link ZipError} with the canonical privacy-safe message for `code`.
 *
 * @param {ZipErrorCode} code
 * @param {ZipErrorDetails} [details]
 * @param {string} [message]
 * @returns {ZipError}
 */
export function zipError(code, details, message) {
  return new ZipError(code, message, details)
}
