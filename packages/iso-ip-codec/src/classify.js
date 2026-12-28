/**
 * SSRF-hardened IPv4 and IPv6 classification and IPv4-mapped unwrapping.
 *
 * Follows the IANA Special-Purpose Address Registries (RFC 6890 / RFC 8190 /
 * RFC 9637) plus cloud metadata endpoints (`169.254.169.254`, `fd00:ec2::254`)
 * and IPv6 transition/tunneling mechanisms (IPv4-mapped, IPv4-translated,
 * IPv4-compatible, NAT64, 6to4, Teredo).
 *
 * @module
 */

import { IpError } from './errors.js'
import {
  bigIntToGroups,
  formatUint32ToIpv4,
  MAX_UINT128,
  parseIpv4Raw,
  parseIpv6Raw,
  resolveIpv6End,
  SCRATCH_GROUPS,
} from './internal.js'

/**
 * @import {
 *   IpClassification,
 *   Ipv4Range,
 *   Ipv6Range,
 *   ParseIpOptions,
 * } from './types.js'
 */

/**
 * Classify an unsigned 32-bit IPv4 integer into its IANA / cloud-metadata range.
 *
 * @param {number} v4
 * @returns {Ipv4Range}
 */
export function classifyIpv4Uint32Range(v4) {
  const first = v4 >>> 24

  // 0.0.0.0/8 - "This network" / Unspecified (RFC 1122 / RFC 6890)
  if (first === 0) {
    return 'unspecified'
  }
  // 10.0.0.0/8 - Private-Use (RFC 1918)
  if (first === 10) {
    return 'private'
  }
  // 100.64.0.0/10 - Shared Address Space / CGNAT (RFC 6598)
  if ((v4 & 0xffc00000) >>> 0 === 0x64400000) {
    return 'carrier-grade-nat'
  }
  // 127.0.0.0/8 - Loopback (RFC 1122)
  if (first === 127) {
    return 'loopback'
  }
  // 169.254.0.0/16 - Link-Local (RFC 3927) & Cloud Metadata (169.254.169.254)
  if (v4 >>> 16 === 0xa9fe) {
    return v4 === 0xa9fea9fe ? 'cloud-metadata' : 'link-local'
  }
  // 172.16.0.0/12 - Private-Use (RFC 1918)
  if ((v4 & 0xfff00000) >>> 0 === 0xac100000) {
    return 'private'
  }
  // 192.0.0.0/24 - IETF Protocol Assignments (RFC 6890)
  const top24 = v4 >>> 8
  if (top24 === 0xc00000) {
    return 'ietf-protocol'
  }
  // 192.0.2.0/24 - Documentation TEST-NET-1 (RFC 5737)
  if (top24 === 0xc00002) {
    return 'documentation'
  }
  // 192.31.196.0/24 - AS112-v4 (RFC 7535, globally reachable special-purpose)
  if (top24 === 0xc01fc4) {
    return 'as112'
  }
  // 192.52.193.0/24 - AMT (RFC 7450, globally reachable special-purpose)
  if (top24 === 0xc034c1) {
    return 'amt'
  }
  // 192.88.99.0/24 - 6to4 Relay Anycast (Deprecated, RFC 7526)
  if (top24 === 0xc05863) {
    return '6to4-relay'
  }
  // 192.168.0.0/16 - Private-Use (RFC 1918)
  if (v4 >>> 16 === 0xc0a8) {
    return 'private'
  }
  // 192.175.48.0/24 - Direct Delegation AS112 Service (RFC 7534, globally reachable)
  if (top24 === 0xc0af30) {
    return 'as112'
  }
  // 198.18.0.0/15 - Benchmarking (RFC 2544)
  if ((v4 & 0xfffe0000) >>> 0 === 0xc6120000) {
    return 'benchmarking'
  }
  // 198.51.100.0/24 - Documentation TEST-NET-2 (RFC 5737)
  if (top24 === 0xc63364) {
    return 'documentation'
  }
  // 203.0.113.0/24 - Documentation TEST-NET-3 (RFC 5737)
  if (top24 === 0xcb0071) {
    return 'documentation'
  }
  // 224.0.0.0/4 - Multicast (RFC 5771)
  const top4 = v4 >>> 28
  if (top4 === 0xe) {
    return 'multicast'
  }
  // 255.255.255.255/32 - Limited Broadcast (RFC 919)
  if (v4 === 0xffffffff) {
    return 'broadcast'
  }
  // 240.0.0.0/4 - Reserved for Future Use (RFC 1112)
  if (top4 === 0xf) {
    return 'reserved'
  }

  return 'unicast'
}

/**
 * Return `true` if `v4` is an IANA globally-reachable IPv4 special-purpose
 * address (`192.0.0.9/32`, `192.0.0.10/32`, `192.31.196.0/24`,
 * `192.52.193.0/24`, `192.175.48.0/24`).
 *
 * @param {number} v4
 * @param {Ipv4Range} range
 * @returns {boolean}
 */
function isGloballyReachableSpecialIpv4(v4, range) {
  return (
    range === 'as112' ||
    range === 'amt' ||
    v4 === 0xc0000009 ||
    v4 === 0xc000000a
  )
}

/**
 * Build an {@link IpClassification} from a uint32 IPv4 value.
 *
 * @param {number} v4
 * @returns {IpClassification}
 */
function buildIpv4Classification(v4) {
  const range = classifyIpv4Uint32Range(v4)
  const isSpecialUse = range !== 'unicast'
  const isPublic = !isSpecialUse || isGloballyReachableSpecialIpv4(v4, range)
  return {
    version: 4,
    range,
    isPublic,
    isPrivate: range === 'private',
    isSpecialUse,
  }
}

/**
 * Classify 4 32-bit big-endian IPv6 words `(w0, w1, w2, w3)`.
 *
 * @param {number} w0
 * @param {number} w1
 * @param {number} w2
 * @param {number} w3
 * @returns {IpClassification}
 */
function classifyIpv6Words(w0, w1, w2, w3) {
  if (w0 === 0 && w1 === 0) {
    if (w2 === 0) {
      // ::/128 - Unspecified
      if (w3 === 0) {
        return {
          version: 6,
          range: 'unspecified',
          isPublic: false,
          isPrivate: false,
          isSpecialUse: true,
        }
      }
      // ::1/128 - Loopback
      if (w3 === 1) {
        return {
          version: 6,
          range: 'loopback',
          isPublic: false,
          isPrivate: false,
          isSpecialUse: true,
        }
      }
      // ::/96 - IPv4-compatible (deprecated RFC 4291)
      const embeddedRange = classifyIpv4Uint32Range(w3)
      return {
        version: 6,
        range: 'ipv4-compatible',
        isPublic: false,
        isPrivate: embeddedRange === 'private',
        isSpecialUse: true,
        embeddedIpv4: formatUint32ToIpv4(w3),
        embeddedRange,
      }
    }
    // ::ffff:0:0/96 - IPv4-mapped (RFC 4291)
    if (w2 === 0xffff) {
      const embeddedRange = classifyIpv4Uint32Range(w3)
      return {
        version: 6,
        range: 'ipv4-mapped',
        isPublic: false,
        isPrivate: embeddedRange === 'private',
        isSpecialUse: true,
        embeddedIpv4: formatUint32ToIpv4(w3),
        embeddedRange,
      }
    }
    // ::ffff:0:0:0/96 - IPv4-translated (RFC 2765)
    if (w2 === 0xffff0000) {
      const embeddedRange = classifyIpv4Uint32Range(w3)
      return {
        version: 6,
        range: 'ipv4-translated',
        isPublic: false,
        isPrivate: embeddedRange === 'private',
        isSpecialUse: true,
        embeddedIpv4: formatUint32ToIpv4(w3),
        embeddedRange,
      }
    }
  }

  // 64:ff9b::/96 - NAT64 Well-Known Prefix (RFC 6052)
  if (w0 === 0x0064ff9b && w1 === 0 && w2 === 0) {
    const embeddedRange = classifyIpv4Uint32Range(w3)
    return {
      version: 6,
      range: 'nat64',
      isPublic: false,
      isPrivate: embeddedRange === 'private',
      isSpecialUse: true,
      embeddedIpv4: formatUint32ToIpv4(w3),
      embeddedRange,
    }
  }

  // 64:ff9b:1::/48 - NAT64 Local-Use Prefix (RFC 8215)
  if (w0 === 0x0064ff9b && w1 >>> 16 === 0x0001) {
    return {
      version: 6,
      range: 'nat64',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
    }
  }

  // 100::/64 - Discard-Only Address Block (RFC 6666)
  if (w0 === 0x01000000 && w1 === 0) {
    return {
      version: 6,
      range: 'discard',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
    }
  }

  // 2000::/3 - Global Unicast space (excluding IANA special ranges below)
  if (w0 >>> 29 === 1) {
    // 2001::/32 - Teredo (RFC 4380): client IPv4 is obfuscated via XOR 0xffffffff in w3
    if (w0 === 0x20010000) {
      const embeddedV4 = ~w3 >>> 0
      const embeddedRange = classifyIpv4Uint32Range(embeddedV4)
      return {
        version: 6,
        range: 'teredo',
        isPublic: false,
        isPrivate: embeddedRange === 'private',
        isSpecialUse: true,
        embeddedIpv4: formatUint32ToIpv4(embeddedV4),
        embeddedRange,
      }
    }
    // 2001:2::/48 - Benchmarking (RFC 5180)
    if (w0 === 0x20010002 && w1 >>> 16 === 0) {
      return {
        version: 6,
        range: 'benchmarking',
        isPublic: false,
        isPrivate: false,
        isSpecialUse: true,
      }
    }
    // 2001:3::/32 - AMT (RFC 7450, globally reachable)
    if (w0 === 0x20010003) {
      return {
        version: 6,
        range: 'amt',
        isPublic: true,
        isPrivate: false,
        isSpecialUse: true,
      }
    }
    // 2001:4:112::/48 - AS112-v6 (RFC 7535, globally reachable)
    if (w0 === 0x20010004 && w1 >>> 16 === 0x0112) {
      return {
        version: 6,
        range: 'as112',
        isPublic: true,
        isPrivate: false,
        isSpecialUse: true,
      }
    }
    // 2001:10::/28 (deprecated ORCHID, not globally reachable)
    // 2001:20::/28 (ORCHIDv2, RFC 7343, globally reachable)
    const top28 = (w0 & 0xfffffff0) >>> 0
    if (top28 === 0x20010010) {
      return {
        version: 6,
        range: 'orchid',
        isPublic: false,
        isPrivate: false,
        isSpecialUse: true,
      }
    }
    if (top28 === 0x20010020) {
      return {
        version: 6,
        range: 'orchid',
        isPublic: true,
        isPrivate: false,
        isSpecialUse: true,
      }
    }
    // 2001:30::/28 - Drone Remote ID Protocol Entity Tags (RFC 9374, globally reachable)
    if (top28 === 0x20010030) {
      return {
        version: 6,
        range: 'ietf-protocol',
        isPublic: true,
        isPrivate: false,
        isSpecialUse: true,
      }
    }
    // 2001::/23 - IETF Protocol Assignments (RFC 2928 / RFC 6890)
    // Exceptions: 2001:1::1/128 (PCP Anycast), 2001:1::2/128 (TURN Anycast),
    // 2001:1::3/128 (DNS-SD Anycast) are globally reachable per IANA.
    if ((w0 & 0xfffffe00) >>> 0 === 0x20010000) {
      const isGlobalAnycast =
        w0 === 0x20010001 && w1 === 0 && w2 === 0 && w3 >= 1 && w3 <= 3
      return {
        version: 6,
        range: 'ietf-protocol',
        isPublic: isGlobalAnycast,
        isPrivate: false,
        isSpecialUse: true,
      }
    }
    // 2001:db8::/32 (RFC 3849) & 3fff::/20 (RFC 9637) - Documentation
    if (w0 === 0x20010db8 || (w0 & 0xfffff000) >>> 0 === 0x3fff0000) {
      return {
        version: 6,
        range: 'documentation',
        isPublic: false,
        isPrivate: false,
        isSpecialUse: true,
      }
    }
    // 2002::/16 - 6to4 (RFC 3056, deprecated RFC 7526): IPv4 in bits 16..47
    if (w0 >>> 16 === 0x2002) {
      const embeddedV4 = (((w0 & 0xffff) << 16) | (w1 >>> 16)) >>> 0
      const embeddedRange = classifyIpv4Uint32Range(embeddedV4)
      return {
        version: 6,
        range: '6to4',
        isPublic: false,
        isPrivate: embeddedRange === 'private',
        isSpecialUse: true,
        embeddedIpv4: formatUint32ToIpv4(embeddedV4),
        embeddedRange,
      }
    }
    // 2620:4f:8000::/48 - Direct Delegation AS112 Service (RFC 7534, globally reachable)
    if (w0 === 0x2620004f && w1 >>> 16 === 0x8000) {
      return {
        version: 6,
        range: 'as112',
        isPublic: true,
        isPrivate: false,
        isSpecialUse: true,
      }
    }
    return {
      version: 6,
      range: 'unicast',
      isPublic: true,
      isPrivate: false,
      isSpecialUse: false,
    }
  }

  // fc00::/7 - Unique Local Address (RFC 4193) & AWS EC2 IPv6 IMDS (fd00:ec2::254)
  if (w0 >>> 25 === 0x7e) {
    /** @type {Ipv6Range} */
    const range =
      w0 === 0xfd000ec2 && w1 === 0 && w2 === 0 && w3 === 0x0254
        ? 'cloud-metadata'
        : 'unique-local'
    return {
      version: 6,
      range,
      isPublic: false,
      isPrivate: true,
      isSpecialUse: true,
    }
  }

  // fe80::/10 - Link-Local Unicast (RFC 4291)
  if (w0 >>> 22 === 0x3fa) {
    return {
      version: 6,
      range: 'link-local',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
    }
  }

  // fec0::/10 - Site-Local (deprecated RFC 3879)
  if (w0 >>> 22 === 0x3fb) {
    return {
      version: 6,
      range: 'site-local',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
    }
  }

  // ff00::/8 - Multicast (RFC 4291)
  if (w0 >>> 24 === 0xff) {
    return {
      version: 6,
      range: 'multicast',
      isPublic: false,
      isPrivate: false,
      isSpecialUse: true,
    }
  }

  // All remaining space outside 2000::/3 is IETF Reserved
  return {
    version: 6,
    range: 'reserved',
    isPublic: false,
    isPrivate: false,
    isSpecialUse: true,
  }
}

/**
 * Load 8 hextets from `SCRATCH_GROUPS` and classify as IPv6.
 *
 * @returns {IpClassification}
 */
function classifyScratchIpv6() {
  const w0 = ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0
  const w1 = ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0
  const w2 = ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0
  const w3 = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
  return classifyIpv6Words(w0, w1, w2, w3)
}

/**
 * Parse a `string | number | Uint8Array` IPv4 value into uint32, throwing
 * `IpError` on invalid input.
 *
 * @param {string | number | Uint8Array} ip
 * @returns {number}
 */
function toIpv4Uint32(ip) {
  if (typeof ip === 'string') {
    const v4 = parseIpv4Raw(ip, 0, ip.length)
    if (v4 === -1) {
      throw new IpError('invalid-ipv4', 'Invalid IPv4 address')
    }
    return v4
  }
  if (typeof ip === 'number') {
    if (!Number.isInteger(ip) || ip < 0 || ip > 0xffffffff) {
      throw new IpError('invalid-ipv4', 'Invalid IPv4 integer value')
    }
    return ip >>> 0
  }
  if (ip instanceof Uint8Array) {
    if (ip.length !== 4) {
      throw new IpError('invalid-length', 'Expected a 4-byte Uint8Array')
    }
    return ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0
  }
  throw new IpError('invalid-ipv4', 'Invalid IPv4 address')
}

/**
 * Parse a `string | bigint | Uint8Array` IPv6 value into `SCRATCH_GROUPS`,
 * throwing `IpError` on invalid input.
 *
 * @param {string | bigint | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 */
function loadIpv6IntoScratch(ip, options) {
  if (typeof ip === 'string') {
    if (!parseIpv6Raw(ip, 0, ip.length, SCRATCH_GROUPS)) {
      const end = resolveIpv6End(ip, options?.allowZoneId === true)
      if (end === ip.length || !parseIpv6Raw(ip, 0, end, SCRATCH_GROUPS)) {
        throw new IpError('invalid-ipv6', 'Invalid IPv6 address')
      }
    }
    return
  }
  if (typeof ip === 'bigint') {
    if (ip < 0n || ip > MAX_UINT128) {
      throw new IpError('invalid-ipv6', 'Invalid IPv6 bigint value')
    }
    bigIntToGroups(ip, SCRATCH_GROUPS)
    return
  }
  if (ip instanceof Uint8Array) {
    if (ip.length !== 16) {
      throw new IpError('invalid-length', 'Expected a 16-byte Uint8Array')
    }
    for (let i = 0; i < 8; i++) {
      const o = i * 2
      SCRATCH_GROUPS[i] = (ip[o] << 8) | ip[o + 1]
    }
    return
  }
  throw new IpError('invalid-ipv6', 'Invalid IPv6 address')
}

/**
 * Classify an IPv4 address (string, uint32 number, or 4-byte `Uint8Array`).
 *
 * @param {string | number | Uint8Array} ip
 * @returns {IpClassification}
 */
export function classifyIpv4(ip) {
  return buildIpv4Classification(toIpv4Uint32(ip))
}

/**
 * Classify an IPv6 address (string, uint128 `bigint`, or 16-byte `Uint8Array`).
 *
 * Detects IPv4-mapped, IPv4-translated, IPv4-compatible, NAT64, 6to4, Teredo,
 * ULA, cloud metadata (`fd00:ec2::254`), loopback, link-local, documentation,
 * benchmarking, multicast, and reserved ranges.
 *
 * @param {string | bigint | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {IpClassification}
 */
export function classifyIpv6(ip, options) {
  loadIpv6IntoScratch(ip, options)
  return classifyScratchIpv6()
}

/**
 * Classify an IPv4 or IPv6 address (string or 4/16-byte `Uint8Array`).
 *
 * @param {string | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {IpClassification}
 */
export function classifyIp(ip, options) {
  if (typeof ip === 'string') {
    if (ip.includes(':')) {
      return classifyIpv6(ip, options)
    }
    const v4 = parseIpv4Raw(ip, 0, ip.length)
    if (v4 === -1) {
      throw new IpError('invalid-ip', 'Invalid IP address')
    }
    return buildIpv4Classification(v4)
  }
  if (ip instanceof Uint8Array) {
    if (ip.length === 4) {
      return classifyIpv4(ip)
    }
    if (ip.length === 16) {
      return classifyIpv6(ip, options)
    }
    throw new IpError('invalid-length', 'IP byte length must be 4 or 16')
  }
  throw new IpError('invalid-ip', 'Invalid IP address')
}

const FLAG_PUBLIC = 1
const FLAG_SPECIAL = 2
const FLAG_PRIVATE = 4

/**
 * Convert an IPv4 value + range into classification bitflags (`FLAG_PUBLIC`,
 * `FLAG_SPECIAL`, `FLAG_PRIVATE`).
 *
 * @param {number} v4
 * @param {Ipv4Range} range
 * @returns {number}
 */
function ipv4RangeToFlags(v4, range) {
  if (range === 'unicast') {
    return FLAG_PUBLIC
  }
  if (isGloballyReachableSpecialIpv4(v4, range)) {
    return FLAG_PUBLIC | FLAG_SPECIAL
  }
  return range === 'private' ? FLAG_SPECIAL | FLAG_PRIVATE : FLAG_SPECIAL
}

/**
 * Zero-allocation classification bitmask for `isPublic` / `isPrivate` /
 * `isSpecialUse`:
 * - `0` = invalid
 * - bit 0 (`1`) = `isPublic`
 * - bit 1 (`2`) = `isSpecialUse`
 * - bit 2 (`4`) = `isPrivate`
 *
 * @param {number} w0
 * @param {number} w1
 * @param {number} w2
 * @param {number} w3
 * @returns {number}
 */
function classifyIpv6Flags(w0, w1, w2, w3) {
  if (w0 === 0 && w1 === 0) {
    if (w2 === 0) {
      if (w3 <= 1) {
        return FLAG_SPECIAL
      }
      return classifyIpv4Uint32Range(w3) === 'private'
        ? FLAG_SPECIAL | FLAG_PRIVATE
        : FLAG_SPECIAL
    }
    if (w2 === 0xffff || w2 === 0xffff0000) {
      return classifyIpv4Uint32Range(w3) === 'private'
        ? FLAG_SPECIAL | FLAG_PRIVATE
        : FLAG_SPECIAL
    }
  }
  if (w0 === 0x0064ff9b && w1 === 0 && w2 === 0) {
    return classifyIpv4Uint32Range(w3) === 'private'
      ? FLAG_SPECIAL | FLAG_PRIVATE
      : FLAG_SPECIAL
  }
  if (w0 >>> 29 === 1) {
    if (w0 === 0x20010000) {
      return classifyIpv4Uint32Range(~w3 >>> 0) === 'private'
        ? FLAG_SPECIAL | FLAG_PRIVATE
        : FLAG_SPECIAL
    }
    if (w0 === 0x20010002 && w1 >>> 16 === 0) {
      return FLAG_SPECIAL
    }
    if (w0 === 0x20010003 || (w0 === 0x20010004 && w1 >>> 16 === 0x0112)) {
      return FLAG_PUBLIC | FLAG_SPECIAL
    }
    const top28 = (w0 & 0xfffffff0) >>> 0
    if (top28 === 0x20010020 || top28 === 0x20010030) {
      return FLAG_PUBLIC | FLAG_SPECIAL
    }
    if (top28 === 0x20010010) {
      return FLAG_SPECIAL
    }
    if ((w0 & 0xfffffe00) >>> 0 === 0x20010000) {
      if (w0 === 0x20010001 && w1 === 0 && w2 === 0 && w3 >= 1 && w3 <= 3) {
        return FLAG_PUBLIC | FLAG_SPECIAL
      }
      return FLAG_SPECIAL
    }
    if (w0 === 0x20010db8 || (w0 & 0xfffff000) >>> 0 === 0x3fff0000) {
      return FLAG_SPECIAL
    }
    if (w0 >>> 16 === 0x2002) {
      const embeddedV4 = (((w0 & 0xffff) << 16) | (w1 >>> 16)) >>> 0
      return classifyIpv4Uint32Range(embeddedV4) === 'private'
        ? FLAG_SPECIAL | FLAG_PRIVATE
        : FLAG_SPECIAL
    }
    if (w0 === 0x2620004f && w1 >>> 16 === 0x8000) {
      return FLAG_PUBLIC | FLAG_SPECIAL
    }
    return FLAG_PUBLIC
  }
  if (w0 >>> 25 === 0x7e) {
    return FLAG_SPECIAL | FLAG_PRIVATE
  }
  return FLAG_SPECIAL
}

/**
 * Zero-allocation total classification flags (`0` = invalid, bit 0 = public,
 * bit 1 = special-use, bit 2 = private).
 *
 * @param {string | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {number}
 */
function tryClassifyFlags(ip, options) {
  if (typeof ip === 'string') {
    if (ip.includes(':')) {
      if (!parseIpv6Raw(ip, 0, ip.length, SCRATCH_GROUPS)) {
        if (options?.allowZoneId !== true) {
          return 0
        }
        let end
        try {
          end = resolveIpv6End(ip, true)
        } catch {
          return 0
        }
        if (end === ip.length || !parseIpv6Raw(ip, 0, end, SCRATCH_GROUPS)) {
          return 0
        }
      }
      const w0 = ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0
      const w1 = ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0
      const w2 = ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0
      const w3 = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
      return classifyIpv6Flags(w0, w1, w2, w3)
    }
    const v4 = parseIpv4Raw(ip, 0, ip.length)
    if (v4 === -1) {
      return 0
    }
    return ipv4RangeToFlags(v4, classifyIpv4Uint32Range(v4))
  }
  if (ip instanceof Uint8Array) {
    if (ip.length === 4) {
      const v4 = ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0
      return ipv4RangeToFlags(v4, classifyIpv4Uint32Range(v4))
    }
    if (ip.length === 16) {
      const w0 = ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0
      const w1 = ((ip[4] << 24) | (ip[5] << 16) | (ip[6] << 8) | ip[7]) >>> 0
      const w2 = ((ip[8] << 24) | (ip[9] << 16) | (ip[10] << 8) | ip[11]) >>> 0
      const w3 =
        ((ip[12] << 24) | (ip[13] << 16) | (ip[14] << 8) | ip[15]) >>> 0
      return classifyIpv6Flags(w0, w1, w2, w3)
    }
  }
  return 0
}

/**
 * Return `true` if `ip` is a valid, globally reachable address (general global
 * unicast, plus the globally-reachable IANA special-purpose allocations:
 * IPv4 `192.0.0.9/32`, `192.0.0.10/32`, `192.31.196.0/24`, `192.52.193.0/24`,
 * `192.175.48.0/24`; IPv6 `2001:1::1/128`, `2001:1::2/128`, `2001:1::3/128`,
 * `2001:3::/32`, `2001:4:112::/48`, `2001:20::/28`, `2001:30::/28`, and
 * `2620:4f:8000::/48`).
 *
 * Returns `false` for all private, CGNAT, loopback, link-local, cloud metadata,
 * multicast, documentation, benchmarking, reserved, broadcast, IPv6 transition/
 * mapped addresses, and any malformed or non-strict input (e.g. octal/hex/
 * shorthand IPv4 or zone IDs). Use `isPublic(ip) && !isSpecialUse(ip)` to
 * restrict strictly to general unicast.
 *
 * @param {string | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {boolean}
 */
export function isPublic(ip, options) {
  return (tryClassifyFlags(ip, options) & FLAG_PUBLIC) !== 0
}

/**
 * Return `true` if `ip` is a valid private-use address (RFC 1918 IPv4, RFC 4193
 * IPv6 ULA `fc00::/7`, or an IPv6 transition/mapped address wrapping an RFC
 * 1918 IPv4 address). Returns `false` on malformed inputs.
 *
 * @param {string | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {boolean}
 */
export function isPrivate(ip, options) {
  return (tryClassifyFlags(ip, options) & FLAG_PRIVATE) !== 0
}

/**
 * Return `true` if `ip` is a valid IANA special-purpose or cloud-metadata
 * address. Returns `false` for general global unicast and malformed inputs.
 *
 * @param {string | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {boolean}
 */
export function isSpecialUse(ip, options) {
  return (tryClassifyFlags(ip, options) & FLAG_SPECIAL) !== 0
}

/**
 * Unwrap an IPv4-mapped IPv6 address (`::ffff:0:0/96`) to its canonical IPv4
 * dotted-quad string, or return `null` if `ip` is a valid non-mapped IPv6 or
 * IPv4 address.
 *
 * Throws `IpError` if `ip` is not a valid IP address.
 *
 * @param {string | bigint | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {string | null}
 */
export function unwrapIpv4Mapped(ip, options) {
  if (typeof ip === 'string') {
    if (!ip.includes(':')) {
      if (parseIpv4Raw(ip, 0, ip.length) === -1) {
        throw new IpError('invalid-ip', 'Invalid IP address')
      }
      return null
    }
    const end = resolveIpv6End(ip, options?.allowZoneId === true)
    if (!parseIpv6Raw(ip, 0, end, SCRATCH_GROUPS)) {
      throw new IpError('invalid-ipv6', 'Invalid IPv6 address')
    }
  } else if (typeof ip === 'bigint') {
    if (ip < 0n || ip > MAX_UINT128) {
      throw new IpError('invalid-ipv6', 'Invalid IPv6 bigint value')
    }
    bigIntToGroups(ip, SCRATCH_GROUPS)
  } else if (ip instanceof Uint8Array) {
    if (ip.length === 4) {
      return null
    }
    if (ip.length !== 16) {
      throw new IpError('invalid-length', 'IP byte length must be 4 or 16')
    }
    for (let i = 0; i < 8; i++) {
      const o = i * 2
      SCRATCH_GROUPS[i] = (ip[o] << 8) | ip[o + 1]
    }
  } else {
    throw new IpError('invalid-ip', 'Invalid IP address')
  }

  if (
    SCRATCH_GROUPS[0] === 0 &&
    SCRATCH_GROUPS[1] === 0 &&
    SCRATCH_GROUPS[2] === 0 &&
    SCRATCH_GROUPS[3] === 0 &&
    SCRATCH_GROUPS[4] === 0 &&
    SCRATCH_GROUPS[5] === 0xffff
  ) {
    const v4 = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
    return formatUint32ToIpv4(v4)
  }
  return null
}
