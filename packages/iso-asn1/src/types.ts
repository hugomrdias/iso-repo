/**
 * TypeScript definitions for `iso-asn1`.
 *
 * @module
 */

/**
 * ASN.1 identifier tag class (bits 8–7 of the initial identifier octet).
 *
 * - `0`: Universal
 * - `1`: Application
 * - `2`: Context-specific
 * - `3`: Private
 */
export type TagClassValue = 0 | 1 | 2 | 3

/**
 * Structured, privacy-safe error codes thrown by `Asn1Error`.
 */
export type Asn1ErrorCode =
  | 'ERR_ASN1_TRUNCATED'
  | 'ERR_ASN1_TRAILING_DATA'
  | 'ERR_ASN1_INVALID_TAG'
  | 'ERR_ASN1_NON_CANONICAL_TAG'
  | 'ERR_ASN1_TAG_OVERFLOW'
  | 'ERR_ASN1_INVALID_LENGTH'
  | 'ERR_ASN1_NON_CANONICAL_LENGTH'
  | 'ERR_ASN1_INDEFINITE_LENGTH'
  | 'ERR_ASN1_LENGTH_OVERFLOW'
  | 'ERR_ASN1_LENGTH_EXCEEDS_PARENT'
  | 'ERR_ASN1_INVALID_CONSTRUCTED'
  | 'ERR_ASN1_CONSTRUCTED_STRING_IN_DER'
  | 'ERR_ASN1_UNEXPECTED_EOC'
  | 'ERR_ASN1_MAX_DEPTH_EXCEEDED'
  | 'ERR_ASN1_MAX_NODES_EXCEEDED'
  | 'ERR_ASN1_MAX_BYTES_EXCEEDED'
  | 'ERR_ASN1_INVALID_BOOLEAN'
  | 'ERR_ASN1_NON_CANONICAL_BOOLEAN'
  | 'ERR_ASN1_INVALID_INTEGER'
  | 'ERR_ASN1_NON_CANONICAL_INTEGER'
  | 'ERR_ASN1_INVALID_BIT_STRING'
  | 'ERR_ASN1_NON_CANONICAL_BIT_STRING'
  | 'ERR_ASN1_INVALID_NULL'
  | 'ERR_ASN1_INVALID_OID'
  | 'ERR_ASN1_NON_CANONICAL_OID'
  | 'ERR_ASN1_INVALID_UTF8'
  | 'ERR_ASN1_INVALID_STRING'
  | 'ERR_ASN1_INVALID_TIME'
  | 'ERR_ASN1_NON_CANONICAL_TIME'
  | 'ERR_ASN1_NON_CANONICAL_SET_ORDER'
  | 'ERR_ASN1_UNEXPECTED_TAG'
  | 'ERR_ASN1_INVALID_INPUT'
  | 'ERR_ASN1_INVALID_PEM'
  | 'ERR_ASN1_PEM_LABEL_MISMATCH'
  | 'ERR_ASN1_PEM_UNEXPECTED_LABEL'
  | 'ERR_ASN1_INVALID_BASE64'
  | 'ERR_ASN1_INVALID_SPKI'
  | 'ERR_ASN1_INVALID_PKCS8'
  | 'ERR_ASN1_INVALID_SIGNATURE'
  | 'ERR_ASN1_INVALID_CERTIFICATE'
  | 'ERR_ASN1_INVALID_CSR'

/**
 * Decoded ASN.1 TLV node.
 *
 * `value` is always a zero-copy `Uint8Array` view into the decoded input
 * buffer covering the content octets (or, for constructed nodes, the full
 * inner content span covering all children).
 */
export interface Asn1Node {
  /** Tag class (`0` Universal, `1` Application, `2` Context, `3` Private). */
  tagClass: TagClassValue
  /** `true` for constructed (container) encodings, `false` for primitive. */
  constructed: boolean
  /** Non-negative tag number (supports both short-form `0..30` and high-tag-number `>= 31`). */
  tagNumber: number
  /** Zero-copy view of the content octets. */
  value: Uint8Array
  /** Decoded child nodes for constructed TLV elements (`undefined` for primitive nodes). */
  children?: Asn1Node[]
  /** Byte offset of the start of this TLV in the source buffer. */
  offset: number
  /** Byte length of the tag + length header octets. */
  headerLength: number
  /** Total byte length of this TLV (including header, content, and any BER EOC marker). */
  byteLength: number
}

/**
 * Input node accepted by `encode()`.
 */
export interface Asn1NodeInput {
  /** Tag class; defaults to `TagClass.UNIVERSAL` (`0`). */
  tagClass?: TagClassValue
  /** Constructed flag; inferred `true` when `children` is provided, else `false`. */
  constructed?: boolean
  /** Non-negative tag number. */
  tagNumber: number
  /** Content bytes for primitive nodes (or pre-encoded content for constructed nodes without `children`). */
  value?: Uint8Array
  /** Child nodes for constructed encodings. */
  children?: readonly Asn1NodeInput[]
}

/**
 * Options for `decode()` and `decodeFirst()`.
 */
export interface DecodeOptions {
  /**
   * Enforce canonical DER rules (X.690 §11). Defaults to `true`.
   *
   * When `true`: rejects indefinite lengths, non-minimal lengths/tags,
   * constructed string types, non-canonical BOOLEAN/INTEGER/BIT STRING/OID/time
   * encodings, invalid UTF-8 in UTF8String, and unsorted `SET` elements.
   */
  strict?: boolean
  /**
   * Allow BER indefinite-length constructed containers (`0x80` ... `0x00 0x00`).
   * Defaults to `false` when `strict` is `true`, and `true` when `strict` is `false`.
   */
  allowIndefinite?: boolean
  /**
   * Enforce canonical DER `SET` / `SET OF` ordering (X.690 §11.5–11.6).
   * Defaults to `true` when `strict` is `true`, and `false` when `strict` is `false`.
   */
  checkSetOrder?: boolean
  /** Maximum container nesting depth. Defaults to `64`. */
  maxDepth?: number
  /** Maximum total TLV nodes allowed. Defaults to `100_000`. */
  maxNodes?: number
  /** Maximum input byte length allowed. Defaults to `16 * 1024 * 1024` (16 MiB). */
  maxBytes?: number
}

/**
 * Result of `decodeFirst()`.
 */
export interface DecodeFirstResult {
  /** The decoded ASN.1 node. */
  node: Asn1Node
  /** Byte offset immediately after the decoded TLV. */
  nextOffset: number
}

/**
 * Options for `encode()`.
 */
export interface EncodeOptions {
  /**
   * Sort `SET` / `SET OF` children into canonical DER octet order (X.690 §11.6).
   * Defaults to `true`.
   *
   * When encoding a schema-defined `SET` (X.690 §11.5) with distinct tags whose
   * tag order differs from encoded octet order, supply children in tag order
   * with `sortSets: false`.
   */
  sortSets?: boolean
  /** Maximum container nesting depth. Defaults to `64`. */
  maxDepth?: number
  /** Maximum total TLV nodes allowed. Defaults to `100_000`. */
  maxNodes?: number
  /** Maximum output byte length allowed. Defaults to `16 * 1024 * 1024` (16 MiB). */
  maxBytes?: number
}

/**
 * Options for `readLength()`.
 */
export interface ReadLengthOptions {
  /** Reject non-minimal length encodings (X.690 §11). Defaults to `true`. */
  strict?: boolean
  /** Allow BER indefinite length (`0x80`). Defaults to `false`. */
  allowIndefinite?: boolean
  /** Upper bound for definite lengths (defaults to `end - contentOffset`). */
  maxLength?: number
}

/**
 * Decoded identifier tag header from `readTag()`.
 */
export interface TagReadResult {
  tagClass: TagClassValue
  constructed: boolean
  tagNumber: number
  byteLength: number
  nextOffset: number
}

/**
 * Decoded length header from `readLength()`.
 */
export interface LengthReadResult {
  /** Decoded definite length (`-1` when `indefinite` is `true`). */
  length: number
  /** `true` if BER indefinite length (`0x80`) was read. */
  indefinite: boolean
  byteLength: number
  nextOffset: number
}

/**
 * Decoded ASN.1 BIT STRING value.
 */
export interface BitStringValue {
  /** Zero-copy view of the bit-string content octets (excluding the leading unused-bits octet). */
  bytes: Uint8Array
  /** Number of unused trailing bits in the final octet (`0..7`). */
  unusedBits: number
}

/**
 * Options for `decodeBoolean`, `decodeInteger`, `decodeBitString`, `decodeTime`, etc.
 */
export interface ValueDecodeOptions {
  /** Enforce canonical DER value encoding. Defaults to `true`. */
  strict?: boolean
}

/**
 * Single decoded RFC 7468 PEM block.
 */
export interface PemBlock {
  /** Encapsulation label (e.g. `'CERTIFICATE'`, `'PUBLIC KEY'`, `'PRIVATE KEY'`). */
  label: string
  /** Decoded DER payload bytes (always freshly allocated `ArrayBuffer`-backed). */
  bytes: Uint8Array<ArrayBuffer>
}

/**
 * Options for `decodePem()`.
 */
export interface PemDecodeOptions {
  /** Expected PEM label or list of allowed labels. */
  expectedLabel?: string | readonly string[]
  /**
   * Allow non-whitespace explanatory text outside the encapsulation boundaries
   * per RFC 7468 §2. Defaults to `false` in `decodePem()` and `true` in `decodePemAll()`.
   */
  allowExplanatoryText?: boolean
  /** Maximum input byte length allowed. Defaults to `16 * 1024 * 1024` (16 MiB). */
  maxBytes?: number
}

/**
 * Options for `decodePemAll()`.
 */
export interface PemDecodeAllOptions extends PemDecodeOptions {
  /** Maximum number of PEM blocks allowed. Defaults to `1024`. */
  maxBlocks?: number
}

/**
 * Options for `encodePem()`.
 */
export interface PemEncodeOptions {
  /** Base64 characters per line (must be a positive multiple of 4). Defaults to `64`. */
  lineLength?: number
  /** Line ending sequence. Defaults to `'\n'`. */
  eol?: '\n' | '\r\n'
}

/**
 * X.509 `AlgorithmIdentifier` (`SEQUENCE { algorithm OID, parameters ANY OPTIONAL }`).
 */
export interface AlgorithmIdentifier {
  /** Dot-separated algorithm OID (e.g. `'1.2.840.10045.2.1'`). */
  algorithm: string
  /** Optional raw ASN.1 parameters node. */
  parameters?: Asn1Node
}

/**
 * Decoded `SubjectPublicKeyInfo` (SPKI, RFC 5280 §4.1).
 */
export interface SpkiInfo<T extends ArrayBufferLike = ArrayBuffer> {
  algorithm: AlgorithmIdentifier
  /** Zero-copy view of the subject public key bytes (from BIT STRING with 0 unused bits). */
  publicKey: Uint8Array<T>
  /** Named curve OID when `algorithm.algorithm` is `ecPublicKey` (`1.2.840.10045.2.1`) and parameters is an OID. */
  namedCurve?: string
  /** Zero-copy view of the complete DER-encoded SPKI bytes (usable directly with WebCrypto `importKey('spki', ...)`). */
  raw: Uint8Array<T>
}

/**
 * Input for `encodeSpki()`.
 */
export interface SpkiInput {
  /** Algorithm OID string or full `AlgorithmIdentifier`. */
  algorithm: string | { algorithm: string; parameters?: Asn1NodeInput }
  /** Public key bytes to wrap in a BIT STRING (0 unused bits). */
  publicKey: Uint8Array
  /** Optional named curve OID (required when `algorithm` is `ecPublicKey` without explicit parameters). */
  namedCurve?: string
}

/**
 * Decoded PKCS#8 `PrivateKeyInfo` / RFC 5958 `OneAsymmetricKey`.
 */
export interface Pkcs8Info<T extends ArrayBufferLike = ArrayBuffer> {
  /** Version (`0` for v1 PKCS#8, `1` for v2 OneAsymmetricKey). */
  version: 0 | 1
  algorithm: AlgorithmIdentifier
  /** Zero-copy view of the inner private key OCTET STRING bytes. */
  privateKey: Uint8Array<T>
  /** Named curve OID when `algorithm.algorithm` is `ecPublicKey` and parameters is an OID. */
  namedCurve?: string
  /** Optional `[0]` attributes nodes. */
  attributes?: Asn1Node[]
  /** Optional `[1]` public key bytes (only present when `version === 1`). */
  publicKey?: Uint8Array<T>
  /** Zero-copy view of the complete DER-encoded PKCS#8 bytes. */
  raw: Uint8Array<T>
}

/**
 * Input for `encodePkcs8()`.
 */
export interface Pkcs8Input {
  /** Version (`0` or `1`). Defaults to `1` if `publicKey` is provided, else `0`. */
  version?: 0 | 1
  /** Algorithm OID string or full `AlgorithmIdentifier`. */
  algorithm: string | { algorithm: string; parameters?: Asn1NodeInput }
  /** Inner private key bytes to wrap in an OCTET STRING. */
  privateKey: Uint8Array
  /** Optional named curve OID (required when `algorithm` is `ecPublicKey` without explicit parameters). */
  namedCurve?: string
  /** Optional `[0]` attributes nodes. */
  attributes?: readonly Asn1NodeInput[]
  /** Optional `[1]` public key bytes (requires version `1`). */
  publicKey?: Uint8Array
}

/**
 * Single attribute inside an X.500 `RelativeDistinguishedName`.
 */
export interface RdnAttribute {
  oid: string
  shortName?: string
  value: string
  tagNumber: number
}

/**
 * Parsed X.500 `DistinguishedName` (`SEQUENCE OF SET OF AttributeTypeAndValue`).
 */
export interface DistinguishedName<T extends ArrayBufferLike = ArrayBuffer> {
  /** Ordered RDNs (each RDN is a non-empty list of attributes). */
  rdns: RdnAttribute[][]
  /** Common Name (`CN`, OID `2.5.4.3`) if present. */
  commonName?: string
  /** Organization (`O`, OID `2.5.4.10`) if present. */
  organization?: string
  /** Organizational Unit (`OU`, OID `2.5.4.11`) if present. */
  organizationalUnit?: string
  /** Country (`C`, OID `2.5.4.6`) if present. */
  country?: string
  /** Locality (`L`, OID `2.5.4.7`) if present. */
  locality?: string
  /** State or Province (`ST`, OID `2.5.4.8`) if present. */
  state?: string
  /** RFC 4514-style formatted distinguished name string. */
  text: string
  /** Zero-copy view of the DER-encoded `Name`. */
  raw: Uint8Array<T>
}

/**
 * Parsed X.509v3 extension.
 */
export interface X509Extension<T extends ArrayBufferLike = ArrayBuffer> {
  oid: string
  critical: boolean
  /** Zero-copy view of the `extnValue` OCTET STRING contents. */
  value: Uint8Array<T>
  /** Zero-copy view of the complete DER-encoded `Extension` SEQUENCE. */
  raw: Uint8Array<T>
}

/**
 * Parsed Subject Alternative Name (`GeneralName`, RFC 5280 §4.2.1.6).
 */
export type SubjectAltName<T extends ArrayBufferLike = ArrayBuffer> =
  | { type: 'dns'; value: string }
  | { type: 'email'; value: string }
  | { type: 'uri'; value: string }
  | { type: 'ip'; value: string; bytes: Uint8Array<T> }
  | { type: 'rid'; value: string }
  | { type: 'dirName'; value: DistinguishedName<T> }
  | { type: 'otherName'; oid: string; value: Uint8Array<T> }
  | { type: 'unknown'; tagNumber: number; value: Uint8Array<T> }

/**
 * Parsed X.509 `BasicConstraints` extension (OID `2.5.29.19`).
 */
export interface BasicConstraints {
  ca: boolean
  pathLenConstraint?: number
}

/**
 * Standard X.509 `KeyUsage` bit names (RFC 5280 §4.2.1.3).
 */
export type KeyUsageName =
  | 'digitalSignature'
  | 'nonRepudiation'
  | 'keyEncipherment'
  | 'dataEncipherment'
  | 'keyAgreement'
  | 'keyCertSign'
  | 'cRLSign'
  | 'encipherOnly'
  | 'decipherOnly'

/**
 * Read-only parsed X.509 Certificate (RFC 5280).
 */
export interface X509Certificate<T extends ArrayBufferLike = ArrayBuffer> {
  /** Certificate version (`1`, `2`, or `3`). */
  version: 1 | 2 | 3
  /** Zero-copy view of the DER INTEGER serial number content octets. */
  serialNumber: Uint8Array<T>
  /** Lowercase hex representation of the serial number. */
  serialNumberHex: string
  /** Outer `signatureAlgorithm` (validated to match `tbsCertificate.signature`). */
  signatureAlgorithm: AlgorithmIdentifier
  issuer: DistinguishedName<T>
  validity: {
    notBefore: Date
    notAfter: Date
  }
  subject: DistinguishedName<T>
  subjectPublicKeyInfo: SpkiInfo<T>
  issuerUniqueId?: Uint8Array<T>
  subjectUniqueId?: Uint8Array<T>
  extensions: X509Extension<T>[]
  subjectAltNames: SubjectAltName<T>[]
  basicConstraints?: BasicConstraints
  keyUsage?: KeyUsageName[]
  extKeyUsage?: string[]
  subjectKeyIdentifier?: Uint8Array<T>
  /** Zero-copy view of the `signatureValue` BIT STRING bytes (0 unused bits). */
  signature: Uint8Array<T>
  /** Zero-copy view of the exact `TBSCertificate` DER TLV bytes for signature verification. */
  tbsBytes: Uint8Array<T>
  /** Zero-copy view of the complete DER-encoded certificate. */
  raw: Uint8Array<T>
}

/**
 * Single attribute inside a PKCS#10 `CertificationRequestInfo`.
 */
export interface CsrAttribute {
  oid: string
  values: Asn1Node[]
}

/**
 * Read-only parsed PKCS#10 Certificate Signing Request (RFC 2986).
 */
export interface X509Csr<T extends ArrayBufferLike = ArrayBuffer> {
  /** CSR version (RFC 2986 requires `0`). */
  version: 0
  subject: DistinguishedName<T>
  subjectPublicKeyInfo: SpkiInfo<T>
  attributes: CsrAttribute[]
  /** Extensions extracted from PKCS#9 `extensionRequest` (`1.2.840.113549.1.9.14`), if present. */
  extensions: X509Extension<T>[]
  subjectAltNames: SubjectAltName<T>[]
  basicConstraints?: BasicConstraints
  keyUsage?: KeyUsageName[]
  extKeyUsage?: string[]
  subjectKeyIdentifier?: Uint8Array<T>
  signatureAlgorithm: AlgorithmIdentifier
  /** Zero-copy view of the CSR `signature` BIT STRING bytes (0 unused bits). */
  signature: Uint8Array<T>
  /** Zero-copy view of the exact `CertificationRequestInfo` DER TLV bytes for signature verification. */
  tbsBytes: Uint8Array<T>
  /** Zero-copy view of the complete DER-encoded CSR. */
  raw: Uint8Array<T>
}
