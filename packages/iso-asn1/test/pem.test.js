import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Asn1Error } from '../src/errors.js'
import { decodePem, decodePemAll, encodePem } from '../src/pem.js'

describe('iso-asn1/pem (RFC 7468)', () => {
  it('roundtrips PEM with string and Uint8Array inputs across payload lengths', () => {
    for (const size of [0, 1, 2, 3, 47, 48, 49, 100, 1024]) {
      const payload = new Uint8Array(size)
      for (let i = 0; i < size; i++) {
        payload[i] = (i * 37 + 11) & 0xff
      }

      const pem = encodePem('PUBLIC KEY', payload)
      assert.ok(pem.startsWith('-----BEGIN PUBLIC KEY-----\n'))
      assert.ok(pem.endsWith('-----END PUBLIC KEY-----\n'))

      // Verify 64-char line wrapping
      const lines = pem.trim().split('\n').slice(1, -1)
      for (let i = 0; i < lines.length; i++) {
        if (i < lines.length - 1) {
          assert.equal(lines[i].length, 64)
        } else {
          assert.ok(lines[i].length <= 64)
        }
      }

      const decodedStr = decodePem(pem, { expectedLabel: 'PUBLIC KEY' })
      assert.equal(decodedStr.label, 'PUBLIC KEY')
      assert.deepEqual(decodedStr.bytes, payload)

      const decodedBytes = decodePem(new TextEncoder().encode(pem), {
        expectedLabel: ['CERTIFICATE', 'PUBLIC KEY'],
      })
      assert.deepEqual(decodedBytes.bytes, payload)
    }
  })

  it('supports CRLF line endings and custom lineLength', () => {
    const data = new Uint8Array(60).fill(0xab)
    const pem = encodePem('CERTIFICATE', data, { lineLength: 32, eol: '\r\n' })
    assert.ok(pem.includes('\r\n'))
    const bodyLines = pem.split('\r\n').slice(1, -2)
    assert.equal(bodyLines[0].length, 32)
    assert.deepEqual(decodePem(pem).bytes, data)
  })

  it('decodes multi-block bundles with explanatory text via decodePemAll()', () => {
    const a = new Uint8Array([1, 2, 3, 4])
    const b = new Uint8Array([5, 6, 7, 8, 9])
    const bundle = [
      '# Leaf certificate',
      'Subject: CN=example.com',
      encodePem('CERTIFICATE', a),
      'Issuer: CN=Example CA',
      encodePem('CERTIFICATE', b),
      '# End of chain',
    ].join('\n')

    const blocks = decodePemAll(bundle, { expectedLabel: 'CERTIFICATE' })
    assert.equal(blocks.length, 2)
    assert.deepEqual(blocks[0].bytes, a)
    assert.deepEqual(blocks[1].bytes, b)

    // decodePem rejects multiple blocks even with allowExplanatoryText: true
    assert.throws(
      () => decodePem(bundle, { allowExplanatoryText: true }),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_PEM'
    )
  })

  it('enforces strict RFC 7468 framing, base64 canonical padding, and limits', () => {
    // Label mismatch
    assert.throws(
      () =>
        decodePem(
          '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PRIVATE KEY-----\n'
        ),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_PEM_LABEL_MISMATCH'
    )

    // Unexpected label
    assert.throws(
      () =>
        decodePem(encodePem('PUBLIC KEY', new Uint8Array([1, 2, 3])), {
          expectedLabel: 'CERTIFICATE',
        }),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_PEM_UNEXPECTED_LABEL'
    )

    // Missing END boundary
    assert.throws(
      () => decodePem('-----BEGIN CERTIFICATE-----\nAAAA\n'),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_PEM'
    )

    // Legacy RFC 1421 Proc-Type header rejected in strict body
    assert.throws(
      () =>
        decodePem(
          '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\nAAAA\n-----END RSA PRIVATE KEY-----\n'
        ),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_BASE64'
    )

    // Non-canonical non-zero base64 padding bits ("AB==" has low 4 bits = 0001 != 0)
    assert.throws(
      () => decodePem('-----BEGIN TEST-----\nAB==\n-----END TEST-----\n'),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_BASE64'
    )
    // "AAB=" has low 2 bits = 01 != 0
    assert.throws(
      () => decodePem('-----BEGIN TEST-----\nAAB=\n-----END TEST-----\n'),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_BASE64'
    )

    // Embedded space/tab/form-feed in strict PEM base64 body rejected
    assert.throws(
      () => decodePem('-----BEGIN TEST-----\nAA ==\n-----END TEST-----\n'),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_BASE64'
    )
    assert.throws(
      () => decodePem('-----BEGIN TEST-----\nAA\t==\n-----END TEST-----\n'),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_BASE64'
    )

    // Invalid base64 length (not divisible by 4)
    assert.throws(
      () => decodePem('-----BEGIN TEST-----\nAAA\n-----END TEST-----\n'),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_BASE64'
    )

    // Header injection / invalid label in encodePem
    assert.throws(
      () => encodePem('BAD\nLABEL', new Uint8Array([1])),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_PEM'
    )
    assert.throws(
      () => encodePem(' LEADING SPACE', new Uint8Array([1])),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_PEM'
    )
    assert.throws(
      () => encodePem('DOUBLE  SPACE', new Uint8Array([1])),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_PEM'
    )

    // Malformed BEGIN line (e.g. trailing space) in a bundle must throw instead of silently dropping a cert
    const validPem = encodePem('CERTIFICATE', new Uint8Array([1, 2, 3]))
    const malformedBundle = `${validPem}\n-----BEGIN CERTIFICATE----- \nAQID\n-----END CERTIFICATE-----\n`
    assert.throws(
      () => decodePemAll(malformedBundle),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_PEM'
    )

    // Leading/trailing non-whitespace rejected by default in decodePem
    assert.throws(
      () => decodePem(`garbage\n${encodePem('TEST', new Uint8Array([1]))}`),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_PEM'
    )

    // Resource limits and lineLength overflow guard
    assert.throws(
      () =>
        encodePem('TEST', new Uint8Array([1, 2, 3]), {
          lineLength: 4294967296,
        }),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_INPUT'
    )
    assert.throws(
      () => encodePem('TEST', new Uint8Array([1, 2, 3]), { lineLength: 2 }),
      (err) => err instanceof Asn1Error && err.code === 'ERR_ASN1_INVALID_INPUT'
    )
    const smallPem = encodePem('TEST', new Uint8Array(100))
    assert.throws(
      () => decodePem(smallPem, { maxBytes: 20 }),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_MAX_BYTES_EXCEEDED'
    )
    assert.throws(
      () =>
        decodePemAll(`${smallPem}\n${smallPem}\n${smallPem}`, { maxBlocks: 2 }),
      (err) =>
        err instanceof Asn1Error && err.code === 'ERR_ASN1_MAX_NODES_EXCEEDED'
    )
  })
})
