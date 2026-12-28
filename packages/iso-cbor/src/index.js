/**
 * `iso-cbor`: Fast, strict, zero-dependency isomorphic CBOR (RFC 8949).
 *
 * @module
 */

export { decode, decodeFirst, decodeSequence } from './decode.js'
export { encode } from './encode.js'
export { CborError } from './errors.js'
export { Simple, Tag } from './values.js'

/**
 * @import { DecodeOptions, EncodeOptions } from './types.js'
 */

/**
 * RFC 8949 §4.2.1 Core Deterministic Encoding (CDE) encode options.
 *
 * @type {Readonly<EncodeOptions>}
 */
export const cdeEncodeOptions = Object.freeze({
  sortKeys: 'bytewise',
  floatEncoding: 'preferred',
  preserveNegativeZero: true,
  allowNaN: true,
  allowInfinity: true,
  allowUndefined: false,
  allowBigInt: true,
  allowBignumTags: true,
})

/**
 * RFC 8949 §4.2.1 Core Deterministic Encoding (CDE) strict decode options.
 *
 * Enforces minimal integers, preferred float widths, canonical NaN, canonical
 * bytewise map key order, no duplicates, valid UTF-8, and definite lengths only.
 *
 * @type {Readonly<DecodeOptions>}
 */
export const cdeDecodeOptions = Object.freeze({
  strictIntegers: true,
  strictFloats: true,
  rejectDuplicateKeys: true,
  checkCanonicalOrder: 'bytewise',
  rejectInvalidUtf8: true,
  allowIndefinite: false,
  allowUndefined: false,
})

/**
 * Strict COSE / WebAuthn / Filecoin Encryption Envelope encode options.
 *
 * Deterministic RFC 8949 bytewise key order, integer-only (rejects floats),
 * no `undefined`, no `bigint` outside safe range.
 *
 * @type {Readonly<EncodeOptions>}
 */
export const coseEncodeOptions = Object.freeze({
  sortKeys: 'bytewise',
  rejectFloats: true,
  allowNaN: false,
  allowInfinity: false,
  allowUndefined: false,
  allowBigInt: false,
})

/**
 * Strict COSE / WebAuthn / Filecoin Encryption Envelope decode options.
 *
 * Preserves negative integer labels via `Map` (`useMaps: true`), rejects
 * duplicate keys, non-minimal integers, floats (preventing integer/float
 * aliasing), indefinite lengths, `undefined`, invalid UTF-8, and unsafe BigInts.
 *
 * @type {Readonly<DecodeOptions>}
 */
export const coseDecodeOptions = Object.freeze({
  useMaps: true,
  strictIntegers: true,
  rejectFloats: true,
  rejectDuplicateKeys: true,
  rejectInvalidUtf8: true,
  allowIndefinite: false,
  allowUndefined: false,
  allowBigInt: false,
})

/**
 * Permissive RFC 8949 decode options supporting indefinite-length containers
 * and strings, non-minimal integers, `undefined`, and `Simple` values while
 * still retaining `maxDepth` DoS protection.
 *
 * @type {Readonly<DecodeOptions>}
 */
export const permissiveDecodeOptions = Object.freeze({
  strictIntegers: false,
  strictFloats: false,
  rejectDuplicateKeys: false,
  checkCanonicalOrder: false,
  rejectInvalidUtf8: false,
  allowIndefinite: true,
  allowUndefined: true,
  allowNaN: true,
  allowInfinity: true,
  allowBigInt: true,
  allowUnknownTags: true,
})
