/**
 * `iso-ip-codec`: Fast, strict, zero-dependency, SSRF-hardened isomorphic
 * IPv4/IPv6 codec, canonical formatter, and address classifier.
 *
 * @module
 */

import { IpError } from './errors.js'
import {
  assertValidZoneIdSlice,
  bigIntToGroups,
  formatGroupsToIpv6,
  formatUint32ToIpv4,
  groupsToBigInt,
  MAX_UINT128,
  parseIpv4Raw,
  parseIpv6Raw,
  parseIpv6WithZone,
  resolveIpv6End,
  SCRATCH_GROUPS,
} from './internal.js'
import { decodeIp, decodeIpv4, decodeIpv6 } from './wire.js'

/**
 * @import {
 *   FormatIpv6Options,
 *   ParsedIp,
 *   ParseIpOptions,
 * } from './types.js'
 */

export {
  classifyIp,
  classifyIpv4,
  classifyIpv6,
  isPrivate,
  isPublic,
  isSpecialUse,
  unwrapIpv4Mapped,
} from './classify.js'
export { IpError } from './errors.js'
export {
  decodeIp,
  decodeIpv4,
  decodeIpv6,
  encodeIp,
  encodeIpv4,
  encodeIpv6,
  readIp,
  readIpv4,
  readIpv6,
  writeIp,
  writeIpv4,
  writeIpv6,
} from './wire.js'

/**
 * Parse a strict dotted-quad IPv4 string into an unsigned 32-bit integer
 * (`0..4294967295`).
 *
 * @param {string} ip
 * @returns {number}
 */
export function parseIpv4(ip) {
  if (typeof ip !== 'string') {
    throw new IpError('ERR_IP_INVALID_IPV4', 'Invalid IPv4 address')
  }
  const v4 = parseIpv4Raw(ip, 0, ip.length)
  if (v4 === -1) {
    throw new IpError('ERR_IP_INVALID_IPV4', 'Invalid IPv4 address')
  }
  return v4
}

/**
 * Parse a strict RFC 4291 IPv6 string into an unsigned 128-bit `bigint`
 * (`0n..(2n ** 128n - 1n)`). Rejects zone IDs unless `{ allowZoneId: true }`.
 *
 * @param {string} ip
 * @param {ParseIpOptions} [options]
 * @returns {bigint}
 */
export function parseIpv6(ip, options) {
  if (typeof ip !== 'string') {
    throw new IpError('ERR_IP_INVALID_IPV6', 'Invalid IPv6 address')
  }
  parseIpv6WithZone(ip, options?.allowZoneId === true, SCRATCH_GROUPS)
  return groupsToBigInt(SCRATCH_GROUPS)
}

/**
 * Parse a strict IPv4 or IPv6 string into a discriminated {@link ParsedIp}.
 *
 * @param {string} ip
 * @param {ParseIpOptions} [options]
 * @returns {ParsedIp}
 */
export function parseIp(ip, options) {
  if (typeof ip !== 'string') {
    throw new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
  }
  if (ip.includes(':')) {
    const end = parseIpv6WithZone(
      ip,
      options?.allowZoneId === true,
      SCRATCH_GROUPS
    )
    const value = groupsToBigInt(SCRATCH_GROUPS)
    return end < ip.length
      ? { version: 6, value, zoneId: ip.slice(end + 1) }
      : { version: 6, value }
  }
  const v4 = parseIpv4Raw(ip, 0, ip.length)
  if (v4 === -1) {
    throw new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
  }
  return { version: 4, value: v4 }
}

/**
 * Return `true` if `ip` is a strict dotted-quad IPv4 address string.
 *
 * @param {unknown} ip
 * @returns {ip is string}
 */
export function isIpv4(ip) {
  return typeof ip === 'string' && parseIpv4Raw(ip, 0, ip.length) !== -1
}

/**
 * Return `true` if `ip` is a strict RFC 4291 IPv6 address string.
 *
 * @param {unknown} ip
 * @param {ParseIpOptions} [options]
 * @returns {ip is string}
 */
export function isIpv6(ip, options) {
  if (typeof ip !== 'string') {
    return false
  }
  if (parseIpv6Raw(ip, 0, ip.length, SCRATCH_GROUPS)) {
    return true
  }
  if (options?.allowZoneId !== true) {
    return false
  }
  try {
    const end = resolveIpv6End(ip, true)
    return end < ip.length && parseIpv6Raw(ip, 0, end, SCRATCH_GROUPS)
  } catch {
    return false
  }
}

/**
 * Return `true` if `ip` is a strict IPv4 or IPv6 address string.
 *
 * @param {unknown} ip
 * @param {ParseIpOptions} [options]
 * @returns {ip is string}
 */
export function isIp(ip, options) {
  if (typeof ip !== 'string') {
    return false
  }
  return ip.includes(':')
    ? isIpv6(ip, options)
    : parseIpv4Raw(ip, 0, ip.length) !== -1
}

/**
 * Format a packed IPv4 address (uint32 `number`, 4-byte `Uint8Array`, or valid
 * IPv4 string) into canonical dotted-quad notation.
 *
 * @param {number | Uint8Array | string} ip
 * @returns {string}
 */
export function formatIpv4(ip) {
  if (typeof ip === 'number') {
    if (!Number.isInteger(ip) || ip < 0 || ip > 0xffffffff) {
      throw new IpError('ERR_IP_INVALID_IPV4', 'Invalid IPv4 integer value')
    }
    return formatUint32ToIpv4(ip >>> 0)
  }
  if (ip instanceof Uint8Array) {
    return decodeIpv4(ip)
  }
  if (typeof ip === 'string') {
    return formatUint32ToIpv4(parseIpv4(ip))
  }
  throw new IpError('ERR_IP_INVALID_IPV4', 'Invalid IPv4 address')
}

/**
 * Format an IPv6 address (`bigint`, 16-byte `Uint8Array`, or IPv6 string) into
 * RFC 5952 canonical notation.
 *
 * @param {bigint | Uint8Array | string} ip
 * @param {FormatIpv6Options & ParseIpOptions} [options]
 * @returns {string}
 */
export function formatIpv6(ip, options) {
  const ipv4Mapped = options?.ipv4Mapped !== false
  if (typeof ip === 'bigint') {
    if (ip < 0n || ip > MAX_UINT128) {
      throw new IpError('ERR_IP_INVALID_IPV6', 'Invalid IPv6 bigint value')
    }
    bigIntToGroups(ip, SCRATCH_GROUPS)
    return formatGroupsToIpv6(SCRATCH_GROUPS, ipv4Mapped)
  }
  if (ip instanceof Uint8Array) {
    return decodeIpv6(ip, options)
  }
  if (typeof ip === 'string') {
    const end = parseIpv6WithZone(
      ip,
      options?.allowZoneId === true,
      SCRATCH_GROUPS
    )
    const formatted = formatGroupsToIpv6(SCRATCH_GROUPS, ipv4Mapped)
    return end < ip.length ? `${formatted}%${ip.slice(end + 1)}` : formatted
  }
  throw new IpError('ERR_IP_INVALID_IPV6', 'Invalid IPv6 address')
}

/**
 * Format a {@link ParsedIp}, `Uint8Array` (4 or 16 bytes), or IP string into
 * canonical notation.
 *
 * @param {ParsedIp | Uint8Array | string} ip
 * @param {FormatIpv6Options & ParseIpOptions} [options]
 * @returns {string}
 */
export function formatIp(ip, options) {
  if (typeof ip === 'string') {
    return ip.includes(':') ? formatIpv6(ip, options) : formatIpv4(ip)
  }
  if (ip instanceof Uint8Array) {
    return decodeIp(ip, options)
  }
  if (ip !== null && typeof ip === 'object') {
    if (ip.version === 4) {
      return formatIpv4(ip.value)
    }
    if (ip.version === 6) {
      const formatted = formatIpv6(ip.value, options)
      if (ip.zoneId !== undefined) {
        if (options?.allowZoneId !== true) {
          throw new IpError(
            'ERR_IP_INVALID_ZONE_ID',
            'IPv6 zone identifiers are disallowed by default'
          )
        }
        if (typeof ip.zoneId !== 'string') {
          throw new IpError(
            'ERR_IP_INVALID_ZONE_ID',
            'Invalid IPv6 zone identifier'
          )
        }
        assertValidZoneIdSlice(ip.zoneId, 0, ip.zoneId.length)
        return `${formatted}%${ip.zoneId}`
      }
      return formatted
    }
  }
  throw new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
}
