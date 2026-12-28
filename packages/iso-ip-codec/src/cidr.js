/**
 * Strict CIDR parsing, formatting, containment, overlap, range coalescing, and
 * reverse-DNS (`.in-addr.arpa` / `.ip6.arpa`) utilities.
 *
 * @module
 */

import { IpError } from './errors.js'
import {
  bigIntToGroups,
  formatGroupsToIpv6,
  formatUint32ToIpv4,
  groupsToBigInt,
  HEX_CHAR,
  HEX_TABLE,
  MAX_UINT128,
  OCTET_STR,
  parseIpv4Raw,
  parseIpv6Raw,
  SCRATCH_GROUPS,
} from './internal.js'

/**
 * @import {
 *   Cidr,
 *   Ipv4Cidr,
 *   Ipv6Cidr,
 *   ParseCidrOptions,
 * } from './types.js'
 */

/**
 * Parse a strict decimal prefix length `str[start..end)` in `0..maxPrefix`
 * (rejecting leading zeros such as `08` or `00`). Returns `-1` on invalid.
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @param {number} maxPrefix
 * @returns {number}
 */
export function parsePrefixRaw(str, start, end, maxPrefix) {
  const len = end - start
  if (len < 1 || len > 3) {
    return -1
  }
  const c0 = str.charCodeAt(start)
  if (c0 < 0x30 || c0 > 0x39) {
    return -1
  }
  let val = c0 - 0x30
  if (len > 1 && val === 0) {
    return -1
  }
  for (let i = start + 1; i < end; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x30 || c > 0x39) {
      return -1
    }
    val = val * 10 + (c - 0x30)
  }
  return val <= maxPrefix ? val : -1
}

/**
 * Compute an unsigned 32-bit IPv4 subnet mask for prefix length `0..32`.
 *
 * @param {number} prefix
 * @returns {number}
 */
function ipv4Mask(prefix) {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
}

/**
 * Precomputed IPv6 subnet masks for prefix lengths `0..128` to avoid allocating
 * `BigInt` masks during CIDR validation.
 *
 * @type {readonly bigint[]}
 */
const IPV6_MASKS = /* @__PURE__ */ Array.from({ length: 129 }, (_, p) =>
  p === 0 ? 0n : (MAX_UINT128 << BigInt(128 - p)) & MAX_UINT128
)

/**
 * Compute an unsigned 128-bit IPv6 subnet mask for prefix length `0..128`.
 *
 * @param {number} prefix
 * @returns {bigint}
 */
function ipv6Mask(prefix) {
  return IPV6_MASKS[prefix]
}

/**
 * Strictly validate a parsed {@link Cidr} object (version, prefix bounds,
 * network bounds, canonical mask, and first/last bounds).
 *
 * @param {unknown} value
 * @returns {value is Cidr}
 */
function isCidrObject(value) {
  if (value === null || typeof value !== 'object') {
    return false
  }
  const c = /** @type {Record<string, unknown>} */ (value)
  if (c.version === 4) {
    const prefix = c.prefix
    const network = c.network
    if (
      typeof prefix !== 'number' ||
      !Number.isInteger(prefix) ||
      prefix < 0 ||
      prefix > 32
    ) {
      return false
    }
    if (
      typeof network !== 'number' ||
      !Number.isInteger(network) ||
      network < 0 ||
      network > 0xffffffff
    ) {
      return false
    }
    const expectedMask = ipv4Mask(prefix)
    const expectedLast = (network | (~expectedMask >>> 0)) >>> 0
    return (
      c.mask === expectedMask &&
      (network & expectedMask) >>> 0 === network &&
      c.first === network &&
      c.last === expectedLast
    )
  }
  if (c.version === 6) {
    const prefix = c.prefix
    const network = c.network
    if (
      typeof prefix !== 'number' ||
      !Number.isInteger(prefix) ||
      prefix < 0 ||
      prefix > 128
    ) {
      return false
    }
    if (typeof network !== 'bigint' || network < 0n || network > MAX_UINT128) {
      return false
    }
    const expectedMask = IPV6_MASKS[prefix]
    const expectedLast = network | (MAX_UINT128 ^ expectedMask)
    return (
      c.mask === expectedMask &&
      (network & expectedMask) === network &&
      c.first === network &&
      c.last === expectedLast
    )
  }
  return false
}

/**
 * Parse a strict IPv4 or IPv6 CIDR string (e.g. `'192.168.1.0/24'` or
 * `'2001:db8::/32'`).
 *
 * Rejects leading zeros in IPv4 octets or prefix lengths, whitespace, zone IDs,
 * and out-of-range prefixes. When `{ strict: true }`, also rejects CIDRs with
 * non-zero host bits.
 *
 * @param {string} cidr
 * @param {ParseCidrOptions} [options]
 * @returns {Cidr}
 */
export function parseCidr(cidr, options) {
  if (typeof cidr !== 'string') {
    throw new IpError('invalid-cidr', 'Invalid CIDR notation')
  }
  const slash = cidr.indexOf('/')
  if (slash <= 0 || cidr.indexOf('/', slash + 1) !== -1) {
    throw new IpError('invalid-cidr', 'Invalid CIDR notation')
  }

  const strict = options?.strict === true
  const colon = cidr.indexOf(':')

  if (colon !== -1 && colon < slash) {
    const prefix = parsePrefixRaw(cidr, slash + 1, cidr.length, 128)
    if (prefix === -1) {
      throw new IpError('invalid-cidr', 'Invalid IPv6 CIDR prefix length')
    }
    if (!parseIpv6Raw(cidr, 0, slash, SCRATCH_GROUPS)) {
      throw new IpError('invalid-cidr', 'Invalid IPv6 CIDR address')
    }
    const ip = groupsToBigInt(SCRATCH_GROUPS)
    const mask = ipv6Mask(prefix)
    const network = ip & mask
    if (strict && network !== ip) {
      throw new IpError('invalid-cidr', 'CIDR contains non-zero host bits')
    }
    const last = network | (MAX_UINT128 ^ mask)
    const size = 1n << BigInt(128 - prefix)
    return {
      version: 6,
      ip,
      prefix,
      network,
      first: network,
      last,
      mask,
      size,
    }
  }

  const prefix = parsePrefixRaw(cidr, slash + 1, cidr.length, 32)
  if (prefix === -1) {
    throw new IpError('invalid-cidr', 'Invalid IPv4 CIDR prefix length')
  }
  const ip = parseIpv4Raw(cidr, 0, slash)
  if (ip === -1) {
    throw new IpError('invalid-cidr', 'Invalid IPv4 CIDR address')
  }
  const mask = ipv4Mask(prefix)
  const network = (ip & mask) >>> 0
  if (strict && network !== ip) {
    throw new IpError('invalid-cidr', 'CIDR contains non-zero host bits')
  }
  const broadcast = (network | (~mask >>> 0)) >>> 0
  const size = prefix === 0 ? 0x100000000 : (1 << (32 - prefix)) >>> 0
  return {
    version: 4,
    ip,
    prefix,
    network,
    broadcast,
    first: network,
    last: broadcast,
    mask,
    size,
  }
}

/**
 * Format a {@link Cidr} (or CIDR string) into canonical network notation with
 * host bits zeroed (e.g. `'192.168.1.0/24'`, `'2001:db8::/32'`).
 *
 * @param {Cidr | string} cidr
 * @returns {string}
 */
export function formatCidr(cidr) {
  const parsed = typeof cidr === 'string' ? parseCidr(cidr) : cidr
  if (!isCidrObject(parsed)) {
    throw new IpError('invalid-cidr', 'Invalid CIDR value')
  }
  if (parsed.version === 4) {
    if (
      !Number.isInteger(parsed.prefix) ||
      parsed.prefix < 0 ||
      parsed.prefix > 32
    ) {
      throw new IpError('invalid-cidr', 'Invalid IPv4 CIDR prefix length')
    }
    return `${formatUint32ToIpv4(parsed.network >>> 0)}/${parsed.prefix}`
  }
  if (
    !Number.isInteger(parsed.prefix) ||
    parsed.prefix < 0 ||
    parsed.prefix > 128
  ) {
    throw new IpError('invalid-cidr', 'Invalid IPv6 CIDR prefix length')
  }
  bigIntToGroups(parsed.network, SCRATCH_GROUPS)
  return `${formatGroupsToIpv6(SCRATCH_GROUPS, true)}/${parsed.prefix}`
}

/**
 * Normalize a CIDR string by zeroing host bits and applying canonical IPv4 or
 * RFC 5952 IPv6 formatting.
 *
 * @param {string | Cidr} cidr
 * @returns {string}
 */
export function normalizeCidr(cidr) {
  return formatCidr(cidr)
}

/**
 * Compare the top `prefix` bits of two 4-word IPv6 addresses.
 *
 * @param {number} a0
 * @param {number} a1
 * @param {number} a2
 * @param {number} a3
 * @param {number} b0
 * @param {number} b1
 * @param {number} b2
 * @param {number} b3
 * @param {number} prefix
 * @returns {boolean}
 */
function ipv6PrefixEquals(a0, a1, a2, a3, b0, b1, b2, b3, prefix) {
  if (prefix === 0) {
    return true
  }
  if (prefix <= 32) {
    const m = (0xffffffff << (32 - prefix)) >>> 0
    return ((a0 ^ b0) & m) === 0
  }
  if (a0 !== b0) {
    return false
  }
  if (prefix <= 64) {
    const m = (0xffffffff << (64 - prefix)) >>> 0
    return ((a1 ^ b1) & m) === 0
  }
  if (a1 !== b1) {
    return false
  }
  if (prefix <= 96) {
    const m = (0xffffffff << (96 - prefix)) >>> 0
    return ((a2 ^ b2) & m) === 0
  }
  if (a2 !== b2) {
    return false
  }
  const m = (0xffffffff << (128 - prefix)) >>> 0
  return ((a3 ^ b3) & m) === 0
}

/**
 * Return `true` if `cidr` contains `target` (an IP string, packed IP integer,
 * `Uint8Array`, or another CIDR).
 *
 * Cross-version checks (IPv4 vs IPv6) strictly validate both arguments and
 * return `false`.
 *
 * @param {string | Cidr} cidr
 * @param {string | number | bigint | Uint8Array | Cidr} target
 * @returns {boolean}
 */
export function cidrContains(cidr, target) {
  // Zero-allocation fast path for string CIDR + string IP
  if (typeof cidr === 'string' && typeof target === 'string') {
    const slash = cidr.indexOf('/')
    if (slash <= 0 || cidr.indexOf('/', slash + 1) !== -1) {
      throw new IpError('invalid-cidr', 'Invalid CIDR notation')
    }
    if (!target.includes('/')) {
      const cidrColon = cidr.indexOf(':')
      const cidrIsV6 = cidrColon !== -1 && cidrColon < slash
      const targetIsV6 = target.includes(':')

      if (!cidrIsV6) {
        const prefix = parsePrefixRaw(cidr, slash + 1, cidr.length, 32)
        const netIp = parseIpv4Raw(cidr, 0, slash)
        if (prefix === -1 || netIp === -1) {
          throw new IpError('invalid-cidr', 'Invalid IPv4 CIDR')
        }
        if (targetIsV6) {
          if (!parseIpv6Raw(target, 0, target.length, SCRATCH_GROUPS)) {
            throw new IpError('invalid-ip', 'Invalid IP address')
          }
          return false
        }
        const tIp = parseIpv4Raw(target, 0, target.length)
        if (tIp === -1) {
          throw new IpError('invalid-ip', 'Invalid IP address')
        }
        const mask = ipv4Mask(prefix)
        return ((tIp ^ netIp) & mask) === 0
      }

      const prefix = parsePrefixRaw(cidr, slash + 1, cidr.length, 128)
      if (prefix === -1 || !parseIpv6Raw(cidr, 0, slash, SCRATCH_GROUPS)) {
        throw new IpError('invalid-cidr', 'Invalid IPv6 CIDR')
      }
      const c0 = ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0
      const c1 = ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0
      const c2 = ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0
      const c3 = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0

      if (!targetIsV6) {
        if (parseIpv4Raw(target, 0, target.length) === -1) {
          throw new IpError('invalid-ip', 'Invalid IP address')
        }
        return false
      }
      if (!parseIpv6Raw(target, 0, target.length, SCRATCH_GROUPS)) {
        throw new IpError('invalid-ip', 'Invalid IP address')
      }
      const t0 = ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0
      const t1 = ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0
      const t2 = ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0
      const t3 = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
      return ipv6PrefixEquals(c0, c1, c2, c3, t0, t1, t2, t3, prefix)
    }
  }

  const outer = typeof cidr === 'string' ? parseCidr(cidr) : cidr
  if (!isCidrObject(outer)) {
    throw new IpError('invalid-cidr', 'Invalid CIDR value')
  }

  // Target is another CIDR
  if (
    isCidrObject(target) ||
    (typeof target === 'string' && target.includes('/'))
  ) {
    const inner = typeof target === 'string' ? parseCidr(target) : target
    if (outer.version !== inner.version) {
      return false
    }
    return (
      outer.prefix <= inner.prefix &&
      inner.first >= outer.first &&
      inner.last <= outer.last
    )
  }

  // Target is a single IP
  if (typeof target === 'string') {
    if (target.includes(':')) {
      if (!parseIpv6Raw(target, 0, target.length, SCRATCH_GROUPS)) {
        throw new IpError('invalid-ip', 'Invalid IP address')
      }
      if (outer.version !== 6) {
        return false
      }
      const val = groupsToBigInt(SCRATCH_GROUPS)
      return (val & outer.mask) === outer.network
    }
    const v4 = parseIpv4Raw(target, 0, target.length)
    if (v4 === -1) {
      throw new IpError('invalid-ip', 'Invalid IP address')
    }
    if (outer.version !== 4) {
      return false
    }
    return ((v4 ^ outer.network) & outer.mask) === 0
  }

  if (typeof target === 'number') {
    if (!Number.isInteger(target) || target < 0 || target > 0xffffffff) {
      throw new IpError('invalid-ipv4', 'Invalid IPv4 integer value')
    }
    return (
      outer.version === 4 &&
      (((target >>> 0) ^ outer.network) & outer.mask) === 0
    )
  }

  if (typeof target === 'bigint') {
    if (target < 0n || target > MAX_UINT128) {
      throw new IpError('invalid-ipv6', 'Invalid IPv6 bigint value')
    }
    return outer.version === 6 && (target & outer.mask) === outer.network
  }

  if (target instanceof Uint8Array) {
    if (target.length === 4) {
      if (outer.version !== 4) {
        return false
      }
      const v4 =
        ((target[0] << 24) |
          (target[1] << 16) |
          (target[2] << 8) |
          target[3]) >>>
        0
      return ((v4 ^ outer.network) & outer.mask) === 0
    }
    if (target.length === 16) {
      if (outer.version !== 6) {
        return false
      }
      for (let i = 0; i < 8; i++) {
        const o = i * 2
        SCRATCH_GROUPS[i] = (target[o] << 8) | target[o + 1]
      }
      return (groupsToBigInt(SCRATCH_GROUPS) & outer.mask) === outer.network
    }
    throw new IpError('invalid-length', 'IP byte length must be 4 or 16')
  }

  throw new IpError('invalid-ip', 'Invalid IP address')
}

/**
 * Return `true` if two CIDR blocks share at least one address.
 *
 * @param {string | Cidr} a
 * @param {string | Cidr} b
 * @returns {boolean}
 */
export function cidrOverlaps(a, b) {
  const ca = typeof a === 'string' ? parseCidr(a) : a
  const cb = typeof b === 'string' ? parseCidr(b) : b
  if (!isCidrObject(ca) || !isCidrObject(cb)) {
    throw new IpError('invalid-cidr', 'Invalid CIDR value')
  }
  if (ca.version !== cb.version) {
    return false
  }
  return ca.first <= cb.last && cb.first <= ca.last
}

/**
 * Compute bit length of a positive `bigint` (`n > 0n`).
 *
 * @param {bigint} n
 * @returns {number}
 */
function bigIntBitLength(n) {
  let bits = 0
  let x = n
  while (x >= 0x100000000n) {
    x >>= 32n
    bits += 32
  }
  return bits + 32 - Math.clz32(Number(x))
}

/**
 * Merge overlapping and adjacent CIDR blocks into a minimal, sorted,
 * non-overlapping list of canonical CIDR strings.
 *
 * IPv4 CIDRs are returned first (sorted ascending), followed by IPv6 CIDRs
 * (sorted ascending).
 *
 * @param {Iterable<string | Cidr>} cidrs
 * @returns {string[]}
 */
export function mergeCidrs(cidrs) {
  /** @type {Array<{ first: number, last: number }>} */
  const v4Ranges = []
  /** @type {Array<{ first: bigint, last: bigint }>} */
  const v6Ranges = []

  for (const item of cidrs) {
    const parsed = typeof item === 'string' ? parseCidr(item) : item
    if (!isCidrObject(parsed)) {
      throw new IpError('invalid-cidr', 'Invalid CIDR value')
    }
    if (parsed.version === 4) {
      v4Ranges.push({ first: parsed.first, last: parsed.last })
    } else {
      v6Ranges.push({ first: parsed.first, last: parsed.last })
    }
  }

  /** @type {string[]} */
  const result = []

  if (v4Ranges.length > 0) {
    v4Ranges.sort((a, b) => a.first - b.first || b.last - a.last)
    /** @type {Array<{ first: number, last: number }>} */
    const merged = [v4Ranges[0]]
    for (let i = 1; i < v4Ranges.length; i++) {
      const cur = merged[merged.length - 1]
      const next = v4Ranges[i]
      if (next.first <= cur.last + 1) {
        if (next.last > cur.last) {
          cur.last = next.last
        }
      } else {
        merged.push(next)
      }
    }

    for (const range of merged) {
      let start = range.first
      const end = range.last
      while (start <= end) {
        const tz = start === 0 ? 32 : 31 - Math.clz32((start & -start) >>> 0)
        const remaining = end - start + 1
        const maxSpanBits =
          remaining === 0x100000000 ? 32 : 31 - Math.clz32(remaining)
        const bits = Math.min(tz, maxSpanBits)
        const prefix = 32 - bits
        result.push(`${formatUint32ToIpv4(start)}/${prefix}`)
        start += bits === 32 ? 0x100000000 : (1 << bits) >>> 0
      }
    }
  }

  if (v6Ranges.length > 0) {
    v6Ranges.sort((a, b) => {
      if (a.first < b.first) {
        return -1
      }
      if (a.first > b.first) {
        return 1
      }
      if (a.last > b.last) {
        return -1
      }
      if (a.last < b.last) {
        return 1
      }
      return 0
    })

    /** @type {Array<{ first: bigint, last: bigint }>} */
    const merged = [v6Ranges[0]]
    for (let i = 1; i < v6Ranges.length; i++) {
      const cur = merged[merged.length - 1]
      const next = v6Ranges[i]
      if (next.first <= cur.last + 1n) {
        if (next.last > cur.last) {
          cur.last = next.last
        }
      } else {
        merged.push(next)
      }
    }

    for (const range of merged) {
      let start = range.first
      const end = range.last
      while (start <= end) {
        const tz = start === 0n ? 128 : bigIntBitLength(start & -start) - 1
        const maxSpanBits = bigIntBitLength(end - start + 1n) - 1
        const bits = Math.min(tz, maxSpanBits)
        const prefix = 128 - bits
        bigIntToGroups(start, SCRATCH_GROUPS)
        result.push(`${formatGroupsToIpv6(SCRATCH_GROUPS, true)}/${prefix}`)
        start += 1n << BigInt(bits)
      }
    }
  }

  return result
}

/**
 * Convert an IPv4 or IPv6 address (`string` or 4/16-byte `Uint8Array`) into its
 * reverse-DNS PTR domain name (`.in-addr.arpa` per RFC 1035 §3.5 or
 * `.ip6.arpa` per RFC 3596 §2.5).
 *
 * @param {string | Uint8Array} ip
 * @returns {string}
 */
export function ipToReverseDns(ip) {
  if (typeof ip === 'string') {
    if (ip.includes(':')) {
      if (!parseIpv6Raw(ip, 0, ip.length, SCRATCH_GROUPS)) {
        throw new IpError('invalid-ipv6', 'Invalid IPv6 address')
      }
      return groupsToIp6Arpa(SCRATCH_GROUPS)
    }
    const v4 = parseIpv4Raw(ip, 0, ip.length)
    if (v4 === -1) {
      throw new IpError('invalid-ip', 'Invalid IP address')
    }
    return `${OCTET_STR[v4 & 0xff]}.${OCTET_STR[(v4 >>> 8) & 0xff]}.${OCTET_STR[(v4 >>> 16) & 0xff]}.${OCTET_STR[(v4 >>> 24) & 0xff]}.in-addr.arpa`
  }

  if (ip instanceof Uint8Array) {
    if (ip.length === 4) {
      return `${OCTET_STR[ip[3]]}.${OCTET_STR[ip[2]]}.${OCTET_STR[ip[1]]}.${OCTET_STR[ip[0]]}.in-addr.arpa`
    }
    if (ip.length === 16) {
      for (let i = 0; i < 8; i++) {
        const o = i * 2
        SCRATCH_GROUPS[i] = (ip[o] << 8) | ip[o + 1]
      }
      return groupsToIp6Arpa(SCRATCH_GROUPS)
    }
    throw new IpError('invalid-length', 'IP byte length must be 4 or 16')
  }

  throw new IpError('invalid-ip', 'Invalid IP address')
}

/**
 * Format 8 16-bit big-endian groups as a 32-nibble `.ip6.arpa` domain name.
 *
 * @param {Uint16Array} groups
 * @returns {string}
 */
function groupsToIp6Arpa(groups) {
  let out = ''
  for (let i = 7; i >= 0; i--) {
    const g = groups[i]
    out += `${HEX_CHAR[g & 0xf]}.${HEX_CHAR[(g >>> 4) & 0xf]}.${HEX_CHAR[(g >>> 8) & 0xf]}.${HEX_CHAR[(g >>> 12) & 0xf]}.`
  }
  return `${out}ip6.arpa`
}

/**
 * Parse a reverse-DNS PTR domain name (`.in-addr.arpa` or `.ip6.arpa`, with
 * optional trailing root dot, case-insensitive) back into a canonical IPv4 or
 * RFC 5952 IPv6 address string.
 *
 * @param {string} domain
 * @returns {string}
 */
export function reverseDnsToIp(domain) {
  if (typeof domain !== 'string' || domain.length === 0) {
    throw new IpError('invalid-reverse-dns', 'Invalid reverse DNS domain')
  }
  const normalized = domain.endsWith('.')
    ? domain.slice(0, -1).toLowerCase()
    : domain.toLowerCase()

  if (normalized.endsWith('.in-addr.arpa')) {
    const prefix = normalized.slice(0, -13)
    const v4 = parseIpv4Raw(prefix, 0, prefix.length)
    if (v4 === -1) {
      throw new IpError(
        'invalid-reverse-dns',
        'Invalid in-addr.arpa reverse DNS domain'
      )
    }
    return `${OCTET_STR[v4 & 0xff]}.${OCTET_STR[(v4 >>> 8) & 0xff]}.${OCTET_STR[(v4 >>> 16) & 0xff]}.${OCTET_STR[(v4 >>> 24) & 0xff]}`
  }

  if (normalized.endsWith('.ip6.arpa')) {
    const prefix = normalized.slice(0, -9)
    // Exact 32 hex nibbles separated by 31 dots => 63 characters
    if (prefix.length !== 63) {
      throw new IpError(
        'invalid-reverse-dns',
        'Invalid ip6.arpa reverse DNS domain'
      )
    }
    for (let g = 0; g < 8; g++) {
      let val = 0
      const base = (7 - g) * 8
      for (let n = 3; n >= 0; n--) {
        const idx = base + n * 2
        if (idx + 1 < 63 && prefix.charCodeAt(idx + 1) !== 0x2e) {
          throw new IpError(
            'invalid-reverse-dns',
            'Invalid ip6.arpa reverse DNS domain'
          )
        }
        const c = prefix.charCodeAt(idx)
        const hv = c < 128 ? HEX_TABLE[c] : -1
        if (hv === -1) {
          throw new IpError(
            'invalid-reverse-dns',
            'Invalid ip6.arpa reverse DNS domain'
          )
        }
        val = (val << 4) | hv
      }
      SCRATCH_GROUPS[g] = val
    }
    return formatGroupsToIpv6(SCRATCH_GROUPS, true)
  }

  throw new IpError('invalid-reverse-dns', 'Invalid reverse DNS domain')
}
