import * as ed from '@noble/ed25519'
import { ecdsaDerToRaw } from 'iso-asn1/pki'
import { base64url } from 'iso-base/rfc4648'
import { concat } from 'iso-base/utils'
import {
  COSEKEYS_MAP,
  getCoseKeyType,
  hash,
  mapCoseAlgToWebCryptoAlg,
} from './cose.js'
import { PasskeyError } from './errors.js'

/**
 * @typedef {{ authenticatorDataBytes: Uint8Array<ArrayBuffer>, clientDataBytes: Uint8Array<ArrayBuffer>, signature:Uint8Array<ArrayBuffer> }} AuthData
 */

/**
 * In WebAuthn, EC2 signatures are wrapped in ASN.1 structure so we need to peel r and s apart.
 *
 * See https://www.w3.org/TR/webauthn-2/#sctn-signature-attestation-types
 *
 * @param {Uint8Array<ArrayBuffer>} signature
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function unwrapEC2Signature(signature) {
  return ecdsaDerToRaw(signature, 32)
}

/**
 * Validate EC2 signature
 *
 * @param {AuthData} data
 * @param {import('./types').COSEPublicKeyEC2} key
 */
export async function validateEC2(data, key) {
  const { authenticatorDataBytes, clientDataBytes, signature } = data

  const clientDataHash = await hash(clientDataBytes)
  const sigBase = concat([authenticatorDataBytes, clientDataHash])
  const unwrappedSig = unwrapEC2Signature(signature)

  const alg = key[COSEKEYS_MAP.alg]
  const x = key[COSEKEYS_MAP.x]
  const y = key[COSEKEYS_MAP.y]

  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x: base64url.encode(x),
      y: base64url.encode(y),
      // ext: false,
    },
    {
      name: 'ECDSA',
      namedCurve: 'P-256',
    },
    true,
    ['verify']
  )

  const verified = await globalThis.crypto.subtle.verify(
    {
      name: 'ECDSA',
      hash: {
        name: mapCoseAlgToWebCryptoAlg(alg),
      },
    },
    cryptoKey,
    unwrappedSig,
    sigBase
  )
  return verified
}

/**
 * Validate OKP signature
 *
 * @param {AuthData} data
 * @param {import('./types').COSEPublicKeyOKP} key
 */
export async function validateOKP(data, key) {
  const { authenticatorDataBytes, clientDataBytes, signature } = data

  const clientDataHash = await hash(clientDataBytes)
  const sigBase = concat([authenticatorDataBytes, clientDataHash])

  const crv = key[COSEKEYS_MAP.crv]
  const x = key[COSEKEYS_MAP.x]

  if (crv !== 6) {
    throw new PasskeyError(
      'ERR_PASSKEY_UNSUPPORTED_CURVE',
      `Unsupported curve ${crv}`
    )
  }

  return ed.verifyAsync(signature, sigBase, x)
}

/**
 * @param {AuthData} data
 * @param {import("./types").COSEPublicKey} pubKey
 */
export function validateAuth(data, pubKey) {
  const keyType = getCoseKeyType(pubKey)

  switch (keyType) {
    case 'EC2': {
      return validateEC2(
        data,
        /** @type {import('./types').COSEPublicKeyEC2} */ (pubKey)
      )
    }
    case 'OKP': {
      return validateOKP(
        data,
        /** @type {import('./types').COSEPublicKeyOKP} */ (pubKey)
      )
    }

    default: {
      throw new PasskeyError(
        'ERR_PASSKEY_UNSUPPORTED_COSE_KEY',
        'COSE key type is not supported'
      )
    }
  }
}
