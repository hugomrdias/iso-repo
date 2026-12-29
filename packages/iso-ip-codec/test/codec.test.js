import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  decodeIp,
  decodeIpv4,
  decodeIpv6,
  encodeIp,
  encodeIpv4,
  encodeIpv6,
  formatIp,
  formatIpv4,
  formatIpv6,
  IpError,
  isIp,
  isIpv4,
  isIpv6,
  parseIp,
  parseIpv4,
  parseIpv6,
  readIp,
  readIpv4,
  readIpv6,
  writeIp,
  writeIpv4,
  writeIpv6,
} from '../src/index.js'
import * as wire from '../src/wire.js'

/**
 * @param {() => unknown} fn
 * @param {string} code
 */
function assertErrorCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof IpError, `Expected IpError, got ${err}`)
    assert.equal(err.code, code)
    return true
  })
}

describe('IPv4 parsing, formatting, and wire codec', () => {
  it('parses valid IPv4 addresses into unsigned 32-bit integers', () => {
    assert.equal(parseIpv4('0.0.0.0'), 0x00000000)
    assert.equal(parseIpv4('127.0.0.1'), 0x7f000001)
    assert.equal(parseIpv4('192.0.2.1'), 0xc0000201)
    assert.equal(parseIpv4('255.255.255.255'), 0xffffffff)
    assert.equal(parseIpv4('1.2.3.4'), 0x01020304)
    assert.equal(parseIpv4('10.20.30.40'), 0x0a141e28)

    assert.equal(isIpv4('0.0.0.0'), true)
    assert.equal(isIpv4('255.255.255.255'), true)
    assert.equal(isIp('192.168.1.1'), true)
  })

  it('rejects non-strict / malformed IPv4 inputs (SSRF bypass vectors)', () => {
    const invalid = [
      '',
      '0',
      '127.1',
      '127.0.1',
      '10.1',
      '2130706433',
      '0x7f000001',
      '0x7f.0.0.1',
      '0177.0.0.1',
      '0177.0000.0000.0001',
      '127.0.0.01',
      '00.0.0.0',
      '0.00.0.0',
      '256.0.0.1',
      '1.2.3.256',
      '1.2.3.999',
      '1.2.3.4.5',
      '1.2.3.',
      '.1.2.3',
      '1..2.3',
      '1.2.3.4.',
      ' 1.2.3.4',
      '1.2.3.4 ',
      '1.2.3.4\n',
      '1.2.3.4\0',
      '+1.2.3.4',
      '-1.2.3.4',
      '1.2.3.4:80',
      '1.2.3.4/24',
      '1.2.3.4%eth0',
      '1234.0.0.1',
      'a.b.c.d',
      '::1',
      'localhost',
    ]
    for (const bad of invalid) {
      assert.equal(
        isIpv4(bad),
        false,
        `Expected isIpv4(${JSON.stringify(bad)}) to be false`
      )
      assertErrorCode(() => parseIpv4(bad), 'ERR_IP_INVALID_IPV4')
      assertErrorCode(() => encodeIpv4(bad), 'ERR_IP_INVALID_IPV4')
    }

    assert.equal(isIpv4(null), false)
    assert.equal(isIpv4(123), false)
    assert.equal(isIpv4(undefined), false)
    assertErrorCode(
      () => parseIpv4(/** @type {any} */ (123)),
      'ERR_IP_INVALID_IPV4'
    )
  })

  it('formats IPv4 from uint32, Uint8Array, and string', () => {
    assert.equal(formatIpv4(0), '0.0.0.0')
    assert.equal(formatIpv4(0x7f000001), '127.0.0.1')
    assert.equal(formatIpv4(0xffffffff), '255.255.255.255')
    assert.equal(formatIpv4(new Uint8Array([192, 0, 2, 1])), '192.0.2.1')
    assert.equal(formatIpv4('8.8.8.8'), '8.8.8.8')

    assertErrorCode(() => formatIpv4(-1), 'ERR_IP_INVALID_IPV4')
    assertErrorCode(() => formatIpv4(0x100000000), 'ERR_IP_INVALID_IPV4')
    assertErrorCode(() => formatIpv4(1.5), 'ERR_IP_INVALID_IPV4')
    assertErrorCode(() => formatIpv4(Number.NaN), 'ERR_IP_INVALID_IPV4')
    assertErrorCode(
      () => formatIpv4(new Uint8Array(3)),
      'ERR_IP_INVALID_LENGTH'
    )
  })

  it('encodes, decodes, writes, and reads IPv4 wire bytes at arbitrary offsets', () => {
    const bytes = encodeIpv4('192.0.2.42')
    assert.deepEqual(bytes, new Uint8Array([192, 0, 2, 42]))
    assert.equal(decodeIpv4(bytes), '192.0.2.42')

    const packet = new Uint8Array(20)
    packet.fill(0xaa)
    assert.equal(writeIpv4('10.20.30.40', packet, 6), 4)
    assert.equal(readIpv4(packet, 6), '10.20.30.40')
    assert.equal(packet[5], 0xaa)
    assert.equal(packet[10], 0xaa)

    // Numeric uint32 input to writeIpv4 / encodeIpv4
    assert.equal(writeIpv4(0x01020304, packet, 0), 4)
    assert.equal(readIpv4(packet, 0), '1.2.3.4')
    assert.deepEqual(encodeIpv4(0x08080808), new Uint8Array([8, 8, 8, 8]))

    // Bounds checks
    assertErrorCode(
      () => writeIpv4('1.2.3.4', new Uint8Array(3), 0),
      'ERR_IP_INVALID_BUFFER'
    )
    assertErrorCode(
      () => writeIpv4('1.2.3.4', new Uint8Array(6), 3),
      'ERR_IP_INVALID_BUFFER'
    )
    assertErrorCode(
      () => writeIpv4('1.2.3.4', new Uint8Array(6), -1),
      'ERR_IP_INVALID_BUFFER'
    )
    assertErrorCode(
      () => readIpv4(new Uint8Array(3), 0),
      'ERR_IP_INVALID_BUFFER'
    )
    assertErrorCode(
      () => readIpv4(new Uint8Array(6), 3),
      'ERR_IP_INVALID_BUFFER'
    )
    assertErrorCode(
      () => decodeIpv4(new Uint8Array(5)),
      'ERR_IP_INVALID_LENGTH'
    )
  })
})

describe('IPv6 RFC 4291 parsing, RFC 5952 canonical formatting, and wire codec', () => {
  it('parses and canonically formats RFC 5952 test vectors', () => {
    /** @type {[string, string][]} */
    const vectors = [
      ['::', '::'],
      ['0:0:0:0:0:0:0:0', '::'],
      ['0000:0000:0000:0000:0000:0000:0000:0000', '::'],
      ['::1', '::1'],
      ['0:0:0:0:0:0:0:1', '::1'],
      ['0000:0000:0000:0000:0000:0000:0000:0001', '::1'],
      // RFC 5952 §4.1: suppress leading zeros & §4.3 lowercase
      ['2001:0DB8:0000:0000:0000:0000:0000:0001', '2001:db8::1'],
      ['2001:0db8:0000:0001:0001:0001:0001:0001', '2001:db8:0:1:1:1:1:1'],
      // RFC 5952 §4.2.2: single zero hextet MUST NOT be compressed
      ['2001:db8::1:1:1:1:1', '2001:db8:0:1:1:1:1:1'],
      ['1:2:3:4:5:6:7::', '1:2:3:4:5:6:7:0'],
      ['::2:3:4:5:6:7:8', '0:2:3:4:5:6:7:8'],
      // RFC 5952 §4.2.1: longest run compressed
      ['2001:0:0:1:0:0:0:1', '2001:0:0:1::1'],
      ['2001:0:0:0:1:0:0:1', '2001::1:0:0:1'],
      // RFC 5952 §4.2.3: tie-break picks leftmost run
      ['2001:db8:0:0:1:0:0:1', '2001:db8::1:0:0:1'],
      ['0:0:1:0:0:2:0:0', '::1:0:0:2:0:0'],
      ['1:0:0:2:0:0:3:4', '1::2:0:0:3:4'],
      // Trailing compression
      ['fe80:0:0:0:0:0:0:0', 'fe80::'],
      ['2001:db8:0:0:0:0:0:0', '2001:db8::'],
      // Full non-zero address
      [
        'ABCD:EF01:2345:6789:ABCD:EF01:2345:6789',
        'abcd:ef01:2345:6789:abcd:ef01:2345:6789',
      ],
      [
        'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
        'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
      ],
      // RFC 5952 §5: IPv4-mapped uses dotted-quad by default
      ['::ffff:192.0.2.128', '::ffff:192.0.2.128'],
      ['::FFFF:c000:0280', '::ffff:192.0.2.128'],
      ['0:0:0:0:0:ffff:127.0.0.1', '::ffff:127.0.0.1'],
      ['::ffff:0:0', '::ffff:0.0.0.0'],
      // Deprecated IPv4-compatible stays hex per RFC 5952 §5 (so ::1 isn't ::0.0.0.1)
      ['::192.0.2.128', '::c000:280'],
      ['::0.0.0.1', '::1'],
      ['::0.0.0.0', '::'],
      // Embedded IPv4 in other prefixes (NAT64, arbitrary)
      ['64:ff9b::192.0.2.33', '64:ff9b::c000:221'],
      ['1:2:3:4:5:6:192.0.2.1', '1:2:3:4:5:6:c000:201'],
      ['1:2:3:4:5::192.0.2.1', '1:2:3:4:5:0:c000:201'],
    ]

    for (const [input, expected] of vectors) {
      assert.equal(isIpv6(input), true, `Expected isIpv6(${input}) true`)
      assert.equal(isIp(input), true, `Expected isIp(${input}) true`)
      assert.equal(formatIpv6(input), expected, `formatIpv6(${input})`)
      const encoded = encodeIpv6(input)
      assert.equal(encoded.length, 16)
      assert.equal(
        decodeIpv6(encoded),
        expected,
        `decodeIpv6(encodeIpv6(${input}))`
      )
      const asBigInt = parseIpv6(input)
      assert.equal(
        formatIpv6(asBigInt),
        expected,
        `formatIpv6(parseIpv6(${input}))`
      )
    }
  })

  it('supports ipv4Mapped: false option for pure hex formatting', () => {
    const bytes = encodeIpv6('::ffff:192.0.2.128')
    assert.equal(decodeIpv6(bytes), '::ffff:192.0.2.128')
    assert.equal(decodeIpv6(bytes, { ipv4Mapped: false }), '::ffff:c000:280')
    assert.equal(readIpv6(bytes, 0, { ipv4Mapped: false }), '::ffff:c000:280')
    assert.equal(
      formatIpv6('::ffff:192.0.2.128', { ipv4Mapped: false }),
      '::ffff:c000:280'
    )
  })

  it('rejects malformed IPv6 inputs and disallowed zone IDs', () => {
    const invalid = [
      '',
      ':',
      ':::',
      '::::',
      ':1',
      '1:',
      ':1:2:3:4:5:6:7:8',
      '1:2:3:4:5:6:7:8:',
      '1:2:3:4:5:6:7',
      '1:2:3:4:5:6:7:8:9',
      '1::2::3',
      '1:2:3:4:5:6:7::8', // :: must compress >= 1 group
      '1:2:3:4:5:6::192.0.2.1', // :: compresses 0 groups
      '1:2:3:4:5:6:7:192.0.2.1', // 9 groups
      '12345::1', // 5 hex digits
      '1:2:3:4:5:6:7:88888',
      'gggg::1',
      '1::2:192.0.2.1:3', // IPv4 not at end
      '::ffff:0177.0.0.1', // octal in embedded IPv4
      '::ffff:127.1', // shorthand in embedded IPv4
      '::ffff:256.0.0.1',
      '::ffff:ab.0.0.1',
      '::ffff:.1.2.3',
      '192.0.2.1', // IPv4 without colons
      '[::1]', // URI brackets
      ' ::1',
      '::1 ',
      '::1\n',
      'fe80::1/64',
    ]

    for (const bad of invalid) {
      assert.equal(
        isIpv6(bad),
        false,
        `Expected isIpv6(${JSON.stringify(bad)}) false`
      )
      assertErrorCode(() => parseIpv6(bad), 'ERR_IP_INVALID_IPV6')
      assertErrorCode(() => encodeIpv6(bad), 'ERR_IP_INVALID_IPV6')
    }

    // Zone IDs rejected by default
    assert.equal(isIpv6('fe80::1%eth0'), false)
    assert.equal(isIp('fe80::1%eth0'), false)
    assertErrorCode(() => parseIpv6('fe80::1%eth0'), 'ERR_IP_INVALID_ZONE_ID')
    assertErrorCode(() => parseIp('fe80::1%eth0'), 'ERR_IP_INVALID_ZONE_ID')
    assertErrorCode(() => encodeIpv6('fe80::1%eth0'), 'ERR_IP_INVALID_ZONE_ID')

    // Opt-in zone ID support
    assert.equal(isIpv6('fe80::1%eth0', { allowZoneId: true }), true)
    assert.equal(isIp('fe80::1%eth0', { allowZoneId: true }), true)
    assert.equal(
      parseIpv6('fe80::1%eth0', { allowZoneId: true }),
      0xfe800000000000000000000000000001n
    )
    assert.deepEqual(parseIp('fe80::1%eth0', { allowZoneId: true }), {
      version: 6,
      value: 0xfe800000000000000000000000000001n,
      zoneId: 'eth0',
    })
    assert.equal(
      formatIpv6('FE80:0::0001%eth0', { allowZoneId: true }),
      'fe80::1%eth0'
    )
    assert.equal(
      formatIp(parseIp('FE80::1%en0', { allowZoneId: true }), {
        allowZoneId: true,
      }),
      'fe80::1%en0'
    )
    assertErrorCode(
      () => formatIp(parseIp('fe80::1%en0', { allowZoneId: true })),
      'ERR_IP_INVALID_ZONE_ID'
    )

    // Structured formatIp validates zoneId characters even when allowZoneId: true
    for (const badZone of ['', 'bad zone', 'eth%0', 'a/b', 'a[0]', 'a\n']) {
      assertErrorCode(
        () =>
          formatIp(
            { version: 6, value: 1n, zoneId: badZone },
            { allowZoneId: true }
          ),
        'ERR_IP_INVALID_ZONE_ID'
      )
    }
    assertErrorCode(
      () =>
        formatIp(
          { version: 6, value: 1n, zoneId: /** @type {any} */ (123) },
          { allowZoneId: true }
        ),
      'ERR_IP_INVALID_ZONE_ID'
    )

    // Malformed zone IDs still rejected even with allowZoneId: true
    assert.equal(isIpv6('fe80::1%', { allowZoneId: true }), false)
    assert.equal(isIpv6('fe80::1%eth 0', { allowZoneId: true }), false)
    assert.equal(isIpv6('fe80::1%a%b', { allowZoneId: true }), false)
    assert.equal(isIpv6('fe80::1%a/b', { allowZoneId: true }), false)
    assertErrorCode(
      () => parseIpv6('fe80::1%', { allowZoneId: true }),
      'ERR_IP_INVALID_ZONE_ID'
    )
  })

  it('writes and reads IPv6 wire bytes at arbitrary offsets without corrupting neighbors', () => {
    const buf = new Uint8Array(32)
    buf.fill(0x55)
    assert.equal(writeIpv6('2001:db8::1', buf, 4), 16)
    assert.equal(buf[3], 0x55)
    assert.equal(buf[20], 0x55)
    assert.equal(readIpv6(buf, 4), '2001:db8::1')

    // BigInt input to writeIpv6 / encodeIpv6
    const maxV6 = (1n << 128n) - 1n
    assert.equal(writeIpv6(maxV6, buf, 16), 16)
    assert.equal(readIpv6(buf, 16), 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
    assert.equal(decodeIpv6(encodeIpv6(1n)), '::1')

    assertErrorCode(() => writeIpv6(-1n, buf, 0), 'ERR_IP_INVALID_IPV6')
    assertErrorCode(() => writeIpv6(1n << 128n, buf, 0), 'ERR_IP_INVALID_IPV6')
    assertErrorCode(
      () => writeIpv6('::1', new Uint8Array(15), 0),
      'ERR_IP_INVALID_BUFFER'
    )
    assertErrorCode(
      () => readIpv6(new Uint8Array(15), 0),
      'ERR_IP_INVALID_BUFFER'
    )
    assertErrorCode(
      () => decodeIpv6(new Uint8Array(4)),
      'ERR_IP_INVALID_LENGTH'
    )
  })
})

describe('Version-agnostic IP helpers & wire subpath', () => {
  it('handles parseIp, formatIp, encodeIp, decodeIp, writeIp, readIp', () => {
    const p4 = parseIp('192.0.2.1')
    assert.deepEqual(p4, { version: 4, value: 0xc0000201 })
    assert.equal(formatIp(p4), '192.0.2.1')

    const p6 = parseIp('2001:DB8::1')
    assert.deepEqual(p6, {
      version: 6,
      value: 0x20010db8000000000000000000000001n,
    })
    assert.equal(formatIp(p6), '2001:db8::1')

    const b4 = encodeIp('1.1.1.1')
    assert.equal(b4.length, 4)
    assert.equal(decodeIp(b4), '1.1.1.1')
    assert.equal(formatIp(b4), '1.1.1.1')

    const b6 = encodeIp('2606:4700:4700::1111')
    assert.equal(b6.length, 16)
    assert.equal(decodeIp(b6), '2606:4700:4700::1111')
    assert.equal(formatIp(b6), '2606:4700:4700::1111')

    const packet = new Uint8Array(30)
    assert.equal(writeIp('8.8.8.8', packet, 2), 4)
    assert.equal(writeIp('2001:4860:4860::8888', packet, 6), 16)
    assert.equal(readIp(packet, 2, 4), '8.8.8.8')
    assert.equal(readIp(packet, 6, 16), '2001:4860:4860::8888')
    assert.equal(readIp(b4), '1.1.1.1')
    assert.equal(readIp(b6), '2606:4700:4700::1111')

    // Wire subpath exports identical functions
    assert.equal(wire.writeIpv4, writeIpv4)
    assert.equal(wire.readIpv4, readIpv4)
    assert.equal(wire.writeIpv6, writeIpv6)
    assert.equal(wire.readIpv6, readIpv6)
    assert.equal(wire.writeIp, writeIp)
    assert.equal(wire.readIp, readIp)

    assertErrorCode(() => decodeIp(new Uint8Array(8)), 'ERR_IP_INVALID_LENGTH')
    assertErrorCode(() => readIp(packet, 0, 8), 'ERR_IP_INVALID_LENGTH')
  })

  it('never leaks untrusted input strings in IpError messages', () => {
    const secret = 'SECRET_INTERNAL_HOST_999.999.999.999'
    assert.throws(
      () => parseIp(secret),
      (err) => {
        assert.ok(err instanceof IpError)
        assert.ok(!err.message.includes('SECRET'))
        assert.ok(!err.message.includes('999'))
        return true
      }
    )

    const secretZone = 'fe80::1%SECRET_NIC_TOKEN'
    assert.throws(
      () => parseIpv6(secretZone),
      (err) => {
        assert.ok(err instanceof IpError)
        assert.equal(err.code, 'ERR_IP_INVALID_ZONE_ID')
        assert.ok(!err.message.includes('SECRET_NIC_TOKEN'))
        return true
      }
    )
  })

  it('supports IpError.is() cross-realm checks and optional cause forwarding', () => {
    const plain = new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
    assert.equal(plain.name, 'IpError')
    assert.equal(plain.code, 'ERR_IP_INVALID_IP')
    assert.equal(plain.message, 'Invalid IP address')
    assert.equal(Object.hasOwn(plain, 'cause'), false)
    assert.equal(IpError.is(plain), true)

    const rootCause = new TypeError('underlying')
    const withCause = new IpError('ERR_IP_INVALID_BUFFER', 'Bad buffer', {
      cause: rootCause,
    })
    assert.equal(withCause.cause, rootCause)
    assert.equal(IpError.is(withCause), true)

    const withUndefinedCause = new IpError(
      'ERR_IP_INVALID_OPTIONS',
      'Bad options',
      { cause: undefined }
    )
    assert.equal(Object.hasOwn(withUndefinedCause, 'cause'), false)

    // Cross-realm / dual-package symbol-marked object
    const crossRealm = Object.assign(new Error('cross-realm'), {
      name: 'IpError',
      code: 'ERR_IP_INVALID_IPV4',
      [Symbol.for('iso-repo/ip-error')]: true,
    })
    assert.equal(crossRealm instanceof IpError, false)
    assert.equal(IpError.is(crossRealm), true)

    // Non-errors and unrelated errors
    assert.equal(IpError.is(new Error('plain')), false)
    assert.equal(IpError.is(null), false)
    assert.equal(IpError.is(undefined), false)
    assert.equal(IpError.is('ERR_IP_INVALID_IP'), false)
    assert.equal(IpError.is({}), false)
  })
})
