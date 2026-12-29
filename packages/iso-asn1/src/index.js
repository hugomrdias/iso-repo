/**
 * `iso-asn1`: Fast, strict, zero-dependency isomorphic ASN.1 DER/BER TLV codec.
 *
 * @module
 */

import { Asn1Error } from './errors.js'
import { decodeOid as decodeOidBytes, Tag, TagClass } from './primitives.js'

/**
 * @import { Asn1Node, DecodeOptions } from './types.js'
 */

export { decode, decodeFirst } from './decode.js'
export { encode } from './encode.js'
export { Asn1Error } from './errors.js'
export { CONSTRUCTED_BIT, encodeOid, Tag, TagClass } from './primitives.js'
export {
  asn1BitString,
  asn1Boolean,
  asn1Context,
  asn1GeneralizedTime,
  asn1Ia5String,
  asn1Integer,
  asn1Null,
  asn1OctetString,
  asn1Oid,
  asn1PrintableString,
  asn1Sequence,
  asn1Set,
  asn1UtcTime,
  asn1Utf8String,
  decodeBitString,
  decodeBoolean,
  decodeGeneralizedTime,
  decodeInteger,
  decodeIntegerBytes,
  decodeOctetString,
  decodeString,
  decodeTime,
  decodeUtcTime,
  decodeUtf8String,
  encodeIntegerBytes,
} from './values.js'

/**
 * Decode an ASN.1 `OBJECT IDENTIFIER` node or raw content bytes into a
 * dot-separated OID string (e.g. `'1.2.840.113549.1.1.11'`).
 *
 * @param {Asn1Node | Uint8Array} input
 * @param {number} [offset]
 * @param {number} [end]
 * @returns {string}
 */
export function decodeOid(input, offset, end) {
  if (input instanceof Uint8Array) {
    return decodeOidBytes(input, offset, end)
  }
  if (
    input.tagClass !== TagClass.UNIVERSAL ||
    input.constructed ||
    input.tagNumber !== Tag.OBJECT_IDENTIFIER
  ) {
    throw new Asn1Error(
      'ERR_ASN1_UNEXPECTED_TAG',
      'Expected universal primitive OBJECT IDENTIFIER',
      { offset: input.offset }
    )
  }
  return decodeOidBytes(input.value)
}

/**
 * Strict DER decode options preset (default behavior of `decode()`).
 *
 * Enforces minimal lengths and tags, definite lengths only, canonical
 * BOOLEAN/INTEGER/BIT STRING/OID/UTCTime/GeneralizedTime encodings, valid
 * UTF-8, primitive string types, and canonical `SET` ordering.
 *
 * @type {Readonly<DecodeOptions>}
 */
export const derDecodeOptions = Object.freeze({
  strict: true,
  allowIndefinite: false,
  checkSetOrder: true,
})

/**
 * Permissive BER decode options preset.
 *
 * Allows BER indefinite-length constructed containers, non-minimal lengths,
 * constructed string types, and unsorted `SET` elements while retaining
 * `maxDepth`, `maxNodes`, and `maxBytes` resource limits.
 *
 * @type {Readonly<DecodeOptions>}
 */
export const berDecodeOptions = Object.freeze({
  strict: false,
  allowIndefinite: true,
  checkSetOrder: false,
})
