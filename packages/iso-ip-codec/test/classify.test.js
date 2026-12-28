import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifyIp,
  classifyIpv4,
  classifyIpv6,
  encodeIpv4,
  encodeIpv6,
  IpError,
  isPrivate,
  isPublic,
  isSpecialUse,
  unwrapIpv4Mapped,
} from '../src/index.js'

describe('SSRF-hardened IPv4 classification', () => {
  it('classifies all IANA special-use and cloud metadata IPv4 ranges accurately', () => {
    /** @type {[string, string, boolean, boolean][]} */
    // [ip, range, isPublic, isPrivate]
    const cases = [
      ['0.0.0.0', 'unspecified', false, false],
      ['0.255.255.255', 'unspecified', false, false],
      ['1.1.1.1', 'unicast', true, false],
      ['8.8.8.8', 'unicast', true, false],
      ['9.255.255.255', 'unicast', true, false],
      ['10.0.0.0', 'private', false, true],
      ['10.255.255.255', 'private', false, true],
      ['11.0.0.1', 'unicast', true, false],
      ['100.63.255.255', 'unicast', true, false],
      ['100.64.0.0', 'carrier-grade-nat', false, false],
      ['100.100.100.200', 'carrier-grade-nat', false, false], // Alibaba metadata
      ['100.127.255.255', 'carrier-grade-nat', false, false],
      ['100.128.0.0', 'unicast', true, false],
      ['127.0.0.0', 'loopback', false, false],
      ['127.0.0.1', 'loopback', false, false],
      ['127.255.255.255', 'loopback', false, false],
      ['169.254.0.1', 'link-local', false, false],
      ['169.254.169.254', 'cloud-metadata', false, false],
      ['169.254.255.255', 'link-local', false, false],
      ['172.15.255.255', 'unicast', true, false],
      ['172.16.0.0', 'private', false, true],
      ['172.31.255.255', 'private', false, true],
      ['172.32.0.0', 'unicast', true, false],
      ['192.0.0.1', 'ietf-protocol', false, false],
      ['192.0.2.1', 'documentation', false, false],
      ['192.88.99.1', '6to4-relay', false, false],
      ['192.168.0.0', 'private', false, true],
      ['192.168.255.255', 'private', false, true],
      ['198.18.0.0', 'benchmarking', false, false],
      ['198.19.255.255', 'benchmarking', false, false],
      ['198.20.0.0', 'unicast', true, false],
      ['198.51.100.1', 'documentation', false, false],
      ['203.0.113.1', 'documentation', false, false],
      ['223.255.255.255', 'unicast', true, false],
      ['224.0.0.1', 'multicast', false, false],
      ['239.255.255.255', 'multicast', false, false],
      ['240.0.0.0', 'reserved', false, false],
      ['255.255.255.254', 'reserved', false, false],
      ['255.255.255.255', 'broadcast', false, false],
    ]

    for (const [ip, range, pub, priv] of cases) {
      const info = classifyIpv4(ip)
      assert.equal(info.version, 4)
      assert.equal(info.range, range, `${ip} range`)
      assert.equal(info.isPublic, pub, `${ip} isPublic`)
      assert.equal(info.isPrivate, priv, `${ip} isPrivate`)
      assert.equal(info.isSpecialUse, !pub, `${ip} isSpecialUse`)
      assert.deepEqual(classifyIp(ip), info)
      assert.deepEqual(classifyIp(encodeIpv4(ip)), info)
      assert.equal(isPublic(ip), pub, `isPublic(${ip})`)
      assert.equal(isPrivate(ip), priv, `isPrivate(${ip})`)
      assert.equal(isSpecialUse(ip), !pub, `isSpecialUse(${ip})`)
    }
  })

  it('classifies globally-reachable IANA special-purpose IPv4 & IPv6 ranges (AS112, AMT, ORCHIDv2, Anycast) consistently', () => {
    /** @type {[string, 4 | 6, string][]} */
    const specialPublic = [
      ['192.0.0.9', 4, 'ietf-protocol'],
      ['192.0.0.10', 4, 'ietf-protocol'],
      ['192.31.196.0', 4, 'as112'],
      ['192.31.196.255', 4, 'as112'],
      ['192.52.193.0', 4, 'amt'],
      ['192.52.193.255', 4, 'amt'],
      ['192.175.48.0', 4, 'as112'],
      ['192.175.48.255', 4, 'as112'],
      ['2001:1::1', 6, 'ietf-protocol'],
      ['2001:1::2', 6, 'ietf-protocol'],
      ['2001:1::3', 6, 'ietf-protocol'],
      ['2001:3::1', 6, 'amt'],
      ['2001:4:112::1', 6, 'as112'],
      ['2001:20::1', 6, 'orchid'],
      ['2001:30::1', 6, 'ietf-protocol'],
      ['2620:4f:8000::', 6, 'as112'],
      ['2620:4f:8000:ffff:ffff:ffff:ffff:ffff', 6, 'as112'],
    ]
    for (const [ip, version, range] of specialPublic) {
      const info = classifyIp(ip)
      assert.equal(info.version, version)
      assert.equal(info.range, range, `${ip} range`)
      assert.equal(info.isPublic, true, `${ip} isPublic`)
      assert.equal(info.isPrivate, false, `${ip} isPrivate`)
      assert.equal(info.isSpecialUse, true, `${ip} isSpecialUse`)
      assert.equal(isPublic(ip), true, `isPublic(${ip})`)
      assert.equal(isPrivate(ip), false, `isPrivate(${ip})`)
      assert.equal(isSpecialUse(ip), true, `isSpecialUse(${ip})`)
      const wire = version === 4 ? encodeIpv4(ip) : encodeIpv6(ip)
      assert.equal(isPublic(wire), true)
      assert.equal(isSpecialUse(wire), true)
    }

    // Immediate neighbors outside each range remain ordinary unicast
    const neighbors = [
      '192.31.195.255',
      '192.31.197.0',
      '192.52.192.255',
      '192.52.194.0',
      '192.175.47.255',
      '192.175.49.0',
      '2620:4f:7fff:ffff:ffff:ffff:ffff:ffff',
      '2620:4f:8001::',
    ]
    for (const ip of neighbors) {
      const info = classifyIp(ip)
      assert.equal(info.range, 'unicast', `${ip} neighbor range`)
      assert.equal(info.isPublic, true)
      assert.equal(info.isSpecialUse, false)
      assert.equal(isPublic(ip), true)
      assert.equal(isSpecialUse(ip), false)
    }
  })
})

describe('SSRF-hardened IPv6 classification & transition unwrapping', () => {
  it('classifies IANA IPv6 special-use, cloud metadata, and global unicast ranges', () => {
    /** @type {[string, string, boolean, boolean][]} */
    const cases = [
      ['::', 'unspecified', false, false],
      ['::1', 'loopback', false, false],
      ['100::1', 'discard', false, false],
      ['2001:2::1', 'benchmarking', false, false],
      ['2001:10::1', 'orchid', false, false],
      ['2001:1::4', 'ietf-protocol', false, false],
      ['2001:db8::1', 'documentation', false, false],
      ['3fff::1', 'documentation', false, false],
      [
        '3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff',
        'documentation',
        false,
        false,
      ],
      ['2001:4860:4860::8888', 'unicast', true, false],
      ['2606:4700:4700::1111', 'unicast', true, false],
      ['2a00:1450:4001:827::200e', 'unicast', true, false],
      ['fc00::1', 'unique-local', false, true],
      ['fd12:3456:789a::1', 'unique-local', false, true],
      ['fd00:ec2::254', 'cloud-metadata', false, true],
      ['fe80::1', 'link-local', false, false],
      ['fec0::1', 'site-local', false, false],
      ['ff02::1', 'multicast', false, false],
      ['5000::1', 'reserved', false, false],
      ['64:ff9b:1::1', 'nat64', false, false],
    ]

    for (const [ip, range, pub, priv] of cases) {
      const info = classifyIpv6(ip)
      assert.equal(info.version, 6)
      assert.equal(info.range, range, `${ip} range`)
      assert.equal(info.isPublic, pub, `${ip} isPublic`)
      assert.equal(info.isPrivate, priv, `${ip} isPrivate`)
      assert.equal(info.isSpecialUse, !pub, `${ip} isSpecialUse`)
      assert.deepEqual(classifyIp(ip), info)
      assert.deepEqual(classifyIp(encodeIpv6(ip)), info)
      assert.equal(isPublic(ip), pub, `isPublic(${ip})`)
      assert.equal(isPrivate(ip), priv, `isPrivate(${ip})`)
      assert.equal(isSpecialUse(ip), !pub, `isSpecialUse(${ip})`)
    }
  })

  it('unwraps and classifies IPv6 transition/embedding mechanisms (SSRF vectors)', () => {
    // IPv4-mapped ::ffff:0:0/96
    assert.deepEqual(classifyIpv6('::ffff:127.0.0.1'), {
      version: 6,
      range: 'ipv4-mapped',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
      embeddedIpv4: '127.0.0.1',
      embeddedRange: 'loopback',
    })
    assert.deepEqual(classifyIpv6('::ffff:10.0.0.1'), {
      version: 6,
      range: 'ipv4-mapped',
      isPublic: false,
      isPrivate: true,
      isSpecialUse: true,
      embeddedIpv4: '10.0.0.1',
      embeddedRange: 'private',
    })
    assert.deepEqual(classifyIpv6('::ffff:169.254.169.254'), {
      version: 6,
      range: 'ipv4-mapped',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
      embeddedIpv4: '169.254.169.254',
      embeddedRange: 'cloud-metadata',
    })
    assert.deepEqual(classifyIpv6('::ffff:8.8.8.8'), {
      version: 6,
      range: 'ipv4-mapped',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
      embeddedIpv4: '8.8.8.8',
      embeddedRange: 'unicast',
    })

    // IPv4-compatible ::/96
    assert.deepEqual(classifyIpv6('::127.0.0.1'), {
      version: 6,
      range: 'ipv4-compatible',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
      embeddedIpv4: '127.0.0.1',
      embeddedRange: 'loopback',
    })

    // IPv4-translated ::ffff:0:0:0/96
    assert.deepEqual(classifyIpv6('::ffff:0:192.168.1.1'), {
      version: 6,
      range: 'ipv4-translated',
      isPublic: false,
      isPrivate: true,
      isSpecialUse: true,
      embeddedIpv4: '192.168.1.1',
      embeddedRange: 'private',
    })

    // NAT64 64:ff9b::/96
    assert.deepEqual(classifyIpv6('64:ff9b::169.254.169.254'), {
      version: 6,
      range: 'nat64',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
      embeddedIpv4: '169.254.169.254',
      embeddedRange: 'cloud-metadata',
    })

    // 6to4 2002::/16 (bits 16..47 carry IPv4)
    assert.deepEqual(classifyIpv6('2002:7f00:0001::1'), {
      version: 6,
      range: '6to4',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
      embeddedIpv4: '127.0.0.1',
      embeddedRange: 'loopback',
    })
    assert.deepEqual(classifyIpv6('2002:0a00:0001::'), {
      version: 6,
      range: '6to4',
      isPublic: false,
      isPrivate: true,
      isSpecialUse: true,
      embeddedIpv4: '10.0.0.1',
      embeddedRange: 'private',
    })

    // Teredo 2001:0000::/32 (last 32 bits XOR 0xffffffff = client IPv4)
    // ~0x7f000001 = 0x80fffffe -> 127.0.0.1
    assert.deepEqual(classifyIpv6('2001:0000:4136:e378:8000:63bf:80ff:fffe'), {
      version: 6,
      range: 'teredo',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
      embeddedIpv4: '127.0.0.1',
      embeddedRange: 'loopback',
    })
    // ~0xc0a80101 = 0x3f57fefe -> 192.168.1.1
    assert.deepEqual(classifyIpv6('2001:0000:4136:e378:8000:63bf:3f57:fefe'), {
      version: 6,
      range: 'teredo',
      isPublic: false,
      isPrivate: true,
      isSpecialUse: true,
      embeddedIpv4: '192.168.1.1',
      embeddedRange: 'private',
    })
  })

  it('unwraps IPv4-mapped IPv6 addresses via unwrapIpv4Mapped', () => {
    assert.equal(unwrapIpv4Mapped('::ffff:127.0.0.1'), '127.0.0.1')
    assert.equal(unwrapIpv4Mapped('::ffff:c000:0201'), '192.0.2.1')
    assert.equal(unwrapIpv4Mapped(encodeIpv6('::ffff:8.8.8.8')), '8.8.8.8')
    assert.equal(unwrapIpv4Mapped(0xffff08080808n), '8.8.8.8')

    // Non-mapped valid IPs return null
    assert.equal(unwrapIpv4Mapped('127.0.0.1'), null)
    assert.equal(unwrapIpv4Mapped('::1'), null)
    assert.equal(unwrapIpv4Mapped('2001:db8::1'), null)
    assert.equal(unwrapIpv4Mapped(encodeIpv4('1.1.1.1')), null)

    // Invalid inputs throw IpError
    assert.throws(() => unwrapIpv4Mapped('0177.0.0.1'), IpError)
    assert.throws(() => unwrapIpv4Mapped('not-an-ip'), IpError)
  })

  it('fails closed on SSRF bypass strings for isPublic / isPrivate / isSpecialUse', () => {
    const bypasses = [
      '0177.0.0.1',
      '0x7f000001',
      '127.1',
      '2130706433',
      '0.0.0.0',
      '127.0.0.1',
      '169.254.169.254',
      'fd00:ec2::254',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '64:ff9b::169.254.169.254',
      '2002:7f00:0001::1',
      'fe80::1%eth0',
      'not-an-ip',
    ]

    for (const candidate of bypasses) {
      assert.equal(
        isPublic(candidate),
        false,
        `isPublic(${candidate}) must be false`
      )
    }
    assert.equal(isPrivate('not-an-ip'), false)
    assert.equal(isSpecialUse('not-an-ip'), false)
  })
})
