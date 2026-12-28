import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { cidrContains, parseCidr } from '../src/cidr.js'
import {
  encodeIpv4,
  encodeIpv6,
  formatIpv4,
  formatIpv6,
  IpError,
} from '../src/index.js'
import { createIpMatcher, IpTrie } from '../src/trie.js'

describe('IpTrie & createIpMatcher', () => {
  it('performs longest-prefix matching for IPv4 and IPv6', () => {
    /** @type {IpTrie<string>} */
    const trie = new IpTrie()
    trie
      .add('0.0.0.0/0', 'default-v4')
      .add('10.0.0.0/8', 'corp')
      .add('10.20.0.0/16', 'prod')
      .add('10.20.30.40/32', 'host')
      .add('::/0', 'default-v6')
      .add('2001:db8::/32', 'docs')
      .add('2001:db8:1234::/48', 'docs-sub')
      .add('2001:db8:1234::1', 'docs-host')

    assert.equal(trie.size, 8)
    assert.equal(trie.match('8.8.8.8'), 'default-v4')
    assert.equal(trie.match('10.1.2.3'), 'corp')
    assert.equal(trie.match('10.20.99.1'), 'prod')
    assert.equal(trie.match('10.20.30.40'), 'host')
    assert.deepEqual(trie.lookup('10.20.30.40'), { value: 'host', prefix: 32 })
    assert.deepEqual(trie.lookup('10.20.30.41'), { value: 'prod', prefix: 16 })
    assert.deepEqual(trie.lookup('8.8.8.8'), { value: 'default-v4', prefix: 0 })

    assert.equal(trie.match('2606:4700::1'), 'default-v6')
    assert.equal(trie.match('2001:db8::2'), 'docs')
    assert.equal(trie.match('2001:db8:1234::2'), 'docs-sub')
    assert.equal(trie.match('2001:db8:1234::1'), 'docs-host')
    assert.deepEqual(trie.lookup('2001:db8:1234::1'), {
      value: 'docs-host',
      prefix: 128,
    })

    // Works on Uint8Array wire bytes directly
    assert.equal(trie.match(encodeIpv4('10.20.30.40')), 'host')
    assert.equal(trie.match(encodeIpv6('2001:db8:1234::1')), 'docs-host')
    assert.equal(trie.has(encodeIpv4('10.20.30.40')), true)
    assert.equal(trie.has(encodeIpv6('2001:db8:1234::1')), true)
  })

  it('handles overwrite, delete, clear, and constructor initialization', () => {
    const trie = new IpTrie([
      ['10.0.0.0/8', 'a'],
      ['10.0.0.0/16', 'b'],
    ])
    assert.equal(trie.size, 2)
    assert.equal(trie.match('10.0.1.1'), 'b')

    // Overwrite does not increase size
    trie.add('10.0.0.0/16', 'b-updated')
    assert.equal(trie.size, 2)
    assert.equal(trie.match('10.0.1.1'), 'b-updated')

    // Delete falls back to shorter matching prefix
    assert.equal(trie.delete('10.0.0.0/16'), true)
    assert.equal(trie.delete('10.0.0.0/16'), false)
    assert.equal(trie.size, 1)
    assert.equal(trie.match('10.0.1.1'), 'a')

    // Accepts parsed Cidr objects
    trie.add(parseCidr('192.168.0.0/16'), 'lan')
    assert.equal(trie.match('192.168.5.5'), 'lan')

    trie.clear()
    assert.equal(trie.size, 0)
    assert.equal(trie.match('10.0.1.1'), undefined)
    assert.equal(trie.has('10.0.1.1'), false)

    // Default IpTrie (T = true) accepts bare CIDRs/IPs in constructor and add()
    const setTrie = new IpTrie(['10.0.0.0/8', '2001:db8::/32'])
    setTrie.add('192.168.1.1')
    assert.equal(setTrie.match('10.1.2.3'), true)
    assert.equal(setTrie.match('192.168.1.1'), true)

    // Typed IpTrie<string> requires explicit string values at compile time
    /** @type {IpTrie<string>} */
    const typedTrie = new IpTrie([['10.0.0.0/8', 'ok']])
    typedTrie.add('192.168.0.0/16', 'lan')
    if (Math.random() < 0) {
      // @ts-expect-error value is required when T excludes true
      typedTrie.add('::/0')
      /** @type {IpTrie<string>} */
      // @ts-expect-error bare CIDR entries are disallowed when T excludes true
      const invalidTrie = new IpTrie(['10.0.0.0/8'])
      assert.ok(invalidTrie)
    }
    assert.equal(typedTrie.match('10.0.0.1'), 'ok')
  })

  it('handles IPv6 32-bit word boundary splits (/31, /32, /33, /63, /64, /65, /95, /96, /97, /127, /128)', () => {
    /** @type {IpTrie<number>} */
    const trie = new IpTrie()
    const prefixes = [0, 1, 15, 31, 32, 33, 63, 64, 65, 95, 96, 97, 127, 128]
    const target = '2001:0db8:85a3:0001:abcd:ef01:2345:6789'

    // Insert in reverse order to force edge splitting at every boundary
    for (let i = prefixes.length - 1; i >= 0; i--) {
      const p = prefixes[i]
      trie.add(`${target}/${p}`, p)
    }

    assert.equal(trie.size, prefixes.length)
    assert.equal(trie.match(target), 128)

    // Delete from most specific to least specific and verify each fallback
    for (let i = prefixes.length - 1; i >= 0; i--) {
      const p = prefixes[i]
      assert.deepEqual(trie.lookup(target), { value: p, prefix: p })
      assert.equal(trie.delete(`${target}/${p}`), true)
    }
    assert.equal(trie.size, 0)
    assert.equal(trie.match(target), undefined)
  })

  it('createIpMatcher fails closed on SSRF bypass strings', () => {
    const isBlocked = createIpMatcher([
      '127.0.0.0/8',
      '10.0.0.0/8',
      '169.254.169.254',
      'fc00::/7',
      '::1',
    ])

    assert.equal(isBlocked('127.0.0.1'), true)
    assert.equal(isBlocked('169.254.169.254'), true)
    assert.equal(isBlocked('fd00:ec2::254'), true)
    assert.equal(isBlocked('::1'), true)
    assert.equal(isBlocked('8.8.8.8'), false)
    assert.equal(isBlocked('2606:4700:4700::1111'), false)

    // Non-strict SSRF bypass inputs throw IpError instead of returning false
    assert.throws(() => isBlocked('0177.0.0.1'), IpError)
    assert.throws(() => isBlocked('127.1'), IpError)
    assert.throws(() => isBlocked('2130706433'), IpError)
    assert.throws(() => isBlocked('fe80::1%eth0'), IpError)
  })

  it('matches a brute-force reference oracle across 500 randomized IPv4 and IPv6 CIDRs', () => {
    // Deterministic PRNG (xorshift32)
    let seed = 0x12345678
    const nextU32 = () => {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      return seed >>> 0
    }

    /** @type {Array<{ cidr: string, parsed: ReturnType<typeof parseCidr>, val: string }>} */
    const v4Entries = []
    /** @type {IpTrie<string>} */
    const trie = new IpTrie()

    for (let i = 0; i < 250; i++) {
      const ip = nextU32()
      const prefix = i % 33
      const cidr = `${formatIpv4(ip)}/${prefix}`
      const parsed = parseCidr(cidr)
      const val = `v4-${i}`
      v4Entries.push({ cidr, parsed, val })
      trie.add(cidr, val)
    }

    // Check 300 random IPv4 queries (mix of hits from entries and random IPs)
    for (let q = 0; q < 300; q++) {
      let targetIp
      if (q < 150) {
        const net = /** @type {number} */ (
          v4Entries[q % v4Entries.length].parsed.network
        )
        targetIp = formatIpv4((net ^ (q & 7)) >>> 0)
      } else {
        targetIp = formatIpv4(nextU32())
      }

      // Brute-force longest-prefix match (later insert wins on identical prefix)
      let expectedPrefix = -1
      /** @type {string | undefined} */
      let expectedVal
      for (const e of v4Entries) {
        if (cidrContains(e.parsed, targetIp)) {
          if (e.parsed.prefix >= expectedPrefix) {
            expectedPrefix = e.parsed.prefix
            expectedVal = e.val
          }
        }
      }

      assert.equal(
        trie.match(targetIp),
        expectedVal,
        `IPv4 mismatch for ${targetIp}`
      )
      assert.equal(trie.has(targetIp), expectedVal !== undefined)
    }

    // Randomized IPv6 fuzzing across all prefix lengths 0..128
    /** @type {Array<{ cidr: string, parsed: ReturnType<typeof parseCidr>, val: string }>} */
    const v6Entries = []
    for (let i = 0; i < 250; i++) {
      const val128 =
        (BigInt(nextU32()) << 96n) |
        (BigInt(nextU32()) << 64n) |
        (BigInt(nextU32()) << 32n) |
        BigInt(nextU32())
      const prefix = (i * 7) % 129
      const cidr = `${formatIpv6(val128)}/${prefix}`
      const parsed = parseCidr(cidr)
      const val = `v6-${i}`
      v6Entries.push({ cidr, parsed, val })
      trie.add(cidr, val)
    }

    for (let q = 0; q < 300; q++) {
      const targetBig =
        q < 150
          ? /** @type {bigint} */ (
              v6Entries[q % v6Entries.length].parsed.network
            ) ^ BigInt(q)
          : (BigInt(nextU32()) << 96n) |
            (BigInt(nextU32()) << 64n) |
            (BigInt(nextU32()) << 32n) |
            BigInt(nextU32())
      const targetIp = formatIpv6(targetBig)

      let expectedPrefix = -1
      /** @type {string | undefined} */
      let expectedVal
      for (const e of v6Entries) {
        if (cidrContains(e.parsed, targetIp)) {
          if (e.parsed.prefix >= expectedPrefix) {
            expectedPrefix = e.parsed.prefix
            expectedVal = e.val
          }
        }
      }

      assert.equal(
        trie.match(targetIp),
        expectedVal,
        `IPv6 mismatch for ${targetIp}`
      )
      assert.equal(trie.has(targetIp), expectedVal !== undefined)
    }
  })
})
