/**
 * DNS wire-format constants and lookup tables (RFC 1035, 6891, 8659, 9460).
 *
 * @module
 */

import { DnsError } from './errors.js'

/**
 * @import {
 *   DnsErrorCode,
 *   OpcodeName,
 *   RcodeName,
 *   RecordClassName,
 *   RecordTypeName,
 *   SvcParamKeyName,
 * } from './types.js'
 */

/**
 * Invert a `name -> code` table into a frozen `code -> name` record.
 *
 * @template {string} K
 * @param {Readonly<Record<K, number>>} map
 * @returns {Readonly<Record<number, K>>}
 */
function invert(map) {
  /** @type {Record<number, K>} */
  const out = {}
  for (const [k, v] of Object.entries(map)) {
    out[/** @type {number} */ (v)] = /** @type {K} */ (k)
  }
  return Object.freeze(out)
}

/**
 * Build a dense array lookup table for O(1) numeric-to-name resolution.
 *
 * @template {string} K
 * @param {Readonly<Record<K, number>>} map
 * @param {number} size
 * @returns {(K | undefined)[]}
 */
function toDenseTable(map, size) {
  /** @type {(K | undefined)[]} */
  const table = new Array(size)
  for (const [k, v] of Object.entries(map)) {
    table[/** @type {number} */ (v)] = /** @type {K} */ (k)
  }
  return table
}

/**
 * Assert an unsigned integer within `[0, max]`.
 *
 * @param {unknown} v
 * @param {number} max
 * @param {string} label
 * @returns {number}
 */
export function assertUint(v, max, label) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) {
    throw new DnsError('ERR_DNS_INVALID_RDATA', `Invalid ${label}`)
  }
  return v
}

/**
 * Resolve a known enum name or numeric code safely (prototype-safe).
 *
 * @param {Readonly<Record<string, number>>} table
 * @param {unknown} value
 * @param {number} max
 * @param {DnsErrorCode} errCode
 * @param {string} label
 * @returns {number}
 */
export function resolveEnum(table, value, max, errCode, label) {
  if (typeof value === 'number') {
    return assertUint(value, max, label)
  }
  if (typeof value === 'string' && Object.hasOwn(table, value)) {
    return table[value]
  }
  throw new DnsError(errCode, `Unknown ${label}`)
}

/** DNS header flag bitmasks (RFC 1035 §4.1.1, RFC 4035). */
export const FLAGS = Object.freeze({
  QR: 0x8000,
  AA: 0x0400,
  TC: 0x0200,
  RD: 0x0100,
  RA: 0x0080,
  Z: 0x0040,
  AD: 0x0020,
  CD: 0x0010,
})

/**
 * DNS Resource Record type codes.
 *
 * @type {Readonly<Record<RecordTypeName, number>>}
 */
export const RECORD_TYPE = Object.freeze({
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  NAPTR: 35,
  OPT: 41,
  DS: 43,
  SSHFP: 44,
  RRSIG: 46,
  NSEC: 47,
  DNSKEY: 48,
  NSEC3: 50,
  NSEC3PARAM: 51,
  TLSA: 52,
  SVCB: 64,
  HTTPS: 65,
  IXFR: 251,
  AXFR: 252,
  ANY: 255,
  CAA: 257,
})

export const RECORD_TYPE_NAME = invert(RECORD_TYPE)
const TYPE_NAME_TABLE = toDenseTable(RECORD_TYPE, 258)

/**
 * @param {number} code
 * @returns {RecordTypeName | number}
 */
export function typeCodeToName(code) {
  return (code <= 257 ? TYPE_NAME_TABLE[code] : undefined) ?? code
}

/**
 * DNS Class codes (RFC 1035 §3.2.4, RFC 2136).
 *
 * @type {Readonly<Record<RecordClassName, number>>}
 */
export const RECORD_CLASS = Object.freeze({
  IN: 1,
  CS: 2,
  CH: 3,
  HS: 4,
  NONE: 254,
  ANY: 255,
})

export const RECORD_CLASS_NAME = invert(RECORD_CLASS)

/**
 * @param {number} code
 * @returns {RecordClassName | number}
 */
export function classCodeToName(code) {
  return code === 1 ? 'IN' : (RECORD_CLASS_NAME[code] ?? code)
}

/**
 * DNS RCODE values (4-bit header + 12-bit EDNS0 extended RCODEs).
 *
 * @type {Readonly<Record<RcodeName, number>>}
 */
export const RCODE = Object.freeze({
  NOERROR: 0,
  FORMERR: 1,
  SERVFAIL: 2,
  NXDOMAIN: 3,
  NOTIMP: 4,
  REFUSED: 5,
  YXDOMAIN: 6,
  YXRRSET: 7,
  NXRRSET: 8,
  NOTAUTH: 9,
  NOTZONE: 10,
  DSOTYPENI: 11,
  BADVERS: 16,
  BADKEY: 17,
  BADTIME: 18,
  BADMODE: 19,
  BADNAME: 20,
  BADALG: 21,
  BADTRUNC: 22,
  BADCOOKIE: 23,
})

export const RCODE_NAME = invert(RCODE)
const RCODE_NAME_TABLE = toDenseTable(RCODE, 24)

/**
 * @param {number} code
 * @returns {RcodeName | number}
 */
export function rcodeCodeToName(code) {
  return (code <= 23 ? RCODE_NAME_TABLE[code] : undefined) ?? code
}

/**
 * DNS OPCODE values (RFC 1035, 1996, 2136, 8490).
 *
 * @type {Readonly<Record<OpcodeName, number>>}
 */
export const OPCODE = Object.freeze({
  QUERY: 0,
  IQUERY: 1,
  STATUS: 2,
  NOTIFY: 4,
  UPDATE: 5,
  DSO: 6,
})

export const OPCODE_NAME = invert(OPCODE)

/**
 * @param {number} code
 * @returns {OpcodeName | number}
 */
export function opcodeCodeToName(code) {
  return code === 0 ? 'QUERY' : (OPCODE_NAME[code] ?? code)
}

/** Well-known EDNS0 OPT option codes (RFC 6891, 7871, 7873, 7830, 8914). */
export const EDNS_OPTION = Object.freeze({
  LLQ: 1,
  UL: 2,
  NSID: 3,
  DAU: 5,
  DHU: 6,
  N3U: 7,
  CLIENT_SUBNET: 8,
  EXPIRE: 9,
  COOKIE: 10,
  TCP_KEEPALIVE: 11,
  PADDING: 12,
  CHAIN: 13,
  KEY_TAG: 14,
  EXTENDED_DNS_ERROR: 15,
})

/**
 * Well-known SVCB / HTTPS SvcParamKey numbers (RFC 9460 & RFC 9461).
 *
 * @type {Readonly<Record<SvcParamKeyName, number>>}
 */
export const SVCB_PARAM = Object.freeze({
  mandatory: 0,
  alpn: 1,
  'no-default-alpn': 2,
  port: 3,
  ipv4hint: 4,
  ech: 5,
  ipv6hint: 6,
  dohpath: 7,
})

export const SVCB_PARAM_NAME = invert(SVCB_PARAM)
const SVCB_PARAM_TABLE = toDenseTable(SVCB_PARAM, 8)

/**
 * @param {number} code
 * @returns {SvcParamKeyName | number}
 */
export function svcParamCodeToName(code) {
  return (code <= 7 ? SVCB_PARAM_TABLE[code] : undefined) ?? code
}
