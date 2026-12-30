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
  ERR_ZIP_INVALID_ARCHIVE: 'Invalid or malformed ZIP archive',
  ERR_ZIP_TRUNCATED: 'Unexpected end of ZIP archive or stream',
  ERR_ZIP_UNSUPPORTED_METHOD: 'Unsupported ZIP compression method',
  ERR_ZIP_UNSUPPORTED_ENCRYPTION: 'Encrypted ZIP entries are not supported',
  ERR_ZIP_UNSUPPORTED_MULTIDISK: 'Multi-disk ZIP archives are not supported',
  ERR_ZIP_UNSUPPORTED_STREAM_DESCRIPTOR:
    'Forward-only ZIP streaming does not support bit-3 data descriptor entries',
  ERR_ZIP_CODEC_UNAVAILABLE:
    'Web CompressionStream/DecompressionStream deflate-raw is unavailable and no custom ZipCodec was provided',
  ERR_ZIP_CODEC_ERROR: 'ZIP compression or decompression failed',
  ERR_ZIP_CRC_MISMATCH: 'ZIP entry CRC-32 checksum mismatch',
  ERR_ZIP_SIZE_MISMATCH: 'ZIP entry byte size does not match header',
  ERR_ZIP_HEADER_MISMATCH:
    'ZIP local file header does not match central directory header',
  ERR_ZIP_OVERLAPPING_ENTRIES: 'ZIP archive contains overlapping entry ranges',
  ERR_ZIP_INVALID_NAME: 'Invalid or unsafe ZIP entry name',
  ERR_ZIP_DUPLICATE_ENTRY:
    'ZIP archive contains duplicate or colliding entry names',
  ERR_ZIP_LIMIT_EXCEEDED: 'ZIP archive exceeds configured security limit',
  ERR_ZIP_INVALID_OPTIONS: 'Invalid ZIP option',
  ERR_ZIP_INVALID_STATE: 'Invalid ZIP reader or writer state',
  ERR_ZIP_ABORTED: 'ZIP operation was aborted',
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
  /** @type {ZipErrorCode} */
  code
  /** @type {number | undefined} */
  offset
  /** @type {number | undefined} */
  entryIndex
  /** @type {keyof ZipLimits | undefined} */
  limit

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
    this.code = code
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
  return new ZipError(code, message ?? ERROR_MESSAGES[code], details)
}
