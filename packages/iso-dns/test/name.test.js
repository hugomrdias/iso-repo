import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DnsError } from '../src/errors.js'
import { decodeName, encodeName, nameLength } from '../src/name.js'

describe('DNS domain names (iso-dns/name)', () => {
  it('encodes and decodes root and standard domain names', () => {
    assert.equal(nameLength('.'), 1)
    assert.equal(nameLength(''), 1)
    assert.deepEqual(encodeName('.'), new Uint8Array([0]))
    assert.deepEqual(encodeName(''), new Uint8Array([0]))
    assert.deepEqual(decodeName(new Uint8Array([0])), {
      name: '.',
      bytesRead: 1,
    })

    const wire = encodeName('www.example.com')
    assert.equal(wire.byteLength, nameLength('www.example.com'))
    assert.equal(wire.byteLength, 17)
    assert.deepEqual(wire, encodeName('www.example.com.'))
    assert.deepEqual(
      wire,
      new Uint8Array([
        3, 119, 119, 119, 7, 101, 120, 97, 109, 112, 108, 101, 3, 99, 111, 109,
        0,
      ])
    )
    assert.deepEqual(decodeName(wire), {
      name: 'www.example.com',
      bytesRead: 17,
    })
  })

  it('writes into a caller-provided buffer at an offset', () => {
    const buf = new Uint8Array(32)
    buf.fill(0xaa)
    const slice = encodeName('a.b', buf, 5)
    assert.equal(slice.byteOffset, 5)
    assert.equal(slice.byteLength, 5)
    assert.deepEqual(slice, new Uint8Array([1, 97, 1, 98, 0]))
    assert.equal(buf[4], 0xaa)
    assert.equal(buf[10], 0xaa)

    assert.throws(
      () => encodeName('example.com', new Uint8Array(5), 0),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_TRUNCATED'
    )
  })

  it('handles maximum valid label (63) and name (255) wire lengths', () => {
    const l63 = 'a'.repeat(63)
    const l61 = 'b'.repeat(61)
    // 64 + 64 + 64 + 62 + 1 = 255 wire octets
    const maxName = `${l63}.${l63}.${l63}.${l61}`
    assert.equal(nameLength(maxName), 255)
    const wire = encodeName(maxName)
    assert.equal(wire.byteLength, 255)
    assert.deepEqual(decodeName(wire), { name: maxName, bytesRead: 255 })

    // 64-byte label -> rejected
    const l64 = 'a'.repeat(64)
    assert.throws(
      () => encodeName(`${l64}.com`),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_LABEL'
    )
    // 256 wire octets -> rejected
    const tooLong = `${l63}.${l63}.${l63}.${'b'.repeat(62)}`
    assert.throws(
      () => encodeName(tooLong),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_NAME_TOO_LONG'
    )
  })

  it('losslessly round-trips escaped dots, backslashes, UTF-8, and raw binary octets', () => {
    const cases = [
      'a\\.b.example.com',
      'a\\\\b.example.com',
      '\\000\\001\\031\\127.example.com',
      'My Printer._ipp._tcp.local',
      'café.example.com',
      '\\255\\254.binary.test',
    ]
    for (const name of cases) {
      const wire = encodeName(name)
      assert.equal(wire.byteLength, nameLength(name))
      const decoded = decodeName(wire)
      assert.equal(decoded.bytesRead, wire.byteLength)
      assert.equal(decoded.name, name)
      assert.deepEqual(encodeName(decoded.name), wire)
    }

    // Escaped trailing dot inside a single label
    const escapedDot = encodeName('foo\\.')
    assert.deepEqual(escapedDot, new Uint8Array([4, 102, 111, 111, 46, 0]))
    assert.equal(decodeName(escapedDot).name, 'foo\\.')

    // UTF-8 BOM label (0xef 0xbb 0xbf) MUST NOT be stripped to root '.'
    const bomWire = new Uint8Array([3, 0xef, 0xbb, 0xbf, 0x00])
    const bomDecoded = decodeName(bomWire)
    assert.equal(bomDecoded.bytesRead, 5)
    assert.equal(bomDecoded.name, '\ufeff')
    assert.deepEqual(encodeName(bomDecoded.name), bomWire)
  })

  it('resolves multi-hop backward compression pointers and non-zero views', () => {
    // offset 0:  3 'com' 0                    (bytes 0..4)
    // offset 5:  7 'example' 0xc0 0x00        (bytes 5..14)
    // offset 15: 3 'www' 0xc0 0x05            (bytes 15..20)
    const raw = new Uint8Array([
      3, 99, 111, 109, 0, 7, 101, 120, 97, 109, 112, 108, 101, 0xc0, 0x00, 3,
      119, 119, 119, 0xc0, 0x05,
    ])
    assert.deepEqual(decodeName(raw, 15), {
      name: 'www.example.com',
      bytesRead: 6,
    })

    // Sliced Uint8Array view with non-zero byteOffset
    const padded = new Uint8Array(raw.byteLength + 10)
    padded.set(raw, 7)
    const view = padded.subarray(7, 7 + raw.byteLength)
    assert.deepEqual(decodeName(view, 15), {
      name: 'www.example.com',
      bytesRead: 6,
    })

    // Disallowing pointers rejects compressed names
    assert.throws(
      () => decodeName(raw, 15, { allowPointers: false }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_POINTER'
    )
  })

  it('rejects malformed names and invalid escapes', () => {
    const badNames = [
      '..',
      '.example.com',
      'a..b',
      'example.com..',
      'foo\\',
      'foo\\12',
      'foo\\999',
      'foo\\256',
      'foo\\1a2',
    ]
    for (const bad of badNames) {
      assert.throws(
        () => encodeName(bad),
        (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_NAME',
        `Expected ERR_DNS_INVALID_NAME for ${JSON.stringify(bad)}`
      )
    }

    // Reserved label types (0b01xxxxxx and 0b10xxxxxx)
    assert.throws(
      () => decodeName(new Uint8Array([0x41, 0x00])),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_LABEL'
    )
    assert.throws(
      () => decodeName(new Uint8Array([0x80, 0x00])),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_LABEL'
    )
  })
})
