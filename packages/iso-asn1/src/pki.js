/**
 * Typed SPKI, PKCS#8, ECDSA DER ↔ P1363 signature conversion, and read-only
 * X.509 Certificate & PKCS#10 CSR parsing (`iso-asn1/pki`).
 *
 * @module
 */

import { decode } from './decode.js'
import { encode } from './encode.js'
import { Asn1Error } from './errors.js'
import {
  compareSlices,
  decodeOid,
  lengthByteLength,
  Tag,
  TagClass,
  writeLength,
} from './primitives.js'
import {
  asn1BitString,
  asn1Context,
  asn1Integer,
  asn1Null,
  asn1OctetString,
  asn1Oid,
  asn1Sequence,
  bytesToHex,
  decodeBitString,
  decodeBoolean,
  decodeInteger,
  decodeOctetString,
  decodeString,
  decodeTime,
} from './values.js'

/**
 * @import {
 *   AlgorithmIdentifier,
 *   Asn1ErrorCode,
 *   Asn1Node,
 *   Asn1NodeInput,
 *   BasicConstraints,
 *   CsrAttribute,
 *   DecodeOptions,
 *   DistinguishedName,
 *   KeyUsageName,
 *   Pkcs8Info,
 *   Pkcs8Input,
 *   RdnAttribute,
 *   SpkiInfo,
 *   SpkiInput,
 *   SubjectAltName,
 *   X509Certificate,
 *   X509Csr,
 *   X509Extension,
 * } from './types.js'
 */

/** Common PKI, X.509, X.500, and cryptographic OIDs. */
export const Oid = Object.freeze({
  RSA_ENCRYPTION: '1.2.840.113549.1.1.1',
  RSASSA_PSS: '1.2.840.113549.1.1.10',
  EC_PUBLIC_KEY: '1.2.840.10045.2.1',
  ED25519: '1.3.101.112',
  ED448: '1.3.101.113',
  X25519: '1.3.101.110',
  X448: '1.3.101.111',

  P256: '1.2.840.10045.3.1.7',
  P384: '1.3.132.0.34',
  P521: '1.3.132.0.35',
  SECP256K1: '1.3.132.0.10',

  SHA1_WITH_RSA: '1.2.840.113549.1.1.5',
  SHA256_WITH_RSA: '1.2.840.113549.1.1.11',
  SHA384_WITH_RSA: '1.2.840.113549.1.1.12',
  SHA512_WITH_RSA: '1.2.840.113549.1.1.13',
  ECDSA_WITH_SHA1: '1.2.840.10045.4.1',
  ECDSA_WITH_SHA256: '1.2.840.10045.4.3.2',
  ECDSA_WITH_SHA384: '1.2.840.10045.4.3.3',
  ECDSA_WITH_SHA512: '1.2.840.10045.4.3.4',

  SHA1: '1.3.14.3.2.26',
  SHA256: '2.16.840.1.101.3.4.2.1',
  SHA384: '2.16.840.1.101.3.4.2.2',
  SHA512: '2.16.840.1.101.3.4.2.3',

  CN: '2.5.4.3',
  SERIAL_NUMBER: '2.5.4.5',
  C: '2.5.4.6',
  L: '2.5.4.7',
  ST: '2.5.4.8',
  O: '2.5.4.10',
  OU: '2.5.4.11',
  DC: '0.9.2342.19200300.100.1.25',
  EMAIL: '1.2.840.113549.1.9.1',

  SUBJECT_KEY_IDENTIFIER: '2.5.29.14',
  KEY_USAGE: '2.5.29.15',
  SUBJECT_ALT_NAME: '2.5.29.17',
  BASIC_CONSTRAINTS: '2.5.29.19',
  AUTHORITY_KEY_IDENTIFIER: '2.5.29.35',
  EXT_KEY_USAGE: '2.5.29.37',
  EXTENSION_REQUEST: '1.2.840.113549.1.9.14',
})

/** @type {Record<string, string>} */
const DN_SHORT_NAMES = Object.freeze({
  [Oid.CN]: 'CN',
  [Oid.SERIAL_NUMBER]: 'serialNumber',
  [Oid.C]: 'C',
  [Oid.L]: 'L',
  [Oid.ST]: 'ST',
  [Oid.O]: 'O',
  [Oid.OU]: 'OU',
  [Oid.DC]: 'DC',
  [Oid.EMAIL]: 'emailAddress',
})

/** @type {Record<string, 'commonName' | 'organization' | 'organizationalUnit' | 'country' | 'locality' | 'state'>} */
const DN_FIELD_KEYS = Object.freeze({
  [Oid.CN]: 'commonName',
  [Oid.O]: 'organization',
  [Oid.OU]: 'organizationalUnit',
  [Oid.C]: 'country',
  [Oid.L]: 'locality',
  [Oid.ST]: 'state',
})

/** @type {readonly KeyUsageName[]} */
const KEY_USAGE_NAMES = Object.freeze([
  'digitalSignature',
  'nonRepudiation',
  'keyEncipherment',
  'dataEncipherment',
  'keyAgreement',
  'keyCertSign',
  'cRLSign',
  'encipherOnly',
  'decipherOnly',
])

/** Bitmask of universal string tag numbers handled by `decodeString()`. */
const STRING_TAG_MASK =
  (1 << Tag.UTF8_STRING) |
  (1 << Tag.NUMERIC_STRING) |
  (1 << Tag.PRINTABLE_STRING) |
  (1 << Tag.T61_STRING) |
  (1 << Tag.VIDEOTEX_STRING) |
  (1 << Tag.IA5_STRING) |
  (1 << Tag.GRAPHIC_STRING) |
  (1 << Tag.VISIBLE_STRING) |
  (1 << Tag.GENERAL_STRING) |
  (1 << Tag.UNIVERSAL_STRING) |
  (1 << Tag.BMP_STRING)

/**
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} source
 * @param {Asn1Node} node
 * @returns {Uint8Array<T>}
 */
function sliceRaw(source, node) {
  return source.subarray(node.offset, node.offset + node.byteLength)
}

/**
 * @param {Asn1Node} node
 * @param {number} tagNumber
 * @param {boolean} [constructed]
 * @returns {boolean}
 */
function isUniversal(node, tagNumber, constructed = false) {
  return (
    node.tagClass === TagClass.UNIVERSAL &&
    node.constructed === constructed &&
    node.tagNumber === tagNumber
  )
}

/**
 * @param {Asn1Node} node
 * @param {number} tagNumber
 * @returns {boolean}
 */
function isContext(node, tagNumber) {
  return node.tagClass === TagClass.CONTEXT && node.tagNumber === tagNumber
}

/**
 * Assert `node` is a constructed container with `(tagClass, tagNumber)` and
 * optional child-count bounds `[minLen, maxLen]`.
 *
 * @param {Asn1Node} node
 * @param {number} tagClass
 * @param {number} tagNumber
 * @param {Asn1ErrorCode} code
 * @param {string} label
 * @param {number} [minLen]
 * @param {number} [maxLen]
 * @returns {Asn1Node[]}
 */
function expectContainer(
  node,
  tagClass,
  tagNumber,
  code,
  label,
  minLen = 0,
  maxLen = Number.POSITIVE_INFINITY
) {
  if (
    node.tagClass !== tagClass ||
    !node.constructed ||
    node.tagNumber !== tagNumber ||
    node.children === undefined
  ) {
    throw new Asn1Error(code, `Expected ${label}`, { offset: node.offset })
  }
  const len = node.children.length
  if (len < minLen || len > maxLen) {
    throw new Asn1Error(code, `Invalid ${label} element count`, {
      offset: node.offset,
    })
  }
  return node.children
}

/**
 * @param {Asn1Node} node
 * @param {Asn1ErrorCode} code
 * @param {string} label
 * @param {number} [minLen]
 * @param {number} [maxLen]
 * @returns {Asn1Node[]}
 */
function expectSeq(node, code, label, minLen, maxLen) {
  return expectContainer(
    node,
    TagClass.UNIVERSAL,
    Tag.SEQUENCE,
    code,
    label,
    minLen,
    maxLen
  )
}

/**
 * @param {Asn1Node} node
 * @param {Asn1ErrorCode} code
 * @param {string} label
 * @returns {string}
 */
function readOidNode(node, code, label) {
  if (!isUniversal(node, Tag.OBJECT_IDENTIFIER)) {
    throw new Asn1Error(code, `Expected OID for ${label}`, {
      offset: node.offset,
    })
  }
  return decodeOid(node.value)
}

/**
 * Decode a BIT STRING requiring 0 unused bits.
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Asn1Node | Uint8Array} input
 * @param {Asn1ErrorCode} code
 * @param {string} label
 * @param {boolean} [strict]
 * @returns {Uint8Array<T>}
 */
function readAlignedBitString(input, code, label, strict = true) {
  const bs = decodeBitString(input, { strict })
  if (bs.unusedBits !== 0) {
    throw new Asn1Error(code, `${label} BIT STRING must have 0 unused bits`, {
      offset: input instanceof Uint8Array ? 0 : input.offset,
    })
  }
  return /** @type {Uint8Array<T>} */ (bs.bytes)
}

/**
 * Verify children of a schema-known `SET OF` are sorted in canonical DER octet order.
 *
 * @param {Uint8Array} source
 * @param {readonly Asn1Node[]} children
 */
function assertCanonicalSetOfOrder(source, children) {
  for (let i = 1; i < children.length; i++) {
    const a = children[i - 1]
    const b = children[i]
    if (
      compareSlices(
        source,
        a.offset,
        a.byteLength,
        source,
        b.offset,
        b.byteLength
      ) > 0
    ) {
      throw new Asn1Error(
        'ERR_ASN1_NON_CANONICAL_SET_ORDER',
        'DER SET OF not in canonical order',
        { offset: b.offset }
      )
    }
  }
}

/**
 * Read a small non-negative PKI version INTEGER strictly (rejecting ENUMERATED & oversized values in O(1)).
 *
 * @param {Asn1Node} node
 * @param {Asn1ErrorCode} code
 * @param {number} maxVersion
 * @param {string} label
 * @returns {number}
 */
function readPkiVersion(node, code, maxVersion, label) {
  if (!isUniversal(node, Tag.INTEGER)) {
    throw new Asn1Error(code, `${label} version must be INTEGER`, {
      offset: node.offset,
    })
  }
  if (node.value.length !== 1 || node.value[0] > maxVersion) {
    throw new Asn1Error(code, `Unsupported ${label} version`, {
      offset: node.offset,
    })
  }
  return node.value[0]
}

/**
 * @param {Asn1Node} node
 * @param {Asn1ErrorCode} code
 * @returns {AlgorithmIdentifier}
 */
function parseAlgorithmIdentifier(node, code) {
  const ch = expectSeq(node, code, 'AlgorithmIdentifier', 1, 2)
  const algorithm = readOidNode(ch[0], code, 'AlgorithmIdentifier')
  return ch.length === 2 ? { algorithm, parameters: ch[1] } : { algorithm }
}

/**
 * @param {string | { algorithm: string, parameters?: Asn1NodeInput }} algInput
 * @param {string | undefined} namedCurve
 * @param {Asn1ErrorCode} code
 * @returns {Asn1NodeInput}
 */
function buildAlgorithmIdentifierNode(algInput, namedCurve, code) {
  const algorithm = typeof algInput === 'string' ? algInput : algInput.algorithm
  const params = typeof algInput === 'string' ? undefined : algInput.parameters
  /** @type {Asn1NodeInput[]} */
  const fields = [asn1Oid(algorithm)]

  if (params !== undefined) {
    fields.push(params)
  } else if (algorithm === Oid.RSA_ENCRYPTION) {
    fields.push(asn1Null())
  } else if (algorithm === Oid.EC_PUBLIC_KEY) {
    if (namedCurve === undefined) {
      throw new Asn1Error(code, 'EC key requires namedCurve or parameters')
    }
    fields.push(asn1Oid(namedCurve))
  }
  return asn1Sequence(fields)
}

/**
 * @param {AlgorithmIdentifier} alg
 * @returns {string | undefined}
 */
function extractNamedCurve(alg) {
  return alg.algorithm === Oid.EC_PUBLIC_KEY &&
    alg.parameters !== undefined &&
    isUniversal(alg.parameters, Tag.OBJECT_IDENTIFIER)
    ? decodeOid(alg.parameters.value)
    : undefined
}

/**
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Asn1Node} node
 * @param {Uint8Array<T>} source
 * @param {Asn1ErrorCode} code
 * @returns {SpkiInfo<T>}
 */
function parseSpkiNode(node, source, code) {
  const ch = expectSeq(node, code, 'SubjectPublicKeyInfo', 2, 2)
  const algorithm = parseAlgorithmIdentifier(ch[0], code)
  const publicKey = /** @type {Uint8Array<T>} */ (
    readAlignedBitString(ch[1], code, 'SubjectPublicKeyInfo')
  )
  const namedCurve = extractNamedCurve(algorithm)
  /** @type {SpkiInfo<T>} */
  const info = { algorithm, publicKey, raw: sliceRaw(source, node) }
  if (namedCurve !== undefined) {
    info.namedCurve = namedCurve
  }
  return info
}

/**
 * Decode a DER-encoded `SubjectPublicKeyInfo` (SPKI, RFC 5280 §4.1).
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} der
 * @param {DecodeOptions} [options]
 * @returns {SpkiInfo<T>}
 */
export function decodeSpki(der, options) {
  return parseSpkiNode(decode(der, options), der, 'ERR_ASN1_INVALID_SPKI')
}

/**
 * Encode a `SubjectPublicKeyInfo` (SPKI) into canonical DER bytes.
 *
 * @param {SpkiInput} input
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encodeSpki(input) {
  if (
    input === null ||
    typeof input !== 'object' ||
    !(input.publicKey instanceof Uint8Array)
  ) {
    throw new Asn1Error('ERR_ASN1_INVALID_SPKI', 'Invalid SPKI input')
  }
  return encode(
    asn1Sequence([
      buildAlgorithmIdentifierNode(
        input.algorithm,
        input.namedCurve,
        'ERR_ASN1_INVALID_SPKI'
      ),
      asn1BitString(input.publicKey, 0),
    ])
  )
}

/**
 * Decode a DER-encoded PKCS#8 `PrivateKeyInfo` / RFC 5958 `OneAsymmetricKey`.
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} der
 * @param {DecodeOptions} [options]
 * @returns {Pkcs8Info<T>}
 */
export function decodePkcs8(der, options) {
  const strict = options?.strict ?? true
  const checkSetOrder = options?.checkSetOrder ?? strict
  const ch = expectSeq(
    decode(der, options),
    'ERR_ASN1_INVALID_PKCS8',
    'PrivateKeyInfo',
    3,
    5
  )

  const version = /** @type {0 | 1} */ (
    readPkiVersion(ch[0], 'ERR_ASN1_INVALID_PKCS8', 1, 'PrivateKeyInfo')
  )
  const algorithm = parseAlgorithmIdentifier(ch[1], 'ERR_ASN1_INVALID_PKCS8')
  const privateKey = /** @type {Uint8Array<T>} */ (
    decodeOctetString(ch[2], { strict })
  )
  const namedCurve = extractNamedCurve(algorithm)

  /** @type {Pkcs8Info<T>} */
  const info = { version, algorithm, privateKey, raw: der }
  if (namedCurve !== undefined) {
    info.namedCurve = namedCurve
  }

  let idx = 3
  if (idx < ch.length && isContext(ch[idx], 0)) {
    const attrs = expectContainer(
      ch[idx],
      TagClass.CONTEXT,
      0,
      'ERR_ASN1_INVALID_PKCS8',
      'PrivateKeyInfo attributes [0]'
    )
    if (checkSetOrder && attrs.length >= 2) {
      assertCanonicalSetOfOrder(der, attrs)
    }
    info.attributes = attrs
    idx++
  }

  if (idx < ch.length && isContext(ch[idx], 1)) {
    if (version !== 1 || ch[idx].constructed) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_PKCS8',
        'Invalid PrivateKeyInfo publicKey [1]',
        { offset: ch[idx].offset }
      )
    }
    info.publicKey = /** @type {Uint8Array<T>} */ (
      readAlignedBitString(
        ch[idx].value,
        'ERR_ASN1_INVALID_PKCS8',
        'PrivateKeyInfo publicKey [1]'
      )
    )
    idx++
  }

  if (idx !== ch.length) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_PKCS8',
      'Unexpected element in PrivateKeyInfo',
      { offset: ch[idx].offset }
    )
  }
  return info
}

/**
 * Encode a PKCS#8 `PrivateKeyInfo` / RFC 5958 `OneAsymmetricKey` into canonical DER bytes.
 *
 * @param {Pkcs8Input} input
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encodePkcs8(input) {
  if (
    input === null ||
    typeof input !== 'object' ||
    !(input.privateKey instanceof Uint8Array)
  ) {
    throw new Asn1Error('ERR_ASN1_INVALID_PKCS8', 'Invalid PKCS#8 input')
  }

  const version = input.version ?? (input.publicKey === undefined ? 0 : 1)
  if (
    (version !== 0 && version !== 1) ||
    (version === 0 && input.publicKey !== undefined)
  ) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_PKCS8',
      'Invalid PrivateKeyInfo version'
    )
  }

  /** @type {Asn1NodeInput[]} */
  const fields = [
    asn1Integer(version),
    buildAlgorithmIdentifierNode(
      input.algorithm,
      input.namedCurve,
      'ERR_ASN1_INVALID_PKCS8'
    ),
    asn1OctetString(input.privateKey),
  ]

  if (input.attributes !== undefined) {
    if (input.attributes.length >= 2) {
      const encAttrs = input.attributes.map((attr) => encode(attr))
      encAttrs.sort((a, b) => compareSlices(a, 0, a.length, b, 0, b.length))
      let total = 0
      for (let i = 0; i < encAttrs.length; i++) {
        total += encAttrs[i].length
      }
      const joined = new Uint8Array(total)
      let pos = 0
      for (let i = 0; i < encAttrs.length; i++) {
        joined.set(encAttrs[i], pos)
        pos += encAttrs[i].length
      }
      fields.push(asn1Context(0, joined, true))
    } else {
      fields.push(asn1Context(0, input.attributes, true))
    }
  }

  if (input.publicKey !== undefined) {
    const bitStr = new Uint8Array(input.publicKey.length + 1)
    bitStr.set(input.publicKey, 1)
    fields.push(asn1Context(1, bitStr, false))
  }

  return encode(asn1Sequence(fields))
}

/**
 * Fast allocation-free strict DER length parser for ECDSA signatures (<= 65 KiB).
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} limit
 * @returns {{ len: number, nextPos: number }}
 */
function readEcdsaDerLength(bytes, pos, limit) {
  if (pos >= limit) {
    throw new Asn1Error('ERR_ASN1_TRUNCATED', 'Truncated ECDSA DER length', {
      offset: pos,
    })
  }
  const b0 = bytes[pos++]
  let len = b0
  if (b0 >= 0x80) {
    if (b0 === 0x80) {
      throw new Asn1Error(
        'ERR_ASN1_INDEFINITE_LENGTH',
        'Indefinite length in ECDSA DER',
        { offset: pos - 1 }
      )
    }
    const count = b0 & 0x7f
    if (b0 === 0xff || count > 2 || pos + count > limit) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_LENGTH',
        'Invalid ECDSA DER length',
        { offset: pos - 1 }
      )
    }
    if (bytes[pos] === 0x00) {
      throw new Asn1Error(
        'ERR_ASN1_NON_CANONICAL_LENGTH',
        'Non-canonical ECDSA DER length',
        { offset: pos - 1 }
      )
    }
    len = count === 1 ? bytes[pos++] : (bytes[pos++] << 8) | bytes[pos++]
    if (len < 0x80) {
      throw new Asn1Error(
        'ERR_ASN1_NON_CANONICAL_LENGTH',
        'Non-canonical ECDSA DER length',
        { offset: pos - count - 1 }
      )
    }
  }
  if (pos + len > limit) {
    throw new Asn1Error(
      'ERR_ASN1_LENGTH_EXCEEDS_PARENT',
      'ECDSA DER length exceeds buffer',
      { offset: pos - 1 }
    )
  }
  return { len, nextPos: pos }
}

/**
 * Convert a strict DER ECDSA signature (`SEQUENCE { r INTEGER, s INTEGER }`)
 * into fixed-width IEEE P1363 raw `(r || s)` bytes for WebCrypto `verify()`.
 *
 * @param {Uint8Array} der
 * @param {number} coordinateSize
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function ecdsaDerToRaw(der, coordinateSize) {
  if (
    !(der instanceof Uint8Array) ||
    !Number.isInteger(coordinateSize) ||
    coordinateSize <= 0
  ) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_INPUT',
      'Invalid ECDSA signature input'
    )
  }
  if (der.length < 6 || der[0] !== 0x30) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_SIGNATURE',
      'Expected ECDSA SEQUENCE',
      { offset: 0 }
    )
  }

  const seq = readEcdsaDerLength(der, 1, der.length)
  const seqEnd = seq.nextPos + seq.len
  if (seqEnd !== der.length) {
    throw new Asn1Error(
      'ERR_ASN1_TRAILING_DATA',
      'Trailing bytes in ECDSA DER',
      { offset: seqEnd }
    )
  }

  const out = new Uint8Array(coordinateSize * 2)
  let pos = seq.nextPos

  for (let comp = 0; comp < 2; comp++) {
    if (pos >= seqEnd || der[pos] !== Tag.INTEGER) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_SIGNATURE',
        'Expected ECDSA INTEGER',
        { offset: pos }
      )
    }
    const intOff = pos
    const hdr = readEcdsaDerLength(der, pos + 1, seqEnd)
    const cStart = hdr.nextPos
    const cLen = hdr.len
    const cEnd = cStart + cLen
    if (cLen === 0) {
      throw new Asn1Error('ERR_ASN1_INVALID_INTEGER', 'Empty ECDSA INTEGER', {
        offset: intOff,
      })
    }
    const b0 = der[cStart]
    if ((b0 & 0x80) !== 0) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_SIGNATURE',
        'Negative ECDSA component',
        { offset: intOff }
      )
    }
    if (cLen >= 2 && b0 === 0x00 && (der[cStart + 1] & 0x80) === 0) {
      throw new Asn1Error(
        'ERR_ASN1_NON_CANONICAL_INTEGER',
        'Non-canonical ECDSA INTEGER',
        { offset: intOff }
      )
    }
    const magStart = b0 === 0x00 ? cStart + 1 : cStart
    const magLen = cEnd - magStart
    if (magLen === 0 || magLen > coordinateSize) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_SIGNATURE',
        'ECDSA component out of range',
        { offset: intOff }
      )
    }
    out.set(
      der.subarray(magStart, cEnd),
      comp * coordinateSize + (coordinateSize - magLen)
    )
    pos = cEnd
  }

  if (pos !== seqEnd) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_SIGNATURE',
      'Extra elements in ECDSA DER',
      { offset: pos }
    )
  }
  return out
}

/**
 * Convert a fixed-width IEEE P1363 raw `(r || s)` ECDSA signature into canonical DER.
 *
 * @param {Uint8Array} raw
 * @param {number} [coordinateSize]
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function ecdsaRawToDer(raw, coordinateSize) {
  if (!(raw instanceof Uint8Array)) {
    throw new Asn1Error('ERR_ASN1_INVALID_INPUT', 'Expected Uint8Array')
  }
  const len = raw.length
  const half = len >>> 1
  if (
    len === 0 ||
    (len & 1) !== 0 ||
    (coordinateSize !== undefined && coordinateSize !== half)
  ) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_SIGNATURE',
      'Invalid raw ECDSA length'
    )
  }

  let rStart = 0
  while (rStart < half && raw[rStart] === 0) {
    rStart++
  }
  let sStart = half
  while (sStart < len && raw[sStart] === 0) {
    sStart++
  }
  if (rStart === half || sStart === len) {
    throw new Asn1Error(
      'ERR_ASN1_INVALID_SIGNATURE',
      'ECDSA component must be non-zero'
    )
  }

  const rPad = (raw[rStart] & 0x80) === 0 ? 0 : 1
  const sPad = (raw[sStart] & 0x80) === 0 ? 0 : 1
  const rValLen = half - rStart + rPad
  const sValLen = len - sStart + sPad
  const seqLen =
    2 +
    lengthByteLength(rValLen) +
    rValLen +
    lengthByteLength(sValLen) +
    sValLen
  const out = new Uint8Array(1 + lengthByteLength(seqLen) + seqLen)

  let pos = 0
  out[pos++] = 0x30
  pos = writeLength(out, pos, seqLen)

  out[pos++] = Tag.INTEGER
  pos = writeLength(out, pos, rValLen)
  pos += rPad
  out.set(raw.subarray(rStart, half), pos)
  pos += half - rStart

  out[pos++] = Tag.INTEGER
  pos = writeLength(out, pos, sValLen)
  pos += sPad
  out.set(raw.subarray(sStart, len), pos)
  return out
}

/**
 * @param {string} val
 * @returns {string}
 */
function escapeDnValue(val) {
  let out = ''
  for (let i = 0; i < val.length; i++) {
    const c = val[i]
    const esc =
      c === ',' ||
      c === '+' ||
      c === '"' ||
      c === '\\' ||
      c === '<' ||
      c === '>' ||
      c === ';' ||
      (i === 0 && (c === ' ' || c === '#')) ||
      (i === val.length - 1 && c === ' ')
    out += esc ? `\\${c}` : c
  }
  return out
}

/**
 * Parse an X.500 `DistinguishedName` (`SEQUENCE OF SET OF AttributeTypeAndValue`).
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Asn1Node} node
 * @param {Uint8Array<T>} source
 * @param {Asn1ErrorCode} code
 * @returns {DistinguishedName<T>}
 */
function parseDistinguishedName(node, source, code) {
  const rdnNodes = expectSeq(node, code, 'Name')
  /** @type {RdnAttribute[][]} */
  const rdns = []
  /** @type {string[]} */
  const textParts = []
  /** @type {DistinguishedName<T>} */
  const dn = { rdns, text: '', raw: sliceRaw(source, node) }

  for (let i = 0; i < rdnNodes.length; i++) {
    const atvNodes = expectContainer(
      rdnNodes[i],
      TagClass.UNIVERSAL,
      Tag.SET,
      code,
      'RelativeDistinguishedName',
      1
    )
    /** @type {RdnAttribute[]} */
    const attrs = []
    /** @type {string[]} */
    const rdnText = []

    for (let j = 0; j < atvNodes.length; j++) {
      const atv = expectSeq(atvNodes[j], code, 'AttributeTypeAndValue', 2, 2)
      const oid = readOidNode(atv[0], code, 'AttributeType')
      const valNode = atv[1]
      const isStringTag =
        valNode.tagClass === TagClass.UNIVERSAL &&
        valNode.tagNumber < 31 &&
        (STRING_TAG_MASK & (1 << valNode.tagNumber)) !== 0
      const value = isStringTag
        ? decodeString(valNode)
        : `#${bytesToHex(sliceRaw(source, valNode))}`
      const shortName = DN_SHORT_NAMES[oid]

      /** @type {RdnAttribute} */
      const attr = { oid, value, tagNumber: valNode.tagNumber }
      if (shortName !== undefined) {
        attr.shortName = shortName
      }
      attrs.push(attr)
      rdnText.push(
        `${shortName ?? oid}=${isStringTag ? escapeDnValue(value) : value}`
      )

      const fieldKey = DN_FIELD_KEYS[oid]
      if (fieldKey !== undefined && dn[fieldKey] === undefined) {
        dn[fieldKey] = value
      }
    }

    rdns.push(attrs)
    textParts.push(rdnText.join('+'))
  }

  dn.text = textParts.join(', ')
  return dn
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {Asn1ErrorCode} code
 * @returns {string}
 */
function formatIpAddress(bytes, offset, code) {
  if (bytes.length === 4) {
    return `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`
  }
  if (bytes.length === 16) {
    /** @type {string[]} */
    const groups = []
    for (let i = 0; i < 16; i += 2) {
      groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16))
    }
    return groups.join(':')
  }
  throw new Asn1Error(code, 'Invalid SAN IP length', { offset })
}

/**
 * @param {Asn1Node} item
 * @param {Asn1ErrorCode} code
 * @returns {string}
 */
function readPrimitiveSanAscii(item, code) {
  if (item.constructed) {
    throw new Asn1Error(code, 'Primitive SAN cannot be constructed', {
      offset: item.offset,
    })
  }
  let out = ''
  for (let i = 0; i < item.value.length; i++) {
    if (item.value[i] >= 0x80) {
      throw new Asn1Error(code, 'Non-ASCII SAN value', { offset: item.offset })
    }
    out += String.fromCharCode(item.value[i])
  }
  return out
}

/**
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} extBytes
 * @param {DecodeOptions | undefined} decodeOptions
 * @param {Asn1ErrorCode} code
 * @returns {SubjectAltName<T>[]}
 */
function parseSubjectAltName(extBytes, decodeOptions, code) {
  const items = expectSeq(
    decode(extBytes, decodeOptions),
    code,
    'SubjectAltName'
  )
  /** @type {SubjectAltName<T>[]} */
  const sans = []

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item.tagClass !== TagClass.CONTEXT) {
      throw new Asn1Error(code, 'Expected context tag in SAN', {
        offset: item.offset,
      })
    }
    switch (item.tagNumber) {
      case 0: {
        const ch = expectContainer(
          item,
          TagClass.CONTEXT,
          0,
          code,
          'SAN otherName',
          2
        )
        sans.push({
          type: 'otherName',
          oid: readOidNode(ch[0], code, 'SAN otherName'),
          value: /** @type {Uint8Array<T>} */ (ch[1].value),
        })
        break
      }
      case 1: {
        sans.push({ type: 'email', value: readPrimitiveSanAscii(item, code) })
        break
      }
      case 2: {
        sans.push({ type: 'dns', value: readPrimitiveSanAscii(item, code) })
        break
      }
      case 4: {
        const ch = expectContainer(
          item,
          TagClass.CONTEXT,
          4,
          code,
          'SAN directoryName',
          1,
          1
        )
        sans.push({
          type: 'dirName',
          value: parseDistinguishedName(ch[0], extBytes, code),
        })
        break
      }
      case 6: {
        sans.push({ type: 'uri', value: readPrimitiveSanAscii(item, code) })
        break
      }
      case 7: {
        if (item.constructed) {
          throw new Asn1Error(code, 'SAN IP must be primitive', {
            offset: item.offset,
          })
        }
        sans.push({
          type: 'ip',
          value: formatIpAddress(item.value, item.offset, code),
          bytes: /** @type {Uint8Array<T>} */ (item.value),
        })
        break
      }
      case 8: {
        if (item.constructed) {
          throw new Asn1Error(code, 'SAN RID must be primitive', {
            offset: item.offset,
          })
        }
        sans.push({ type: 'rid', value: decodeOid(item.value) })
        break
      }
      default: {
        sans.push({
          type: 'unknown',
          tagNumber: item.tagNumber,
          value: /** @type {Uint8Array<T>} */ (item.value),
        })
        break
      }
    }
  }
  return sans
}

/**
 * @param {Uint8Array} extBytes
 * @param {DecodeOptions | undefined} decodeOptions
 * @param {Asn1ErrorCode} code
 * @returns {BasicConstraints}
 */
function parseBasicConstraints(extBytes, decodeOptions, code) {
  const strict = decodeOptions?.strict ?? true
  const ch = expectSeq(
    decode(extBytes, decodeOptions),
    code,
    'BasicConstraints'
  )
  let ca = false
  /** @type {number | undefined} */
  let pathLenConstraint
  let idx = 0

  if (idx < ch.length && isUniversal(ch[idx], Tag.BOOLEAN)) {
    ca = decodeBoolean(ch[idx], { strict })
    if (strict && !ca) {
      throw new Asn1Error(code, 'Explicit DEFAULT cA=false in DER', {
        offset: ch[idx].offset,
      })
    }
    idx++
  }

  if (idx < ch.length && isUniversal(ch[idx], Tag.INTEGER)) {
    if (ch[idx].value.length > 7) {
      throw new Asn1Error(code, 'pathLenConstraint out of range', {
        offset: ch[idx].offset,
      })
    }
    const val = decodeInteger(ch[idx], { strict })
    if (val < 0n || val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Asn1Error(code, 'pathLenConstraint out of range', {
        offset: ch[idx].offset,
      })
    }
    pathLenConstraint = Number(val)
    idx++
  }

  if (idx !== ch.length) {
    throw new Asn1Error(code, 'Unexpected element in BasicConstraints', {
      offset: ch[idx].offset,
    })
  }
  return pathLenConstraint === undefined ? { ca } : { ca, pathLenConstraint }
}

/**
 * @param {Uint8Array} extBytes
 * @param {DecodeOptions | undefined} decodeOptions
 * @returns {KeyUsageName[]}
 */
function parseKeyUsage(extBytes, decodeOptions) {
  const bs = decodeBitString(decode(extBytes, decodeOptions), {
    strict: decodeOptions?.strict ?? true,
  })
  const limit = Math.min(
    bs.bytes.length * 8 - bs.unusedBits,
    KEY_USAGE_NAMES.length
  )
  /** @type {KeyUsageName[]} */
  const usages = []
  for (let bit = 0; bit < limit; bit++) {
    if ((bs.bytes[bit >>> 3] & (0x80 >>> (bit & 7))) !== 0) {
      usages.push(KEY_USAGE_NAMES[bit])
    }
  }
  return usages
}

/**
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Asn1Node} extsSeqNode
 * @param {Uint8Array<T>} source
 * @param {DecodeOptions | undefined} decodeOptions
 * @param {Asn1ErrorCode} code
 * @param {{
 *   extensions: X509Extension<T>[],
 *   subjectAltNames: SubjectAltName<T>[],
 *   basicConstraints?: BasicConstraints,
 *   keyUsage?: KeyUsageName[],
 *   extKeyUsage?: string[],
 *   subjectKeyIdentifier?: Uint8Array<T>,
 * }} target
 */
function parseAndAssignExtensions(
  extsSeqNode,
  source,
  decodeOptions,
  code,
  target
) {
  const strict = decodeOptions?.strict ?? true
  const extNodes = expectSeq(extsSeqNode, code, 'Extensions')
  /** @type {Set<string>} */
  const seen = new Set()

  for (let i = 0; i < extNodes.length; i++) {
    const extNode = extNodes[i]
    const fields = expectSeq(extNode, code, 'Extension', 2, 3)
    const oid = readOidNode(fields[0], code, 'Extension')
    if (seen.has(oid)) {
      throw new Asn1Error(code, 'Duplicate X.509 extension OID', {
        offset: fields[0].offset,
      })
    }
    seen.add(oid)

    let critical = false
    if (fields.length === 3) {
      critical = decodeBoolean(fields[1], { strict })
      if (strict && !critical) {
        throw new Asn1Error(code, 'Explicit DEFAULT critical=false in DER', {
          offset: fields[1].offset,
        })
      }
    }
    const value = /** @type {Uint8Array<T>} */ (
      decodeOctetString(fields[fields.length - 1], { strict })
    )
    target.extensions.push({
      oid,
      critical,
      value,
      raw: sliceRaw(source, extNode),
    })

    if (oid === Oid.SUBJECT_ALT_NAME) {
      target.subjectAltNames = parseSubjectAltName(value, decodeOptions, code)
    } else if (oid === Oid.BASIC_CONSTRAINTS) {
      target.basicConstraints = parseBasicConstraints(
        value,
        decodeOptions,
        code
      )
    } else if (oid === Oid.KEY_USAGE) {
      target.keyUsage = parseKeyUsage(value, decodeOptions)
    } else if (oid === Oid.EXT_KEY_USAGE) {
      const ekuNodes = expectSeq(
        decode(value, decodeOptions),
        code,
        'ExtKeyUsage'
      )
      target.extKeyUsage = ekuNodes.map((n) =>
        readOidNode(n, code, 'ExtKeyUsage')
      )
    } else if (oid === Oid.SUBJECT_KEY_IDENTIFIER) {
      target.subjectKeyIdentifier = /** @type {Uint8Array<T>} */ (
        decodeOctetString(decode(value, decodeOptions), { strict })
      )
    }
  }
}

/**
 * Parse the outer signed 3-element `SEQUENCE { tbs, signatureAlgorithm, signatureValue }`
 * shared by X.509 Certificate and PKCS#10 CSR.
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} der
 * @param {DecodeOptions | undefined} options
 * @param {Asn1ErrorCode} code
 * @param {string} label
 */
function parseSignedEnvelope(der, options, code, label) {
  const strict = options?.strict ?? true
  const fields = expectSeq(decode(der, options), code, label, 3, 3)
  return {
    tbsNode: fields[0],
    signatureAlgorithmNode: fields[1],
    signatureAlgorithm: parseAlgorithmIdentifier(fields[1], code),
    signature: /** @type {Uint8Array<T>} */ (
      readAlignedBitString(fields[2], code, `${label} signature`, strict)
    ),
    tbsBytes: sliceRaw(der, fields[0]),
  }
}

/**
 * Parse a DER-encoded X.509 Certificate (RFC 5280) into a read-only structured object.
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} der
 * @param {DecodeOptions} [options]
 * @returns {X509Certificate<T>}
 */
export function parseCertificate(der, options) {
  const strict = options?.strict ?? true
  const code = /** @type {const} */ ('ERR_ASN1_INVALID_CERTIFICATE')
  const {
    tbsNode,
    signatureAlgorithmNode,
    signatureAlgorithm,
    signature,
    tbsBytes,
  } = parseSignedEnvelope(der, options, code, 'Certificate')

  const tbs = expectSeq(tbsNode, code, 'TBSCertificate')
  let idx = 0

  /** @type {1 | 2 | 3} */
  let version = 1
  if (idx < tbs.length && isContext(tbs[idx], 0)) {
    const verNode = expectContainer(
      tbs[idx],
      TagClass.CONTEXT,
      0,
      code,
      'TBSCertificate version [0]',
      1,
      1
    )[0]
    const v = readPkiVersion(verNode, code, 2, 'TBSCertificate')
    if (v === 0 && strict) {
      throw new Asn1Error(code, 'Explicit DEFAULT version v1 in DER', {
        offset: tbs[idx].offset,
      })
    }
    version = v === 2 ? 3 : v === 1 ? 2 : 1
    idx++
  }

  if (tbs.length - idx < 6) {
    throw new Asn1Error(code, 'TBSCertificate missing required fields', {
      offset: tbsNode.offset,
    })
  }

  const serialNode = tbs[idx++]
  if (!isUniversal(serialNode, Tag.INTEGER)) {
    throw new Asn1Error(code, 'serialNumber must be INTEGER', {
      offset: serialNode.offset,
    })
  }

  const tbsSigAlg = parseAlgorithmIdentifier(tbs[idx++], code)
  const tbsP = tbsSigAlg.parameters
  const outP = signatureAlgorithm.parameters
  if (
    tbsSigAlg.algorithm !== signatureAlgorithm.algorithm ||
    (tbsP === undefined) !== (outP === undefined) ||
    (tbsP !== undefined &&
      outP !== undefined &&
      compareSlices(
        der,
        tbsP.offset,
        tbsP.byteLength,
        der,
        outP.offset,
        outP.byteLength
      ) !== 0)
  ) {
    throw new Asn1Error(code, 'TBSCertificate signatureAlgorithm mismatch', {
      offset: signatureAlgorithmNode.offset,
    })
  }

  const issuer = parseDistinguishedName(tbs[idx++], der, code)
  const valNodes = expectSeq(tbs[idx++], code, 'Validity', 2, 2)
  const validity = {
    notBefore: decodeTime(valNodes[0], { strict }),
    notAfter: decodeTime(valNodes[1], { strict }),
  }
  const subject = parseDistinguishedName(tbs[idx++], der, code)
  const subjectPublicKeyInfo = parseSpkiNode(tbs[idx++], der, code)

  /** @type {X509Certificate<T>} */
  const cert = {
    version,
    serialNumber: /** @type {Uint8Array<T>} */ (serialNode.value),
    serialNumberHex: bytesToHex(serialNode.value),
    signatureAlgorithm,
    issuer,
    validity,
    subject,
    subjectPublicKeyInfo,
    extensions: [],
    subjectAltNames: [],
    signature,
    tbsBytes,
    raw: der,
  }

  if (idx < tbs.length && isContext(tbs[idx], 1)) {
    if (version < 2) {
      throw new Asn1Error(code, 'issuerUniqueID requires v2+', {
        offset: tbs[idx].offset,
      })
    }
    cert.issuerUniqueId = /** @type {Uint8Array<T>} */ (
      decodeBitString(tbs[idx].value, { strict }).bytes
    )
    idx++
  }

  if (idx < tbs.length && isContext(tbs[idx], 2)) {
    if (version < 2) {
      throw new Asn1Error(code, 'subjectUniqueID requires v2+', {
        offset: tbs[idx].offset,
      })
    }
    cert.subjectUniqueId = /** @type {Uint8Array<T>} */ (
      decodeBitString(tbs[idx].value, { strict }).bytes
    )
    idx++
  }

  if (idx < tbs.length && isContext(tbs[idx], 3)) {
    if (version !== 3) {
      throw new Asn1Error(code, 'Extensions require v3', {
        offset: tbs[idx].offset,
      })
    }
    const extsSeq = expectContainer(
      tbs[idx],
      TagClass.CONTEXT,
      3,
      code,
      'TBSCertificate extensions [3]',
      1,
      1
    )[0]
    parseAndAssignExtensions(extsSeq, der, options, code, cert)
    idx++
  }

  if (idx !== tbs.length) {
    throw new Asn1Error(code, 'Unexpected trailing TBSCertificate field', {
      offset: tbs[idx].offset,
    })
  }
  return cert
}

/**
 * Parse a DER-encoded PKCS#10 Certificate Signing Request (RFC 2986).
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} der
 * @param {DecodeOptions} [options]
 * @returns {X509Csr<T>}
 */
export function parseCsr(der, options) {
  const strict = options?.strict ?? true
  const checkSetOrder = options?.checkSetOrder ?? strict
  const code = /** @type {const} */ ('ERR_ASN1_INVALID_CSR')
  const { tbsNode, signatureAlgorithm, signature, tbsBytes } =
    parseSignedEnvelope(der, options, code, 'CertificationRequest')

  const cri = expectSeq(tbsNode, code, 'CertificationRequestInfo', 4, 4)
  readPkiVersion(cri[0], code, 0, 'PKCS#10 CSR')

  const subject = parseDistinguishedName(cri[1], der, code)
  const subjectPublicKeyInfo = parseSpkiNode(cri[2], der, code)
  const attrNodes = expectContainer(
    cri[3],
    TagClass.CONTEXT,
    0,
    code,
    'CertificationRequestInfo attributes [0]'
  )
  if (checkSetOrder && attrNodes.length >= 2) {
    assertCanonicalSetOfOrder(der, attrNodes)
  }

  /** @type {CsrAttribute[]} */
  const attributes = []
  /** @type {X509Csr<T>} */
  const csr = {
    version: 0,
    subject,
    subjectPublicKeyInfo,
    attributes,
    extensions: [],
    subjectAltNames: [],
    signatureAlgorithm,
    signature,
    tbsBytes,
    raw: der,
  }

  let seenExtReq = false
  for (let i = 0; i < attrNodes.length; i++) {
    const fields = expectSeq(attrNodes[i], code, 'CSR Attribute', 2, 2)
    const oid = readOidNode(fields[0], code, 'CSR Attribute')
    const values = expectContainer(
      fields[1],
      TagClass.UNIVERSAL,
      Tag.SET,
      code,
      'CSR Attribute values'
    )
    if (checkSetOrder && values.length >= 2) {
      assertCanonicalSetOfOrder(der, values)
    }
    attributes.push({ oid, values })

    if (oid === Oid.EXTENSION_REQUEST) {
      if (seenExtReq) {
        throw new Asn1Error(code, 'Duplicate extensionRequest', {
          offset: fields[0].offset,
        })
      }
      seenExtReq = true
      if (values.length !== 1) {
        throw new Asn1Error(code, 'extensionRequest must be single-valued', {
          offset: fields[1].offset,
        })
      }
      parseAndAssignExtensions(values[0], der, options, code, csr)
    }
  }

  return csr
}
