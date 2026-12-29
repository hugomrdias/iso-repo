import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as ed from '@noble/ed25519'
import { hex } from 'iso-base/rfc4648'
import { utf8 } from 'iso-base/utf8'
import { concat } from 'iso-base/utils'
import { encode } from 'iso-cbor'
import { didFromCose, getCoseKeyType, hash } from '../src/cose.js'
import { PasskeyError } from '../src/errors.js'
import {
  parseAttestationObject,
  parseAuthenticatorData,
} from '../src/parsing.js'
import { unwrapEC2Signature, validateAuth } from '../src/validation.js'

// A P-256 WebAuthn-style assertion signed with WebCrypto, with both DER
// integers requiring a leading sign byte. No private key is needed to verify it.
const fixture = {
  clientData:
    '{"type":"webauthn.get","challenge":"dGVzdA","origin":"https://example.com"}',
  authenticatorData:
    'a379a6f6eeafb9a55e378c118034e2751e682fab9f2d30ab13d2125586ce19470100000001',
  signature:
    '3046022100e5982e80cfb19f378161173acc1ac7e94736cb3aff405ec8859ccf7cbd655076022100c2062c3d8d1dc0d893f5da097904baee3bdf05a7911ef1da0a398ff6bf96f728',
  rawSignature:
    'e5982e80cfb19f378161173acc1ac7e94736cb3aff405ec8859ccf7cbd655076c2062c3d8d1dc0d893f5da097904baee3bdf05a7911ef1da0a398ff6bf96f728',
  x: 'd69bb9837a323f0a5c56c6e60de89477c4e5636edf10c0b44c3bc9a5baed0e16',
  y: '3006b41c44eb10b782fd1b632b5ccb0065661c6481e82a5a45ded634893f44b8',
}

// A real WebCrypto P-256 assertion where DER `r` is 31 bytes (leading 0x00 in
// raw P1363) and `s` is 33 bytes (leading 0x00 sign byte in DER).
const shortRFixture = {
  clientData:
    '{"type":"webauthn.get","challenge":"c2hvcnQtcg","origin":"https://example.com"}',
  authenticatorData:
    'a379a6f6eeafb9a55e378c118034e2751e682fab9f2d30ab13d2125586ce19470100000002',
  signature:
    '3044021f1317a021a09bccf0d16faeb7f44fce489477f63b0e25934f163caff43bd365022100bae0fcada3b49a748aa9bd45650e43f4e134f676c08a6b164430a05a4d5f8b91',
  rawSignature:
    '001317a021a09bccf0d16faeb7f44fce489477f63b0e25934f163caff43bd365bae0fcada3b49a748aa9bd45650e43f4e134f676c08a6b164430a05a4d5f8b91',
  x: '8310a8e446e16754bdb2d5c5a514a336d2431ea24ab4d7245b6b06f2ad2c9408',
  y: '20652e074f1b250adb15ba130c025e1343b73de8350874ec74bcd25e57a0e77b',
}

/** @param {Uint8Array} bytes */
function toArrayBuffer(bytes) {
  return new Uint8Array(bytes).buffer
}

/** @param {string} value */
function decodeHex(value) {
  return new Uint8Array(hex.decode(value))
}

/**
 * Build a DER ECDSA signature from raw integer value slices.
 *
 * @param {number[]} rInteger
 * @param {number[]} sInteger
 */
function buildDerSig(rInteger, sInteger) {
  return new Uint8Array([
    0x30,
    4 + rInteger.length + sInteger.length,
    0x02,
    rInteger.length,
    ...rInteger,
    0x02,
    sInteger.length,
    ...sInteger,
  ])
}

/**
 * Build authenticatorData from components.
 *
 * @param {{
 *   rpIdHash?: Uint8Array,
 *   flags: number,
 *   signCount?: number,
 *   aaguid?: Uint8Array,
 *   credentialID?: Uint8Array,
 *   credentialPublicKeyBytes?: Uint8Array,
 *   extensionsDataBytes?: Uint8Array,
 * }} parts
 */
function buildAuthenticatorData(parts) {
  const rpIdHash = parts.rpIdHash ?? new Uint8Array(32).fill(0xaa)
  const flagsBytes = new Uint8Array([parts.flags])
  const signCountBytes = new Uint8Array(4)
  new DataView(signCountBytes.buffer).setUint32(0, parts.signCount ?? 1, false)

  /** @type {Uint8Array[]} */
  const chunks = [rpIdHash, flagsBytes, signCountBytes]

  if (parts.flags & (1 << 6)) {
    const aaguid = parts.aaguid ?? new Uint8Array(16).fill(0xbb)
    const credId = parts.credentialID ?? new Uint8Array([1, 2, 3, 4])
    const credIdLen = new Uint8Array(2)
    new DataView(credIdLen.buffer).setUint16(0, credId.byteLength, false)
    chunks.push(aaguid, credIdLen, credId)
    if (parts.credentialPublicKeyBytes) {
      chunks.push(parts.credentialPublicKeyBytes)
    }
  }

  if (parts.flags & (1 << 7) && parts.extensionsDataBytes) {
    chunks.push(parts.extensionsDataBytes)
  }

  return concat(chunks)
}

/** @type {import('../src/types.js').COSEPublicKeyEC2} */
const key = {
  1: 2,
  3: -7,
  '-1': 1,
  '-2': decodeHex(fixture.x),
  '-3': decodeHex(fixture.y),
}

function assertion() {
  return {
    authenticatorDataBytes: decodeHex(fixture.authenticatorData),
    clientDataBytes: utf8.decode(fixture.clientData).slice(),
    signature: decodeHex(fixture.signature),
  }
}

describe('EC2 signatures', () => {
  it('should unwrap a WebAuthn DER signature', () => {
    assert.deepEqual(
      unwrapEC2Signature(decodeHex(fixture.signature)),
      decodeHex(fixture.rawSignature)
    )
  })

  for (const r of [0x01, 0x80]) {
    for (const s of [0x02, 0x81]) {
      it(`should decode DER sign padding for r=${r} and s=${s}`, () => {
        const rBytes = new Uint8Array(32).fill(r)
        const sBytes = new Uint8Array(32).fill(s)
        const rInteger = r >= 0x80 ? [0, ...rBytes] : [...rBytes]
        const sInteger = s >= 0x80 ? [0, ...sBytes] : [...sBytes]
        const der = buildDerSig(rInteger, sInteger)

        assert.deepEqual(
          unwrapEC2Signature(der),
          new Uint8Array([...rBytes, ...sBytes])
        )
      })
    }
  }

  it('should left-pad 31-byte short r and s components to 32 bytes', () => {
    const shortR = new Uint8Array(31).fill(0x11)
    const shortS = new Uint8Array(31).fill(0x22)
    const fullR = new Uint8Array(32).fill(0x33)
    const fullS = new Uint8Array(32).fill(0x44)
    const paddedR = new Uint8Array([0x00, ...shortR])
    const paddedS = new Uint8Array([0x00, ...shortS])

    // 31-byte r, 32-byte s
    assert.deepEqual(
      unwrapEC2Signature(buildDerSig([...shortR], [...fullS])),
      new Uint8Array([...paddedR, ...fullS])
    )

    // 32-byte r, 31-byte s
    assert.deepEqual(
      unwrapEC2Signature(buildDerSig([...fullR], [...shortS])),
      new Uint8Array([...fullR, ...paddedS])
    )

    // Both 31-byte r and 31-byte s
    assert.deepEqual(
      unwrapEC2Signature(buildDerSig([...shortR], [...shortS])),
      new Uint8Array([...paddedR, ...paddedS])
    )

    // 31-byte magnitude whose MSB is 1 -> DER encodes 32 bytes [0x00, 0x80, ...]
    const shortHighBit = new Uint8Array(31).fill(0x80)
    const paddedHighBit = new Uint8Array([0x00, ...shortHighBit])
    assert.deepEqual(
      unwrapEC2Signature(buildDerSig([0x00, ...shortHighBit], [...fullS])),
      new Uint8Array([...paddedHighBit, ...fullS])
    )

    // Very short components (30-byte r, 1-byte s)
    const r30 = new Uint8Array(30).fill(0x55)
    const s1 = new Uint8Array([0x07])
    const expected = new Uint8Array(64)
    expected.set(r30, 2)
    expected[63] = 0x07
    assert.deepEqual(
      unwrapEC2Signature(buildDerSig([...r30], [...s1])),
      expected
    )
  })

  it('should verify a real WebCrypto P-256 assertion with a 31-byte DER r', async () => {
    assert.deepEqual(
      unwrapEC2Signature(decodeHex(shortRFixture.signature)),
      decodeHex(shortRFixture.rawSignature)
    )

    /** @type {import('../src/types.js').COSEPublicKeyEC2} */
    const shortRKey = {
      1: 2,
      3: -7,
      '-1': 1,
      '-2': decodeHex(shortRFixture.x),
      '-3': decodeHex(shortRFixture.y),
    }

    assert.equal(
      await validateAuth(
        {
          authenticatorDataBytes: decodeHex(shortRFixture.authenticatorData),
          clientDataBytes: utf8.decode(shortRFixture.clientData).slice(),
          signature: decodeHex(shortRFixture.signature),
        },
        shortRKey
      ),
      true
    )
  })

  it('should reject malformed and non-canonical DER signatures', () => {
    const valid = decodeHex(fixture.signature)
    const r32 = [...new Uint8Array(32).fill(0x01)]
    const s32 = [...new Uint8Array(32).fill(0x02)]
    const rHigh = [...new Uint8Array(32).fill(0x80)]
    const r33 = [...new Uint8Array(33).fill(0x01)]

    const invalidInputs = [
      // Empty / empty sequence / truncated
      new Uint8Array(),
      new Uint8Array([0x30, 0x00]),
      valid.slice(0, -1),
      // Trailing byte after valid DER SEQUENCE
      new Uint8Array([...valid, 0x00]),
      // Non-canonical leading 0x00 when next byte MSB is 0
      buildDerSig([0x00, ...r32], s32),
      buildDerSig(r32, [0x00, ...s32]),
      // Negative integer (MSB set without leading 0x00)
      buildDerSig(rHigh, s32),
      buildDerSig(r32, rHigh),
      // Zero component
      buildDerSig([0x00], s32),
      buildDerSig(r32, [0x00]),
      // Component > 32 bytes magnitude
      buildDerSig(r33, s32),
      // Non-canonical long-form length (0x81 0x20 instead of 0x20)
      new Uint8Array([0x30, 69, 0x02, 0x81, 0x20, ...r32, 0x02, 0x20, ...s32]),
      // Extra third INTEGER in SEQUENCE
      new Uint8Array([
        0x30,
        71,
        0x02,
        0x20,
        ...r32,
        0x02,
        0x20,
        ...s32,
        0x02,
        0x01,
        0x01,
      ]),
      // Missing second INTEGER
      new Uint8Array([0x30, 34, 0x02, 0x20, ...r32]),
    ]

    for (const der of invalidInputs) {
      assert.throws(() => unwrapEC2Signature(der))
    }
  })

  it('should verify a WebAuthn assertion with a COSE P-256 key', async () => {
    assert.equal(await validateAuth(assertion(), key), true)
  })

  for (const field of /** @type {const} */ ([
    'authenticatorDataBytes',
    'clientDataBytes',
    'signature',
  ])) {
    it(`should reject a changed ${field}`, async () => {
      const data = assertion()
      data[field][data[field].length - 1] ^= 1
      assert.equal(await validateAuth(data, key), false)
    })
  }
})

describe('parseAuthenticatorData & parseAttestationObject', () => {
  it('should parse minimal 37-byte authenticator data and reject shorter buffers', () => {
    const authData = decodeHex(fixture.authenticatorData)
    const parsed = parseAuthenticatorData(authData)

    assert.equal(parsed.rpIdHash.byteLength, 32)
    assert.deepEqual(parsed.flags, {
      up: true,
      uv: false,
      be: false,
      bs: false,
      at: false,
      ed: false,
      flagsInt: 0x01,
    })
    assert.equal(parsed.signCount, 1)
    assert.equal(parsed.aaguid, undefined)
    assert.equal(parsed.credentialID, undefined)
    assert.equal(parsed.credentialPublicKey, undefined)
    assert.equal(parsed.credentialPublicKeyBytes, undefined)
    assert.equal(parsed.extensionsData, undefined)
    assert.equal(parsed.extensionsDataBytes, undefined)

    assert.throws(
      () => parseAuthenticatorData(authData.slice(0, 36)),
      /expected at least 37 bytes/
    )
  })

  it('should parse EC2 (P-256) attested credential data and verify assertions with the decoded key', async () => {
    const x = decodeHex(fixture.x)
    const y = decodeHex(fixture.y)
    const coseKeyBytes = encode(
      new Map(
        /** @type {[number, unknown][]} */ ([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, x],
          [-3, y],
        ])
      )
    )
    const aaguid = new Uint8Array(16).fill(0x12)
    const credentialID = new Uint8Array([0xde, 0xad, 0xbe, 0xef])
    const authDataBytes = buildAuthenticatorData({
      flags: 0x45, // UP | UV | AT
      signCount: 42,
      aaguid,
      credentialID,
      credentialPublicKeyBytes: coseKeyBytes,
    })

    const parsed = parseAuthenticatorData(authDataBytes)

    assert.equal(parsed.flags.up, true)
    assert.equal(parsed.flags.uv, true)
    assert.equal(parsed.flags.at, true)
    assert.equal(parsed.flags.ed, false)
    assert.equal(parsed.signCount, 42)
    assert.deepEqual(parsed.aaguid, aaguid)
    assert.deepEqual(parsed.credentialID, credentialID)
    assert.deepEqual(parsed.credentialPublicKeyBytes, coseKeyBytes)

    assert.ok(parsed.credentialPublicKey)
    assert.equal(parsed.credentialPublicKey instanceof Map, false)
    assert.equal(getCoseKeyType(parsed.credentialPublicKey), 'EC2')

    const ec2Key = /** @type {import('../src/types.js').COSEPublicKeyEC2} */ (
      parsed.credentialPublicKey
    )
    assert.equal(ec2Key[1], 2)
    assert.equal(ec2Key[3], -7)
    assert.equal(ec2Key[-1], 1)
    assert.deepEqual(ec2Key[-2], x)
    assert.deepEqual(ec2Key[-3], y)
    assert.ok(didFromCose(ec2Key).startsWith('did:key:zDn'))
    assert.equal(await validateAuth(assertion(), ec2Key), true)
  })

  it('should parse OKP (Ed25519) attested credential data and verify Ed25519 assertions', async () => {
    const privKey = new Uint8Array(32).fill(0x42)
    const pubKey = await ed.getPublicKeyAsync(privKey)
    const coseKeyBytes = encode(
      new Map(
        /** @type {[number, unknown][]} */ ([
          [1, 1],
          [3, -8],
          [-1, 6],
          [-2, pubKey],
        ])
      )
    )
    const authDataBytes = buildAuthenticatorData({
      flags: 0x41, // UP | AT
      signCount: 7,
      credentialPublicKeyBytes: coseKeyBytes,
    })

    const parsed = parseAuthenticatorData(authDataBytes)
    assert.ok(parsed.credentialPublicKey)
    assert.equal(getCoseKeyType(parsed.credentialPublicKey), 'OKP')

    const okpKey = /** @type {import('../src/types.js').COSEPublicKeyOKP} */ (
      parsed.credentialPublicKey
    )
    assert.equal(okpKey[1], 1)
    assert.equal(okpKey[3], -8)
    assert.equal(okpKey[-1], 6)
    assert.deepEqual(okpKey[-2], pubKey)
    assert.ok(
      didFromCose(
        /** @type {import('../src/types.js').COSEPublicKeyEC2} */ (
          /** @type {unknown} */ (okpKey)
        )
      ).startsWith('did:key:z6Mk')
    )

    const clientDataBytes = utf8.decode(fixture.clientData).slice()
    const clientDataHash = await hash(clientDataBytes)
    const sigBase = concat([authDataBytes, clientDataHash])
    const signature = new Uint8Array(await ed.signAsync(sigBase, privKey))

    assert.equal(
      await validateAuth(
        {
          authenticatorDataBytes: authDataBytes,
          clientDataBytes,
          signature,
        },
        okpKey
      ),
      true
    )

    const badSig = signature.slice()
    badSig[0] ^= 0xff
    assert.equal(
      await validateAuth(
        {
          authenticatorDataBytes: authDataBytes,
          clientDataBytes,
          signature: badSig,
        },
        okpKey
      ),
      false
    )
  })

  it('should parse extensions both alone and combined with attested credential data', () => {
    const extBytes = encode({
      credProtect: 2,
      hmacCreateSecret: true,
      nested: { count: 3 },
    })

    // Extensions alone (ED without AT)
    const edOnly = parseAuthenticatorData(
      buildAuthenticatorData({
        flags: 0x81, // UP | ED
        extensionsDataBytes: extBytes,
      })
    )
    assert.equal(edOnly.flags.at, false)
    assert.equal(edOnly.flags.ed, true)
    assert.deepEqual(edOnly.extensionsDataBytes, extBytes)
    assert.deepEqual(edOnly.extensionsData, {
      credProtect: 2,
      hmacCreateSecret: true,
      nested: { count: 3 },
    })

    // AT + ED together
    const coseKeyBytes = encode(
      new Map(
        /** @type {[number, unknown][]} */ ([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, decodeHex(fixture.x)],
          [-3, decodeHex(fixture.y)],
        ])
      )
    )
    const atAndEd = parseAuthenticatorData(
      buildAuthenticatorData({
        flags: 0xc1, // UP | AT | ED
        credentialPublicKeyBytes: coseKeyBytes,
        extensionsDataBytes: extBytes,
      })
    )
    assert.deepEqual(atAndEd.credentialPublicKeyBytes, coseKeyBytes)
    assert.deepEqual(atAndEd.extensionsDataBytes, extBytes)
    assert.deepEqual(atAndEd.extensionsData, {
      credProtect: 2,
      hmacCreateSecret: true,
      nested: { count: 3 },
    })
  })

  it('should preserve exact non-canonical CBOR bytes for credentialPublicKeyBytes and extensionsDataBytes', () => {
    const x = decodeHex(fixture.x)
    const y = decodeHex(fixture.y)

    // Hand-crafted non-canonical CBOR map for an EC2 COSE key:
    // - Non-minimal map length: 0xb8 0x05 (instead of 0xa5)
    // - Unsorted keys: -3, -2, 1, 3, -1
    // - Non-minimal integers: 0x18 0x01 for 1, 0x18 0x02 for 2, 0x38 0x06 for -7
    // - Non-minimal byte string length: 0x59 0x00 0x20 for 32-byte x/y
    const nonCanonicalCoseKey = new Uint8Array([
      0xb8,
      0x05, // map(5) non-minimal
      0x22, // -3 (y)
      0x59,
      0x00,
      0x20,
      ...y,
      0x21, // -2 (x)
      0x59,
      0x00,
      0x20,
      ...x,
      0x18,
      0x01, // 1 (kty) non-minimal
      0x18,
      0x02, // 2 (EC2) non-minimal
      0x03, // 3 (alg)
      0x38,
      0x06, // -7 (ES256) non-minimal
      0x20, // -1 (crv)
      0x01, // 1 (P-256)
    ])

    // Hand-crafted non-canonical CBOR map for extensions:
    // - Non-minimal map length: 0xb8 0x01
    // - Non-minimal int value: 0x18 0x02 for 2
    const nonCanonicalExtensions = new Uint8Array([
      0xb8,
      0x01, // map(1) non-minimal
      0x63,
      0x75,
      0x76,
      0x6d, // "uvm"
      0x83,
      0x18,
      0x02,
      0x01,
      0x04, // [2, 1, 4] with non-minimal 2
    ])

    const authDataBytes = buildAuthenticatorData({
      flags: 0xc1, // UP | AT | ED
      credentialPublicKeyBytes: nonCanonicalCoseKey,
      extensionsDataBytes: nonCanonicalExtensions,
    })

    // Also wrap inside a larger buffer to verify non-zero byteOffset handling
    const padded = new Uint8Array(authDataBytes.byteLength + 8)
    padded.set(authDataBytes, 4)
    const parsed = parseAuthenticatorData(
      padded.subarray(4, 4 + authDataBytes.byteLength)
    )

    assert.deepEqual(parsed.credentialPublicKeyBytes, nonCanonicalCoseKey)
    assert.deepEqual(parsed.extensionsDataBytes, nonCanonicalExtensions)
    assert.deepEqual(parsed.credentialPublicKey, {
      1: 2,
      3: -7,
      '-1': 1,
      '-2': x,
      '-3': y,
    })
    assert.deepEqual(parsed.extensionsData, {
      uvm: [2, 1, 4],
    })
  })

  it('should parse AttestationObject including non-canonical CBOR maps', () => {
    const coseKeyBytes = encode(
      new Map(
        /** @type {[number, unknown][]} */ ([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, decodeHex(fixture.x)],
          [-3, decodeHex(fixture.y)],
        ])
      )
    )
    const authDataBytes = buildAuthenticatorData({
      flags: 0x41,
      signCount: 9,
      credentialPublicKeyBytes: coseKeyBytes,
    })

    // Canonical WebAuthn attestation object using spec `attStmt` key
    const sig = new Uint8Array([0x01, 0x02, 0x03])
    const canonicalAttObj = encode({
      fmt: 'packed',
      attStmt: { alg: -7, sig },
      authData: authDataBytes,
    })
    const parsed = parseAttestationObject(toArrayBuffer(canonicalAttObj))
    assert.equal(parsed.fmt, 'packed')
    assert.deepEqual(parsed.attSmt, { alg: -7, sig })
    assert.equal(parsed.authData.signCount, 9)
    assert.deepEqual(parsed.authData.credentialPublicKeyBytes, coseKeyBytes)

    // Non-canonical attestation object (non-minimal map length + unsorted keys)
    const nonCanonicalAttObj = new Uint8Array([
      0xb8,
      0x03, // map(3) non-minimal
      0x68,
      ...utf8.decode('authData'),
      0x59,
      (authDataBytes.byteLength >> 8) & 0xff,
      authDataBytes.byteLength & 0xff,
      ...authDataBytes,
      0x67,
      ...utf8.decode('attStmt'),
      0xa0, // {}
      0x63,
      ...utf8.decode('fmt'),
      0x64,
      ...utf8.decode('none'),
    ])
    const parsedNonCanonical = parseAttestationObject(nonCanonicalAttObj.buffer)
    assert.equal(parsedNonCanonical.fmt, 'none')
    assert.deepEqual(parsedNonCanonical.attSmt, {})
    assert.equal(parsedNonCanonical.authData.signCount, 9)
    assert.deepEqual(
      parsedNonCanonical.authData.credentialPublicKeyBytes,
      coseKeyBytes
    )

    // Legacy fallback if input uses `attSmt`
    const legacyAttObj = encode({
      fmt: 'none',
      attSmt: { alg: -7 },
      authData: authDataBytes,
    })
    const parsedLegacy = parseAttestationObject(toArrayBuffer(legacyAttObj))
    assert.deepEqual(parsedLegacy.attSmt, { alg: -7 })
  })

  it('should return independent copies when passed a Buffer or aliasing Uint8Array subclass', () => {
    const coseKeyBytes = encode(
      new Map(
        /** @type {[number, unknown][]} */ ([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, decodeHex(fixture.x)],
          [-3, decodeHex(fixture.y)],
        ])
      )
    )
    const extBytes = encode({ credProtect: 2 })
    const raw = buildAuthenticatorData({
      flags: 0xc1,
      credentialPublicKeyBytes: coseKeyBytes,
      extensionsDataBytes: extBytes,
    })

    // Subclass mimicking Node Buffer.prototype.slice() aliasing behavior (works in browser + Node)
    class AliasingUint8Array extends Uint8Array {
      /**
       * @param {number} [start]
       * @param {number} [end]
       */
      slice(start, end) {
        return this.subarray(start, end)
      }
    }

    /** @type {Uint8Array[]} */
    const inputs = [new AliasingUint8Array(raw)]
    if (typeof globalThis.Buffer === 'function') {
      inputs.push(globalThis.Buffer.from(raw))
    }

    for (const input of inputs) {
      const parsed = parseAuthenticatorData(input)
      // Mutating the caller's buffer must not mutate any parsed slices
      input.fill(0)

      assert.deepEqual(parsed.rpIdHash, new Uint8Array(32).fill(0xaa))
      assert.deepEqual(parsed.aaguid, new Uint8Array(16).fill(0xbb))
      assert.deepEqual(parsed.credentialID, new Uint8Array([1, 2, 3, 4]))
      assert.deepEqual(parsed.credentialPublicKeyBytes, coseKeyBytes)
      assert.deepEqual(parsed.extensionsDataBytes, extBytes)
    }
  })

  it('should reject trailing bytes and malformed authenticator / attestation inputs', () => {
    const minimalAuthData = decodeHex(fixture.authenticatorData)
    const coseKeyBytes = encode(
      new Map(
        /** @type {[number, unknown][]} */ ([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, decodeHex(fixture.x)],
          [-3, decodeHex(fixture.y)],
        ])
      )
    )
    const extBytes = encode({ credProtect: 2 })

    // Trailing bytes after minimal authenticator data
    assert.throws(
      () => parseAuthenticatorData(new Uint8Array([...minimalAuthData, 0x00])),
      /Leftover bytes/
    )

    // Trailing bytes after attested credential data (no ED flag)
    const atAuthData = buildAuthenticatorData({
      flags: 0x41,
      credentialPublicKeyBytes: coseKeyBytes,
    })
    assert.throws(
      () => parseAuthenticatorData(new Uint8Array([...atAuthData, 0x01])),
      /Leftover bytes/
    )

    // Trailing bytes after extensions
    const edAuthData = buildAuthenticatorData({
      flags: 0x81,
      extensionsDataBytes: extBytes,
    })
    assert.throws(
      () => parseAuthenticatorData(new Uint8Array([...edAuthData, 0xff])),
      /Leftover bytes/
    )

    // Trailing bytes after attestation object CBOR
    const attObj = encode({
      fmt: 'none',
      attStmt: {},
      authData: minimalAuthData,
    })
    const attObjWithTrailing = new Uint8Array([...attObj, 0x00])
    assert.throws(() => parseAttestationObject(attObjWithTrailing.buffer))

    // Truncated attested credential header / credential ID
    assert.throws(() =>
      parseAuthenticatorData(
        new Uint8Array([
          ...new Uint8Array(32),
          0x41,
          0,
          0,
          0,
          1,
          ...new Uint8Array(10),
        ])
      )
    )
    assert.throws(() =>
      parseAuthenticatorData(
        new Uint8Array([
          ...new Uint8Array(32),
          0x41,
          0,
          0,
          0,
          1,
          ...new Uint8Array(16),
          0x00,
          0x10,
          1,
          2,
        ])
      )
    )

    // Duplicate keys in COSE public key (same integer key `1` twice)
    const duplicateKeyCose = new Uint8Array([0xa2, 0x01, 0x02, 0x01, 0x01])
    assert.throws(() =>
      parseAuthenticatorData(
        buildAuthenticatorData({
          flags: 0x41,
          credentialPublicKeyBytes: duplicateKeyCose,
        })
      )
    )

    // Duplicate colliding keys across types (integer 1 and text string "1")
    const collidingKeyCose = new Uint8Array([
      0xa2, 0x01, 0x02, 0x61, 0x31, 0x01,
    ])
    assert.throws(() =>
      parseAuthenticatorData(
        buildAuthenticatorData({
          flags: 0x41,
          credentialPublicKeyBytes: collidingKeyCose,
        })
      )
    )

    // Non-string/non-integer CBOR map keys (array [1], float 1.5, bytes, bool)
    for (const invalidMap of [
      new Uint8Array([0xa1, 0x81, 0x01, 0x02]), // { [1]: 2 }
      new Uint8Array([0xa1, 0xf9, 0x3e, 0x00, 0x02]), // { 1.5: 2 }
      new Uint8Array([0xa1, 0x41, 0x01, 0x02]), // { h'01': 2 }
      new Uint8Array([0xa1, 0xf5, 0x02]), // { true: 2 }
    ]) {
      assert.throws(
        () =>
          parseAuthenticatorData(
            buildAuthenticatorData({
              flags: 0x41,
              credentialPublicKeyBytes: invalidMap,
            })
          ),
        /CBOR map key must be a string or integer/
      )
    }

    // Non-map CBOR in attestation object, COSE key, or extensions
    assert.throws(() =>
      parseAttestationObject(toArrayBuffer(encode([1, 2, 3])))
    )
    assert.throws(() =>
      parseAuthenticatorData(
        buildAuthenticatorData({
          flags: 0x41,
          credentialPublicKeyBytes: encode([1, 2, 3]),
        })
      )
    )
    assert.throws(() =>
      parseAuthenticatorData(
        buildAuthenticatorData({
          flags: 0x81,
          extensionsDataBytes: encode('not-a-map'),
        })
      )
    )

    // __proto__ key in extensions does not pollute Object.prototype
    const protoExtBytes = new Uint8Array([
      0xa1,
      0x69,
      ...utf8.decode('__proto__'),
      0xa1,
      0x68,
      ...utf8.decode('polluted'),
      0xf5, // true
    ])
    const protoParsed = parseAuthenticatorData(
      buildAuthenticatorData({
        flags: 0x81,
        extensionsDataBytes: protoExtBytes,
      })
    )
    assert.equal(/** @type {any} */ ({}).polluted, undefined)
    assert.equal(Object.hasOwn(protoParsed.extensionsData, '__proto__'), true)
  })

  it('should throw structured PasskeyError with static is() and optional cause', () => {
    assert.throws(
      () => parseAuthenticatorData(new Uint8Array(10)),
      (err) => {
        assert.ok(PasskeyError.is(err))
        assert.equal(err.code, 'ERR_PASSKEY_INVALID_AUTH_DATA')
        assert.equal('cause' in err, false)
        return true
      }
    )

    const root = new Error('root')
    const withCause = new PasskeyError('ERR_PASSKEY_AUTH_FAILED', 'failed', {
      cause: root,
    })
    assert.equal(withCause.cause, root)
    assert.equal(
      PasskeyError.is({ [Symbol.for('iso-repo/passkey-error')]: true }),
      true
    )
    assert.equal(PasskeyError.is(new Error('nope')), false)
    assert.equal(PasskeyError.is(null), false)
  })
})
