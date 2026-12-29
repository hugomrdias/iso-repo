import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  cidrContains,
  cidrOverlaps,
  formatCidr,
  ipToReverseDns,
  mergeCidrs,
  normalizeCidr,
  parseCidr,
  reverseDnsToIp,
} from '../src/cidr.js'
import { encodeIpv4, encodeIpv6, IpError } from '../src/index.js'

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

describe('CIDR parsing, formatting, and normalization', () => {
  it('parses IPv4 CIDRs across /0, /8, /24, /31, /32', () => {
    const slash24 = parseCidr('192.168.1.42/24')
    assert.equal(slash24.version, 4)
    assert.equal(slash24.prefix, 24)
    assert.equal(slash24.ip, 0xc0a8012a)
    assert.equal(slash24.network, 0xc0a80100)
    assert.equal(slash24.broadcast, 0xc0a801ff)
    assert.equal(slash24.first, 0xc0a80100)
    assert.equal(slash24.last, 0xc0a801ff)
    assert.equal(slash24.mask, 0xffffff00)
    assert.equal(slash24.size, 256)
    assert.equal(formatCidr(slash24), '192.168.1.0/24')
    assert.equal(normalizeCidr('192.168.1.42/24'), '192.168.1.0/24')

    const slash0 = parseCidr('1.2.3.4/0')
    assert.equal(slash0.version, 4)
    assert.equal(slash0.network, 0)
    assert.equal(slash0.broadcast, 0xffffffff)
    assert.equal(slash0.mask, 0)
    assert.equal(slash0.size, 0x100000000)
    assert.equal(formatCidr(slash0), '0.0.0.0/0')

    const slash1 = parseCidr('128.0.0.0/1')
    assert.equal(slash1.version, 4)
    assert.equal(slash1.size, 0x80000000)
    assert.equal(slash1.mask, 0x80000000)

    const slash32 = parseCidr('10.0.0.1/32')
    assert.equal(slash32.version, 4)
    assert.equal(slash32.network, 0x0a000001)
    assert.equal(slash32.broadcast, 0x0a000001)
    assert.equal(slash32.size, 1)
  })

  it('parses IPv6 CIDRs across /0, /32, /64, /128', () => {
    const slash32 = parseCidr('2001:0db8:1234::5/32')
    assert.equal(slash32.version, 6)
    assert.equal(slash32.prefix, 32)
    assert.equal(slash32.network, 0x20010db8000000000000000000000000n)
    assert.equal(slash32.last, 0x20010db8ffffffffffffffffffffffffn)
    assert.equal(slash32.size, 1n << 96n)
    assert.equal(formatCidr(slash32), '2001:db8::/32')
    assert.equal(normalizeCidr('2001:0db8:1234::5/32'), '2001:db8::/32')

    const slash0 = parseCidr('::1/0')
    assert.equal(slash0.version, 6)
    assert.equal(slash0.network, 0n)
    assert.equal(slash0.last, (1n << 128n) - 1n)
    assert.equal(slash0.size, 1n << 128n)
    assert.equal(formatCidr(slash0), '::/0')

    const slash128 = parseCidr('::1/128')
    assert.equal(slash128.version, 6)
    assert.equal(slash128.first, 1n)
    assert.equal(slash128.last, 1n)
    assert.equal(slash128.size, 1n)
  })

  it('enforces strict host-bit rejection when strict: true and rejects malformed CIDRs', () => {
    assert.equal(parseCidr('192.168.1.0/24', { strict: true }).prefix, 24)
    assertErrorCode(
      () => parseCidr('192.168.1.1/24', { strict: true }),
      'ERR_IP_INVALID_CIDR'
    )
    assert.equal(parseCidr('2001:db8::/32', { strict: true }).prefix, 32)
    assertErrorCode(
      () => parseCidr('2001:db8::1/32', { strict: true }),
      'ERR_IP_INVALID_CIDR'
    )

    const invalid = [
      '',
      '10.0.0.0',
      '10.0.0.0/',
      '/24',
      '10.0.0.0/33',
      '10.0.0.0/-1',
      '10.0.0.0/08',
      '10.0.0.0/00',
      '10.0.0.0/24/8',
      '010.0.0.0/8',
      '10.0.0.0/24 ',
      '::1/129',
      '::1/064',
      'fe80::1%eth0/64',
    ]
    for (const bad of invalid) {
      assertErrorCode(() => parseCidr(bad), 'ERR_IP_INVALID_CIDR')
    }
  })
})

describe('cidrContains & cidrOverlaps', () => {
  it('checks IP and subnet containment accurately across IPv4 and IPv6', () => {
    assert.equal(cidrContains('10.0.0.0/8', '10.255.255.255'), true)
    assert.equal(cidrContains('10.0.0.0/8', '11.0.0.0'), false)
    assert.equal(cidrContains('0.0.0.0/0', '203.0.113.5'), true)
    assert.equal(cidrContains('192.168.1.42/24', '192.168.1.1'), true)
    assert.equal(cidrContains('192.168.1.0/24', '192.168.1.128/25'), true)
    assert.equal(cidrContains('192.168.1.0/24', '192.168.0.0/23'), false)

    // Pre-parsed CIDR + numeric/Uint8Array targets
    const c4 = parseCidr('172.16.0.0/12')
    assert.equal(cidrContains(c4, 0xac1fffff), true)
    assert.equal(cidrContains(c4, 0xac200000), false)
    assert.equal(cidrContains(c4, encodeIpv4('172.20.1.5')), true)

    // IPv6 across all word boundaries (/31, /32, /33, /64, /96, /127, /128)
    assert.equal(cidrContains('2001:db8::/32', '2001:db8:ffff::1'), true)
    assert.equal(cidrContains('2001:db8::/32', '2001:db9::1'), false)
    assert.equal(
      cidrContains('2001:db8:1234:5678::/64', '2001:db8:1234:5678:abcd::1'),
      true
    )
    assert.equal(
      cidrContains('2001:db8:1234:5678::/64', '2001:db8:1234:5679::1'),
      false
    )
    assert.equal(cidrContains('::/0', 'ffff::1'), true)
    assert.equal(
      cidrContains('::ffff:192.0.2.0/120', '::ffff:192.0.2.42'),
      true
    )
    assert.equal(
      cidrContains('::ffff:192.0.2.0/120', '::ffff:192.0.3.1'),
      false
    )
    assert.equal(
      cidrContains(parseCidr('2001:db8::/32'), encodeIpv6('2001:db8::42')),
      true
    )

    // Cross-version returns false (after strictly validating both!)
    assert.equal(cidrContains('10.0.0.0/8', '::1'), false)
    assert.equal(cidrContains('::/0', '10.0.0.1'), false)
    assert.equal(cidrContains('10.0.0.0/8', '::/0'), false)
    assertErrorCode(
      () => cidrContains('10.0.0.0/8', '0177.0.0.1'),
      'ERR_IP_INVALID_IP'
    )
    assertErrorCode(
      () => cidrContains('::/0', 'not-an-ip'),
      'ERR_IP_INVALID_IP'
    )

    // Partial or tampered CIDR objects must be rejected instead of coercing mask to 0
    const missingMask = /** @type {any} */ ({
      version: 4,
      network: 0x0a000000,
      prefix: 8,
    })
    assertErrorCode(
      () => cidrContains(missingMask, '8.8.8.8'),
      'ERR_IP_INVALID_CIDR'
    )
    assertErrorCode(() => formatCidr(missingMask), 'ERR_IP_INVALID_CIDR')
    assertErrorCode(
      () => cidrOverlaps(missingMask, '10.0.0.0/8'),
      'ERR_IP_INVALID_CIDR'
    )

    const tamperedMask = /** @type {any} */ ({
      ...parseCidr('10.0.0.0/8'),
      mask: 0,
    })
    assertErrorCode(
      () => cidrContains(tamperedMask, '8.8.8.8'),
      'ERR_IP_INVALID_CIDR'
    )

    const tamperedV6 = /** @type {any} */ ({
      ...parseCidr('2001:db8::/32'),
      mask: 0n,
    })
    assertErrorCode(
      () => cidrContains(tamperedV6, '::1'),
      'ERR_IP_INVALID_CIDR'
    )
  })

  it('detects overlapping and disjoint CIDRs', () => {
    assert.equal(cidrOverlaps('10.0.0.0/8', '10.1.0.0/16'), true)
    assert.equal(cidrOverlaps('10.1.0.0/16', '10.0.0.0/8'), true)
    assert.equal(cidrOverlaps('10.0.0.0/24', '10.0.1.0/24'), false)
    assert.equal(cidrOverlaps('2001:db8::/32', '2001:db8:1::/48'), true)
    assert.equal(cidrOverlaps('2001:db8::/32', '2001:db9::/32'), false)
    assert.equal(cidrOverlaps('10.0.0.0/8', '2001:db8::/32'), false)
  })
})

describe('mergeCidrs', () => {
  it('merges overlapping, duplicate, and adjacent sibling IPv4 and IPv6 CIDRs', () => {
    assert.deepEqual(mergeCidrs([]), [])
    assert.deepEqual(mergeCidrs(['10.0.0.0/24', '10.0.1.0/24']), [
      '10.0.0.0/23',
    ])
    assert.deepEqual(
      mergeCidrs(['10.0.1.0/24', '10.0.0.0/24', '10.0.0.128/25']),
      ['10.0.0.0/23']
    )
    // Non-aligned adjacent blocks decompose cleanly
    assert.deepEqual(mergeCidrs(['10.0.1.0/24', '10.0.2.0/24']), [
      '10.0.1.0/24',
      '10.0.2.0/24',
    ])
    // Whole IPv4 space coalescing
    assert.deepEqual(mergeCidrs(['0.0.0.0/1', '128.0.0.0/1']), ['0.0.0.0/0'])
    // Whole IPv6 space coalescing
    assert.deepEqual(mergeCidrs(['::/1', '8000::/1']), ['::/0'])
    // Mixed IPv4 + IPv6
    assert.deepEqual(
      mergeCidrs([
        '2001:db8:1::/48',
        '192.168.1.0/24',
        '2001:db8::/48',
        '192.168.0.0/24',
      ]),
      ['192.168.0.0/23', '2001:db8::/47']
    )
  })
})

describe('Reverse DNS (in-addr.arpa / ip6.arpa)', () => {
  it('round-trips IPv4 and IPv6 reverse DNS domains per RFC 1035 & RFC 3596', () => {
    assert.equal(ipToReverseDns('192.0.2.1'), '1.2.0.192.in-addr.arpa')
    assert.equal(
      ipToReverseDns(encodeIpv4('10.20.30.40')),
      '40.30.20.10.in-addr.arpa'
    )
    assert.equal(reverseDnsToIp('1.2.0.192.in-addr.arpa'), '192.0.2.1')
    assert.equal(reverseDnsToIp('1.2.0.192.IN-ADDR.ARPA.'), '192.0.2.1')

    // RFC 3596 §2.5 example: 4321:0:1:2:3:4:567:89ab
    const v6Ptr =
      'b.a.9.8.7.6.5.0.4.0.0.0.3.0.0.0.2.0.0.0.1.0.0.0.0.0.0.0.1.2.3.4.ip6.arpa'
    assert.equal(ipToReverseDns('4321:0:1:2:3:4:567:89ab'), v6Ptr)
    assert.equal(ipToReverseDns(encodeIpv6('4321:0:1:2:3:4:567:89ab')), v6Ptr)
    assert.equal(reverseDnsToIp(v6Ptr), '4321:0:1:2:3:4:567:89ab')
    assert.equal(
      reverseDnsToIp(`${v6Ptr.toUpperCase()}.`),
      '4321:0:1:2:3:4:567:89ab'
    )

    assertErrorCode(
      () => reverseDnsToIp('example.com'),
      'ERR_IP_INVALID_REVERSE_DNS'
    )
    assertErrorCode(
      () => reverseDnsToIp('01.2.0.192.in-addr.arpa'),
      'ERR_IP_INVALID_REVERSE_DNS'
    )
    assertErrorCode(
      () => reverseDnsToIp('1.2.3.ip6.arpa'),
      'ERR_IP_INVALID_REVERSE_DNS'
    )
    assertErrorCode(
      () => reverseDnsToIp(`z.${v6Ptr.slice(2)}`),
      'ERR_IP_INVALID_REVERSE_DNS'
    )
  })
})
