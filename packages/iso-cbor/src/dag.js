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

import { decodeResolved } from './decode.js'
import { encodeResolved } from './encode.js'
import { CborError } from './errors.js'

/**
 * @import { CidLike, DagCborDecodeOptions, DagCborEncodeOptions } from './types.js'
 * @import { ResolvedDecodeConfig } from './decode.js'
 * @import { ResolvedEncodeConfig } from './encode.js'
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
      throw new CborError(
        'ERR_CBOR_INVALID_TAG',
        'CID link bytes must be non-empty'
      )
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
 * `CID` objects (`asCID != null && bytes instanceof Uint8Array`).
 *
 * @param {unknown} value
 * @returns {Uint8Array | undefined}
 */
function defaultEncodeCid(value) {
  if (value instanceof CidLink) {
    return value.bytes
  }
  const candidate = /** @type {{ asCID?: unknown, bytes?: unknown }} */ (value)
  if (
    candidate.asCID !== undefined &&
    candidate.asCID !== null &&
    candidate.bytes instanceof Uint8Array
  ) {
    return /** @type {CidLike} */ (candidate).bytes
  }
  return undefined
}

/**
 * Default CID factory returning a {@link CidLink}.
 *
 * @param {Uint8Array} bytes
 * @returns {CidLink}
 */
function defaultDecodeCid(bytes) {
  return new CidLink(bytes)
}

/**
 * Build a resolved core encoder config for DAG-CBOR.
 *
 * @param {DagCborEncodeOptions | undefined} options
 * @returns {ResolvedEncodeConfig}
 */
function makeDagEncodeConfig(options) {
  return {
    sortKeys: 'bytewise',
    floatEncoding: 'float64',
    preserveNegativeZero: false,
    allowNaN: false,
    allowInfinity: false,
    allowUndefined: false,
    rejectFloats: false,
    allowBigInt: true,
    allowBignumTags: false,
    allowMaps: false,
    allowTags: false,
    allowSimpleValues: false,
    maxDepth: options?.maxDepth ?? 128,
    encodeTag: undefined,
    encodeCid: options?.encodeCid ?? defaultEncodeCid,
  }
}

/**
 * Build a resolved core decoder config for DAG-CBOR.
 *
 * @template [TCid=CidLink]
 * @param {DagCborDecodeOptions<TCid> | undefined} options
 * @returns {ResolvedDecodeConfig}
 */
function makeDagDecodeConfig(options) {
  const strict = options?.strict ?? true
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
    maxDepth: options?.maxDepth ?? 128,
    tags: undefined,
    decodeCid: options?.decodeCid ?? defaultDecodeCid,
    allowUnknownTags: false,
    maxRetainedBufferRatio: 8,
  }
}

/** @type {ResolvedEncodeConfig} */
const DEFAULT_DAG_ENCODE_CONFIG = Object.freeze(makeDagEncodeConfig(undefined))
/** @type {ResolvedDecodeConfig} */
const DEFAULT_DAG_DECODE_CONFIG = Object.freeze(makeDagDecodeConfig(undefined))

/** @type {WeakMap<DagCborEncodeOptions, ResolvedEncodeConfig>} */
const encodeConfigCache = new WeakMap()
/** @type {WeakMap<DagCborDecodeOptions<any>, ResolvedDecodeConfig>} */
const decodeConfigCache = new WeakMap()

/**
 * @param {DagCborEncodeOptions | undefined} options
 * @returns {ResolvedEncodeConfig}
 */
function resolveDagEncodeConfig(options) {
  if (options === undefined || options === null) {
    return DEFAULT_DAG_ENCODE_CONFIG
  }
  const cached = encodeConfigCache.get(options)
  if (cached !== undefined) return cached
  const cfg = makeDagEncodeConfig(options)
  if (Object.isFrozen(options)) {
    encodeConfigCache.set(options, cfg)
  }
  return cfg
}

/**
 * @template [TCid=CidLink]
 * @param {DagCborDecodeOptions<TCid> | undefined} options
 * @returns {ResolvedDecodeConfig}
 */
function resolveDagDecodeConfig(options) {
  if (options === undefined || options === null) {
    return DEFAULT_DAG_DECODE_CONFIG
  }
  const cached = decodeConfigCache.get(options)
  if (cached !== undefined) return cached
  const cfg = makeDagDecodeConfig(options)
  if (Object.isFrozen(options)) {
    decodeConfigCache.set(options, cfg)
  }
  return cfg
}

/**
 * Encode a value as canonical IPLD DAG-CBOR.
 *
 * @param {unknown} value
 * @param {DagCborEncodeOptions} [options]
 * @returns {Uint8Array}
 */
export function encode(value, options) {
  return encodeResolved(value, resolveDagEncodeConfig(options))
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
  return decodeResolved(bytes, resolveDagDecodeConfig(options), true)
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
  return decodeResolved(bytes, resolveDagDecodeConfig(options), false)
}
