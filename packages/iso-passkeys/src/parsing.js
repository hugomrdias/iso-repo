/** biome-ignore-all lint/suspicious/noAssignInExpressions: needed */
import { base64url } from 'iso-base/rfc4648'
import { utf8 } from 'iso-base/utf8'
import { decode, decodeFirst, permissiveDecodeOptions, Tag } from 'iso-cbor'
import { PasskeyError } from './errors.js'

/**
 * Real WebAuthn authenticators occasionally emit non-canonical CBOR (such as
 * non-minimal integer/length encodings or unsorted map keys) and COSE keys use
 * integer map keys, so decode with `useMaps: true` on top of
 * `permissiveDecodeOptions` while keeping `maxDepth` and duplicate-key checks.
 *
 * @type {Readonly<import('iso-cbor/types').DecodeOptions>}
 */
const WEBAUTHN_CBOR_OPTIONS = Object.freeze({
  ...permissiveDecodeOptions,
  useMaps: true,
  rejectDuplicateKeys: true,
  maxRetainedBufferRatio: 0,
})

/**
 * Recursively convert decoded CBOR `Map` values into plain objects so
 * integer-keyed COSE keys and string-keyed WebAuthn structures remain
 * compatible with `COSEPublicKey`, `AttestationObject`, and `cose.js`.
 *
 * @param {unknown} value
 * @returns {any}
 */
function cborMapsToObjects(value) {
  if (value instanceof Map) {
    /** @type {Record<string, unknown>} */
    const obj = {}
    for (const [key, entryValue] of value) {
      if (
        typeof key !== 'string' &&
        typeof key !== 'bigint' &&
        !(typeof key === 'number' && Number.isInteger(key))
      ) {
        throw new PasskeyError(
          'ERR_PASSKEY_INVALID_ATTESTATION',
          'CBOR map key must be a string or integer'
        )
      }
      const prop = String(key)
      if (Object.hasOwn(obj, prop)) {
        throw new PasskeyError(
          'ERR_PASSKEY_INVALID_ATTESTATION',
          'Duplicate key in CBOR map'
        )
      }
      const converted = cborMapsToObjects(entryValue)
      if (prop === '__proto__') {
        Object.defineProperty(obj, prop, {
          value: converted,
          writable: true,
          enumerable: true,
          configurable: true,
        })
      } else {
        obj[prop] = converted
      }
    }
    return obj
  }
  if (Array.isArray(value)) {
    return value.map(cborMapsToObjects)
  }
  if (value instanceof Tag) {
    return new Tag(value.tag, cborMapsToObjects(value.value))
  }
  return value
}

/**
 * Parse AttestationObject as CBOR
 *
 * @param {ArrayBuffer} buf
 */
export function parseAttestationObject(buf) {
  const decoded = decode(new Uint8Array(buf), WEBAUTHN_CBOR_OPTIONS)
  if (!(decoded instanceof Map)) {
    throw new PasskeyError(
      'ERR_PASSKEY_INVALID_ATTESTATION',
      'Attestation object must be a CBOR map'
    )
  }
  const o = cborMapsToObjects(decoded)
  if (!(o.authData instanceof Uint8Array)) {
    throw new PasskeyError(
      'ERR_PASSKEY_INVALID_ATTESTATION',
      'Attestation object is missing authData bytes'
    )
  }

  return /** @type {import('./types').AttestationObject} */ ({
    fmt: o.fmt,
    attSmt: o.attStmt ?? o.attSmt,
    authData: parseAuthenticatorData(o.authData),
  })
}

/**
 * Parse credential.response.getAuthenticatorData() return by navigator.credentials.create()
 *
 * @see https://w3c.github.io/webauthn/#sctn-authenticator-data
 *
 * @param {Uint8Array} data
 */
export function parseAuthenticatorData(data) {
  const bytes =
    data.constructor === Uint8Array
      ? data
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)

  if (bytes.byteLength < 37) {
    throw new PasskeyError(
      'ERR_PASSKEY_INVALID_AUTH_DATA',
      `Authenticator data has ${bytes.byteLength} bytes, expected at least 37 bytes.`
    )
  }
  let pointer = 0

  const dataView = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const rpIdHash = bytes.slice(pointer, (pointer += 32))
  const flagsBytes = bytes.slice(pointer, (pointer += 1))
  const flagsInt = flagsBytes[0]

  // Bit positions can be referenced here:
  // https://www.w3.org/TR/webauthn-2/#flags
  const flags = {
    // eslint-disable-next-line unicorn/prefer-math-trunc
    up: Boolean(flagsInt & (1 << 0)), // User Presence
    uv: Boolean(flagsInt & (1 << 2)), // User Verified
    be: Boolean(flagsInt & (1 << 3)), // Backup Eligibility
    bs: Boolean(flagsInt & (1 << 4)), // Backup State
    at: Boolean(flagsInt & (1 << 6)), // Attested Credential Data Present
    ed: Boolean(flagsInt & (1 << 7)), // Extension Data Present
    flagsInt,
  }

  const signCountBytes = bytes.slice(pointer, pointer + 4)
  const signCount = dataView.getUint32(pointer, false)
  pointer += 4

  /** @type {Uint8Array | undefined} */
  let aaguid
  /** @type {Uint8Array | undefined} */
  let credentialID
  /** @type {Uint8Array | undefined} */
  let credentialPublicKeyBytes
  /** @type {import('./types').COSEPublicKey | undefined} */
  let credentialPublicKey

  if (flags.at) {
    if (bytes.byteLength < pointer + 18) {
      throw new PasskeyError(
        'ERR_PASSKEY_INVALID_AUTH_DATA',
        'Authenticator data truncated before attested credential header'
      )
    }

    aaguid = bytes.slice(pointer, (pointer += 16))

    const credIDLen = dataView.getUint16(pointer)
    pointer += 2

    if (bytes.byteLength < pointer + credIDLen) {
      throw new PasskeyError(
        'ERR_PASSKEY_INVALID_AUTH_DATA',
        'Authenticator data truncated inside credential ID'
      )
    }

    credentialID = bytes.slice(pointer, (pointer += credIDLen))

    const [decodedKey, bytesRead] = decodeFirst(
      bytes.subarray(pointer),
      WEBAUTHN_CBOR_OPTIONS
    )
    if (!(decodedKey instanceof Map)) {
      throw new PasskeyError(
        'ERR_PASSKEY_INVALID_AUTH_DATA',
        'Credential public key must be a CBOR map'
      )
    }

    credentialPublicKeyBytes = bytes.slice(pointer, pointer + bytesRead)
    credentialPublicKey = cborMapsToObjects(decodedKey)
    pointer += bytesRead
  }

  let extensionsData
  let extensionsDataBytes

  if (flags.ed) {
    const [decodedExtensions, bytesRead] = decodeFirst(
      bytes.subarray(pointer),
      WEBAUTHN_CBOR_OPTIONS
    )
    if (!(decodedExtensions instanceof Map)) {
      throw new PasskeyError(
        'ERR_PASSKEY_INVALID_AUTH_DATA',
        'Extensions data must be a CBOR map'
      )
    }

    extensionsDataBytes = bytes.slice(pointer, pointer + bytesRead)
    extensionsData = cborMapsToObjects(decodedExtensions)
    pointer += bytesRead
  }

  // Pointer should be at the end of the authenticator data, otherwise too much data was sent
  if (bytes.byteLength > pointer) {
    throw new PasskeyError(
      'ERR_PASSKEY_INVALID_AUTH_DATA',
      'Leftover bytes detected while parsing authenticator data'
    )
  }

  return {
    rpIdHash,
    flagsBytes,
    flags,
    signCountBytes,
    signCount,
    aaguid,
    credentialID,
    credentialPublicKey,
    credentialPublicKeyBytes,
    extensionsData,
    extensionsDataBytes,
  }
}

/**
 * Parse CredentialDescriptor as JSON
 *
 * @param {import('./types').PublicKeyCredentialDescriptorJSON} descriptor
 * @returns {PublicKeyCredentialDescriptor}
 */
export function toPublicKeyCredentialDescriptor(descriptor) {
  const { id } = descriptor

  return {
    ...descriptor,
    id: /** @type {BufferSource} */ (base64url.decode(id)),
  }
}

/**
 * Parse CredentialRequestOptions as JSON
 *
 * @see https://w3c.github.io/webauthn/#sctn-parseRequestOptionsFromJSON
 * @param {import('./types').PublicKeyCredentialRequestOptionsJSON} options
 * @returns {PublicKeyCredentialRequestOptions}
 */
export function parseRequestOptionsFromJSON(options) {
  let allowCredentials
  if (options.allowCredentials?.length !== 0) {
    allowCredentials = options.allowCredentials?.map(
      toPublicKeyCredentialDescriptor
    )
  }
  return {
    challenge: /** @type {BufferSource} */ (
      base64url.decode(options.challenge)
    ),
    timeout: options.timeout,
    rpId: options.rpId,
    allowCredentials,
    userVerification: options.userVerification,
    extensions: options.extensions,
  }
}

/**
 * Parse CredentialCreationOptions as JSON
 *
 * @see https://w3c.github.io/webauthn/#sctn-parseCreationOptionsFromJSON
 * @param {import('./types').PublicKeyCredentialCreationOptionsJSON} options
 * @returns {PublicKeyCredentialCreationOptions}
 */
export function parseCreationOptionsFromJSON(options) {
  let excludeCredentials
  if (options.excludeCredentials?.length !== 0) {
    excludeCredentials = options.excludeCredentials?.map(
      toPublicKeyCredentialDescriptor
    )
  }

  return {
    pubKeyCredParams: [-8, -7, -257].map((id) => ({
      alg: id,
      type: 'public-key',
    })),
    ...options,
    challenge: /** @type {BufferSource} */ (
      base64url.decode(options.challenge)
    ),
    user: {
      ...options.user,
      id: /** @type {BufferSource} */ (utf8.decode(options.user.id)),
    },

    excludeCredentials,
  }
}

/**
 * Public Key Credential to JSON
 *
 * TODO: either split into to functions or make the return types match the input
 *
 * @see https://w3c.github.io/webauthn/#dom-publickeycredential-tojson
 * @param {import('./types').AuthenticationPublicKeyCredential | import('./types').RegistrationPublicKeyCredential} credential
 */
export function publicKeyCredentialToJSON(credential) {
  // @ts-expect-error TODO: fix this
  if (credential.response.signature) {
    const { rawId, id, type, authenticatorAttachment, response } =
      /** @type {import('./types').AuthenticationPublicKeyCredential} */ (
        credential
      )
    /** @type {import('./types').AuthenticationResponseJSON} */
    const rsp = {
      id,
      rawId: base64url.encode(new Uint8Array(rawId)),
      type,
      authenticatorAttachment,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: {
        authenticatorData: base64url.encode(
          new Uint8Array(response.authenticatorData)
        ),
        clientDataJSON: base64url.encode(
          new Uint8Array(response.clientDataJSON)
        ),
        signature: base64url.encode(new Uint8Array(response.signature)),
        userHandle: response.userHandle
          ? utf8.encode(new Uint8Array(response.userHandle))
          : undefined,
      },
    }

    return rsp
  }
  const { rawId, id, type, authenticatorAttachment, response } =
    /** @type {import('./types').RegistrationPublicKeyCredential} */ (
      credential
    )
  /** @type {import('./types').RegistrationResponseJSON} */
  const rsp = {
    id,
    rawId: base64url.encode(new Uint8Array(rawId)),
    type,
    authenticatorAttachment,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: {
      clientDataJSON: base64url.encode(new Uint8Array(response.clientDataJSON)),
      attestationObject: base64url.encode(
        new Uint8Array(response.attestationObject)
      ),
      transports: response.getTransports(),
    },
  }
  return rsp
}

/**
 *
 * @param {import('./types').RegistrationPublicKeyCredential} credential
 */
export function parseRegistrationCredential(credential) {
  /** @type {import('./types').CollectedClientData} */
  const clientData = JSON.parse(
    utf8.encode(new Uint8Array(credential.response.clientDataJSON))
  )

  return {
    id: credential.id,
    clientData,
    attestationObject: parseAttestationObject(
      credential.response.attestationObject
    ),
    transports: credential.response.getTransports(),
    authenticatorAttachment: credential.authenticatorAttachment,
    clientExtensionResults: credential.getClientExtensionResults(),
    type: credential.type,
  }
}

/**
 *
 * @param {import('./types').AuthenticationPublicKeyCredential} credential
 */
export function parseAuthenticationCredential(credential) {
  /** @type {import('./types').CollectedClientData} */
  const clientData = JSON.parse(
    utf8.encode(new Uint8Array(credential.response.clientDataJSON))
  )

  return {
    id: credential.id,
    clientData,
    clientDataBytes: new Uint8Array(credential.response.clientDataJSON),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment,
    authenticatorData: parseAuthenticatorData(
      new Uint8Array(credential.response.authenticatorData)
    ),
    authenticatorDataBytes: new Uint8Array(
      credential.response.authenticatorData
    ),
    clientExtensionResults: credential.getClientExtensionResults(),
    signature: new Uint8Array(credential.response.signature),
    userHandle: credential.response.userHandle
      ? utf8.encode(new Uint8Array(credential.response.userHandle))
      : undefined,
  }
}
