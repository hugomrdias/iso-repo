/**
 * Elliptic Curve point compression
 *
 * Decompress a compressed public key in SEC format.
 * See section 2.3.3 in {@link https://www.secg.org/sec1-v2.pdf | SEC 1 v2}
 *
 * - https://stackoverflow.com/questions/17171542/algorithm-for-elliptic-curve-point-compression/30431547#30431547
 * - https://github.com/w3c-ccg/did-method-key/issues/32
 *
 * @module
 */
import { HAS_NATIVE_HEX_SUPPORT } from './bases/rfc4648.js'
import { hex } from './rfc4648.js'

const HAS_SET_FROM_HEX =
  HAS_NATIVE_HEX_SUPPORT && 'setFromHex' in Uint8Array.prototype

/**
 * @typedef {'P-256' | 'P-384' | 'P-521'} Curve
 */

/**
 * Precompute 4-bit nibbles of an exponent for windowed modular exponentiation.
 *
 * @param {bigint} exp
 * @returns {{ nibbles: Uint8Array, maxNibble: number }}
 */
function precomputeExponent(exp) {
  const str = exp.toString(16)
  const nibbles = new Uint8Array(str.length)
  let maxNibble = 0
  for (let i = 0; i < str.length; i++) {
    const nib = Number.parseInt(str[i], 16)
    nibbles[i] = nib
    if (nib > maxNibble) {
      maxNibble = nib
    }
  }
  return { nibbles, maxNibble }
}

/**
 * Fast 4-bit windowed modular exponentiation using precomputed exponent nibbles.
 *
 * @param {bigint} base
 * @param {Uint8Array} nibbles
 * @param {number} maxNibble
 * @param {bigint} mod
 * @returns {bigint}
 */
function modPowPrecomputed(base, nibbles, maxNibble, mod) {
  let b = base % mod
  if (b < 0n) {
    b += mod
  }

  /** @type {bigint[]} */
  const tbl = new Array(maxNibble + 1)
  tbl[0] = 1n
  tbl[1] = b
  for (let i = 2; i <= maxNibble; i++) {
    tbl[i] = (tbl[i - 1] * b) % mod
  }

  let res = tbl[nibbles[0]]
  for (let i = 1; i < nibbles.length; i++) {
    res = (res * res) % mod
    res = (res * res) % mod
    res = (res * res) % mod
    res = (res * res) % mod
    const nib = nibbles[i]
    if (nib !== 0) {
      res = (res * tbl[nib]) % mod
    }
  }
  return res
}

/**
 * Write a non-negative BigInt big-endian into `out` at `[offset..offset+coordLength)`,
 * left-padded with zeros (assumes `out` is zero-initialized).
 *
 * @param {bigint} value
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} coordLength
 */
function writeBigIntBE(value, out, offset, coordLength) {
  let hexStr = value.toString(16)
  if (hexStr.length & 1) {
    hexStr = `0${hexStr}`
  }
  const yLen = hexStr.length >> 1
  const yStart = offset + coordLength - yLen
  if (HAS_SET_FROM_HEX) {
    out.subarray(yStart).setFromHex(hexStr)
  } else {
    out.set(hex.decode(hexStr), yStart)
  }
}

/** @type {Record<Curve, { prime: bigint, b: bigint, pIdent: bigint }>} */
const CURVE_CONSTANTS = {
  'P-256': (() => {
    const prime = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n
    return {
      prime,
      pIdent: (prime + 1n) >> 2n,
      b: 41_058_363_725_152_142_129_326_129_780_047_268_409_114_441_015_993_725_554_835_256_314_039_467_401_291n,
    }
  })(),
  'P-384': (() => {
    const prime = 2n ** 384n - 2n ** 128n - 2n ** 96n + 2n ** 32n - 1n
    return {
      prime,
      pIdent: (prime + 1n) >> 2n,
      b: 27_580_193_559_959_705_877_849_011_840_389_048_093_056_905_856_361_568_521_428_707_301_988_689_241_309_860_865_136_260_764_883_745_107_765_439_761_230_575n,
    }
  })(),
  'P-521': (() => {
    const prime = 2n ** 521n - 1n
    return {
      prime,
      pIdent: (prime + 1n) >> 2n,
      b: 1_093_849_038_073_734_274_511_112_390_766_805_569_936_207_598_951_683_748_994_586_394_495_953_116_150_735_016_013_708_737_573_759_623_248_592_132_296_706_313_309_438_452_531_591_012_912_142_327_488_478_985_984n,
    }
  })(),
}

/** @type {Record<Curve, { nibbles: Uint8Array, maxNibble: number, coordLength: number }>} */
const CURVE_META = {
  'P-256': {
    ...precomputeExponent(CURVE_CONSTANTS['P-256'].pIdent),
    coordLength: 32,
  },
  'P-384': {
    ...precomputeExponent(CURVE_CONSTANTS['P-384'].pIdent),
    coordLength: 48,
  },
  'P-521': {
    ...precomputeExponent(CURVE_CONSTANTS['P-521'].pIdent),
    coordLength: 66,
  },
}

/**
 * Elliptic curves constants
 *
 * @param {Curve} curve
 */
export function getConstantsForCurve(curve) {
  const constants = CURVE_CONSTANTS[curve]
  if (!constants) {
    throw new Error(`Unsupported curve ${curve}`)
  }
  return constants
}

/**
 * @param {Uint8Array} key
 */
export function isCompressed(key) {
  return key[0] === 0x02 || key[0] === 0x03
}

/**
 * @param {Uint8Array} key
 */
export function isUncompressed(key) {
  return key[0] === 0x04
}

/**
 * Elliptic Curve point compression
 *
 * @param { Uint8Array } pubkeyBytes
 */
export function compress(pubkeyBytes) {
  if (!isUncompressed(pubkeyBytes)) {
    throw new Error('Expected first byte to be 0x04, meaning uncompressed key.')
  }
  const coordLength = (pubkeyBytes.length - 1) >> 1
  const out = new Uint8Array(coordLength + 1)

  out[0] = 2 + (pubkeyBytes[pubkeyBytes.length - 1] & 1)
  out.set(pubkeyBytes.subarray(1, 1 + coordLength), 1)

  return out
}

/**
 * Elliptic Curve point decompression
 *
 * @param {Uint8Array} comp - Compressed public key. 1st byte: 0x02 for even or 0x03 for odd. Following curve size n bytes: x coordinate expressed as big-endian.
 * @param {Curve} curve
 */
export function decompress(comp, curve = 'P-256') {
  if (!isCompressed(comp)) {
    throw new TypeError(
      'Expected first byte to be 0x02 or 0x03, meaning compressed key.'
    )
  }

  const { prime, b } = getConstantsForCurve(curve)
  const { nibbles, maxNibble, coordLength } = CURVE_META[curve]

  const signY = BigInt(comp[0] - 2)
  const x = comp.subarray(1)
  const xBig = BigInt(`0x${hex.encode(x)}`)

  const x2 = (xBig * xBig) % prime
  let a = (x2 * xBig - xBig * 3n + b) % prime
  if (a < 0n) {
    a += prime
  }

  let yBig
  if (curve === 'P-521') {
    // pIdent = 2^519: pure repeated squaring
    yBig = a
    for (let i = 0; i < 519; i++) {
      yBig = (yBig * yBig) % prime
    }
  } else {
    yBig = modPowPrecomputed(a, nibbles, maxNibble, prime)
  }

  // If the parity doesn't match it's the *other* root
  if ((yBig & 1n) !== signY) {
    yBig = prime - yBig
  }

  const publicKey = new Uint8Array(1 + x.length + coordLength)
  publicKey[0] = 0x04
  publicKey.set(x, 1)
  writeBigIntBE(yBig, publicKey, 1 + x.length, coordLength)
  return publicKey
}

const primeSecp256k1 =
  0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn
const pIdentSecp256k1 = (primeSecp256k1 + 1n) >> 2n
const secp256k1Meta = precomputeExponent(pIdentSecp256k1)

/**
 * secp256k1 decompression
 *
 * @param {Uint8Array} compressed
 */
export function decompressSecp256k1(compressed) {
  const signY = BigInt(compressed[0] - 2)
  const x = compressed.subarray(1)
  const xBig = BigInt(`0x${hex.encode(x)}`)

  const x2 = (xBig * xBig) % primeSecp256k1
  const b = (x2 * xBig + 7n) % primeSecp256k1
  let yBig = modPowPrecomputed(
    b,
    secp256k1Meta.nibbles,
    secp256k1Meta.maxNibble,
    primeSecp256k1
  )

  if ((yBig & 1n) !== signY) {
    yBig = primeSecp256k1 - yBig
  }

  const publicKey = new Uint8Array(1 + x.length + 32)
  publicKey[0] = 0x04
  publicKey.set(x, 1)
  writeBigIntBE(yBig, publicKey, 1 + x.length, 32)
  return publicKey
}
