/**
 * ZIP format constants, signatures, flags, and default security limits.
 *
 * @module
 */

/**
 * @import { ZipLimits } from './types.js'
 */

/** Local File Header signature (`PK\x03\x04`). */
export const SIG_LOCAL_FILE_HEADER = 0x04034b50
/** Optional Data Descriptor signature (`PK\x07\x08`). */
export const SIG_DATA_DESCRIPTOR = 0x08074b50
/** Central Directory File Header signature (`PK\x01\x02`). */
export const SIG_CENTRAL_DIR_HEADER = 0x02014b50
/** ZIP64 End of Central Directory Record signature (`PK\x06\x06`). */
export const SIG_EOCD64 = 0x06064b50
/** ZIP64 End of Central Directory Locator signature (`PK\x06\x07`). */
export const SIG_EOCD64_LOCATOR = 0x07064b50
/** End of Central Directory Record signature (`PK\x05\x06`). */
export const SIG_EOCD = 0x06054b50

/** Extra field header IDs. */
export const EXTRA_ZIP64 = 0x0001
export const EXTRA_EXTENDED_TIMESTAMP = 0x5455
export const EXTRA_UNICODE_PATH = 0x7075

/** General-purpose bit flags. */
export const FLAG_ENCRYPTED = 0x0001
export const FLAG_DATA_DESCRIPTOR = 0x0008
export const FLAG_COMPRESSED_PATCHED = 0x0020
export const FLAG_STRONG_ENCRYPTION = 0x0040
export const FLAG_UTF8 = 0x0800
export const FLAG_MASKED_LOCAL_HEADER = 0x2000

/** Supported ZIP compression method numbers. */
export const COMPRESSION_METHOD = /* @__PURE__ */ Object.freeze({
  STORE: /** @type {const} */ (0),
  DEFLATE: /** @type {const} */ (8),
})

/** WinZip AES encryption compression method indicator (unsupported). */
export const METHOD_WINZIP_AES = 99

/** ZIP32 sentinel values indicating ZIP64 fields are used. */
export const UINT16_MAX = 0xffff
export const UINT32_MAX = 0xffffffff

/** Version constants. */
export const VERSION_STORE = 10
export const VERSION_DEFLATE = 20
export const VERSION_ZIP64 = 45
/** Version made by: Unix (3) + ZIP 4.5 (45). */
export const VERSION_MADE_BY_UNIX = (3 << 8) | 45
/** Default external attributes: Unix regular file `0o100644 << 16`. */
export const EXT_ATTR_FILE = 0o100644 << 16
/** Default external attributes: Unix directory `0o040755 << 16 | 0x10` (DOS dir bit). */
export const EXT_ATTR_DIR = (0o040755 << 16) | 0x10

/** Minimum uncompressed bytes before `maxCompressionRatio` is checked. */
export const MIN_RATIO_CHECK_BYTES = 1024

/**
 * Default security and resource limits enforced by `openZip`, `unzip`, and
 * `readZipStream`.
 *
 * @type {Readonly<ZipLimits>}
 */
export const DEFAULT_ZIP_LIMITS = /* @__PURE__ */ Object.freeze({
  maxEntries: 10_000,
  maxEntryBytes: 100 * 1024 * 1024,
  maxDecompressedBytes: 256 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxCentralDirectoryBytes: 32 * 1024 * 1024,
  maxCommentBytes: 65_535,
  maxNameBytes: 1_024,
})
