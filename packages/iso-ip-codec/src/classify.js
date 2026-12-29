/**
 * SSRF-hardened IPv4 and IPv6 classification and IPv4-mapped unwrapping.
 *
 * Follows the IANA Special-Purpose Address Registries (RFC 6890 / RFC 8190 /
 * RFC 9637) plus cloud metadata endpoints (`169.254.169.254`, `fd00:ec2::254`)
 * and IPv6 transition/tunneling mechanisms (IPv4-mapped, IPv4-translated,
 * IPv4-compatible, NAT64, 6to4, Teredo).
 *
 * Single source of truth: both `classify*` and zero-alloc `isPublic` /
 * `isPrivate` / `isSpecialUse` share the exact same range classifiers via
 * bit-packed integer codes.
 *
 * @module
 */

import { IpError } from './errors.js'
import {
  bigIntToGroups,
  bytesToGroups,
  bytesToUint32,
  formatUint32ToIpv4,
  MAX_UINT128,
  parseIpv4Raw,
  parseIpv6Raw,
  parseIpv6WithZone,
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

// Bit-packed classification flags (low 5 bits = range index 0..31)
const RANGE_MASK = 31
const FLAG_PUBLIC = 32
const FLAG_SPECIAL = 64
const FLAG_PRIVATE = 128
const FLAG_EMBEDDED = 256

/** @type {readonly Ipv4Range[]} */
const V4_RANGES = [
  'unicast',
  'unspecified',
  'private',
  'carrier-grade-nat',
  'loopback',
  'cloud-metadata',
  'link-local',
  'ietf-protocol',
  'documentation',
  'as112',
  'amt',
  '6to4-relay',
  'benchmarking',
  'multicast',
  'broadcast',
  'reserved',
]

/** @type {readonly Ipv6Range[]} */
const V6_RANGES = [
  'unicast',
  'unspecified',
  'loopback',
  'ipv4-mapped',
  'ipv4-translated',
  'ipv4-compatible',
  'nat64',
  'discard',
  'teredo',
  'benchmarking',
  'documentation',
  'orchid',
  'ietf-protocol',
  '6to4',
  'as112',
  'amt',
  'cloud-metadata',
  'unique-local',
  'link-local',
  'site-local',
  'multicast',
  'reserved',
]

/**
 * Scratch state populated synchronously whenever `classifyIpv6Code` returns a
 * code with `FLAG_EMBEDDED`.
 */
let embeddedV4 = 0
let embeddedV4Code = 0

/**
 * Classify an unsigned 32-bit IPv4 integer into a packed `(rangeIdx | flags)`
 * integer with zero heap allocations.
 *
 * @param {number} v4
 * @returns {number}
 */
function classifyIpv4Code(v4) {
  const first = v4 >>> 24
  if (first === 0) {
    return 1 | FLAG_SPECIAL // 0.0.0.0/8 unspecified
  }
  if (first === 10) {
    return 2 | FLAG_SPECIAL | FLAG_PRIVATE // 10.0.0.0/8 private
  }
  if (v4 >>> 22 === 0x191) {
    return 3 | FLAG_SPECIAL // 100.64.0.0/10 CGNAT
  }
  if (first === 127) {
    return 4 | FLAG_SPECIAL // 127.0.0.0/8 loopback
  }
  const top16 = v4 >>> 16
  if (top16 === 0xa9fe) {
    return ((v4 & 0xffff) === 0xa9fe ? 5 : 6) | FLAG_SPECIAL // metadata / link-local
  }
  if (v4 >>> 20 === 0xac1) {
    return 2 | FLAG_SPECIAL | FLAG_PRIVATE // 172.16.0.0/12 private
  }
  if (top16 === 0xc0a8) {
    return 2 | FLAG_SPECIAL | FLAG_PRIVATE // 192.168.0.0/16 private
  }
  const top24 = v4 >>> 8
  if (top24 === 0xc00000) {
    // 192.0.0.0/24 IETF Protocol; .9 (PCP) and .10 (TURN) are globally reachable
    const last = v4 & 0xff
    return last === 9 || last === 10
      ? 7 | FLAG_PUBLIC | FLAG_SPECIAL
      : 7 | FLAG_SPECIAL
  }
  if (top24 === 0xc00002 || top24 === 0xc63364 || top24 === 0xcb0071) {
    return 8 | FLAG_SPECIAL // TEST-NET-1/2/3 documentation
  }
  if (top24 === 0xc01fc4 || top24 === 0xc0af30) {
    return 9 | FLAG_PUBLIC | FLAG_SPECIAL // AS112-v4 / Direct Delegation AS112
  }
  if (top24 === 0xc034c1) {
    return 10 | FLAG_PUBLIC | FLAG_SPECIAL // 192.52.193.0/24 AMT
  }
  if (top24 === 0xc05863) {
    return 11 | FLAG_SPECIAL // 192.88.99.0/24 deprecated 6to4 relay
  }
  if (v4 >>> 17 === 0x6309) {
    return 12 | FLAG_SPECIAL // 198.18.0.0/15 benchmarking
  }
  const top4 = v4 >>> 28
  if (top4 === 0xe) {
    return 13 | FLAG_SPECIAL // 224.0.0.0/4 multicast
  }
  if (top4 === 0xf) {
    return (~v4 === 0 ? 14 : 15) | FLAG_SPECIAL // broadcast / reserved
  }
  return 0 | FLAG_PUBLIC // unicast
}

/**
 * Helper to record an embedded IPv4 address for IPv6 transition prefixes.
 *
 * @param {number} rangeIdx
 * @param {number} v4
 * @returns {number}
 */
function embeddedCode(rangeIdx, v4) {
  const v4Code = classifyIpv4Code(v4)
  embeddedV4 = v4
  embeddedV4Code = v4Code
  return rangeIdx | FLAG_SPECIAL | FLAG_EMBEDDED | (v4Code & FLAG_PRIVATE)
}

/**
 * Classify 4 32-bit big-endian IPv6 words into a packed `(rangeIdx | flags)`
 * integer with zero heap allocations.
 *
 * @param {number} w0
 * @param {number} w1
 * @param {number} w2
 * @param {number} w3
 * @returns {number}
 */
function classifyIpv6Code(w0, w1, w2, w3) {
  if (w0 === 0 && w1 === 0) {
    if (w2 === 0) {
      if (w3 === 0) {
        return 1 | FLAG_SPECIAL // ::/128 unspecified
      }
      if (w3 === 1) {
        return 2 | FLAG_SPECIAL // ::1/128 loopback
      }
      return embeddedCode(5, w3) // ::/96 ipv4-compatible
    }
    if (w2 === 0xffff) {
      return embeddedCode(3, w3) // ::ffff:0:0/96 ipv4-mapped
    }
    if (w2 === 0xffff0000) {
      return embeddedCode(4, w3) // ::ffff:0:0:0/96 ipv4-translated
    }
  }
  if (w0 === 0x0064ff9b) {
    if (w1 === 0 && w2 === 0) {
      return embeddedCode(6, w3) // 64:ff9b::/96 NAT64 well-known
    }
    if (w1 >>> 16 === 0x0001) {
      return 6 | FLAG_SPECIAL // 64:ff9b:1::/48 NAT64 local-use
    }
  }
  if (w0 === 0x01000000 && w1 === 0) {
    return 7 | FLAG_SPECIAL // 100::/64 discard
  }
  if (w0 >>> 29 === 1) {
    // 2000::/3 global unicast space (excluding IANA special-purpose allocations)
    if (w0 === 0x20010000) {
      return embeddedCode(8, ~w3 >>> 0) // 2001::/32 Teredo (XORed client IPv4)
    }
    if (w0 === 0x20010002 && w1 >>> 16 === 0) {
      return 9 | FLAG_SPECIAL // 2001:2::/48 benchmarking
    }
    if (w0 === 0x20010003) {
      return 15 | FLAG_PUBLIC | FLAG_SPECIAL // 2001:3::/32 AMT
    }
    if (w0 === 0x20010004 && w1 >>> 16 === 0x0112) {
      return 14 | FLAG_PUBLIC | FLAG_SPECIAL // 2001:4:112::/48 AS112-v6
    }
    const top28 = (w0 & 0xfffffff0) >>> 0
    if (top28 === 0x20010010) {
      return 11 | FLAG_SPECIAL // 2001:10::/28 deprecated ORCHID
    }
    if (top28 === 0x20010020) {
      return 11 | FLAG_PUBLIC | FLAG_SPECIAL // 2001:20::/28 ORCHIDv2
    }
    if (top28 === 0x20010030) {
      return 12 | FLAG_PUBLIC | FLAG_SPECIAL // 2001:30::/28 Drone DETs
    }
    if ((w0 & 0xfffffe00) >>> 0 === 0x20010000) {
      // 2001::/23 IETF Protocol; 2001:1::1..3 are globally reachable anycast
      return w0 === 0x20010001 && w1 === 0 && w2 === 0 && w3 >= 1 && w3 <= 3
        ? 12 | FLAG_PUBLIC | FLAG_SPECIAL
        : 12 | FLAG_SPECIAL
    }
    if (w0 === 0x20010db8 || (w0 & 0xfffff000) >>> 0 === 0x3fff0000) {
      return 10 | FLAG_SPECIAL // 2001:db8::/32 & 3fff::/20 documentation
    }
    if (w0 >>> 16 === 0x2002) {
      return embeddedCode(13, (((w0 & 0xffff) << 16) | (w1 >>> 16)) >>> 0) // 2002::/16 6to4
    }
    if (w0 === 0x2620004f && w1 >>> 16 === 0x8000) {
      return 14 | FLAG_PUBLIC | FLAG_SPECIAL // 2620:4f:8000::/48 Direct AS112
    }
    return 0 | FLAG_PUBLIC // unicast
  }
  if (w0 >>> 25 === 0x7e) {
    // fc00::/7 ULA & fd00:ec2::254 AWS EC2 IPv6 IMDS
    const idx =
      w0 === 0xfd000ec2 && w1 === 0 && w2 === 0 && w3 === 0x0254 ? 16 : 17
    return idx | FLAG_SPECIAL | FLAG_PRIVATE
  }
  if (w0 >>> 22 === 0x3fa) {
    return 18 | FLAG_SPECIAL // fe80::/10 link-local
  }
  if (w0 >>> 22 === 0x3fb) {
    return 19 | FLAG_SPECIAL // fec0::/10 site-local
  }
  if (w0 >>> 24 === 0xff) {
    return 20 | FLAG_SPECIAL // ff00::/8 multicast
  }
  return 21 | FLAG_SPECIAL // IETF reserved
}

/**
 * Materialize an {@link IpClassification} from a packed IPv4 code.
 *
 * @param {number} code
 * @returns {IpClassification}
 */
function materializeIpv4(code) {
  return {
    version: 4,
    range: V4_RANGES[code & RANGE_MASK],
    isPublic: (code & FLAG_PUBLIC) !== 0,
    isPrivate: (code & FLAG_PRIVATE) !== 0,
    isSpecialUse: (code & FLAG_SPECIAL) !== 0,
  }
}

/**
 * Materialize an {@link IpClassification} from a packed IPv6 code.
 *
 * @param {number} code
 * @returns {IpClassification}
 */
function materializeIpv6(code) {
  if ((code & FLAG_EMBEDDED) !== 0) {
    return {
      version: 6,
      range: V6_RANGES[code & RANGE_MASK],
      isPublic: (code & FLAG_PUBLIC) !== 0,
      isPrivate: (code & FLAG_PRIVATE) !== 0,
      isSpecialUse: (code & FLAG_SPECIAL) !== 0,
      embeddedIpv4: formatUint32ToIpv4(embeddedV4),
      embeddedRange: V4_RANGES[embeddedV4Code & RANGE_MASK],
    }
  }
  return {
    version: 6,
    range: V6_RANGES[code & RANGE_MASK],
    isPublic: (code & FLAG_PUBLIC) !== 0,
    isPrivate: (code & FLAG_PRIVATE) !== 0,
    isSpecialUse: (code & FLAG_SPECIAL) !== 0,
  }
}

/**
 * Classify 8 hextets currently loaded in `SCRATCH_GROUPS` into a packed code.
 *
 * @returns {number}
 */
function classifyScratchIpv6Code() {
  return classifyIpv6Code(
    ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0,
    ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0,
    ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0,
    ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
  )
}

/**
 * Classify an IPv4 address (string, uint32 number, or 4-byte `Uint8Array`).
 *
 * @param {string | number | Uint8Array} ip
 * @returns {IpClassification}
 */
export function classifyIpv4(ip) {
  let v4
  if (typeof ip === 'string') {
    v4 = parseIpv4Raw(ip, 0, ip.length)
    if (v4 === -1) {
      throw new IpError('ERR_IP_INVALID_IPV4', 'Invalid IPv4 address')
    }
  } else if (
    typeof ip === 'number' &&
    Number.isInteger(ip) &&
    ip >= 0 &&
    ip <= 0xffffffff
  ) {
    v4 = ip >>> 0
  } else if (ip instanceof Uint8Array) {
    if (ip.length !== 4) {
      throw new IpError('ERR_IP_INVALID_LENGTH', 'Expected a 4-byte Uint8Array')
    }
    v4 = bytesToUint32(ip, 0)
  } else {
    throw new IpError('ERR_IP_INVALID_IPV4', 'Invalid IPv4 address')
  }
  return materializeIpv4(classifyIpv4Code(v4))
}

/**
 * Classify an IPv6 address (string, uint128 `bigint`, or 16-byte `Uint8Array`).
 *
 * @param {string | bigint | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {IpClassification}
 */
export function classifyIpv6(ip, options) {
  if (typeof ip === 'string') {
    parseIpv6WithZone(ip, options?.allowZoneId === true, SCRATCH_GROUPS)
  } else if (typeof ip === 'bigint' && ip >= 0n && ip <= MAX_UINT128) {
    bigIntToGroups(ip, SCRATCH_GROUPS)
  } else if (ip instanceof Uint8Array) {
    if (ip.length !== 16) {
      throw new IpError(
        'ERR_IP_INVALID_LENGTH',
        'Expected a 16-byte Uint8Array'
      )
    }
    bytesToGroups(ip, 0, SCRATCH_GROUPS)
  } else {
    throw new IpError('ERR_IP_INVALID_IPV6', 'Invalid IPv6 address')
  }
  return materializeIpv6(classifyScratchIpv6Code())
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
      throw new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
    }
    return materializeIpv4(classifyIpv4Code(v4))
  }
  if (ip instanceof Uint8Array) {
    if (ip.length === 4) {
      return materializeIpv4(classifyIpv4Code(bytesToUint32(ip, 0)))
    }
    if (ip.length === 16) {
      bytesToGroups(ip, 0, SCRATCH_GROUPS)
      return materializeIpv6(classifyScratchIpv6Code())
    }
    throw new IpError('ERR_IP_INVALID_LENGTH', 'IP byte length must be 4 or 16')
  }
  throw new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
}

/**
 * Slow path for `tryClassifyCode` handling IPv6 strings and `Uint8Array` inputs.
 *
 * @param {string | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {number}
 */
function tryClassifyCodeSlow(ip, options) {
  if (typeof ip === 'string') {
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
    return classifyScratchIpv6Code()
  }
  if (ip instanceof Uint8Array) {
    if (ip.length === 4) {
      return classifyIpv4Code(bytesToUint32(ip, 0))
    }
    if (ip.length === 16) {
      return classifyIpv6Code(
        bytesToUint32(ip, 0),
        bytesToUint32(ip, 4),
        bytesToUint32(ip, 8),
        bytesToUint32(ip, 12)
      )
    }
  }
  return 0
}

/**
 * Zero-allocation total classification returning packed flags (`0` on invalid).
 *
 * @param {string | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {number}
 */
function tryClassifyCode(ip, options) {
  if (typeof ip === 'string' && !ip.includes(':')) {
    const v4 = parseIpv4Raw(ip, 0, ip.length)
    return v4 === -1 ? 0 : classifyIpv4Code(v4)
  }
  return tryClassifyCodeSlow(ip, options)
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
  return (tryClassifyCode(ip, options) & FLAG_PUBLIC) !== 0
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
  return (tryClassifyCode(ip, options) & FLAG_PRIVATE) !== 0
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
  return (tryClassifyCode(ip, options) & FLAG_SPECIAL) !== 0
}

/**
 * Unwrap an IPv4-mapped IPv6 address (`::ffff:0:0/96`) to its canonical IPv4
 * dotted-quad string, or return `null` if `ip` is a valid non-mapped IPv6 or
 * IPv4 address. Throws `IpError` if `ip` is invalid.
 *
 * @param {string | bigint | Uint8Array} ip
 * @param {ParseIpOptions} [options]
 * @returns {string | null}
 */
export function unwrapIpv4Mapped(ip, options) {
  if (typeof ip === 'string') {
    if (!ip.includes(':')) {
      if (parseIpv4Raw(ip, 0, ip.length) === -1) {
        throw new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
      }
      return null
    }
    parseIpv6WithZone(ip, options?.allowZoneId === true, SCRATCH_GROUPS)
  } else if (typeof ip === 'bigint' && ip >= 0n && ip <= MAX_UINT128) {
    bigIntToGroups(ip, SCRATCH_GROUPS)
  } else if (ip instanceof Uint8Array) {
    if (ip.length === 4) {
      return null
    }
    if (ip.length !== 16) {
      throw new IpError(
        'ERR_IP_INVALID_LENGTH',
        'IP byte length must be 4 or 16'
      )
    }
    bytesToGroups(ip, 0, SCRATCH_GROUPS)
  } else {
    throw new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
  }

  if (
    SCRATCH_GROUPS[0] === 0 &&
    SCRATCH_GROUPS[1] === 0 &&
    SCRATCH_GROUPS[2] === 0 &&
    SCRATCH_GROUPS[3] === 0 &&
    SCRATCH_GROUPS[4] === 0 &&
    SCRATCH_GROUPS[5] === 0xffff
  ) {
    return formatUint32ToIpv4(
      ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
    )
  }
  return null
}
