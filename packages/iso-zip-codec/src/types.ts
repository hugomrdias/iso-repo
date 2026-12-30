/**
 * Public TypeScript definitions for `iso-zip-codec`.
 *
 * @module
 */

/**
 * Supported ZIP compression method numbers.
 * - `0` — STORE (uncompressed)
 * - `8` — DEFLATE (`deflate-raw`)
 */
export type ZipCompressionMethod = 0 | 8

/**
 * Compression method input accepted by writer options and entry definitions.
 */
export type ZipCompressionMethodInput = 'store' | 'deflate' | 0 | 8

/**
 * Structured `ERR_ZIP_*` error codes emitted by {@link ZipError}.
 */
export type ZipErrorCode =
  | 'ERR_ZIP_INVALID_ARCHIVE'
  | 'ERR_ZIP_TRUNCATED'
  | 'ERR_ZIP_UNSUPPORTED_METHOD'
  | 'ERR_ZIP_UNSUPPORTED_ENCRYPTION'
  | 'ERR_ZIP_UNSUPPORTED_MULTIDISK'
  | 'ERR_ZIP_UNSUPPORTED_STREAM_DESCRIPTOR'
  | 'ERR_ZIP_CODEC_UNAVAILABLE'
  | 'ERR_ZIP_CODEC_ERROR'
  | 'ERR_ZIP_CRC_MISMATCH'
  | 'ERR_ZIP_SIZE_MISMATCH'
  | 'ERR_ZIP_HEADER_MISMATCH'
  | 'ERR_ZIP_OVERLAPPING_ENTRIES'
  | 'ERR_ZIP_INVALID_NAME'
  | 'ERR_ZIP_DUPLICATE_ENTRY'
  | 'ERR_ZIP_LIMIT_EXCEEDED'
  | 'ERR_ZIP_INVALID_OPTIONS'
  | 'ERR_ZIP_INVALID_STATE'
  | 'ERR_ZIP_ABORTED'

/**
 * Optional metadata attached to a {@link ZipError}.
 */
export interface ZipErrorDetails {
  /** Byte offset in the archive where the error occurred, if applicable. */
  offset?: number
  /** Zero-based entry index where the error occurred, if applicable. */
  entryIndex?: number
  /** Name of the configured {@link ZipLimits} budget that was exceeded. */
  limit?: keyof ZipLimits
  /** Underlying error cause, if rethrown from a codec, source, or stream. */
  cause?: unknown
}

/**
 * Security and resource limits enforced by ZIP readers.
 */
export interface ZipLimits {
  /** Maximum number of entries in an archive. Default: `10_000`. */
  maxEntries: number
  /** Maximum uncompressed bytes for a single entry. Default: `100 MiB`. */
  maxEntryBytes: number
  /** Maximum cumulative uncompressed bytes read from an archive. Default: `256 MiB`. */
  maxDecompressedBytes: number
  /**
   * Maximum expansion ratio (`uncompressed / compressed`) for deflated entries
   * larger than 1 KiB. Default: `100`.
   */
  maxCompressionRatio: number
  /** Maximum byte length of the central directory. Default: `32 MiB`. */
  maxCentralDirectoryBytes: number
  /** Maximum byte length of an archive or entry comment. Default: `65_535`. */
  maxCommentBytes: number
  /** Maximum UTF-8 byte length of an entry name. Default: `1_024`. */
  maxNameBytes: number
}

/**
 * Pluggable raw DEFLATE (`deflate-raw`) codec interface.
 *
 * Callers may provide streaming transforms (`createDeflateStream` /
 * `createInflateStream`), one-shot functions (`compress` / `decompress`),
 * or both.
 *
 * **Security note:** Streaming `createInflateStream` is required for live,
 * pre-allocation ZIP-bomb protection on untrusted inputs. A one-shot
 * `decompress` callback cannot bound memory allocated inside the callback
 * itself before returning (though `iso-zip-codec` still enforces buffered
 * input caps and post-decompression byte/ratio limits before copying).
 */
export interface ZipCodec {
  /** Create a `deflate-raw` compression `TransformStream`. */
  createDeflateStream?: () => TransformStream<Uint8Array, Uint8Array>
  /** Create a `deflate-raw` decompression `TransformStream`. */
  createInflateStream?: () => TransformStream<Uint8Array, Uint8Array>
  /** One-shot `deflate-raw` compression. */
  compress?: (data: Uint8Array) => Promise<Uint8Array> | Uint8Array
  /** One-shot `deflate-raw` decompression. */
  decompress?: (data: Uint8Array) => Promise<Uint8Array> | Uint8Array
}

/**
 * Random-access byte source for central-directory indexed reading without
 * loading the full archive into memory.
 */
export interface ZipRandomAccessSource {
  /** Total archive size in bytes. */
  readonly size: number
  /**
   * Read `length` bytes starting at `offset`.
   * Must return a `Uint8Array` of length `length` (or fewer only at EOF).
   */
  read: (offset: number, length: number) => Uint8Array | Promise<Uint8Array>
}

/**
 * Archive input accepted by `openZip` and `unzip`.
 */
export type ZipReadSource =
  Uint8Array | ArrayBuffer | Blob | ZipRandomAccessSource

/**
 * Forward-only byte stream input accepted by `readZipStream`.
 */
export type ZipStreamSource =
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>
  | Iterable<Uint8Array>
  | Uint8Array

/**
 * Options for {@link normalizeEntryName}.
 */
export interface NormalizeEntryNameOptions {
  /** Ensure a trailing `/` for directory entries. */
  isDirectory?: boolean
  /** Maximum UTF-8 byte length allowed. Default: `1_024` (hard max `65_535`). */
  maxNameBytes?: number
}

/**
 * Options for reading a ZIP archive (`openZip`, `unzip`, `readZipStream`).
 */
export interface ZipReadOptions {
  /** Partial override of default security limits. */
  limits?: Partial<ZipLimits>
  /** Pluggable DEFLATE codec. Defaults to Web `DecompressionStream('deflate-raw')`. */
  codec?: ZipCodec
  /**
   * Allow case-only or Unicode-normalization variants (e.g. `a.txt` and `A.txt`).
   * Exact duplicates and file/directory prefix conflicts are always rejected.
   * Default: `false`.
   */
  allowCaseCollisions?: boolean
  /**
   * Reject non-UTF-8 bytes in legacy filenames that do not set general-purpose
   * bit 11 instead of falling back to CP437. Default: `false`.
   */
  strictUtf8?: boolean
  /** Optional `AbortSignal` to cancel reading. */
  signal?: AbortSignal
}

/**
 * Per-entry read options for `ZipEntry.bytes()`, `.text()`, and `.stream()`.
 */
export interface ZipEntryReadOptions {
  /** Optional `AbortSignal` to cancel reading this entry. */
  signal?: AbortSignal
  /** Override codec for this entry read. */
  codec?: ZipCodec
}

/**
 * Metadata and lazy content accessors for an indexed entry in a {@link ZipArchive}.
 */
export interface ZipEntry {
  /** Validated, normalized entry path (directories end with `/`). */
  readonly name: string
  /** Whether this entry represents a directory. */
  readonly isDirectory: boolean
  /** Compression method (`0` = STORE, `8` = DEFLATE). */
  readonly method: ZipCompressionMethod
  /** General-purpose bit flag from the central directory header. */
  readonly flags: number
  /** Expected unsigned 32-bit IEEE CRC-32 checksum of the uncompressed payload. */
  readonly crc32: number
  /** Compressed byte length stored in the archive. */
  readonly compressedSize: number
  /** Uncompressed byte length declared in the central directory. */
  readonly uncompressedSize: number
  /** Last modification timestamp (UTC). */
  readonly lastModified: Date
  /** Entry comment (UTF-8 decoded). */
  readonly comment: string
  /** External file attributes from the central directory header. */
  readonly externalAttributes: number
  /** Byte offset of the entry's local file header within the archive. */
  readonly localHeaderOffset: number
  /** Whether this entry uses ZIP64 fields. */
  readonly isZip64: boolean
  /** Read and verify the full decompressed entry as a plain `Uint8Array`. */
  bytes: (options?: ZipEntryReadOptions) => Promise<Uint8Array<ArrayBuffer>>
  /** Read, verify, and strictly UTF-8 decode the entry as a string. */
  text: (options?: ZipEntryReadOptions) => Promise<string>
  /**
   * Stream decompressed plain `Uint8Array` chunks with live limit checks and
   * mandatory length + CRC-32 verification at EOF.
   */
  stream: (
    options?: ZipEntryReadOptions
  ) => ReadableStream<Uint8Array<ArrayBuffer>>
}

/**
 * Indexed ZIP archive returned by `openZip`.
 */
export interface ZipArchive extends Iterable<ZipEntry> {
  /** All entries in central-directory order. */
  readonly entries: readonly ZipEntry[]
  /** Archive-level comment. */
  readonly comment: string
  /** Total archive byte size. */
  readonly size: number
  /** Whether the archive uses ZIP64 EOCD structures. */
  readonly isZip64: boolean
  /** Look up an entry by exact name in O(1) time. */
  get: (name: string) => ZipEntry | undefined
  /** Check whether an entry with the given exact name exists. */
  has: (name: string) => boolean
}

/**
 * Entry yielded by forward-only `readZipStream`.
 */
export interface ZipStreamEntry {
  /** Validated, normalized entry path (directories end with `/`). */
  readonly name: string
  /** Whether this entry represents a directory. */
  readonly isDirectory: boolean
  /** Compression method (`0` = STORE, `8` = DEFLATE). */
  readonly method: ZipCompressionMethod
  /** General-purpose bit flag from the local file header. */
  readonly flags: number
  /** Expected unsigned 32-bit IEEE CRC-32 checksum. */
  readonly crc32: number
  /** Compressed byte length from the local file header. */
  readonly compressedSize: number
  /** Uncompressed byte length from the local file header. */
  readonly uncompressedSize: number
  /** Last modification timestamp (UTC). */
  readonly lastModified: Date
  /** Whether this entry uses ZIP64 fields. */
  readonly isZip64: boolean
  /** Read and verify the full decompressed entry as a plain `Uint8Array`. */
  bytes: (options?: ZipEntryReadOptions) => Promise<Uint8Array<ArrayBuffer>>
  /** Read, verify, and strictly UTF-8 decode the entry as a string. */
  text: (options?: ZipEntryReadOptions) => Promise<string>
  /** Stream decompressed chunks with live limit checks and EOF CRC-32 check. */
  stream: (
    options?: ZipEntryReadOptions
  ) => ReadableStream<Uint8Array<ArrayBuffer>>
  /** Discard remaining compressed bytes of this entry without decompressing. */
  drain: () => Promise<void>
}

/**
 * Payload types accepted when writing a ZIP entry.
 */
export type ZipInputData =
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | string
  | Blob
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>
  | Iterable<Uint8Array>

/**
 * Entry descriptor passed to `zip`, `streamZip`, `createZipStream`, or `ZipWriter.add`.
 */
export interface ZipInputEntry {
  /** Entry path inside the archive (validated against Zip Slip rules). */
  name: string
  /** Entry payload. Omit for directory entries or empty files. */
  data?: ZipInputData
  /** Mark as a directory entry (appends `/` if absent; `data` must be empty). */
  isDirectory?: boolean
  /** Compression method for this entry. Defaults to writer default (`'deflate'`). */
  method?: ZipCompressionMethodInput
  /** Last modification timestamp. Defaults to writer `defaultLastModified` or `new Date()`. */
  lastModified?: Date | number
  /** Optional UTF-8 entry comment. */
  comment?: string
  /** Optional external file attributes. */
  externalAttributes?: number
  /**
   * Force ZIP64 header/descriptor fields for this entry.
   *
   * Unknown-length streamed inputs (`ReadableStream`, `AsyncIterable`, `Blob`)
   * default to 32-bit data descriptors unless `localHeaderOffset >= 4 GiB`;
   * set `zip64: true` (or writer `forceZip64: true`) when a streamed entry may
   * exceed 4 GiB.
   */
  zip64?: boolean
  /** Force bit-3 data descriptor even when payload size is known upfront. */
  dataDescriptor?: boolean
}

/**
 * Collection of entries accepted by `zip` and `streamZip`.
 */
export type ZipInputEntries =
  | Iterable<ZipInputEntry>
  | AsyncIterable<ZipInputEntry>
  | Record<string, ZipInputData>

/**
 * Options for writing a ZIP archive (`zip`, `streamZip`, `createZipStream`, `ZipWriter`).
 */
export interface ZipWriteOptions {
  /** Default compression method for non-empty file entries. Default: `'deflate'`. */
  method?: ZipCompressionMethodInput
  /** Pluggable DEFLATE codec. Defaults to Web `CompressionStream('deflate-raw')`. */
  codec?: ZipCodec
  /** Archive-level UTF-8 comment. */
  comment?: string
  /** Default `lastModified` timestamp for entries that omit it. */
  defaultLastModified?: Date | number
  /**
   * Always emit ZIP64 EOCD and ZIP64 entry fields.
   *
   * When `false` (default), ZIP64 is automatically enabled whenever entry
   * counts, known sizes, or offsets exceed 32-bit/16-bit ZIP limits.
   * Unknown-length streamed entries default to 32-bit data descriptors unless
   * `localHeaderOffset >= 4 GiB`; set `forceZip64: true` (or entry
   * `zip64: true`) when a streamed entry may exceed 4 GiB.
   */
  forceZip64?: boolean
  /**
   * Allow case-only or Unicode-normalization variants when checking duplicate
   * entry names during writing. Default: `false`.
   */
  allowCaseCollisions?: boolean
  /** Maximum entry name byte length. Default: `1_024`. */
  maxNameBytes?: number
  /** Maximum comment byte length. Default: `65_535`. */
  maxCommentBytes?: number
  /** Optional `AbortSignal` to cancel writing. */
  signal?: AbortSignal
}
