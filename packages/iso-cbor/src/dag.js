/**
 * Strict IPLD DAG-CBOR codec (`0x71`), zero external dependencies.
 *
 * Enforces the IPLD DAG-CBOR specification:
 * - Canonical map key order (UTF-8 byte length first, then bytewise — identical
 *   to RFC 8949 bytewise order for text-string keys).
 * - Definite lengths only; minimal integer encodings.
 * - All floats encoded as 64-bit IEEE 754 (`0xfb`); `NaN` and `±Infinity`
 *   rejected on both encode and decode; `-0` encoded as `0x00`.
 * - `undefined` rejected.
 * - Only CBOR Tag 42 (CID link) permitted, wrapping `bstr(0x00 || cidBytes)`.
 *
 * Works with `multiformats` `CID` objects (or any `{ bytes: Uint8Array }` via
 * `encodeCid` / `decodeCid`) without depending on `multiformats`.
 *
 * @see https://ipld.io/specs/codecs/dag-cbor/spec/
 * @module
 */

import {
  decode as coreDecode,
  decodeFirst as coreDecodeFirst,
} from './decode.js'
import { encode as coreEncode } from './encode.js'
import { CborError } from './errors.js'

/**
 * @import { CidLike, DagCborDecodeOptions, DagCborEncodeOptions, DecodeOptions, EncodeOptions } from './types.js'
 */

/** Multicodec name for DAG-CBOR. */
export const name = 'dag-cbor'

/** Multicodec code for DAG-CBOR (`0x71`). */
export const code = 0x71

/** CBOR tag number for IPLD CID links (Tag 42). */
export const CID_TAG = 42

/**
 * Lightweight, zero-dependency wrapper representing a decoded DAG-CBOR Tag 42
 * CID link when no custom `decodeCid` factory is supplied.
 */
export class CidLink {
  /** @type {Uint8Array} */
  bytes

  /**
   * @param {Uint8Array} bytes - Raw CID bytes (without the Tag 42 `0x00` multibase prefix).
   */
  constructor(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      throw new CborError('invalid-tag', 'CID link bytes must be non-empty')
    }
    this.bytes = bytes
  }
}

/**
 * Type guard for {@link CidLink}.
 *
 * @param {unknown} value
 * @returns {value is CidLink}
 */
export function isCidLink(value) {
  return value instanceof CidLink
}

/**
 * Default CID extractor accepting {@link CidLink} and `multiformats`-compatible
 * `CID` objects (`'asCID' in value && value.bytes instanceof Uint8Array`).
 *
 * @param {unknown} value
 * @returns {Uint8Array | undefined}
 */
function defaultEncodeCid(value) {
  if (value instanceof CidLink) {
    return value.bytes
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    'asCID' in value &&
    /** @type {{ asCID?: unknown }} */ (value).asCID !== null &&
    /** @type {{ asCID?: unknown }} */ (value).asCID !== undefined &&
    'bytes' in value &&
    /** @type {{ bytes?: unknown }} */ (value).bytes instanceof Uint8Array
  ) {
    return /** @type {CidLike} */ (value).bytes
  }
  return undefined
}

/**
 * Build core `EncodeOptions` for DAG-CBOR.
 *
 * @param {DagCborEncodeOptions | undefined} options
 * @returns {EncodeOptions}
 */
function makeDagEncodeOptions(options) {
  const extractCid = options?.encodeCid ?? defaultEncodeCid
  return {
    sortKeys: 'bytewise',
    floatEncoding: 'float64',
    preserveNegativeZero: false,
    allowNaN: false,
    allowInfinity: false,
    allowUndefined: false,
    allowBigInt: true,
    allowBignumTags: false,
    allowMaps: false,
    allowTags: false,
    allowSimpleValues: false,
    maxDepth: options?.maxDepth ?? 128,
    encodeTag: (val) => {
      const cidBytes = extractCid(val)
      if (cidBytes === undefined) return undefined
      if (cidBytes.length === 0) {
        throw new CborError('invalid-tag', 'CID link bytes must be non-empty')
      }
      const tagged = new Uint8Array(cidBytes.length + 1)
      tagged[0] = 0x00
      tagged.set(cidBytes, 1)
      return { tag: CID_TAG, value: tagged }
    },
  }
}

/**
 * Build core `DecodeOptions` for DAG-CBOR.
 *
 * @template [TCid=CidLink]
 * @param {DagCborDecodeOptions<TCid> | undefined} options
 * @returns {DecodeOptions}
 */
function makeDagDecodeOptions(options) {
  const strict = options?.strict ?? true
  const decodeCid =
    options?.decodeCid ??
    /** @type {(bytes: Uint8Array) => TCid} */ (
      (bytes) => /** @type {unknown} */ (new CidLink(bytes))
    )

  return {
    useMaps: false,
    strictIntegers: strict,
    strictFloats: false,
    requireFloat64: strict,
    rejectFloats: false,
    rejectIntegralFloats: options?.rejectIntegralFloats ?? false,
    rejectDuplicateKeys: true,
    checkCanonicalOrder: strict ? 'bytewise' : false,
    rejectInvalidUtf8: true,
    allowIndefinite: false,
    allowUndefined: false,
    allowSimpleValues: false,
    allowNaN: false,
    allowInfinity: false,
    allowBigInt: options?.allowBigInt ?? true,
    decodeBignumTags: false,
    allowUnknownTags: false,
    maxDepth: options?.maxDepth ?? 128,
    tags: {
      [CID_TAG]: (val) => {
        if (!(val instanceof Uint8Array) || val.length < 2) {
          throw new CborError(
            'invalid-tag',
            'DAG-CBOR tag 42 must wrap a non-empty byte string with 0x00 prefix'
          )
        }
        if (val[0] !== 0x00) {
          throw new CborError(
            'invalid-tag',
            'DAG-CBOR tag 42 byte string must begin with 0x00 identity multibase prefix'
          )
        }
        const cidBytes = new Uint8Array(val.length - 1)
        cidBytes.set(val.subarray(1))
        return decodeCid(cidBytes)
      },
    },
  }
}

/** @type {Readonly<EncodeOptions>} */
const DEFAULT_DAG_ENCODE_OPTIONS = Object.freeze(
  makeDagEncodeOptions(undefined)
)
/** @type {Readonly<DecodeOptions>} */
const DEFAULT_DAG_DECODE_OPTIONS = Object.freeze(
  makeDagDecodeOptions(undefined)
)

/**
 * Encode a value as canonical IPLD DAG-CBOR.
 *
 * @param {unknown} value
 * @param {DagCborEncodeOptions} [options]
 * @returns {Uint8Array}
 */
export function encode(value, options) {
  return coreEncode(
    value,
    options === undefined
      ? DEFAULT_DAG_ENCODE_OPTIONS
      : makeDagEncodeOptions(options)
  )
}

/**
 * Decode a canonical IPLD DAG-CBOR value.
 *
 * @template [T=unknown]
 * @template [TCid=CidLink]
 * @param {Uint8Array} bytes
 * @param {DagCborDecodeOptions<TCid>} [options]
 * @returns {T}
 */
export function decode(bytes, options) {
  return coreDecode(
    bytes,
    options === undefined
      ? DEFAULT_DAG_DECODE_OPTIONS
      : makeDagDecodeOptions(options)
  )
}

/**
 * Decode the first canonical IPLD DAG-CBOR value from `bytes`, returning
 * `[value, bytesRead]`.
 *
 * @template [T=unknown]
 * @template [TCid=CidLink]
 * @param {Uint8Array} bytes
 * @param {DagCborDecodeOptions<TCid>} [options]
 * @returns {[T, number]}
 */
export function decodeFirst(bytes, options) {
  return coreDecodeFirst(
    bytes,
    options === undefined
      ? DEFAULT_DAG_DECODE_OPTIONS
      : makeDagDecodeOptions(options)
  )
}
