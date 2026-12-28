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

  it('matches IPv4-mapped IPv6 addresses against IPv4 entries by default (prevents denylist bypass)', () => {
    const isDenied = createIpMatcher([
      '127.0.0.0/8',
      '169.254.169.254',
      'fc00::/7',
    ])

    // Dotted-quad, hex, and 16-byte wire forms all match IPv4 entries
    assert.equal(isDenied('::ffff:127.0.0.1'), true)
    assert.equal(isDenied('::ffff:7f00:1'), true)
    assert.equal(isDenied(encodeIpv6('::ffff:127.0.0.1')), true)
    assert.equal(isDenied('::ffff:169.254.169.254'), true)
    assert.equal(isDenied('::ffff:a9fe:a9fe'), true)
    assert.equal(isDenied(encodeIpv6('::ffff:169.254.169.254')), true)
    assert.equal(isDenied('::ffff:8.8.8.8'), false)
    assert.equal(isDenied(encodeIpv6('::ffff:8.8.8.8')), false)

    // Precedence between explicit IPv6 entries and unwrapped IPv4 entries:
    // p6 vs (96 + p4), with explicit IPv6 winning exact ties.
    /** @type {IpTrie<string>} */
    const trie = new IpTrie([
      ['::/0', 'default-v6'],
      ['::ffff:0:0/96', 'mapped-v6'],
      ['127.0.0.0/8', 'loopback-v4'],
      ['0.0.0.0/0', 'default-v4'],
      ['::ffff:127.0.0.1/128', 'explicit-v6-host'],
    ])
    // Explicit ::ffff:127.0.0.1/128 (p6=128) beats 127.0.0.0/8 (96+8=104)
    assert.equal(trie.match('::ffff:127.0.0.1'), 'explicit-v6-host')
    assert.deepEqual(trie.lookup('::ffff:127.0.0.1'), {
      value: 'explicit-v6-host',
      prefix: 128,
    })
    // 127.0.0.0/8 (96+8=104) beats ::ffff:0:0/96 (p6=96) and ::/0 (p6=0)
    assert.equal(trie.match('::ffff:127.0.0.2'), 'loopback-v4')
    assert.equal(trie.match('::ffff:7f00:2'), 'loopback-v4')
    assert.equal(trie.match(encodeIpv6('::ffff:127.0.0.2')), 'loopback-v4')
    assert.deepEqual(trie.lookup('::ffff:127.0.0.2'), {
      value: 'loopback-v4',
      prefix: 8,
    })
    // Tie at 96: ::ffff:0:0/96 (p6=96) beats 0.0.0.0/0 (96+0=96)
    assert.equal(trie.match('::ffff:8.8.8.8'), 'mapped-v6')

    // Opt-out via unwrapIpv4Mapped: false keeps strict version isolation
    const literalMatcher = createIpMatcher(['127.0.0.0/8'], {
      unwrapIpv4Mapped: false,
    })
    assert.equal(literalMatcher('127.0.0.1'), true)
    assert.equal(literalMatcher('::ffff:127.0.0.1'), false)
    assert.equal(literalMatcher(encodeIpv6('::ffff:127.0.0.1')), false)

    /** @type {IpTrie<string>} */
    const literalTrie = new IpTrie([['127.0.0.0/8', 'v4']], {
      unwrapIpv4Mapped: false,
    })
    assert.equal(literalTrie.match('::ffff:127.0.0.1'), undefined)
  })

  it('reclaims value slots and leaf nodes across repeated add/delete churn', () => {
    /** @type {IpTrie<string>} */
    const trie = new IpTrie()
    // Same-prefix and distinct-prefix churn should maintain exact correctness
    for (let i = 0; i < 5000; i++) {
      const a = 10 + (i % 50)
      const b = (i >>> 6) & 0xff
      const c = i & 0xff
      const cidr = `${a}.${b}.${c}.0/24`
      trie.add(cidr, `v-${i}`)
      assert.equal(trie.match(`${a}.${b}.${c}.1`), `v-${i}`)
      assert.equal(trie.delete(cidr), true)
      assert.equal(trie.match(`${a}.${b}.${c}.1`), undefined)
    }
    assert.equal(trie.size, 0)

    // Re-insert overlapping prefixes after recycling to verify recycled nodes are clean
    trie.add('10.0.0.0/8', 'ten').add('10.1.0.0/16', 'ten-one')
    assert.equal(trie.size, 2)
    assert.equal(trie.match('10.1.2.3'), 'ten-one')
    assert.equal(trie.match('10.2.2.3'), 'ten')
    assert.equal(trie.delete('10.1.0.0/16'), true)
    assert.equal(trie.match('10.1.2.3'), 'ten')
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
