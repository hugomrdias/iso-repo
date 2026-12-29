import { equals } from 'iso-base/utils'
import { DIDKey } from 'iso-did/key'
import { SignatureError } from './errors.js'

/**
 *
 * @param {import('iso-did/types').KeyType} type
 * @param {Uint8Array} publicKey
 * @param {import('iso-did/types').VerifiableDID} [did]
 */
export function didKeyOrVerifiableDID(type, publicKey, did) {
  /** @type {import('iso-did/types').VerifiableDID} */
  let _did = DIDKey.fromPublicKey(type, publicKey)
  if (did) {
    if (!equals(did.verifiableDid.publicKey, _did.verifiableDid.publicKey)) {
      throw new SignatureError(
        'ERR_SIGNATURE_KEY_MISMATCH',
        'Public key mismatch'
      )
    }

    // if (did.alg !== _did.alg) {
    //   throw new Error('Algorithm mismatch')
    // }

    if (did.verifiableDid.type !== _did.verifiableDid.type) {
      throw new SignatureError(
        'ERR_SIGNATURE_KEY_TYPE_MISMATCH',
        'Key type mismatch'
      )
    }
    _did = did
  }

  return _did
}
