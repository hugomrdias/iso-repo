import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  compress,
  decompress,
  decompressSecp256k1,
  getConstantsForCurve,
  isCompressed,
  isUncompressed,
} from '../src/ec-compression.js'
import { hex } from '../src/rfc4648.js'

// NIST generator points (SEC 1 standard test vectors)
const P256_G_UNCOMPRESSED = hex.decode(
  '046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5'
)
const P256_G_COMPRESSED = hex.decode(
  '036b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'
)

const P384_G_UNCOMPRESSED = hex.decode(
  '04aa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab73617de4a96262c6f5d9e98bf9292dc29f8f41dbd289a147ce9da3113b5f0b8c00a60b1ce1d7e819d7a431d7c90ea0e5f'
)
const P384_G_COMPRESSED = hex.decode(
  '03aa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab7'
)

const P521_G_UNCOMPRESSED = hex.decode(
  '0400c6858e06b70404e9cd9e3ecb662395b4429c648139053fb521f828af606b4d3dbaa14b5e77efe75928fe1dc127a2ffa8de3348b3c1856a429bf97e7e31c2e5bd66011839296a789a3bc0045c8a5fb42c7d1bd998f54449579b446817afbd17273e662c97ee72995ef42640c550b9013fad0761353c7086a272c24088be94769fd16650'
)
const P521_G_COMPRESSED = hex.decode(
  '0200c6858e06b70404e9cd9e3ecb662395b4429c648139053fb521f828af606b4d3dbaa14b5e77efe75928fe1dc127a2ffa8de3348b3c1856a429bf97e7e31c2e5bd66'
)

const SECP256K1_G_UNCOMPRESSED = hex.decode(
  '0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8'
)
const SECP256K1_G_COMPRESSED = hex.decode(
  '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
)

describe('ec-compression', () => {
  it('detects compressed and uncompressed keys', () => {
    assert.equal(isCompressed(P256_G_COMPRESSED), true)
    assert.equal(isCompressed(P521_G_COMPRESSED), true)
    assert.equal(isCompressed(P256_G_UNCOMPRESSED), false)
    assert.equal(isUncompressed(P256_G_UNCOMPRESSED), true)
    assert.equal(isUncompressed(P256_G_COMPRESSED), false)
  })

  it('compresses and decompresses P-256', () => {
    assert.deepStrictEqual(compress(P256_G_UNCOMPRESSED), P256_G_COMPRESSED)
    assert.deepStrictEqual(
      decompress(P256_G_COMPRESSED, 'P-256'),
      P256_G_UNCOMPRESSED
    )

    // Also test even parity (0x02) on P-256
    const evenCompressed = new Uint8Array(P256_G_COMPRESSED)
    evenCompressed[0] = 0x02
    const evenUncompressed = decompress(evenCompressed, 'P-256')
    assert.equal(evenUncompressed[0], 0x04)
    assert.equal(evenUncompressed[evenUncompressed.length - 1] & 1, 0)
    assert.deepStrictEqual(compress(evenUncompressed), evenCompressed)
  })

  it('compresses and decompresses P-384', () => {
    assert.deepStrictEqual(compress(P384_G_UNCOMPRESSED), P384_G_COMPRESSED)
    assert.deepStrictEqual(
      decompress(P384_G_COMPRESSED, 'P-384'),
      P384_G_UNCOMPRESSED
    )
  })

  it('compresses and decompresses P-521', () => {
    assert.deepStrictEqual(compress(P521_G_UNCOMPRESSED), P521_G_COMPRESSED)
    assert.deepStrictEqual(
      decompress(P521_G_COMPRESSED, 'P-521'),
      P521_G_UNCOMPRESSED
    )
  })

  it('compresses and decompresses secp256k1', () => {
    assert.deepStrictEqual(
      compress(SECP256K1_G_UNCOMPRESSED),
      SECP256K1_G_COMPRESSED
    )
    assert.deepStrictEqual(
      decompressSecp256k1(SECP256K1_G_COMPRESSED),
      SECP256K1_G_UNCOMPRESSED
    )

    // Test odd parity (0x03) on secp256k1
    const oddCompressed = new Uint8Array(SECP256K1_G_COMPRESSED)
    oddCompressed[0] = 0x03
    const oddUncompressed = decompressSecp256k1(oddCompressed)
    assert.equal(oddUncompressed[0], 0x04)
    assert.equal(oddUncompressed[oddUncompressed.length - 1] & 1, 1)
    assert.deepStrictEqual(compress(oddUncompressed), oddCompressed)
  })

  it('returns constants for supported curves and throws on unknown', () => {
    for (const curve of /** @type {const} */ (['P-256', 'P-384', 'P-521'])) {
      const c = getConstantsForCurve(curve)
      assert.equal(typeof c.prime, 'bigint')
      assert.equal(typeof c.b, 'bigint')
      assert.equal(typeof c.pIdent, 'bigint')
    }
    assert.throws(
      () => getConstantsForCurve(/** @type {any} */ ('P-192')),
      /Unsupported curve/
    )
  })

  it('throws on invalid prefixes', () => {
    assert.throws(() => compress(P256_G_COMPRESSED))
    assert.throws(() => decompress(P256_G_UNCOMPRESSED, 'P-256'))
  })
})
