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

/**
 * Common PKI, X.509, X.500, and cryptographic OIDs.
 */
export const Oid = Object.freeze({
  // Public / private key algorithms
  RSA_ENCRYPTION: '1.2.840.113549.1.1.1',
  RSASSA_PSS: '1.2.840.113549.1.1.10',
  EC_PUBLIC_KEY: '1.2.840.10045.2.1',
  ED25519: '1.3.101.112',
  ED448: '1.3.101.113',
  X25519: '1.3.101.110',
  X448: '1.3.101.111',

  // Named elliptic curves
  P256: '1.2.840.10045.3.1.7',
  P384: '1.3.132.0.34',
  P521: '1.3.132.0.35',
  SECP256K1: '1.3.132.0.10',

  // Signature algorithms
  SHA1_WITH_RSA: '1.2.840.113549.1.1.5',
  SHA256_WITH_RSA: '1.2.840.113549.1.1.11',
  SHA384_WITH_RSA: '1.2.840.113549.1.1.12',
  SHA512_WITH_RSA: '1.2.840.113549.1.1.13',
  ECDSA_WITH_SHA1: '1.2.840.10045.4.1',
  ECDSA_WITH_SHA256: '1.2.840.10045.4.3.2',
  ECDSA_WITH_SHA384: '1.2.840.10045.4.3.3',
  ECDSA_WITH_SHA512: '1.2.840.10045.4.3.4',

  // Hash algorithms
  SHA1: '1.3.14.3.2.26',
  SHA256: '2.16.840.1.101.3.4.2.1',
  SHA384: '2.16.840.1.101.3.4.2.2',
  SHA512: '2.16.840.1.101.3.4.2.3',

  // X.500 Distinguished Name attribute types
  CN: '2.5.4.3',
  SERIAL_NUMBER: '2.5.4.5',
  C: '2.5.4.6',
  L: '2.5.4.7',
  ST: '2.5.4.8',
  O: '2.5.4.10',
  OU: '2.5.4.11',
  DC: '0.9.2342.19200300.100.1.25',
  EMAIL: '1.2.840.113549.1.9.1',

  // X.509 Extensions & PKCS#9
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

const HEX_CHARS = '0123456789abcdef'

/**
 * Convert bytes to lowercase hex string.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    out += HEX_CHARS[b >>> 4] + HEX_CHARS[b & 0x0f]
  }
  return out
}

/**
 * Compare two Uint8Arrays for exact byte equality.
 *
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
function bytesEqual(a, b) {
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false
    }
  }
  return true
}

/**
 * Compare two `Uint8Array` buffers lexicographically.
 *
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {number}
 */
function compareBytes(a, b) {
  const minLen = Math.min(a.length, b.length)
  for (let i = 0; i < minLen; i++) {
    const diff = a[i] - b[i]
    if (diff !== 0) {
      return diff
    }
  }
  return a.length - b.length
}

/**
 * Verify that children of an IMPLICIT `SET OF` container (such as PKCS#8 or
 * CSR `[0] IMPLICIT Attributes`) are in canonical DER octet order (X.690 §11.6).
 *
 * @param {Uint8Array} source
 * @param {readonly Asn1Node[]} children
 */
function assertCanonicalSetOfOrder(source, children) {
  for (let i = 1; i < children.length; i++) {
    const prev = children[i - 1]
    const curr = children[i]
    const minLen = Math.min(prev.byteLength, curr.byteLength)
    let cmp = 0
    for (let j = 0; j < minLen; j++) {
      const diff = source[prev.offset + j] - source[curr.offset + j]
      if (diff !== 0) {
        cmp = diff
        break
      }
    }
    if (cmp === 0) {
      cmp = prev.byteLength - curr.byteLength
    }
    if (cmp > 0) {
      throw new Asn1Error(
        'NON_CANONICAL_SET_ORDER',
        'DER IMPLICIT SET OF attributes are not in canonical ascending order',
        curr.offset
      )
    }
  }
}

/**
 * Read a small non-negative PKI version field strictly requiring universal
 * primitive `Tag.INTEGER` (rejecting `ENUMERATED` and oversized INTEGERs in O(1)).
 *
 * @param {Asn1Node} node
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @param {number} maxVersion
 * @param {string} label
 * @returns {number}
 */
function readPkiVersion(node, errorCode, maxVersion, label) {
  if (
    node.tagClass !== TagClass.UNIVERSAL ||
    node.constructed ||
    node.tagNumber !== Tag.INTEGER
  ) {
    throw new Asn1Error(
      errorCode,
      `${label} version must be an INTEGER`,
      node.offset
    )
  }
  if (node.value.length !== 1 || node.value[0] > maxVersion) {
    throw new Asn1Error(errorCode, `Unsupported ${label} version`, node.offset)
  }
  return node.value[0]
}

/**
 * Slice the complete raw TLV of `node` from `source` (zero copy).
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} source
 * @param {Asn1Node} node
 * @returns {Uint8Array<T>}
 */
function sliceNodeRaw(source, node) {
  return source.subarray(node.offset, node.offset + node.byteLength)
}

/**
 * Assert that `node` is a universal constructed SEQUENCE and return its children.
 *
 * @param {Asn1Node} node
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @param {string} label
 * @returns {Asn1Node[]}
 */
function expectSequence(node, errorCode, label) {
  if (
    node.tagClass !== TagClass.UNIVERSAL ||
    !node.constructed ||
    node.tagNumber !== Tag.SEQUENCE ||
    node.children === undefined
  ) {
    throw new Asn1Error(
      errorCode,
      `Expected SEQUENCE for ${label}`,
      node.offset
    )
  }
  return node.children
}

/**
 * Decode an X.509 `AlgorithmIdentifier` SEQUENCE node.
 *
 * @param {Asn1Node} node
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @returns {AlgorithmIdentifier}
 */
function parseAlgorithmIdentifier(node, errorCode) {
  const ch = expectSequence(node, errorCode, 'AlgorithmIdentifier')
  if (ch.length < 1 || ch.length > 2) {
    throw new Asn1Error(
      errorCode,
      'AlgorithmIdentifier must have 1 or 2 elements',
      node.offset
    )
  }
  const oidNode = ch[0]
  if (
    oidNode.tagClass !== TagClass.UNIVERSAL ||
    oidNode.constructed ||
    oidNode.tagNumber !== Tag.OBJECT_IDENTIFIER
  ) {
    throw new Asn1Error(
      errorCode,
      'AlgorithmIdentifier algorithm must be an OBJECT IDENTIFIER',
      oidNode.offset
    )
  }
  const algorithm = decodeOid(oidNode.value)
  if (ch.length === 2) {
    return { algorithm, parameters: ch[1] }
  }
  return { algorithm }
}

/**
 * Build an `AlgorithmIdentifier` ASN.1 SEQUENCE node for SPKI / PKCS#8 encoding.
 *
 * @param {string | { algorithm: string, parameters?: Asn1NodeInput }} algInput
 * @param {string | undefined} namedCurve
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @returns {Asn1NodeInput}
 */
function buildAlgorithmIdentifierNode(algInput, namedCurve, errorCode) {
  const algorithm = typeof algInput === 'string' ? algInput : algInput.algorithm
  const explicitParams =
    typeof algInput === 'string' ? undefined : algInput.parameters

  /** @type {Asn1NodeInput[]} */
  const fields = [asn1Oid(algorithm)]

  if (explicitParams !== undefined) {
    fields.push(explicitParams)
  } else if (algorithm === Oid.RSA_ENCRYPTION) {
    // RFC 3279 §2.3.1: rsaEncryption parameters MUST be NULL
    fields.push(asn1Null())
  } else if (algorithm === Oid.EC_PUBLIC_KEY) {
    if (namedCurve === undefined) {
      throw new Asn1Error(
        errorCode,
        'EC key requires namedCurve OID or explicit AlgorithmIdentifier parameters'
      )
    }
    fields.push(asn1Oid(namedCurve))
  }
  // Ed25519 / Ed448 / X25519 / X448: RFC 8410 §3 requires parameters to be absent

  return asn1Sequence(fields)
}

/**
 * Extract optional `namedCurve` OID when `alg.algorithm === Oid.EC_PUBLIC_KEY`.
 *
 * @param {AlgorithmIdentifier} alg
 * @returns {string | undefined}
 */
function extractNamedCurve(alg) {
  if (
    alg.algorithm === Oid.EC_PUBLIC_KEY &&
    alg.parameters !== undefined &&
    alg.parameters.tagClass === TagClass.UNIVERSAL &&
    !alg.parameters.constructed &&
    alg.parameters.tagNumber === Tag.OBJECT_IDENTIFIER
  ) {
    return decodeOid(alg.parameters.value)
  }
  return undefined
}

/**
 * Decode an SPKI (`SubjectPublicKeyInfo`) node inside `source`.
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Asn1Node} node
 * @param {Uint8Array<T>} source
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @returns {SpkiInfo<T>}
 */
function parseSpkiNode(node, source, errorCode) {
  const ch = expectSequence(node, errorCode, 'SubjectPublicKeyInfo')
  if (ch.length !== 2) {
    throw new Asn1Error(
      errorCode,
      'SubjectPublicKeyInfo must have exactly 2 elements',
      node.offset
    )
  }
  const algorithm = parseAlgorithmIdentifier(ch[0], errorCode)
  const bitStr = decodeBitString(ch[1])
  if (bitStr.unusedBits !== 0) {
    throw new Asn1Error(
      errorCode,
      'SubjectPublicKeyInfo BIT STRING must have 0 unused bits',
      ch[1].offset
    )
  }
  const namedCurve = extractNamedCurve(algorithm)
  /** @type {SpkiInfo<T>} */
  const info = {
    algorithm,
    publicKey: /** @type {Uint8Array<T>} */ (bitStr.bytes),
    raw: sliceNodeRaw(source, node),
  }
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
  const root = decode(der, options)
  return parseSpkiNode(root, der, 'INVALID_SPKI')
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
    throw new Asn1Error('INVALID_SPKI', 'Invalid SPKI input')
  }
  const algNode = buildAlgorithmIdentifierNode(
    input.algorithm,
    input.namedCurve,
    'INVALID_SPKI'
  )
  return encode(asn1Sequence([algNode, asn1BitString(input.publicKey, 0)]))
}

/**
 * Decode a DER-encoded PKCS#8 `PrivateKeyInfo` / RFC 5958 `OneAsymmetricKey`.
 *
 * Privacy-safe: errors never interpolate private key bytes.
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} der
 * @param {DecodeOptions} [options]
 * @returns {Pkcs8Info<T>}
 */
export function decodePkcs8(der, options) {
  const strict = options?.strict ?? true
  const checkSetOrder = options?.checkSetOrder ?? strict
  const root = decode(der, options)
  const ch = expectSequence(root, 'INVALID_PKCS8', 'PrivateKeyInfo')
  if (ch.length < 3 || ch.length > 5) {
    throw new Asn1Error(
      'INVALID_PKCS8',
      'PrivateKeyInfo must have 3 to 5 elements',
      root.offset
    )
  }

  const version = /** @type {0 | 1} */ (
    readPkiVersion(ch[0], 'INVALID_PKCS8', 1, 'PrivateKeyInfo')
  )
  const algorithm = parseAlgorithmIdentifier(ch[1], 'INVALID_PKCS8')
  const privateKey = /** @type {Uint8Array<T>} */ (
    decodeOctetString(ch[2], { strict })
  )
  const namedCurve = extractNamedCurve(algorithm)

  /** @type {Pkcs8Info<T>} */
  const info = {
    version,
    algorithm,
    privateKey,
    raw: der,
  }
  if (namedCurve !== undefined) {
    info.namedCurve = namedCurve
  }

  let idx = 3
  if (
    idx < ch.length &&
    ch[idx].tagClass === TagClass.CONTEXT &&
    ch[idx].tagNumber === 0
  ) {
    const attrChildren = ch[idx].children
    if (!ch[idx].constructed || attrChildren === undefined) {
      throw new Asn1Error(
        'INVALID_PKCS8',
        'PrivateKeyInfo attributes [0] must be constructed',
        ch[idx].offset
      )
    }
    if (checkSetOrder && attrChildren.length >= 2) {
      assertCanonicalSetOfOrder(der, attrChildren)
    }
    info.attributes = attrChildren
    idx++
  }

  if (
    idx < ch.length &&
    ch[idx].tagClass === TagClass.CONTEXT &&
    ch[idx].tagNumber === 1
  ) {
    if (version !== 1) {
      throw new Asn1Error(
        'INVALID_PKCS8',
        'PrivateKeyInfo publicKey [1] is only permitted in version 1 (RFC 5958)',
        ch[idx].offset
      )
    }
    if (ch[idx].constructed) {
      throw new Asn1Error(
        'INVALID_PKCS8',
        'PrivateKeyInfo publicKey [1] must be primitive IMPLICIT BIT STRING',
        ch[idx].offset
      )
    }
    const pubBits = decodeBitString(ch[idx].value)
    if (pubBits.unusedBits !== 0) {
      throw new Asn1Error(
        'INVALID_PKCS8',
        'PrivateKeyInfo publicKey [1] must have 0 unused bits',
        ch[idx].offset
      )
    }
    info.publicKey = /** @type {Uint8Array<T>} */ (pubBits.bytes)
    idx++
  }

  if (idx !== ch.length) {
    throw new Asn1Error(
      'INVALID_PKCS8',
      'Unexpected trailing element in PrivateKeyInfo',
      ch[idx].offset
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
    throw new Asn1Error('INVALID_PKCS8', 'Invalid PKCS#8 input')
  }

  const version = input.version ?? (input.publicKey === undefined ? 0 : 1)
  if (version !== 0 && version !== 1) {
    throw new Asn1Error(
      'INVALID_PKCS8',
      'PrivateKeyInfo version must be 0 or 1'
    )
  }
  if (version === 0 && input.publicKey !== undefined) {
    throw new Asn1Error(
      'INVALID_PKCS8',
      'PrivateKeyInfo publicKey requires version 1 (RFC 5958)'
    )
  }

  /** @type {Asn1NodeInput[]} */
  const fields = [
    asn1Integer(version),
    buildAlgorithmIdentifierNode(
      input.algorithm,
      input.namedCurve,
      'INVALID_PKCS8'
    ),
    asn1OctetString(input.privateKey),
  ]

  if (input.attributes !== undefined) {
    if (input.attributes.length >= 2) {
      // RFC 5958 §2: attributes [0] IMPLICIT Attributes ::= SET OF Attribute
      const encodedAttrs = input.attributes.map((attr) => encode(attr))
      encodedAttrs.sort(compareBytes)
      let totalLen = 0
      for (let i = 0; i < encodedAttrs.length; i++) {
        totalLen += encodedAttrs[i].length
      }
      const joined = new Uint8Array(totalLen)
      let pos = 0
      for (let i = 0; i < encodedAttrs.length; i++) {
        joined.set(encodedAttrs[i], pos)
        pos += encodedAttrs[i].length
      }
      fields.push(asn1Context(0, joined, true))
    } else {
      fields.push(asn1Context(0, input.attributes, true))
    }
  }

  if (input.publicKey !== undefined) {
    const bitStrContent = new Uint8Array(input.publicKey.length + 1)
    bitStrContent[0] = 0
    bitStrContent.set(input.publicKey, 1)
    fields.push(asn1Context(1, bitStrContent, false))
  }

  return encode(asn1Sequence(fields))
}

/**
 * Read a strict DER length inline for ECDSA fast-path parsing.
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} limit
 * @returns {{ len: number, nextPos: number }}
 */
function readStrictDerLengthFast(bytes, pos, limit) {
  if (pos >= limit) {
    throw new Asn1Error(
      'TRUNCATED',
      'Unexpected end of ECDSA DER signature',
      pos
    )
  }
  const b0 = bytes[pos++]
  if (b0 < 0x80) {
    if (pos + b0 > limit) {
      throw new Asn1Error(
        'LENGTH_EXCEEDS_PARENT',
        'ECDSA DER length exceeds buffer',
        pos - 1
      )
    }
    return { len: b0, nextPos: pos }
  }
  if (b0 === 0x80) {
    throw new Asn1Error(
      'INDEFINITE_LENGTH',
      'Indefinite length not allowed in ECDSA DER signature',
      pos - 1
    )
  }
  if (b0 === 0xff) {
    throw new Asn1Error('INVALID_LENGTH', 'Invalid length octet 0xff', pos - 1)
  }
  const count = b0 & 0x7f
  if (count > 2 || pos + count > limit) {
    throw new Asn1Error(
      'INVALID_LENGTH',
      'Invalid long-form length in ECDSA DER signature',
      pos - 1
    )
  }
  if (bytes[pos] === 0x00) {
    throw new Asn1Error(
      'NON_CANONICAL_LENGTH',
      'Non-canonical length in ECDSA DER signature',
      pos - 1
    )
  }
  let len = 0
  for (let i = 0; i < count; i++) {
    len = (len << 8) | bytes[pos++]
  }
  if (len < 0x80) {
    throw new Asn1Error(
      'NON_CANONICAL_LENGTH',
      'Length < 128 encoded in long form in ECDSA DER signature',
      pos - count - 1
    )
  }
  if (pos + len > limit) {
    throw new Asn1Error(
      'LENGTH_EXCEEDS_PARENT',
      'ECDSA DER length exceeds buffer',
      pos - count - 1
    )
  }
  return { len, nextPos: pos }
}

/**
 * Convert a strict DER-encoded ECDSA signature (`SEQUENCE { r INTEGER, s INTEGER }`)
 * into a fixed-width IEEE P1363 raw `(r || s)` signature for WebCrypto `verify()`.
 *
 * Enforces strict canonical DER (preventing Bleichenbacher / signature malleability)
 * and rejects zero, negative, or oversized `r`/`s` values.
 *
 * @param {Uint8Array} der
 * @param {number} coordinateSize - Curve coordinate byte size (`32` for P-256/secp256k1, `48` for P-384, `66` for P-521)
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function ecdsaDerToRaw(der, coordinateSize) {
  if (!(der instanceof Uint8Array)) {
    throw new Asn1Error('INVALID_INPUT', 'Expected Uint8Array DER signature')
  }
  if (!Number.isInteger(coordinateSize) || coordinateSize <= 0) {
    throw new Asn1Error(
      'INVALID_INPUT',
      'coordinateSize must be a positive integer'
    )
  }

  const total = der.length
  if (total < 6 || der[0] !== 0x30) {
    throw new Asn1Error(
      'INVALID_SIGNATURE',
      'ECDSA DER signature must start with SEQUENCE (0x30)',
      0
    )
  }

  const seq = readStrictDerLengthFast(der, 1, total)
  const seqEnd = seq.nextPos + seq.len
  if (seqEnd !== total) {
    throw new Asn1Error(
      'TRAILING_DATA',
      'Unexpected trailing bytes after ECDSA DER signature',
      seqEnd
    )
  }

  const out = new Uint8Array(coordinateSize * 2)
  let pos = seq.nextPos

  for (let comp = 0; comp < 2; comp++) {
    if (pos >= seqEnd || der[pos] !== Tag.INTEGER) {
      throw new Asn1Error(
        'INVALID_SIGNATURE',
        'Expected INTEGER component in ECDSA DER signature',
        pos
      )
    }
    const intOffset = pos
    const hdr = readStrictDerLengthFast(der, pos + 1, seqEnd)
    const cStart = hdr.nextPos
    const cLen = hdr.len
    const cEnd = cStart + cLen

    if (cLen === 0) {
      throw new Asn1Error(
        'INVALID_INTEGER',
        'Empty INTEGER in ECDSA DER signature',
        intOffset
      )
    }
    const b0 = der[cStart]
    if ((b0 & 0x80) !== 0) {
      throw new Asn1Error(
        'INVALID_SIGNATURE',
        'ECDSA signature component must be positive',
        intOffset
      )
    }
    if (cLen >= 2 && b0 === 0x00 && (der[cStart + 1] & 0x80) === 0) {
      throw new Asn1Error(
        'NON_CANONICAL_INTEGER',
        'ECDSA signature INTEGER has redundant leading zero',
        intOffset
      )
    }

    const magStart = b0 === 0x00 ? cStart + 1 : cStart
    const magLen = cEnd - magStart
    if (magLen === 0) {
      throw new Asn1Error(
        'INVALID_SIGNATURE',
        'ECDSA signature component must be non-zero',
        intOffset
      )
    }
    if (magLen > coordinateSize) {
      throw new Asn1Error(
        'INVALID_SIGNATURE',
        'ECDSA signature component exceeds curve coordinate size',
        intOffset
      )
    }

    const destOffset = comp * coordinateSize + (coordinateSize - magLen)
    out.set(der.subarray(magStart, cEnd), destOffset)
    pos = cEnd
  }

  if (pos !== seqEnd) {
    throw new Asn1Error(
      'INVALID_SIGNATURE',
      'Unexpected extra elements in ECDSA DER signature',
      pos
    )
  }

  return out
}

/**
 * Convert a fixed-width IEEE P1363 raw `(r || s)` ECDSA signature (as returned
 * by WebCrypto `sign()`) into canonical DER (`SEQUENCE { r INTEGER, s INTEGER }`).
 *
 * Single-allocation fast path. Rejects odd lengths, empty inputs, and zero `r`/`s`.
 *
 * @param {Uint8Array} raw
 * @param {number} [coordinateSize] - Optional expected coordinate byte size (`raw.length / 2`)
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function ecdsaRawToDer(raw, coordinateSize) {
  if (!(raw instanceof Uint8Array)) {
    throw new Asn1Error('INVALID_INPUT', 'Expected Uint8Array raw signature')
  }
  const len = raw.length
  if (len === 0 || (len & 1) !== 0) {
    throw new Asn1Error(
      'INVALID_SIGNATURE',
      'Raw ECDSA signature must have non-zero even byte length'
    )
  }
  const half = len >>> 1
  if (coordinateSize !== undefined && coordinateSize !== half) {
    throw new Asn1Error(
      'INVALID_SIGNATURE',
      'Raw ECDSA signature length does not match coordinateSize'
    )
  }

  let rStart = 0
  while (rStart < half && raw[rStart] === 0) {
    rStart++
  }
  if (rStart === half) {
    throw new Asn1Error(
      'INVALID_SIGNATURE',
      'ECDSA signature r component must be non-zero'
    )
  }
  const rPad = (raw[rStart] & 0x80) === 0 ? 0 : 1
  const rMagLen = half - rStart
  const rValLen = rMagLen + rPad

  let sStart = half
  while (sStart < len && raw[sStart] === 0) {
    sStart++
  }
  if (sStart === len) {
    throw new Asn1Error(
      'INVALID_SIGNATURE',
      'ECDSA signature s component must be non-zero'
    )
  }
  const sPad = (raw[sStart] & 0x80) === 0 ? 0 : 1
  const sMagLen = len - sStart
  const sValLen = sMagLen + sPad

  const rLenBytes = lengthByteLength(rValLen)
  const sLenBytes = lengthByteLength(sValLen)
  const seqContentLen = 1 + rLenBytes + rValLen + 1 + sLenBytes + sValLen
  const seqLenBytes = lengthByteLength(seqContentLen)

  const out = new Uint8Array(1 + seqLenBytes + seqContentLen)
  let pos = 0
  out[pos++] = 0x30
  pos = writeLength(out, pos, seqContentLen)

  out[pos++] = Tag.INTEGER
  pos = writeLength(out, pos, rValLen)
  if (rPad === 1) {
    out[pos++] = 0x00
  }
  out.set(raw.subarray(rStart, half), pos)
  pos += rMagLen

  out[pos++] = Tag.INTEGER
  pos = writeLength(out, pos, sValLen)
  if (sPad === 1) {
    out[pos++] = 0x00
  }
  out.set(raw.subarray(sStart, len), pos)

  return out
}

/**
 * Format an RFC 4514 DN attribute value, escaping special characters.
 *
 * @param {string} val
 * @returns {string}
 */
function escapeDnValue(val) {
  let out = ''
  for (let i = 0; i < val.length; i++) {
    const c = val[i]
    if (
      c === ',' ||
      c === '+' ||
      c === '"' ||
      c === '\\' ||
      c === '<' ||
      c === '>' ||
      c === ';' ||
      (i === 0 && (c === ' ' || c === '#')) ||
      (i === val.length - 1 && c === ' ')
    ) {
      out += `\\${c}`
    } else {
      out += c
    }
  }
  return out
}

/**
 * Check whether an `Asn1Node` is a universal primitive character string tag
 * supported by `decodeString()`.
 *
 * @param {Asn1Node} node
 * @returns {boolean}
 */
function isAsn1StringNode(node) {
  if (node.tagClass !== TagClass.UNIVERSAL || node.constructed) {
    return false
  }
  switch (node.tagNumber) {
    case Tag.UTF8_STRING:
    case Tag.PRINTABLE_STRING:
    case Tag.IA5_STRING:
    case Tag.VISIBLE_STRING:
    case Tag.NUMERIC_STRING:
    case Tag.T61_STRING:
    case Tag.GENERAL_STRING:
    case Tag.GRAPHIC_STRING:
    case Tag.VIDEOTEX_STRING:
    case Tag.BMP_STRING:
    case Tag.UNIVERSAL_STRING: {
      return true
    }
    default: {
      return false
    }
  }
}

/**
 * Parse an X.500 `DistinguishedName` (`SEQUENCE OF SET OF AttributeTypeAndValue`).
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Asn1Node} node
 * @param {Uint8Array<T>} source
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @returns {DistinguishedName<T>}
 */
function parseDistinguishedName(node, source, errorCode) {
  const rdnNodes = expectSequence(node, errorCode, 'Name')
  /** @type {RdnAttribute[][]} */
  const rdns = []
  /** @type {string[]} */
  const textParts = []

  /** @type {string | undefined} */
  let commonName
  /** @type {string | undefined} */
  let organization
  /** @type {string | undefined} */
  let organizationalUnit
  /** @type {string | undefined} */
  let country
  /** @type {string | undefined} */
  let locality
  /** @type {string | undefined} */
  let state

  for (let i = 0; i < rdnNodes.length; i++) {
    const rdnNode = rdnNodes[i]
    if (
      rdnNode.tagClass !== TagClass.UNIVERSAL ||
      !rdnNode.constructed ||
      rdnNode.tagNumber !== Tag.SET ||
      rdnNode.children === undefined ||
      rdnNode.children.length === 0
    ) {
      throw new Asn1Error(
        errorCode,
        'RelativeDistinguishedName must be a non-empty SET',
        rdnNode.offset
      )
    }

    /** @type {RdnAttribute[]} */
    const attrs = []
    /** @type {string[]} */
    const rdnText = []

    for (let j = 0; j < rdnNode.children.length; j++) {
      const atv = expectSequence(
        rdnNode.children[j],
        errorCode,
        'AttributeTypeAndValue'
      )
      if (atv.length !== 2) {
        throw new Asn1Error(
          errorCode,
          'AttributeTypeAndValue must have exactly 2 elements',
          rdnNode.children[j].offset
        )
      }
      const oidNode = atv[0]
      if (
        oidNode.tagClass !== TagClass.UNIVERSAL ||
        oidNode.constructed ||
        oidNode.tagNumber !== Tag.OBJECT_IDENTIFIER
      ) {
        throw new Asn1Error(
          errorCode,
          'AttributeType must be an OBJECT IDENTIFIER',
          oidNode.offset
        )
      }
      const oid = decodeOid(oidNode.value)
      const valNode = atv[1]
      const isStr = isAsn1StringNode(valNode)
      // RFC 4514 §2.4: non-string AttributeValues serialize as `#<hex of DER TLV>`
      const value = isStr
        ? decodeString(valNode)
        : `#${toHex(sliceNodeRaw(source, valNode))}`
      const shortName = DN_SHORT_NAMES[oid]

      /** @type {RdnAttribute} */
      const attr = { oid, value, tagNumber: valNode.tagNumber }
      if (shortName !== undefined) {
        attr.shortName = shortName
      }
      attrs.push(attr)
      rdnText.push(
        `${shortName ?? oid}=${isStr ? escapeDnValue(value) : value}`
      )

      if (oid === Oid.CN && commonName === undefined) {
        commonName = value
      } else if (oid === Oid.O && organization === undefined) {
        organization = value
      } else if (oid === Oid.OU && organizationalUnit === undefined) {
        organizationalUnit = value
      } else if (oid === Oid.C && country === undefined) {
        country = value
      } else if (oid === Oid.L && locality === undefined) {
        locality = value
      } else if (oid === Oid.ST && state === undefined) {
        state = value
      }
    }

    rdns.push(attrs)
    textParts.push(rdnText.join('+'))
  }

  /** @type {DistinguishedName<T>} */
  const dn = {
    rdns,
    text: textParts.join(', '),
    raw: sliceNodeRaw(source, node),
  }
  if (commonName !== undefined) {
    dn.commonName = commonName
  }
  if (organization !== undefined) {
    dn.organization = organization
  }
  if (organizationalUnit !== undefined) {
    dn.organizationalUnit = organizationalUnit
  }
  if (country !== undefined) {
    dn.country = country
  }
  if (locality !== undefined) {
    dn.locality = locality
  }
  if (state !== undefined) {
    dn.state = state
  }
  return dn
}

/**
 * Format 4-byte IPv4 or 16-byte IPv6 address bytes into standard text notation.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @returns {string}
 */
function formatIpAddress(bytes, offset, errorCode) {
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
  throw new Asn1Error(
    errorCode,
    'SubjectAltName IP address must be 4 (IPv4) or 16 (IPv6) bytes',
    offset
  )
}

/**
 * Decode an ASCII string from raw bytes (used for IMPLICIT IA5String GeneralNames).
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @returns {string}
 */
function decodeAsciiBytes(bytes, offset, errorCode) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (b >= 0x80) {
      throw new Asn1Error(
        errorCode,
        'Non-ASCII byte in SubjectAltName IA5String',
        offset
      )
    }
    out += String.fromCharCode(b)
  }
  return out
}

/**
 * Parse a `SubjectAltName` extension value (`SEQUENCE OF GeneralName`).
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} extBytes
 * @param {DecodeOptions | undefined} decodeOptions
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @returns {SubjectAltName<T>[]}
 */
function parseSubjectAltName(extBytes, decodeOptions, errorCode) {
  const seq = decode(extBytes, decodeOptions)
  const items = expectSequence(seq, errorCode, 'SubjectAltName')
  /** @type {SubjectAltName<T>[]} */
  const sans = []

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item.tagClass !== TagClass.CONTEXT) {
      throw new Asn1Error(
        errorCode,
        'SubjectAltName GeneralName must use context-specific tag',
        item.offset
      )
    }
    switch (item.tagNumber) {
      case 0: {
        // otherName [0] IMPLICIT SEQUENCE { type-id OID, value [0] EXPLICIT ANY }
        if (
          !item.constructed ||
          item.children === undefined ||
          item.children.length < 2
        ) {
          throw new Asn1Error(
            errorCode,
            'Invalid otherName in SubjectAltName',
            item.offset
          )
        }
        const oid = decodeOid(item.children[0].value)
        sans.push({
          type: 'otherName',
          oid,
          value: /** @type {Uint8Array<T>} */ (item.children[1].value),
        })
        break
      }
      case 1: {
        if (item.constructed) {
          throw new Asn1Error(
            errorCode,
            'SubjectAltName rfc822Name [1] must be primitive',
            item.offset
          )
        }
        sans.push({
          type: 'email',
          value: decodeAsciiBytes(item.value, item.offset, errorCode),
        })
        break
      }
      case 2: {
        if (item.constructed) {
          throw new Asn1Error(
            errorCode,
            'SubjectAltName dNSName [2] must be primitive',
            item.offset
          )
        }
        sans.push({
          type: 'dns',
          value: decodeAsciiBytes(item.value, item.offset, errorCode),
        })
        break
      }
      case 4: {
        // directoryName [4] EXPLICIT Name
        if (
          !item.constructed ||
          item.children === undefined ||
          item.children.length !== 1
        ) {
          throw new Asn1Error(
            errorCode,
            'Invalid directoryName in SubjectAltName',
            item.offset
          )
        }
        sans.push({
          type: 'dirName',
          value: parseDistinguishedName(item.children[0], extBytes, errorCode),
        })
        break
      }
      case 6: {
        if (item.constructed) {
          throw new Asn1Error(
            errorCode,
            'SubjectAltName uniformResourceIdentifier [6] must be primitive',
            item.offset
          )
        }
        sans.push({
          type: 'uri',
          value: decodeAsciiBytes(item.value, item.offset, errorCode),
        })
        break
      }
      case 7: {
        if (item.constructed) {
          throw new Asn1Error(
            errorCode,
            'SubjectAltName iPAddress [7] must be primitive',
            item.offset
          )
        }
        sans.push({
          type: 'ip',
          value: formatIpAddress(item.value, item.offset, errorCode),
          bytes: /** @type {Uint8Array<T>} */ (item.value),
        })
        break
      }
      case 8: {
        if (item.constructed) {
          throw new Asn1Error(
            errorCode,
            'SubjectAltName registeredID [8] must be primitive',
            item.offset
          )
        }
        sans.push({
          type: 'rid',
          value: decodeOid(item.value),
        })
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
 * Parse a `BasicConstraints` extension value (`2.5.29.19`).
 *
 * @param {Uint8Array} extBytes
 * @param {DecodeOptions | undefined} decodeOptions
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @returns {BasicConstraints}
 */
function parseBasicConstraints(extBytes, decodeOptions, errorCode) {
  const strict = decodeOptions?.strict ?? true
  const seq = decode(extBytes, decodeOptions)
  const ch = expectSequence(seq, errorCode, 'BasicConstraints')
  let ca = false
  /** @type {number | undefined} */
  let pathLenConstraint
  let idx = 0

  if (
    idx < ch.length &&
    ch[idx].tagClass === TagClass.UNIVERSAL &&
    ch[idx].tagNumber === Tag.BOOLEAN
  ) {
    ca = decodeBoolean(ch[idx], { strict })
    if (strict && !ca) {
      throw new Asn1Error(
        errorCode,
        'DER BasicConstraints cA DEFAULT FALSE must not be explicitly encoded',
        ch[idx].offset
      )
    }
    idx++
  }

  if (
    idx < ch.length &&
    ch[idx].tagClass === TagClass.UNIVERSAL &&
    ch[idx].tagNumber === Tag.INTEGER
  ) {
    if (ch[idx].value.length > 7) {
      throw new Asn1Error(
        errorCode,
        'BasicConstraints pathLenConstraint out of range',
        ch[idx].offset
      )
    }
    const val = decodeInteger(ch[idx], { strict })
    if (val < 0n || val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Asn1Error(
        errorCode,
        'BasicConstraints pathLenConstraint out of range',
        ch[idx].offset
      )
    }
    pathLenConstraint = Number(val)
    idx++
  }

  if (idx !== ch.length) {
    throw new Asn1Error(
      errorCode,
      'Unexpected trailing element in BasicConstraints',
      ch[idx].offset
    )
  }

  /** @type {BasicConstraints} */
  const result = { ca }
  if (pathLenConstraint !== undefined) {
    result.pathLenConstraint = pathLenConstraint
  }
  return result
}

/**
 * Parse a `KeyUsage` extension value (`2.5.29.15` BIT STRING).
 *
 * @param {Uint8Array} extBytes
 * @param {DecodeOptions | undefined} decodeOptions
 * @returns {KeyUsageName[]}
 */
function parseKeyUsage(extBytes, decodeOptions) {
  const strict = decodeOptions?.strict ?? true
  const node = decode(extBytes, decodeOptions)
  const bs = decodeBitString(node, { strict })
  const totalBits = bs.bytes.length * 8 - bs.unusedBits
  /** @type {KeyUsageName[]} */
  const usages = []
  const limit = Math.min(totalBits, KEY_USAGE_NAMES.length)
  for (let bit = 0; bit < limit; bit++) {
    const byteVal = bs.bytes[bit >>> 3]
    if ((byteVal & (0x80 >>> (bit & 7))) !== 0) {
      usages.push(KEY_USAGE_NAMES[bit])
    }
  }
  return usages
}

/**
 * Parse an `ExtKeyUsage` extension value (`2.5.29.37` SEQUENCE OF OID).
 *
 * @param {Uint8Array} extBytes
 * @param {DecodeOptions | undefined} decodeOptions
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 * @returns {string[]}
 */
function parseExtKeyUsage(extBytes, decodeOptions, errorCode) {
  const seq = decode(extBytes, decodeOptions)
  const ch = expectSequence(seq, errorCode, 'ExtKeyUsage')
  /** @type {string[]} */
  const oids = []
  for (let i = 0; i < ch.length; i++) {
    const item = ch[i]
    if (
      item.tagClass !== TagClass.UNIVERSAL ||
      item.constructed ||
      item.tagNumber !== Tag.OBJECT_IDENTIFIER
    ) {
      throw new Asn1Error(
        errorCode,
        'ExtKeyUsage entry must be an OBJECT IDENTIFIER',
        item.offset
      )
    }
    oids.push(decodeOid(item.value))
  }
  return oids
}

/**
 * Parse an X.509 `Extensions` SEQUENCE and populate structured convenience fields.
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Asn1Node} extsSeqNode
 * @param {Uint8Array<T>} source
 * @param {DecodeOptions | undefined} decodeOptions
 * @param {import('./types.js').Asn1ErrorCode} errorCode
 */
function parseExtensionsSequence(
  extsSeqNode,
  source,
  decodeOptions,
  errorCode
) {
  const strict = decodeOptions?.strict ?? true
  const extNodes = expectSequence(extsSeqNode, errorCode, 'Extensions')
  /** @type {X509Extension<T>[]} */
  const extensions = []
  /** @type {Set<string>} */
  const seenOids = new Set()

  /** @type {SubjectAltName<T>[]} */
  let subjectAltNames = []
  /** @type {BasicConstraints | undefined} */
  let basicConstraints
  /** @type {KeyUsageName[] | undefined} */
  let keyUsage
  /** @type {string[] | undefined} */
  let extKeyUsage
  /** @type {Uint8Array<T> | undefined} */
  let subjectKeyIdentifier

  for (let i = 0; i < extNodes.length; i++) {
    const extNode = extNodes[i]
    const fields = expectSequence(extNode, errorCode, 'Extension')
    if (fields.length < 2 || fields.length > 3) {
      throw new Asn1Error(
        errorCode,
        'Extension must have 2 or 3 elements',
        extNode.offset
      )
    }
    const oidNode = fields[0]
    if (
      oidNode.tagClass !== TagClass.UNIVERSAL ||
      oidNode.constructed ||
      oidNode.tagNumber !== Tag.OBJECT_IDENTIFIER
    ) {
      throw new Asn1Error(
        errorCode,
        'Extension extnID must be an OBJECT IDENTIFIER',
        oidNode.offset
      )
    }
    const oid = decodeOid(oidNode.value)
    if (seenOids.has(oid)) {
      throw new Asn1Error(
        errorCode,
        'Duplicate X.509 extension OID',
        oidNode.offset
      )
    }
    seenOids.add(oid)

    let critical = false
    let valueNode
    if (fields.length === 3) {
      critical = decodeBoolean(fields[1], { strict })
      if (strict && !critical) {
        throw new Asn1Error(
          errorCode,
          'DER Extension critical DEFAULT FALSE must not be explicitly encoded',
          fields[1].offset
        )
      }
      valueNode = fields[2]
    } else {
      valueNode = fields[1]
    }

    const value = /** @type {Uint8Array<T>} */ (
      decodeOctetString(valueNode, { strict })
    )
    extensions.push({
      oid,
      critical,
      value,
      raw: sliceNodeRaw(source, extNode),
    })

    if (oid === Oid.SUBJECT_ALT_NAME) {
      subjectAltNames = parseSubjectAltName(value, decodeOptions, errorCode)
    } else if (oid === Oid.BASIC_CONSTRAINTS) {
      basicConstraints = parseBasicConstraints(value, decodeOptions, errorCode)
    } else if (oid === Oid.KEY_USAGE) {
      keyUsage = parseKeyUsage(value, decodeOptions)
    } else if (oid === Oid.EXT_KEY_USAGE) {
      extKeyUsage = parseExtKeyUsage(value, decodeOptions, errorCode)
    } else if (oid === Oid.SUBJECT_KEY_IDENTIFIER) {
      subjectKeyIdentifier = /** @type {Uint8Array<T>} */ (
        decodeOctetString(decode(value, decodeOptions), { strict })
      )
    }
  }

  return {
    extensions,
    subjectAltNames,
    basicConstraints,
    keyUsage,
    extKeyUsage,
    subjectKeyIdentifier,
  }
}

/**
 * Parse a DER-encoded X.509 Certificate (RFC 5280) into a read-only structured object.
 *
 * Exposes zero-copy `tbsBytes`, `signature`, and `subjectPublicKeyInfo.raw`
 * directly usable with WebCrypto `crypto.subtle.importKey` and `crypto.subtle.verify`.
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} der
 * @param {DecodeOptions} [options]
 * @returns {X509Certificate<T>}
 */
export function parseCertificate(der, options) {
  const strict = options?.strict ?? true
  const root = decode(der, options)
  const certFields = expectSequence(root, 'INVALID_CERTIFICATE', 'Certificate')
  if (certFields.length !== 3) {
    throw new Asn1Error(
      'INVALID_CERTIFICATE',
      'X.509 Certificate must have exactly 3 elements',
      root.offset
    )
  }

  const tbsNode = certFields[0]
  const outerSigAlg = parseAlgorithmIdentifier(
    certFields[1],
    'INVALID_CERTIFICATE'
  )
  const sigBits = decodeBitString(certFields[2], { strict })
  if (sigBits.unusedBits !== 0) {
    throw new Asn1Error(
      'INVALID_CERTIFICATE',
      'Certificate signatureValue must have 0 unused bits',
      certFields[2].offset
    )
  }

  const tbsFields = expectSequence(
    tbsNode,
    'INVALID_CERTIFICATE',
    'TBSCertificate'
  )
  let idx = 0

  /** @type {1 | 2 | 3} */
  let version = 1
  if (
    idx < tbsFields.length &&
    tbsFields[idx].tagClass === TagClass.CONTEXT &&
    tbsFields[idx].tagNumber === 0
  ) {
    const verWrap = tbsFields[idx]
    if (
      !verWrap.constructed ||
      verWrap.children === undefined ||
      verWrap.children.length !== 1
    ) {
      throw new Asn1Error(
        'INVALID_CERTIFICATE',
        'TBSCertificate version [0] must wrap a single INTEGER',
        verWrap.offset
      )
    }
    const verVal = readPkiVersion(
      verWrap.children[0],
      'INVALID_CERTIFICATE',
      2,
      'TBSCertificate'
    )
    if (verVal === 0) {
      if (strict) {
        throw new Asn1Error(
          'INVALID_CERTIFICATE',
          'DER TBSCertificate version v1 (DEFAULT) must not be explicitly encoded',
          verWrap.offset
        )
      }
      version = 1
    } else if (verVal === 1) {
      version = 2
    } else {
      version = 3
    }
    idx++
  }

  if (tbsFields.length - idx < 6) {
    throw new Asn1Error(
      'INVALID_CERTIFICATE',
      'TBSCertificate is missing required fields',
      tbsNode.offset
    )
  }

  const serialNode = tbsFields[idx++]
  if (
    serialNode.tagClass !== TagClass.UNIVERSAL ||
    serialNode.constructed ||
    serialNode.tagNumber !== Tag.INTEGER
  ) {
    throw new Asn1Error(
      'INVALID_CERTIFICATE',
      'TBSCertificate serialNumber must be an INTEGER',
      serialNode.offset
    )
  }
  const serialNumber = serialNode.value
  const serialNumberHex = toHex(serialNumber)

  const tbsSigAlg = parseAlgorithmIdentifier(
    tbsFields[idx++],
    'INVALID_CERTIFICATE'
  )
  if (tbsSigAlg.algorithm !== outerSigAlg.algorithm) {
    throw new Asn1Error(
      'INVALID_CERTIFICATE',
      'TBSCertificate signatureAlgorithm does not match outer signatureAlgorithm',
      certFields[1].offset
    )
  }
  const tbsParamsRaw =
    tbsSigAlg.parameters === undefined
      ? undefined
      : sliceNodeRaw(der, tbsSigAlg.parameters)
  const outerParamsRaw =
    outerSigAlg.parameters === undefined
      ? undefined
      : sliceNodeRaw(der, outerSigAlg.parameters)
  if (
    (tbsParamsRaw === undefined) !== (outerParamsRaw === undefined) ||
    (tbsParamsRaw !== undefined &&
      outerParamsRaw !== undefined &&
      !bytesEqual(tbsParamsRaw, outerParamsRaw))
  ) {
    throw new Asn1Error(
      'INVALID_CERTIFICATE',
      'TBSCertificate signatureAlgorithm parameters do not match outer signatureAlgorithm',
      certFields[1].offset
    )
  }

  const issuer = parseDistinguishedName(
    tbsFields[idx++],
    der,
    'INVALID_CERTIFICATE'
  )

  const validityFields = expectSequence(
    tbsFields[idx++],
    'INVALID_CERTIFICATE',
    'Validity'
  )
  if (validityFields.length !== 2) {
    throw new Asn1Error(
      'INVALID_CERTIFICATE',
      'Validity must have exactly 2 elements (notBefore, notAfter)',
      tbsFields[idx - 1].offset
    )
  }
  const validity = {
    notBefore: decodeTime(validityFields[0], { strict }),
    notAfter: decodeTime(validityFields[1], { strict }),
  }

  const subject = parseDistinguishedName(
    tbsFields[idx++],
    der,
    'INVALID_CERTIFICATE'
  )
  const subjectPublicKeyInfo = parseSpkiNode(
    tbsFields[idx++],
    der,
    'INVALID_CERTIFICATE'
  )

  /** @type {Uint8Array<T> | undefined} */
  let issuerUniqueId
  /** @type {Uint8Array<T> | undefined} */
  let subjectUniqueId
  /** @type {X509Extension<T>[]} */
  let extensions = []
  /** @type {SubjectAltName<T>[]} */
  let subjectAltNames = []
  /** @type {BasicConstraints | undefined} */
  let basicConstraints
  /** @type {KeyUsageName[] | undefined} */
  let keyUsage
  /** @type {string[] | undefined} */
  let extKeyUsage
  /** @type {Uint8Array<T> | undefined} */
  let subjectKeyIdentifier

  if (
    idx < tbsFields.length &&
    tbsFields[idx].tagClass === TagClass.CONTEXT &&
    tbsFields[idx].tagNumber === 1
  ) {
    if (version < 2) {
      throw new Asn1Error(
        'INVALID_CERTIFICATE',
        'issuerUniqueID requires X.509 v2 or v3',
        tbsFields[idx].offset
      )
    }
    issuerUniqueId = /** @type {Uint8Array<T>} */ (
      decodeBitString(tbsFields[idx].value, { strict }).bytes
    )
    idx++
  }

  if (
    idx < tbsFields.length &&
    tbsFields[idx].tagClass === TagClass.CONTEXT &&
    tbsFields[idx].tagNumber === 2
  ) {
    if (version < 2) {
      throw new Asn1Error(
        'INVALID_CERTIFICATE',
        'subjectUniqueID requires X.509 v2 or v3',
        tbsFields[idx].offset
      )
    }
    subjectUniqueId = /** @type {Uint8Array<T>} */ (
      decodeBitString(tbsFields[idx].value, { strict }).bytes
    )
    idx++
  }

  if (
    idx < tbsFields.length &&
    tbsFields[idx].tagClass === TagClass.CONTEXT &&
    tbsFields[idx].tagNumber === 3
  ) {
    if (version !== 3) {
      throw new Asn1Error(
        'INVALID_CERTIFICATE',
        'Extensions [3] require X.509 v3',
        tbsFields[idx].offset
      )
    }
    const extWrap = tbsFields[idx]
    if (
      !extWrap.constructed ||
      extWrap.children === undefined ||
      extWrap.children.length !== 1
    ) {
      throw new Asn1Error(
        'INVALID_CERTIFICATE',
        'TBSCertificate extensions [3] must wrap a single SEQUENCE',
        extWrap.offset
      )
    }
    const parsedExts = parseExtensionsSequence(
      extWrap.children[0],
      der,
      options,
      'INVALID_CERTIFICATE'
    )
    extensions = parsedExts.extensions
    subjectAltNames = parsedExts.subjectAltNames
    basicConstraints = parsedExts.basicConstraints
    keyUsage = parsedExts.keyUsage
    extKeyUsage = parsedExts.extKeyUsage
    subjectKeyIdentifier = parsedExts.subjectKeyIdentifier
    idx++
  }

  if (idx !== tbsFields.length) {
    throw new Asn1Error(
      'INVALID_CERTIFICATE',
      'Unexpected trailing field in TBSCertificate',
      tbsFields[idx].offset
    )
  }

  /** @type {X509Certificate<T>} */
  const cert = {
    version,
    serialNumber: /** @type {Uint8Array<T>} */ (serialNumber),
    serialNumberHex,
    signatureAlgorithm: outerSigAlg,
    issuer,
    validity,
    subject,
    subjectPublicKeyInfo,
    extensions,
    subjectAltNames,
    signature: /** @type {Uint8Array<T>} */ (sigBits.bytes),
    tbsBytes: sliceNodeRaw(der, tbsNode),
    raw: der,
  }

  if (issuerUniqueId !== undefined) {
    cert.issuerUniqueId = issuerUniqueId
  }
  if (subjectUniqueId !== undefined) {
    cert.subjectUniqueId = subjectUniqueId
  }
  if (basicConstraints !== undefined) {
    cert.basicConstraints = basicConstraints
  }
  if (keyUsage !== undefined) {
    cert.keyUsage = keyUsage
  }
  if (extKeyUsage !== undefined) {
    cert.extKeyUsage = extKeyUsage
  }
  if (subjectKeyIdentifier !== undefined) {
    cert.subjectKeyIdentifier = subjectKeyIdentifier
  }

  return cert
}

/**
 * Parse a DER-encoded PKCS#10 Certificate Signing Request (RFC 2986) into a
 * read-only structured object.
 *
 * Automatically extracts requested X.509 extensions (SANs, BasicConstraints,
 * KeyUsage, ExtKeyUsage, SubjectKeyIdentifier) from PKCS#9 `extensionRequest`
 * (`1.2.840.113549.1.9.14`).
 *
 * @template {ArrayBufferLike} [T=ArrayBuffer]
 * @param {Uint8Array<T>} der
 * @param {DecodeOptions} [options]
 * @returns {X509Csr<T>}
 */
export function parseCsr(der, options) {
  const strict = options?.strict ?? true
  const checkSetOrder = options?.checkSetOrder ?? strict
  const root = decode(der, options)
  const csrFields = expectSequence(root, 'INVALID_CSR', 'CertificationRequest')
  if (csrFields.length !== 3) {
    throw new Asn1Error(
      'INVALID_CSR',
      'CertificationRequest must have exactly 3 elements',
      root.offset
    )
  }

  const criNode = csrFields[0]
  const signatureAlgorithm = parseAlgorithmIdentifier(
    csrFields[1],
    'INVALID_CSR'
  )
  const sigBits = decodeBitString(csrFields[2], { strict })
  if (sigBits.unusedBits !== 0) {
    throw new Asn1Error(
      'INVALID_CSR',
      'CSR signature BIT STRING must have 0 unused bits',
      csrFields[2].offset
    )
  }

  const criFields = expectSequence(
    criNode,
    'INVALID_CSR',
    'CertificationRequestInfo'
  )
  if (criFields.length !== 4) {
    throw new Asn1Error(
      'INVALID_CSR',
      'CertificationRequestInfo must have exactly 4 elements',
      criNode.offset
    )
  }

  readPkiVersion(criFields[0], 'INVALID_CSR', 0, 'PKCS#10 CSR')

  const subject = parseDistinguishedName(criFields[1], der, 'INVALID_CSR')
  const subjectPublicKeyInfo = parseSpkiNode(criFields[2], der, 'INVALID_CSR')

  const attrsNode = criFields[3]
  if (
    attrsNode.tagClass !== TagClass.CONTEXT ||
    !attrsNode.constructed ||
    attrsNode.tagNumber !== 0 ||
    attrsNode.children === undefined
  ) {
    throw new Asn1Error(
      'INVALID_CSR',
      'CertificationRequestInfo attributes must be constructed [0]',
      attrsNode.offset
    )
  }

  if (checkSetOrder && attrsNode.children.length >= 2) {
    assertCanonicalSetOfOrder(der, attrsNode.children)
  }

  /** @type {CsrAttribute[]} */
  const attributes = []
  /** @type {X509Extension<T>[]} */
  let extensions = []
  /** @type {SubjectAltName<T>[]} */
  let subjectAltNames = []
  /** @type {BasicConstraints | undefined} */
  let basicConstraints
  /** @type {KeyUsageName[] | undefined} */
  let keyUsage
  /** @type {string[] | undefined} */
  let extKeyUsage
  /** @type {Uint8Array<T> | undefined} */
  let subjectKeyIdentifier
  let seenExtensionRequest = false

  for (let i = 0; i < attrsNode.children.length; i++) {
    const attrNode = attrsNode.children[i]
    const attrFields = expectSequence(attrNode, 'INVALID_CSR', 'Attribute')
    if (attrFields.length !== 2) {
      throw new Asn1Error(
        'INVALID_CSR',
        'CSR Attribute must have exactly 2 elements',
        attrNode.offset
      )
    }
    const oidNode = attrFields[0]
    if (
      oidNode.tagClass !== TagClass.UNIVERSAL ||
      oidNode.constructed ||
      oidNode.tagNumber !== Tag.OBJECT_IDENTIFIER
    ) {
      throw new Asn1Error(
        'INVALID_CSR',
        'CSR Attribute type must be an OBJECT IDENTIFIER',
        oidNode.offset
      )
    }
    const oid = decodeOid(oidNode.value)
    const valsNode = attrFields[1]
    if (
      valsNode.tagClass !== TagClass.UNIVERSAL ||
      !valsNode.constructed ||
      valsNode.tagNumber !== Tag.SET ||
      valsNode.children === undefined
    ) {
      throw new Asn1Error(
        'INVALID_CSR',
        'CSR Attribute values must be a SET',
        valsNode.offset
      )
    }

    if (checkSetOrder && valsNode.children.length >= 2) {
      assertCanonicalSetOfOrder(der, valsNode.children)
    }

    attributes.push({ oid, values: valsNode.children })

    if (oid === Oid.EXTENSION_REQUEST) {
      if (seenExtensionRequest) {
        throw new Asn1Error(
          'INVALID_CSR',
          'Duplicate extensionRequest attribute in CSR',
          oidNode.offset
        )
      }
      seenExtensionRequest = true
      if (valsNode.children.length !== 1) {
        throw new Asn1Error(
          'INVALID_CSR',
          'CSR extensionRequest attribute must be single-valued',
          valsNode.offset
        )
      }
      const parsedExts = parseExtensionsSequence(
        valsNode.children[0],
        der,
        options,
        'INVALID_CSR'
      )
      extensions = parsedExts.extensions
      subjectAltNames = parsedExts.subjectAltNames
      basicConstraints = parsedExts.basicConstraints
      keyUsage = parsedExts.keyUsage
      extKeyUsage = parsedExts.extKeyUsage
      subjectKeyIdentifier = parsedExts.subjectKeyIdentifier
    }
  }

  /** @type {X509Csr<T>} */
  const csr = {
    version: 0,
    subject,
    subjectPublicKeyInfo,
    attributes,
    extensions,
    subjectAltNames,
    signatureAlgorithm,
    signature: /** @type {Uint8Array<T>} */ (sigBits.bytes),
    tbsBytes: sliceNodeRaw(der, criNode),
    raw: der,
  }

  if (basicConstraints !== undefined) {
    csr.basicConstraints = basicConstraints
  }
  if (keyUsage !== undefined) {
    csr.keyUsage = keyUsage
  }
  if (extKeyUsage !== undefined) {
    csr.extKeyUsage = extKeyUsage
  }
  if (subjectKeyIdentifier !== undefined) {
    csr.subjectKeyIdentifier = subjectKeyIdentifier
  }

  return csr
}
