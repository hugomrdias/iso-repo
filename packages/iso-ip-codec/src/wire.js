/**
 * Ultra-thin, zero-allocation byte-buffer codecs for IPv4 and IPv6 addresses.
 *
 * Designed for direct use in wire-protocol codecs such as `iso-dns` (`A`,
 * `AAAA`, `SVCB`/`HTTPS` hints, `OPT` ECS) without intermediate array or
 * object allocations on hot paths.
 *
 * @module
 */

import { IpError } from './errors.js'
import {
  assertBufferRange,
  assertExactBuffer,
  bigIntToGroups,
  formatGroupsToIpv6,
  MAX_UINT128,
  OCTET_STR,
  parseIpv4Raw,
  parseIpv6Raw,
  resolveIpv6End,
  SCRATCH_GROUPS,
} from './internal.js'

/**
 * @import { FormatIpv6Options, ParseIpOptions } from './types.js'
 */

export { IpError } from './errors.js'

/**
 * Parse a strict IPv4 string (or unsigned 32-bit integer) and write 4
 * big-endian bytes into `out` starting at `offset`.
 *
 * Returns the number of bytes written (`4`). Performs zero heap allocations.
 *
 * @param {string | number} ip
 * @param {Uint8Array} out
 * @param {number} [offset=0]
 * @returns {number}
 */
export function writeIpv4(ip, out, offset = 0) {
  assertBufferRange(out, offset, 4)

  let v4
  if (typeof ip === 'string') {
    v4 = parseIpv4Raw(ip, 0, ip.length)
    if (v4 === -1) {
      throw new IpError('invalid-ipv4', 'Invalid IPv4 address')
    }
  } else if (
    typeof ip === 'number' &&
    Number.isInteger(ip) &&
    ip >= 0 &&
    ip <= 0xffffffff
  ) {
    v4 = ip >>> 0
  } else {
    throw new IpError('invalid-ipv4', 'Invalid IPv4 address')
  }

  out[offset] = (v4 >>> 24) & 0xff
  out[offset + 1] = (v4 >>> 16) & 0xff
  out[offset + 2] = (v4 >>> 8) & 0xff
  out[offset + 3] = v4 & 0xff
  return 4
}

/**
 * Read 4 wire bytes at `offset` and return a canonical dotted-quad IPv4 string.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @returns {string}
 */
export function readIpv4(bytes, offset = 0) {
  assertBufferRange(bytes, offset, 4)
  return `${OCTET_STR[bytes[offset]]}.${OCTET_STR[bytes[offset + 1]]}.${OCTET_STR[bytes[offset + 2]]}.${OCTET_STR[bytes[offset + 3]]}`
}

/**
 * Encode a strict IPv4 string (or unsigned 32-bit integer) into a new 4-byte
 * `Uint8Array`.
 *
 * @param {string | number} ip
 * @returns {Uint8Array}
 */
export function encodeIpv4(ip) {
  const out = new Uint8Array(4)
  writeIpv4(ip, out, 0)
  return out
}

/**
 * Decode a 4-byte `Uint8Array` into a canonical dotted-quad IPv4 string.
 *
 * Throws `IpError('invalid-length')` if `bytes.length !== 4`. Use
 * {@link readIpv4} to read from an arbitrary offset inside a larger buffer.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function decodeIpv4(bytes) {
  assertExactBuffer(bytes, 4)
  return `${OCTET_STR[bytes[0]]}.${OCTET_STR[bytes[1]]}.${OCTET_STR[bytes[2]]}.${OCTET_STR[bytes[3]]}`
}

/**
 * Parse a strict RFC 4291 IPv6 string (or unsigned 128-bit `bigint`) and write
 * 16 big-endian bytes into `out` starting at `offset`.
 *
 * Returns the number of bytes written (`16`). Performs zero heap allocations on
 * string inputs.
 *
 * @param {string | bigint} ip
 * @param {Uint8Array} out
 * @param {number} [offset=0]
 * @param {ParseIpOptions} [options]
 * @returns {number}
 */
export function writeIpv6(ip, out, offset = 0, options = undefined) {
  assertBufferRange(out, offset, 16)

  if (typeof ip === 'string') {
    const allowZoneId = options?.allowZoneId === true
    if (!parseIpv6Raw(ip, 0, ip.length, SCRATCH_GROUPS)) {
      const end = resolveIpv6End(ip, allowZoneId)
      if (end === ip.length || !parseIpv6Raw(ip, 0, end, SCRATCH_GROUPS)) {
        throw new IpError('invalid-ipv6', 'Invalid IPv6 address')
      }
    }
  } else if (typeof ip === 'bigint' && ip >= 0n && ip <= MAX_UINT128) {
    bigIntToGroups(ip, SCRATCH_GROUPS)
  } else {
    throw new IpError('invalid-ipv6', 'Invalid IPv6 address')
  }

  out[offset] = SCRATCH_GROUPS[0] >>> 8
  out[offset + 1] = SCRATCH_GROUPS[0] & 0xff
  out[offset + 2] = SCRATCH_GROUPS[1] >>> 8
  out[offset + 3] = SCRATCH_GROUPS[1] & 0xff
  out[offset + 4] = SCRATCH_GROUPS[2] >>> 8
  out[offset + 5] = SCRATCH_GROUPS[2] & 0xff
  out[offset + 6] = SCRATCH_GROUPS[3] >>> 8
  out[offset + 7] = SCRATCH_GROUPS[3] & 0xff
  out[offset + 8] = SCRATCH_GROUPS[4] >>> 8
  out[offset + 9] = SCRATCH_GROUPS[4] & 0xff
  out[offset + 10] = SCRATCH_GROUPS[5] >>> 8
  out[offset + 11] = SCRATCH_GROUPS[5] & 0xff
  out[offset + 12] = SCRATCH_GROUPS[6] >>> 8
  out[offset + 13] = SCRATCH_GROUPS[6] & 0xff
  out[offset + 14] = SCRATCH_GROUPS[7] >>> 8
  out[offset + 15] = SCRATCH_GROUPS[7] & 0xff
  return 16
}

/**
 * Read 16 wire bytes at `offset` and return an RFC 5952 canonical IPv6 string.
 *
 * By default (`ipv4Mapped: true`), IPv4-mapped IPv6 addresses (`::ffff:0:0/96`)
 * are formatted with dotted-quad notation (`::ffff:192.0.2.1`) per RFC 5952 §5.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @param {FormatIpv6Options} [options]
 * @returns {string}
 */
export function readIpv6(bytes, offset = 0, options = undefined) {
  assertBufferRange(bytes, offset, 16)
  SCRATCH_GROUPS[0] = (bytes[offset] << 8) | bytes[offset + 1]
  SCRATCH_GROUPS[1] = (bytes[offset + 2] << 8) | bytes[offset + 3]
  SCRATCH_GROUPS[2] = (bytes[offset + 4] << 8) | bytes[offset + 5]
  SCRATCH_GROUPS[3] = (bytes[offset + 6] << 8) | bytes[offset + 7]
  SCRATCH_GROUPS[4] = (bytes[offset + 8] << 8) | bytes[offset + 9]
  SCRATCH_GROUPS[5] = (bytes[offset + 10] << 8) | bytes[offset + 11]
  SCRATCH_GROUPS[6] = (bytes[offset + 12] << 8) | bytes[offset + 13]
  SCRATCH_GROUPS[7] = (bytes[offset + 14] << 8) | bytes[offset + 15]
  return formatGroupsToIpv6(SCRATCH_GROUPS, options?.ipv4Mapped !== false)
}

/**
 * Encode a strict IPv6 string (or unsigned 128-bit `bigint`) into a new 16-byte
 * `Uint8Array`.
 *
 * @param {string | bigint} ip
 * @param {ParseIpOptions} [options]
 * @returns {Uint8Array}
 */
export function encodeIpv6(ip, options) {
  const out = new Uint8Array(16)
  writeIpv6(ip, out, 0, options)
  return out
}

/**
 * Decode a 16-byte `Uint8Array` into an RFC 5952 canonical IPv6 string.
 *
 * Throws `IpError('invalid-length')` if `bytes.length !== 16`. Use
 * {@link readIpv6} to read from an arbitrary offset inside a larger buffer.
 *
 * @param {Uint8Array} bytes
 * @param {FormatIpv6Options} [options]
 * @returns {string}
 */
export function decodeIpv6(bytes, options) {
  assertExactBuffer(bytes, 16)
  for (let i = 0; i < 8; i++) {
    const o = i * 2
    SCRATCH_GROUPS[i] = (bytes[o] << 8) | bytes[o + 1]
  }
  return formatGroupsToIpv6(SCRATCH_GROUPS, options?.ipv4Mapped !== false)
}

/**
 * Parse either a strict IPv4 or IPv6 string and write 4 or 16 big-endian bytes
 * into `out` starting at `offset`.
 *
 * Returns the number of bytes written (`4` for IPv4, `16` for IPv6).
 *
 * @param {string} ip
 * @param {Uint8Array} out
 * @param {number} [offset=0]
 * @param {ParseIpOptions} [options]
 * @returns {number}
 */
export function writeIp(ip, out, offset = 0, options = undefined) {
  if (typeof ip !== 'string') {
    throw new IpError('invalid-ip', 'Invalid IP address')
  }
  if (ip.includes(':')) {
    return writeIpv6(ip, out, offset, options)
  }
  return writeIpv4(ip, out, offset)
}

/**
 * Read either 4 (IPv4) or 16 (IPv6) wire bytes from `bytes` starting at
 * `offset` and return the canonical address string.
 *
 * When `length` is omitted, defaults to `bytes.length - offset`.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @param {number} [length]
 * @param {FormatIpv6Options} [options]
 * @returns {string}
 */
export function readIp(
  bytes,
  offset = 0,
  length = undefined,
  options = undefined
) {
  if (!(bytes instanceof Uint8Array)) {
    throw new IpError('invalid-buffer', 'Expected a Uint8Array')
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > bytes.length) {
    throw new IpError('invalid-buffer', 'Buffer offset out of bounds')
  }
  const len = length === undefined ? bytes.length - offset : length
  if (len === 4) {
    return readIpv4(bytes, offset)
  }
  if (len === 16) {
    return readIpv6(bytes, offset, options)
  }
  throw new IpError('invalid-length', 'IP byte length must be 4 or 16')
}

/**
 * Encode a strict IPv4 or IPv6 string into a new 4-byte or 16-byte `Uint8Array`.
 *
 * @param {string} ip
 * @param {ParseIpOptions} [options]
 * @returns {Uint8Array}
 */
export function encodeIp(ip, options) {
  if (typeof ip !== 'string') {
    throw new IpError('invalid-ip', 'Invalid IP address')
  }
  if (ip.includes(':')) {
    return encodeIpv6(ip, options)
  }
  return encodeIpv4(ip)
}

/**
 * Decode a 4-byte (IPv4) or 16-byte (IPv6) `Uint8Array` into a canonical
 * address string.
 *
 * @param {Uint8Array} bytes
 * @param {FormatIpv6Options} [options]
 * @returns {string}
 */
export function decodeIp(bytes, options) {
  if (!(bytes instanceof Uint8Array)) {
    throw new IpError('invalid-buffer', 'Expected a Uint8Array')
  }
  if (bytes.length === 4) {
    return decodeIpv4(bytes)
  }
  if (bytes.length === 16) {
    return decodeIpv6(bytes, options)
  }
  throw new IpError('invalid-length', 'IP byte length must be 4 or 16')
}
