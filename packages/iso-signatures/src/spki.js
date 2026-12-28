import { decodeSpki, encodeSpki, Oid } from 'iso-asn1/pki'

/**
 * SPKI
 */

/**
 * @param {Uint8Array} key
 */
function encode(key) {
  return encodeSpki({
    algorithm: Oid.RSA_ENCRYPTION,
    publicKey: key,
  })
}

/**
 * @param {Uint8Array} info
 */
function decode(info) {
  const view =
    info instanceof Uint8Array && info.constructor !== Uint8Array
      ? new Uint8Array(info.buffer, info.byteOffset, info.byteLength)
      : info
  return decodeSpki(view).publicKey
}

export const spki = {
  encode,
  decode,
}
