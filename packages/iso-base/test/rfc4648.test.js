import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { rfc4648 } from '../src/bases/rfc4648.js'
import * as BASES from '../src/rfc4648.js'
import { utf8 } from '../src/utf8.js'

const VECTORS = [
  ['base16', '', ''],
  ['base16', utf8.encode(Uint8Array.from([0x01])), '01'],
  ['base16', utf8.encode(Uint8Array.from([15])), '0F'],
  ['base16', 'f', '66'],
  ['base16', 'fo', '666F'],
  ['base16', 'foo', '666F6F'],
  ['base16', 'foob', '666F6F62'],
  ['base16', 'fooba', '666F6F6261'],
  ['base16', 'foobar', '666F6F626172'],

  ['base32', '', ''],
  ['base32', 'yes mani !', 'PFSXGIDNMFXGSIBB'],
  ['base32', 'f', 'MY'],
  ['base32', 'fo', 'MZXQ'],
  ['base32', 'foo', 'MZXW6'],
  ['base32', 'foob', 'MZXW6YQ'],
  ['base32', 'fooba', 'MZXW6YTB'],
  ['base32', 'foobar', 'MZXW6YTBOI'],

  ['base32lower', '', ''],
  ['base32lower', 'yes mani !', 'pfsxgidnmfxgsibb'],
  ['base32lower', 'f', 'my'],
  ['base32lower', 'fo', 'mzxq'],
  ['base32lower', 'foo', 'mzxw6'],
  ['base32lower', 'foob', 'mzxw6yq'],
  ['base32lower', 'fooba', 'mzxw6ytb'],
  ['base32lower', 'foobar', 'mzxw6ytboi'],

  ['base32hex', '', ''],
  ['base32hex', 'yes mani !', 'f5in683dc5n6i811'],
  ['base32hex', 'f', 'co======'],
  ['base32hex', 'fo', 'cpng===='],
  ['base32hex', 'foo', 'cpnmu==='],
  ['base32hex', 'foob', 'cpnmuog='],
  ['base32hex', 'fooba', 'cpnmuoj1'],
  ['base32hex', 'foobar', 'cpnmuoj1e8======'],

  ['base64', '', ''],
  ['base64', '÷ïÿ', 'w7fDr8O/'],
  ['base64', 'f', 'Zg'],
  ['base64', 'fo', 'Zm8'],
  ['base64', 'foo', 'Zm9v'],
  ['base64', 'foob', 'Zm9vYg'],
  ['base64', 'fooba', 'Zm9vYmE'],
  ['base64', 'foobar', 'Zm9vYmFy'],
  ['base64', '÷ïÿ🥰÷ïÿ😎🥶🤯', 'w7fDr8O/8J+lsMO3w6/Dv/CfmI7wn6W28J+krw'],

  ['base64url', '', ''],
  ['base64url', 'f', 'Zg'],
  ['base64url', 'fo', 'Zm8'],
  ['base64url', 'foo', 'Zm9v'],
  ['base64url', 'foob', 'Zm9vYg'],
  ['base64url', 'fooba', 'Zm9vYmE'],
  ['base64url', 'foobar', 'Zm9vYmFy'],
  ['base64url', '÷ïÿ🥰÷ïÿ😎🥶🤯', 'w7fDr8O_8J-lsMO3w6_Dv_CfmI7wn6W28J-krw'],
]

describe('decode', () => {
  for (const [base, input, output] of VECTORS) {
    // @ts-expect-error - testing
    const codec = /** @type {import('../src/types.js').Codec} */ (BASES[base])
    it(`${base}: ${input}`, () => {
      assert.deepStrictEqual(codec.decode(output), utf8.decode(input))
    })
  }
})

describe('encode', () => {
  for (const [base, input, output] of VECTORS) {
    // @ts-expect-error - testing
    const codec = /** @type {import('../src/types.js').Codec} */ (BASES[base])

    it(`${base}: ${input}`, () => {
      assert.deepStrictEqual(codec.encode(input), output)
    })
  }
})

describe('encode/decode', () => {
  for (const [base, input] of VECTORS) {
    // @ts-expect-error - testing
    const codec = /** @type {import('../src/types.js').Codec} */ (BASES[base])

    it(`${base}: ${input}`, () => {
      const bytes = utf8.decode(input)
      assert.deepStrictEqual(codec.decode(codec.encode(input)), bytes)
    })
  }
})

describe('others', () => {
  it('hex matches node', { skip: !globalThis.Buffer }, () => {
    const vector = ['foobar', '666F6F626172']

    assert.deepStrictEqual(
      BASES.hex.decode(vector[1]),
      new Uint8Array(Buffer.from(vector[1], 'hex'))
    )

    assert.deepStrictEqual(BASES.hex.decode(vector[1]), utf8.decode(vector[0]))

    assert.deepStrictEqual(BASES.hex.encode(vector[0]), vector[1].toLowerCase())
  })

  it('base64url matches node', { skip: !globalThis.Buffer }, () => {
    const vector = ['÷ïÿo', 'w7fDr8O_bw']

    assert.deepStrictEqual(BASES.base64url.encode(vector[0]), vector[1])

    assert.deepStrictEqual(
      BASES.base64url.encode(vector[0]),
      Buffer.from(vector[0]).toString('base64url')
    )
  })

  it('base64url with pad ', () => {
    const vector = ['foob', 'Zm9vYg==']

    assert.deepStrictEqual(BASES.base64url.encode(vector[0], true), vector[1])
  })

  it('fallback rfc4648 codecs roundtrip and reject invalid input', () => {
    const payload = new Uint8Array(1027)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff

    for (const [name, pad] of /** @type {Array<[string, boolean]>} */ ([
      ['base2', false],
      ['base8', false],
      ['hex', true],
      ['base16', false],
      ['base32', false],
      ['base32hex', true],
      ['base64', false],
      ['base64', true],
      ['base64url', false],
    ])) {
      const codec = rfc4648(name, pad)
      const encoded = codec.encode(payload)
      assert.deepStrictEqual(codec.decode(encoded), payload)
    }

    const fbHex = rfc4648('hex')
    assert.throws(() => fbHex.decode('abc'), SyntaxError)
    assert.throws(() => fbHex.decode('zz'), SyntaxError)

    const fbBase16 = rfc4648('base16')
    assert.throws(() => fbBase16.decode('666f'), SyntaxError)

    const fbBase32 = rfc4648('base32')
    assert.throws(() => fbBase32.decode('MZXW6YT!'), SyntaxError)
    assert.throws(() => fbBase32.decode('A'), SyntaxError)

    const fbBase64 = rfc4648('base64')
    assert.throws(() => fbBase64.decode('Zm9!'), SyntaxError)
    assert.throws(() => fbBase64.decode('A'), SyntaxError)
  })

  it('base32lower strictly rejects padding, uppercase, and non-canonical trailing bits', () => {
    assert.throws(() => BASES.base32lower.decode('my======'), SyntaxError)
    assert.throws(() => BASES.base32lower.decode('MY'), SyntaxError)
    assert.throws(() => BASES.base32lower.decode('a'), SyntaxError)
    // Non-zero trailing pad bit for 2 chars (10 bits -> 1 byte + 2 pad bits)
    assert.throws(() => BASES.base32lower.decode('mz'), SyntaxError)
  })

  it('base64url strictly rejects padding, whitespace, and non-canonical trailing bits', () => {
    const codecs = [
      BASES.base64url,
      rfc4648('base64url', false, undefined, false),
    ]

    for (const codec of codecs) {
      for (const [plain, expected] of [
        ['', ''],
        ['f', 'Zg'],
        ['fo', 'Zm8'],
        ['foo', 'Zm9v'],
        ['foob', 'Zm9vYg'],
        ['fooba', 'Zm9vYmE'],
        ['foobar', 'Zm9vYmFy'],
        ['÷ïÿ🥰÷ïÿ😎🥶🤯', 'w7fDr8O_8J-lsMO3w6_Dv_CfmI7wn6W28J-krw'],
      ]) {
        assert.strictEqual(codec.encode(plain), expected)
        assert.deepStrictEqual(codec.decode(expected), utf8.decode(plain))
      }

      // Rejects '=' padding
      assert.throws(() => codec.decode('Zg=='), SyntaxError)
      assert.throws(() => codec.decode('Zm8='), SyntaxError)
      // Rejects invalid length (4k + 1)
      assert.throws(() => codec.decode('A'), SyntaxError)
      assert.throws(() => codec.decode('Zm9vA'), SyntaxError)
      // Rejects non-zero trailing pad bits (2-char and 3-char remainders)
      assert.throws(() => codec.decode('Zh'), SyntaxError)
      assert.throws(() => codec.decode('Zm9'), SyntaxError)
      // Rejects standard base64 alphabet and whitespace
      assert.throws(() => codec.decode('w7fDr8O/'), SyntaxError)
      assert.throws(() => codec.decode('Zm9v\n'), SyntaxError)
      assert.throws(() => codec.decode(' Zm9v'), SyntaxError)
    }

    // base64 accepts both padded and unpadded, while rejecting non-zero trailing pad bits
    assert.deepStrictEqual(BASES.base64.decode('Zg'), utf8.decode('f'))
    assert.deepStrictEqual(BASES.base64.decode('Zg=='), utf8.decode('f'))
    assert.throws(() => BASES.base64.decode('Zh'), SyntaxError)
    assert.throws(() => BASES.base64.decode('Zm9'), SyntaxError)
  })
})
