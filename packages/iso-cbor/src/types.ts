/**
 * Type definitions for `iso-cbor`.
 *
 * @module
 */

/**
 * CBOR major types (0..7) defined in RFC 8949 §3.1.
 */
export type MajorType = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7

/**
 * Structured error codes thrown by {@link CborError}.
 */
export type CborErrorCode =
  | 'ERR_CBOR_TRUNCATED'
  | 'ERR_CBOR_TRAILING_BYTES'
  | 'ERR_CBOR_NON_CANONICAL'
  | 'ERR_CBOR_DUPLICATE_KEY'
  | 'ERR_CBOR_INVALID_UTF8'
  | 'ERR_CBOR_MAX_DEPTH'
  | 'ERR_CBOR_MAX_BYTES'
  | 'ERR_CBOR_INDEFINITE_LENGTH'
  | 'ERR_CBOR_UNSUPPORTED_TYPE'
  | 'ERR_CBOR_INVALID_SIMPLE'
  | 'ERR_CBOR_INVALID_TAG'
  | 'ERR_CBOR_INVALID_BREAK'

/**
 * Map key sorting strategy for deterministic CBOR encoding and verification.
 *
 * - `'bytewise'` — RFC 8949 §4.2.1 Core Deterministic Encoding (lexicographical
 *   order of encoded key bytes; identical to length-first for text-string keys).
 * - `'length-first'` — Legacy RFC 7049 §3.9 / IPLD length-first order (shorter
 *   encoded key first, then bytewise).
 * - `false` — Preserve JS insertion order.
 */
export type SortKeysMode = 'bytewise' | 'length-first' | false

/**
 * Floating-point serialization mode for CBOR encoding.
 *
 * - `'preferred'` — RFC 8949 §4.2.1 shortest lossless IEEE 754 representation
 *   (float16 -> float32 -> float64), with canonical quiet NaN (`0xf97e00`).
 * - `'float64'` — Always encode non-integer floats as 64-bit IEEE 754 (`0xfb`),
 *   as required by DAG-CBOR.
 */
export type FloatEncodingMode = 'preferred' | 'float64'

/**
 * Custom tag decoder callback.
 */
export type TagDecoder<T = unknown> = (value: unknown, tag: number) => T

/**
 * Custom tag encoder callback returning a `{ tag, value }` pair or `undefined`
 * to fall through to default encoding.
 */
export type TagEncoder = (
  value: unknown
) => { tag: number; value: unknown } | undefined

/**
 * Options controlling CBOR encoding.
 */
export interface EncodeOptions {
  /**
   * Map key sort order.
   *
   * @default 'bytewise'
   */
  sortKeys?: SortKeysMode
  /**
   * Float encoding strategy.
   *
   * @default 'preferred'
   */
  floatEncoding?: FloatEncodingMode
  /**
   * Preserve `-0` as float16 `-0.0` (`0xf9 0x80 0x00`, RFC 8949 §4.2.1 CDE).
   * When `false`, `-0` encodes as integer `0x00` (dCBOR / DAG-CBOR).
   *
   * @default true
   */
  preserveNegativeZero?: boolean
  /**
   * Allow encoding `NaN`.
   *
   * @default true
   */
  allowNaN?: boolean
  /**
   * Allow encoding `Infinity` and `-Infinity`.
   *
   * @default true
   */
  allowInfinity?: boolean
  /**
   * Allow encoding `undefined` as CBOR simple value 23 (`0xf7`).
   *
   * @default false
   */
  allowUndefined?: boolean
  /**
   * Reject all floating-point numbers (non-integer numbers, `-0` when preserved,
   * `NaN`, `Infinity`). Useful for integer-only COSE profiles.
   *
   * @default false
   */
  rejectFloats?: boolean
  /**
   * Allow encoding `bigint` values (64-bit ints and RFC 8949 tags 2/3).
   *
   * @default true
   */
  allowBigInt?: boolean
  /**
   * Allow RFC 8949 bignum tags 2/3 for `bigint` values outside `[-2^64, 2^64 - 1]`.
   *
   * @default true
   */
  allowBignumTags?: boolean
  /**
   * Allow encoding JS `Map` instances.
   *
   * @default true
   */
  allowMaps?: boolean
  /**
   * Allow encoding raw `Tag` wrapper instances (does not affect `encodeTag` hooks).
   *
   * @default true
   */
  allowTags?: boolean
  /**
   * Allow encoding unassigned CBOR `Simple` values (`0..19`, `32..255`).
   *
   * @default true
   */
  allowSimpleValues?: boolean
  /**
   * Maximum nesting depth allowed when encoding.
   *
   * @default 128
   */
  maxDepth?: number
  /**
   * Custom encoder hook for user-defined types (e.g. CIDs, Dates).
   */
  encodeTag?: TagEncoder
}

/**
 * Options controlling CBOR decoding.
 */
export interface DecodeOptions {
  /**
   * Decode CBOR maps as JS `Map` instances instead of plain objects.
   *
   * @default false
   */
  useMaps?: boolean
  /**
   * Reject non-minimal integer, length, and tag argument encodings
   * (RFC 8949 §4.2.1 preferred serialization).
   *
   * @default true
   */
  strictIntegers?: boolean
  /**
   * Reject non-preferred float encodings (floats that fit losslessly in a
   * narrower IEEE 754 width, or non-canonical NaN payloads).
   *
   * @default false
   */
  strictFloats?: boolean
  /**
   * Require all floats to be encoded as 64-bit IEEE 754 (`0xfb`), rejecting
   * float16 and float32 (used by strict DAG-CBOR).
   *
   * @default false
   */
  requireFloat64?: boolean
  /**
   * Reject all CBOR float values (major type 7 ai 25/26/27).
   * Useful for profiles where integer-valued floats must not alias integers.
   *
   * @default false
   */
  rejectFloats?: boolean
  /**
   * Reject CBOR floats (float16/32/64) whose decoded value is a JS safe integer
   * (`Number.isSafeInteger(value)`, including `0.0` and `-0.0`).
   *
   * Note that `-0.0` is rejected too, so pair this with
   * `preserveNegativeZero: false` (or `iso-cbor/dag`, which already normalizes
   * `-0` to integer `0`) if round-tripping `-0` through `encode`.
   *
   * @default false
   */
  rejectIntegralFloats?: boolean
  /**
   * Reject duplicate keys in CBOR maps. Error messages never include the
   * untrusted key contents.
   *
   * @default true
   */
  rejectDuplicateKeys?: boolean
  /**
   * Enforce canonical map key ordering on decode (`'bytewise'` or `'length-first'`).
   * Also implies duplicate key rejection in a single pass with zero extra allocations.
   *
   * @default false
   */
  checkCanonicalOrder?: SortKeysMode
  /**
   * Reject invalid UTF-8 sequences in text strings instead of replacing with U+FFFD.
   *
   * @default true
   */
  rejectInvalidUtf8?: boolean
  /**
   * Allow indefinite-length byte strings, text strings, arrays, and maps.
   *
   * @default false
   */
  allowIndefinite?: boolean
  /**
   * Allow CBOR simple value 23 (`undefined`).
   *
   * @default false
   */
  allowUndefined?: boolean
  /**
   * Allow unassigned CBOR simple values (`0..19`, `32..255`) to decode to `Simple`.
   *
   * @default true
   */
  allowSimpleValues?: boolean
  /**
   * Allow `NaN` floats.
   *
   * @default true
   */
  allowNaN?: boolean
  /**
   * Allow `Infinity` and `-Infinity` floats.
   *
   * @default true
   */
  allowInfinity?: boolean
  /**
   * Allow integers outside JS safe integer range to decode as `bigint`, and
   * allow RFC 8949 bignum tags 2/3.
   *
   * @default true
   */
  allowBigInt?: boolean
  /**
   * Decode RFC 8949 tags 2 and 3 automatically to `bigint`.
   *
   * @default true
   */
  decodeBignumTags?: boolean
  /**
   * Maximum container/tag nesting depth before throwing `ERR_CBOR_MAX_DEPTH`.
   *
   * @default 128
   */
  maxDepth?: number
  /**
   * Custom decoders keyed by CBOR tag number.
   */
  tags?: Record<number, TagDecoder>
  /**
   * Whether tags without a registered handler in `tags` are wrapped in `Tag`
   * (when `true`) or rejected with `ERR_CBOR_INVALID_TAG` (when `false`).
   *
   * @default true
   */
  allowUnknownTags?: boolean
  /**
   * Copy decoded byte strings instead of returning a `subarray` view when the
   * underlying `ArrayBuffer` is more than this multiple of the slice length.
   * Set to `0` to always copy, or `Infinity` to always return zero-copy views.
   *
   * @default 8
   */
  maxRetainedBufferRatio?: number
}

/**
 * Options for {@link CborScanner} and {@link scanCborEnd}.
 */
export interface ScannerOptions {
  /**
   * Maximum CBOR nesting depth (arrays, maps, tags).
   *
   * @default 128
   */
  maxDepth?: number
  /**
   * Maximum total byte length of the scanned CBOR item.
   *
   * @default Infinity
   */
  maxBytes?: number
  /**
   * Allow indefinite-length containers and strings.
   *
   * @default false
   */
  allowIndefinite?: boolean
  /**
   * Reject non-minimal integer/length encodings while scanning.
   *
   * @default false
   */
  strictIntegers?: boolean
}

/**
 * Result of pushing a chunk into {@link CborScanner.update}.
 */
export type ScanStepResult =
  | {
      readonly done: false
      readonly totalBytes: number
    }
  | {
      readonly done: true
      /** Number of bytes consumed from the chunk passed to `update()`. */
      readonly bytesConsumed: number
      /** Total bytes of the complete CBOR item across all chunks. */
      readonly totalBytes: number
    }

/**
 * Structural shape accepted as a CID link by `iso-cbor/dag` (compatible with
 * `multiformats` `CID`, `@filecoin-project/unixfs` `Cid`, and {@link CidLink}).
 */
export interface CidLike {
  readonly bytes: Uint8Array
}

/**
 * Options for `iso-cbor/dag` encode/decode.
 */
export interface DagCborEncodeOptions {
  /**
   * Maximum nesting depth allowed when encoding.
   *
   * @default 128
   */
  maxDepth?: number
  /**
   * Custom predicate/extractor for CID values. Defaults to checking
   * `CidLink` instances and objects with `asCID` + `bytes` (`multiformats` `CID`).
   */
  encodeCid?: (value: unknown) => Uint8Array | undefined
}

/**
 * Options for `iso-cbor/dag` decode.
 */
export interface DagCborDecodeOptions<TCid = CidLike> {
  /**
   * Enforce strict canonical DAG-CBOR on decode (canonical map key order,
   * minimal integers, float64-only floats).
   *
   * @default true
   */
  strict?: boolean
  /**
   * Maximum nesting depth allowed when decoding.
   *
   * @default 128
   */
  maxDepth?: number
  /**
   * Custom factory for decoded Tag 42 CID bytes (without the leading `0x00`
   * identity multibase byte). Defaults to returning a {@link CidLink}.
   */
  decodeCid?: (bytes: Uint8Array) => TCid
  /**
   * Allow integers outside JS safe integer range to decode as `bigint`.
   *
   * @default true
   */
  allowBigInt?: boolean
  /**
   * Reject float64 values that are JS safe integers (`Number.isSafeInteger`,
   * including `0.0` and `-0.0`) so decoded values cannot alias integer encodings
   * on re-encode.
   *
   * @default false
   */
  rejectIntegralFloats?: boolean
}
