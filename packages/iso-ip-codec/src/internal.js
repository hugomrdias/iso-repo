/**
 * Zero-allocation internal IPv4/IPv6 parsing and formatting primitives.
 *
 * All hot paths avoid regexes, intermediate arrays, and substring slicing.
 *
 * @module
 */

import { IpError } from './errors.js'

/**
 * ASCII hex digit lookup table (`0..15`, or `-1` for non-hex).
 *
 * @type {Int8Array}
 */
export const HEX_TABLE = /* @__PURE__ */ (() => {
  const table = new Int8Array(128)
  table.fill(-1)
  for (let i = 0; i <= 9; i++) {
    table[0x30 + i] = i
  }
  for (let i = 0; i < 6; i++) {
    table[0x41 + i] = 10 + i
    table[0x61 + i] = 10 + i
  }
  return table
})()

/**
 * Pre-formatted decimal strings for `0..255` to avoid repeated integer-to-string
 * conversions during IPv4 formatting.
 *
 * @type {readonly string[]}
 */
export const OCTET_STR = /* @__PURE__ */ Array.from({ length: 256 }, (_, i) =>
  String(i)
)

/**
 * Lowercase hex digit strings for `0..15`.
 *
 * @type {readonly string[]}
 */
export const HEX_CHAR = /* @__PURE__ */ [
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  'a',
  'b',
  'c',
  'd',
  'e',
  'f',
]

/**
 * Reusable module-level 8-hextet scratch buffer for synchronous, zero-alloc
 * IPv6 parsing and formatting. Safe because JS execution is single-threaded
 * and no function using this buffer yields or invokes user callbacks.
 *
 * @type {Uint16Array}
 */
export const SCRATCH_GROUPS = /* @__PURE__ */ new Uint16Array(8)

/**
 * Reusable 4-word (128-bit) scratch buffer for IPv6 trie operations without
 * allocating `BigInt` values.
 *
 * @type {Uint32Array}
 */
export const SCRATCH_WORDS = /* @__PURE__ */ new Uint32Array(4)

/**
 * Maximum unsigned 128-bit integer (`2^128 - 1`).
 *
 * @type {bigint}
 */
export const MAX_UINT128 = (1n << 128n) - 1n

/**
 * Parse a strict dotted-quad IPv4 slice `str[start..end)` into an unsigned
 * 32-bit integer (`0..4294967295`), or return `-1` if invalid.
 *
 * Rejects leading zeros (`0177.0.0.1`), hex/octal, shorthand (`127.1`),
 * integer form (`2130706433`), whitespace, and out-of-range octets.
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @returns {number}
 */
export function parseIpv4Raw(str, start, end) {
  const len = end - start
  if (len < 7 || len > 15) {
    return -1
  }

  let pos = start
  let result = 0

  for (let octet = 0; octet < 4; octet++) {
    if (pos >= end) {
      return -1
    }
    const c0 = str.charCodeAt(pos)
    if (c0 < 0x30 || c0 > 0x39) {
      return -1
    }
    let val = c0 - 0x30
    pos++

    if (pos < end) {
      const c1 = str.charCodeAt(pos)
      if (c1 !== 0x2e) {
        if (val === 0 || c1 < 0x30 || c1 > 0x39) {
          return -1
        }
        val = val * 10 + (c1 - 0x30)
        pos++

        if (pos < end) {
          const c2 = str.charCodeAt(pos)
          if (c2 !== 0x2e) {
            if (c2 < 0x30 || c2 > 0x39) {
              return -1
            }
            val = val * 10 + (c2 - 0x30)
            if (val > 255) {
              return -1
            }
            pos++
          }
        }
      }
    }

    result = (result << 8) | val

    if (octet < 3) {
      if (pos >= end || str.charCodeAt(pos) !== 0x2e) {
        return -1
      }
      pos++
    } else if (pos !== end) {
      return -1
    }
  }

  return result >>> 0
}

/**
 * Validate an RFC 4007 IPv6 zone identifier slice `str[start..end)`.
 *
 * Throws `IpError('invalid-zone-id', ...)` if empty or containing disallowed
 * characters (control chars, whitespace, `%`, `/`, `[`, `]`, or non-ASCII).
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 */
export function assertValidZoneIdSlice(str, start, end) {
  if (start >= end) {
    throw new IpError('invalid-zone-id', 'Empty IPv6 zone identifier')
  }
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i)
    // Printable ASCII excluding whitespace, '%', '/', '[', ']'
    if (
      c <= 0x20 ||
      c >= 0x7f ||
      c === 0x25 ||
      c === 0x2f ||
      c === 0x5b ||
      c === 0x5d
    ) {
      throw new IpError('invalid-zone-id', 'Invalid IPv6 zone identifier')
    }
  }
}

/**
 * Validate and find the end index before an optional `%zone` suffix.
 *
 * Returns the end index of the IPv6 address part (`start..end`), or throws
 * `IpError('invalid-zone-id', ...)` if `%` is present when disallowed or if
 * the zone identifier is malformed.
 *
 * @param {string} str
 * @param {boolean} allowZoneId
 * @returns {number}
 */
export function resolveIpv6End(str, allowZoneId) {
  const pct = str.indexOf('%')
  if (pct === -1) {
    return str.length
  }
  if (!allowZoneId) {
    throw new IpError(
      'invalid-zone-id',
      'IPv6 zone identifiers are disallowed by default'
    )
  }
  assertValidZoneIdSlice(str, pct + 1, str.length)
  return pct
}

/**
 * Parse a strict RFC 4291 IPv6 slice `str[start..end)` (without zone ID) into
 * 8 16-bit big-endian hextets in `groupsOut`.
 *
 * Returns `true` on success (all 8 elements of `groupsOut` are written), or
 * `false` if malformed. Performs zero heap allocations.
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @param {Uint16Array} groupsOut
 * @returns {boolean}
 */
export function parseIpv6Raw(str, start, end, groupsOut) {
  const len = end - start
  if (len < 2 || len > 45) {
    return false
  }

  let pos = start
  let groupCount = 0
  let compressIdx = -1

  if (str.charCodeAt(pos) === 0x3a) {
    if (str.charCodeAt(pos + 1) !== 0x3a) {
      return false
    }
    compressIdx = 0
    pos += 2
    if (pos === end) {
      groupsOut[0] = 0
      groupsOut[1] = 0
      groupsOut[2] = 0
      groupsOut[3] = 0
      groupsOut[4] = 0
      groupsOut[5] = 0
      groupsOut[6] = 0
      groupsOut[7] = 0
      return true
    }
    if (str.charCodeAt(pos) === 0x3a) {
      return false
    }
  }

  while (pos < end) {
    if (groupCount >= 8) {
      return false
    }

    const groupStart = pos
    let val = 0
    let digits = 0
    let hitDot = false

    while (pos < end) {
      const c = str.charCodeAt(pos)
      if (c === 0x3a) {
        break
      }
      if (c === 0x2e) {
        hitDot = true
        break
      }
      const hv = c < 128 ? HEX_TABLE[c] : -1
      if (hv === -1 || digits === 4) {
        return false
      }
      val = (val << 4) | hv
      digits++
      pos++
    }

    if (hitDot) {
      if (groupCount > 6) {
        return false
      }
      const v4 = parseIpv4Raw(str, groupStart, end)
      if (v4 === -1) {
        return false
      }
      groupsOut[groupCount++] = v4 >>> 16
      groupsOut[groupCount++] = v4 & 0xffff
      pos = end
      break
    }

    if (digits === 0) {
      return false
    }
    groupsOut[groupCount++] = val

    if (pos === end) {
      break
    }

    // Consume ':'
    pos++
    if (pos === end) {
      // Single trailing colon is invalid
      return false
    }
    if (str.charCodeAt(pos) === 0x3a) {
      if (compressIdx !== -1) {
        // Multiple '::' occurrences
        return false
      }
      compressIdx = groupCount
      pos++
      if (pos === end) {
        break
      }
      if (str.charCodeAt(pos) === 0x3a) {
        // Triple colon ':::'
        return false
      }
    }
  }

  if (compressIdx === -1) {
    return groupCount === 8
  }

  // '::' must compress at least one 16-bit group
  if (groupCount >= 8) {
    return false
  }

  const zeros = 8 - groupCount
  for (let i = groupCount - 1; i >= compressIdx; i--) {
    groupsOut[i + zeros] = groupsOut[i]
  }
  for (let i = compressIdx; i < compressIdx + zeros; i++) {
    groupsOut[i] = 0
  }

  return true
}

/**
 * Format an unsigned 32-bit IPv4 integer into dotted-quad notation.
 *
 * @param {number} value
 * @returns {string}
 */
export function formatUint32ToIpv4(value) {
  return `${OCTET_STR[(value >>> 24) & 0xff]}.${OCTET_STR[(value >>> 16) & 0xff]}.${OCTET_STR[(value >>> 8) & 0xff]}.${OCTET_STR[value & 0xff]}`
}

/**
 * Format 8 16-bit hextets into an RFC 5952 canonical IPv6 string.
 *
 * - Lowercase hex with no leading zeros in hextets (RFC 5952 §4.1, §4.3)
 * - Compresses the longest run of `>= 2` zero hextets with leftmost tie-break
 *   (RFC 5952 §4.2)
 * - Uses embedded IPv4 dotted-quad for `::ffff:0:0/96` when `ipv4Mapped` is
 *   `true` (RFC 5952 §5)
 *
 * @param {Uint16Array} groups
 * @param {boolean} ipv4Mapped
 * @returns {string}
 */
export function formatGroupsToIpv6(groups, ipv4Mapped) {
  const g0 = groups[0]
  const g1 = groups[1]
  const g2 = groups[2]
  const g3 = groups[3]
  const g4 = groups[4]
  const g5 = groups[5]
  const g6 = groups[6]
  const g7 = groups[7]

  if (
    ipv4Mapped &&
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0xffff
  ) {
    return `::ffff:${OCTET_STR[g6 >>> 8]}.${OCTET_STR[g6 & 0xff]}.${OCTET_STR[g7 >>> 8]}.${OCTET_STR[g7 & 0xff]}`
  }

  // Find longest consecutive run of zero groups of length >= 2 (leftmost wins ties)
  let bestStart = -1
  let bestLen = 1
  let curStart = -1
  let curLen = 0
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) {
        curStart = i
        curLen = 1
      } else {
        curLen++
      }
      if (curLen > bestLen) {
        bestStart = curStart
        bestLen = curLen
      }
    } else {
      curStart = -1
      curLen = 0
    }
  }

  if (bestLen === 8) {
    return '::'
  }

  if (bestStart === -1) {
    return `${g0.toString(16)}:${g1.toString(16)}:${g2.toString(16)}:${g3.toString(16)}:${g4.toString(16)}:${g5.toString(16)}:${g6.toString(16)}:${g7.toString(16)}`
  }

  let out = ''
  const afterRun = bestStart + bestLen
  for (let i = 0; i < 8; i++) {
    if (i === bestStart) {
      out += '::'
      i = afterRun - 1
      continue
    }
    if (i > 0 && i !== afterRun) {
      out += ':'
    }
    out += groups[i].toString(16)
  }
  return out
}

/**
 * Convert 8 16-bit big-endian groups into an unsigned 128-bit `bigint`.
 *
 * @param {Uint16Array} groups
 * @returns {bigint}
 */
export function groupsToBigInt(groups) {
  const w0 = ((groups[0] << 16) | groups[1]) >>> 0
  const w1 = ((groups[2] << 16) | groups[3]) >>> 0
  const w2 = ((groups[4] << 16) | groups[5]) >>> 0
  const w3 = ((groups[6] << 16) | groups[7]) >>> 0
  return (
    (BigInt(w0) << 96n) | (BigInt(w1) << 64n) | (BigInt(w2) << 32n) | BigInt(w3)
  )
}

/**
 * Load an unsigned 128-bit `bigint` into 8 16-bit big-endian groups.
 *
 * @param {bigint} value
 * @param {Uint16Array} groupsOut
 */
export function bigIntToGroups(value, groupsOut) {
  const w3 = Number(value & 0xffffffffn)
  const w2 = Number((value >> 32n) & 0xffffffffn)
  const w1 = Number((value >> 64n) & 0xffffffffn)
  const w0 = Number((value >> 96n) & 0xffffffffn)
  groupsOut[0] = w0 >>> 16
  groupsOut[1] = w0 & 0xffff
  groupsOut[2] = w1 >>> 16
  groupsOut[3] = w1 & 0xffff
  groupsOut[4] = w2 >>> 16
  groupsOut[5] = w2 & 0xffff
  groupsOut[6] = w3 >>> 16
  groupsOut[7] = w3 & 0xffff
}

/**
 * Validate a `Uint8Array` buffer and byte range `[offset, offset + needed)`.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} needed
 */
export function assertBufferRange(bytes, offset, needed) {
  if (!(bytes instanceof Uint8Array)) {
    throw new IpError('invalid-buffer', 'Expected a Uint8Array')
  }
  if (offset >>> 0 !== offset || offset + needed > bytes.length) {
    throw new IpError('invalid-buffer', 'Buffer offset or length out of bounds')
  }
}

/**
 * Validate an exact-length `Uint8Array` buffer.
 *
 * @param {Uint8Array} bytes
 * @param {number} expectedLength
 */
export function assertExactBuffer(bytes, expectedLength) {
  if (!(bytes instanceof Uint8Array)) {
    throw new IpError('invalid-buffer', 'Expected a Uint8Array')
  }
  if (bytes.length !== expectedLength) {
    throw new IpError(
      'invalid-length',
      `Expected a ${expectedLength}-byte Uint8Array`
    )
  }
}
