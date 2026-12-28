/**
 * Fast Adler-32 checksum (RFC 1950 / zlib) with deferred-modulo chunking,
 * incremental streaming, and O(1) `adler32Combine`.
 *
 * @module
 */

import { hex32 } from './internal/hex.js'
import {
  encodeStringToScratch,
  encodeUtf8,
  encodeUtf8Range,
  SCRATCH,
  SCRATCH_MAX_UTF16_CHUNK,
  safeUtf16ChunkEnd,
} from './internal/utf8.js'

/**
 * @import { Hash32, HashInput } from './types.js'
 */

const MOD_ADLER = 65521

// Largest chunk size that keeps s2 strictly inside 31-bit signed SMI (< 2^31 - 1)
// when every byte is 0xFF and s1/s2 start at 65520:
// 255 * 3850 * 3851 / 2 + 3850 * 65520 + 65520 = 2,142,666,395 < 2,147,483,647.
const NMAX_SMI = 3850

/**
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} adler
 * @returns {number}
 */
function updateBytes(bytes, len, adler) {
  let s1 = adler & 0xffff
  let s2 = (adler >>> 16) & 0xffff
  let i = 0

  while (i < len) {
    const chunkEnd = Math.min(i + NMAX_SMI, len)
    const unrollEnd = chunkEnd - 15

    while (i < unrollEnd) {
      s1 += bytes[i]
      s2 += s1
      s1 += bytes[i + 1]
      s2 += s1
      s1 += bytes[i + 2]
      s2 += s1
      s1 += bytes[i + 3]
      s2 += s1
      s1 += bytes[i + 4]
      s2 += s1
      s1 += bytes[i + 5]
      s2 += s1
      s1 += bytes[i + 6]
      s2 += s1
      s1 += bytes[i + 7]
      s2 += s1
      s1 += bytes[i + 8]
      s2 += s1
      s1 += bytes[i + 9]
      s2 += s1
      s1 += bytes[i + 10]
      s2 += s1
      s1 += bytes[i + 11]
      s2 += s1
      s1 += bytes[i + 12]
      s2 += s1
      s1 += bytes[i + 13]
      s2 += s1
      s1 += bytes[i + 14]
      s2 += s1
      s1 += bytes[i + 15]
      s2 += s1
      i += 16
    }

    while (i < chunkEnd) {
      s1 += bytes[i++]
      s2 += s1
    }

    s1 %= MOD_ADLER
    s2 %= MOD_ADLER
  }

  return ((s2 << 16) | s1) >>> 0
}

/**
 * Stream UTF-8 tail `str[offset..]` into Adler-32 state using `SCRATCH`.
 *
 * @param {string} str
 * @param {number} offset
 * @param {number} adler
 * @returns {number}
 */
function updateUtf8Tail(str, offset, adler) {
  if (offset === 0) {
    const scratchLen = encodeStringToScratch(str)
    if (scratchLen >= 0) return updateBytes(SCRATCH, scratchLen, adler)
  }
  const len = str.length
  let cur = adler
  let pos = offset
  while (pos < len) {
    const end = safeUtf16ChunkEnd(str, pos, SCRATCH_MAX_UTF16_CHUNK)
    const written = encodeUtf8Range(str, pos, end, SCRATCH, 0)
    cur = updateBytes(SCRATCH, written, cur)
    pos = end
  }
  return cur
}

/**
 * Direct inline ASCII fast-path for `adler32`.
 *
 * @param {string} str
 * @param {number} adler
 * @returns {number}
 */
function updateString(str, adler) {
  const len = str.length
  if (len > 512) {
    const bytes = encodeUtf8(str)
    return updateBytes(bytes, bytes.length, adler)
  }
  let s1 = adler & 0xffff
  let s2 = (adler >>> 16) & 0xffff
  let i = 0

  while (i < len) {
    const chunkEnd = Math.min(i + NMAX_SMI, len)
    const unrollEnd = chunkEnd - 7

    while (i < unrollEnd) {
      const c0 = str.charCodeAt(i)
      const c1 = str.charCodeAt(i + 1)
      const c2 = str.charCodeAt(i + 2)
      const c3 = str.charCodeAt(i + 3)
      const c4 = str.charCodeAt(i + 4)
      const c5 = str.charCodeAt(i + 5)
      const c6 = str.charCodeAt(i + 6)
      const c7 = str.charCodeAt(i + 7)
      if ((c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7) > 0x7f) {
        return updateUtf8Tail(
          str,
          i,
          (((s2 % MOD_ADLER) << 16) | (s1 % MOD_ADLER)) >>> 0
        )
      }
      s1 += c0
      s2 += s1
      s1 += c1
      s2 += s1
      s1 += c2
      s2 += s1
      s1 += c3
      s2 += s1
      s1 += c4
      s2 += s1
      s1 += c5
      s2 += s1
      s1 += c6
      s2 += s1
      s1 += c7
      s2 += s1
      i += 8
    }

    while (i < chunkEnd) {
      const c = str.charCodeAt(i)
      if (c > 0x7f) {
        return updateUtf8Tail(
          str,
          i,
          (((s2 % MOD_ADLER) << 16) | (s1 % MOD_ADLER)) >>> 0
        )
      }
      s1 += c
      s2 += s1
      i++
    }

    s1 %= MOD_ADLER
    s2 %= MOD_ADLER
  }

  return ((s2 << 16) | s1) >>> 0
}

/**
 * Compute the Adler-32 checksum of `data` (RFC 1950 / zlib).
 *
 * Pass a previous checksum as `init` to chain chunks without allocating a
 * streaming instance: `sum = adler32(chunk2, sum)`.
 *
 * @param {HashInput} data
 * @param {number} [init=1]
 * @returns {number} Unsigned 32-bit checksum (`0..0xffffffff`).
 */
export function adler32(data, init = 1) {
  if (typeof data === 'string') return updateString(data, init)
  return updateBytes(data, data.length, init)
}

/**
 * Combine two Adler-32 checksums in O(1) time:
 * `adler32Combine(adler32(a), adler32(b), b.length) === adler32(concat(a, b))`.
 *
 * @param {number} adler1
 * @param {number} adler2
 * @param {number} len2 - Byte length of the second buffer.
 * @returns {number} Unsigned 32-bit combined checksum.
 */
export function adler32Combine(adler1, adler2, len2) {
  if (len2 <= 0) return adler1 >>> 0
  const rem = len2 % MOD_ADLER
  let sum1 = adler1 & 0xffff
  let sum2 = (rem * sum1) % MOD_ADLER
  sum1 += (adler2 & 0xffff) + MOD_ADLER - 1
  sum2 +=
    ((adler1 >>> 16) & 0xffff) + ((adler2 >>> 16) & 0xffff) + MOD_ADLER - rem
  if (sum1 >= MOD_ADLER) sum1 -= MOD_ADLER
  if (sum1 >= MOD_ADLER) sum1 -= MOD_ADLER
  if (sum2 >= MOD_ADLER * 2) sum2 -= MOD_ADLER * 2
  if (sum2 >= MOD_ADLER) sum2 -= MOD_ADLER
  return ((sum2 << 16) | sum1) >>> 0
}

/**
 * Incremental streaming Adler-32 hasher.
 *
 * @implements {Hash32}
 */
export class Adler32 {
  #adler = 1
  #init = 1

  /**
   * @param {number} [init=1]
   */
  constructor(init = 1) {
    this.#init = init >>> 0
    this.#adler = this.#init
  }

  /**
   * @param {HashInput} data
   * @returns {this}
   */
  update(data) {
    this.#adler =
      typeof data === 'string'
        ? updateString(data, this.#adler)
        : updateBytes(data, data.length, this.#adler)
    return this
  }

  /**
   * @returns {number}
   */
  digest() {
    return this.#adler >>> 0
  }

  /**
   * @returns {string}
   */
  digestHex() {
    return hex32(this.#adler)
  }

  /**
   * @param {number} [init]
   * @returns {this}
   */
  reset(init) {
    if (init !== undefined) this.#init = init >>> 0
    this.#adler = this.#init
    return this
  }
}
