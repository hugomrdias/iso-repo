// base-x encoding / decoding - Optimized chunked BigInt & divide-and-conquer
// Original Copyright (c) 2018 base-x contributors
// Copyright (c) 2014-2018 The Bitcoin Core developers (base58.cpp)
// Distributed under the MIT software license, see the accompanying
// file LICENSE or http://www.opensource.org/licenses/mit-license.php.

import { isUint8Array } from '../utils.js'
import { HAS_NATIVE_HEX_SUPPORT } from './rfc4648.js'

const HAS_SET_FROM_HEX =
  HAS_NATIVE_HEX_SUPPORT && 'setFromHex' in Uint8Array.prototype

const textDecoder = new TextDecoder()

/** @type {string[]} */
const HEX_TABLE = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0')
)

const HEX_DECODE = new Int8Array(128).fill(-1)
for (let i = 0; i < 10; i++) HEX_DECODE[48 + i] = i
for (let i = 0; i < 6; i++) {
  HEX_DECODE[65 + i] = 10 + i
  HEX_DECODE[97 + i] = 10 + i
}

/**
 * Convert non-empty Uint8Array slice to BigInt via hex parsing.
 *
 * @param {Uint8Array} src
 * @param {number} zeroes
 * @returns {bigint}
 */
function bytesToBigInt(src, zeroes) {
  const slice = zeroes === 0 ? src : src.subarray(zeroes)
  if (HAS_NATIVE_HEX_SUPPORT) {
    return BigInt(`0x${slice.toHex()}`)
  }
  let hex = '0x'
  for (let i = 0; i < slice.length; i++) {
    hex += HEX_TABLE[slice[i]]
  }
  return BigInt(hex)
}

/**
 * Convert positive BigInt to Uint8Array with leading zero bytes.
 *
 * @param {bigint} value
 * @param {number} zeroes
 * @returns {Uint8Array}
 */
function bigIntToBytes(value, zeroes) {
  let hex = value.toString(16)
  if (hex.length & 1) {
    hex = `0${hex}`
  }

  if (zeroes === 0 && HAS_NATIVE_HEX_SUPPORT) {
    return Uint8Array.fromHex(hex)
  }

  const byteLen = hex.length >> 1
  const out = new Uint8Array(zeroes + byteLen)

  if (HAS_SET_FROM_HEX) {
    out.subarray(zeroes).setFromHex(hex)
    return out
  }

  if (HAS_NATIVE_HEX_SUPPORT) {
    out.set(Uint8Array.fromHex(hex), zeroes)
    return out
  }

  for (let i = 0, o = zeroes; i < hex.length; i += 2, o++) {
    out[o] =
      (HEX_DECODE[hex.charCodeAt(i)] << 4) | HEX_DECODE[hex.charCodeAt(i + 1)]
  }
  return out
}

/**
 * Creates an optimized base-x codec using chunked BigInt conversion and
 * divide-and-conquer scaling for large inputs.
 *
 * @param {string} ALPHABET - The alphabet to use for encoding/decoding
 * @returns {{ encode: (source: Uint8Array) => string, decode: (source: string) => Uint8Array, decodeUnsafe: (source: string) => Uint8Array | undefined }}
 *
 * @example
 * ```ts twoslash
 * import { baseX as base } from 'iso-base/bases/basex'
 *
 * const base58 = base('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz')
 * const encoded = base58.encode(new Uint8Array([1, 2, 3]))
 * const decoded = base58.decode(encoded)
 * ```
 */
export function baseX(ALPHABET) {
  const ALPHABET_LENGTH = ALPHABET.length
  if (ALPHABET_LENGTH >= 255) {
    throw new TypeError('Alphabet too long')
  }

  // Build lookup table for decoding and char-code table for fast ASCII encoding
  const BASE_MAP = new Uint8Array(256).fill(255)
  const ALPHABET_CODES = new Uint8Array(ALPHABET_LENGTH)
  let isAscii = true
  for (let i = 0; i < ALPHABET_LENGTH; i++) {
    const xc = ALPHABET.charCodeAt(i)
    if (BASE_MAP[xc] !== 255) {
      throw new TypeError(`${ALPHABET[i]} is ambiguous`)
    }
    BASE_MAP[xc] = i
    ALPHABET_CODES[i] = xc
    if (xc >= 128) {
      isAscii = false
    }
  }

  const BASE = ALPHABET_LENGTH
  const LEADER = ALPHABET.charAt(0)
  const LEADER_CODE = ALPHABET.charCodeAt(0)
  const iFACTOR = Math.log(256) / Math.log(BASE)

  // Largest chunk size k such that BASE ** k <= Number.MAX_SAFE_INTEGER
  let CHUNK_LEN = 0
  let CHUNK_RADIX = 1
  const MAX_CHUNK = Math.floor(Number.MAX_SAFE_INTEGER / BASE)
  while (CHUNK_RADIX <= MAX_CHUNK) {
    CHUNK_RADIX *= BASE
    CHUNK_LEN++
  }
  const CHUNK_RADIX_BIG = BigInt(CHUNK_RADIX)

  // Lazily computed powers: powers[level] = CHUNK_RADIX_BIG ** (2 ** level)
  /** @type {bigint[]} */
  const powers = [CHUNK_RADIX_BIG]

  /**
   * @param {number} level
   * @returns {bigint}
   */
  function getPower(level) {
    while (powers.length <= level) {
      const prev = powers[powers.length - 1]
      powers.push(prev * prev)
    }
    return powers[level]
  }

  /**
   * Write a fixed-width CHUNK_LEN digit group right-to-left into out[pos..pos+CHUNK_LEN-1].
   *
   * @param {number} rem
   * @param {Uint8Array} out
   * @param {number} endPos - Exclusive end index
   */
  function writeFixedChunkAscii(rem, out, endPos) {
    for (let i = endPos - 1, stop = endPos - CHUNK_LEN; i >= stop; i--) {
      const q = Math.floor(rem / BASE)
      out[i] = ALPHABET_CODES[rem - q * BASE]
      rem = q
    }
  }

  /**
   * Format a fixed-width CHUNK_LEN digit group as string (non-ASCII fallback).
   *
   * @param {number} rem
   * @returns {string}
   */
  function formatFixedChunk(rem) {
    let s = ''
    for (let i = 0; i < CHUNK_LEN; i++) {
      const q = Math.floor(rem / BASE)
      s = ALPHABET[rem - q * BASE] + s
      rem = q
    }
    return s
  }

  /**
   * Encode using chunked BigInt divisions (fast for small/medium inputs <= 128B).
   *
   * @param {bigint} value
   * @param {number} zeroes
   * @param {number} remainingBytes
   * @returns {string}
   */
  function encodeChunked(value, zeroes, remainingBytes) {
    if (isAscii) {
      const maxLen = zeroes + ((remainingBytes * iFACTOR + 2) >>> 0)
      const out = new Uint8Array(maxLen)
      let pos = maxLen

      while (value >= CHUNK_RADIX_BIG) {
        const q = value / CHUNK_RADIX_BIG
        const rem = Number(value - q * CHUNK_RADIX_BIG)
        value = q
        writeFixedChunkAscii(rem, out, pos)
        pos -= CHUNK_LEN
      }

      let rem = Number(value)
      while (rem > 0) {
        const q = Math.floor(rem / BASE)
        out[--pos] = ALPHABET_CODES[rem - q * BASE]
        rem = q
      }

      for (let z = 0; z < zeroes; z++) {
        out[--pos] = LEADER_CODE
      }

      return textDecoder.decode(pos === 0 ? out : out.subarray(pos))
    }

    /** @type {string[]} */
    const chunks = []
    while (value >= CHUNK_RADIX_BIG) {
      const q = value / CHUNK_RADIX_BIG
      const rem = Number(value - q * CHUNK_RADIX_BIG)
      value = q
      chunks.push(formatFixedChunk(rem))
    }

    let rem = Number(value)
    let top = ''
    while (rem > 0) {
      const q = Math.floor(rem / BASE)
      top = ALPHABET[rem - q * BASE] + top
      rem = q
    }
    chunks.push(top)
    if (zeroes > 0) {
      chunks.push(LEADER.repeat(zeroes))
    }
    return chunks.reverse().join('')
  }

  /**
   * Encode large inputs (> 128B) using divide-and-conquer BigInt splitting.
   *
   * @param {bigint} value
   * @param {number} zeroes
   * @returns {string}
   */
  function encodeDivideAndConquer(value, zeroes) {
    /** @type {number[]} */
    const numChunks = []

    /**
     * @param {bigint} v
     * @param {number} level
     */
    function splitFixed(v, level) {
      if (level === 0) {
        numChunks.push(Number(v))
        return
      }
      const p = getPower(level - 1)
      const hi = v / p
      const lo = v - hi * p
      splitFixed(hi, level - 1)
      splitFixed(lo, level - 1)
    }

    /**
     * @param {bigint} v
     * @param {number} level
     */
    function split(v, level) {
      if (level === 0) {
        if (v >= CHUNK_RADIX_BIG) {
          const hi = v / CHUNK_RADIX_BIG
          const lo = v - hi * CHUNK_RADIX_BIG
          numChunks.push(Number(hi), Number(lo))
        } else {
          numChunks.push(Number(v))
        }
        return
      }
      const p = getPower(level)
      if (v < p) {
        split(v, level - 1)
        return
      }
      const hi = v / p
      const lo = v - hi * p
      split(hi, level - 1)
      splitFixed(lo, level)
    }

    let level = 0
    while (getPower(level + 1) <= value) {
      level++
    }
    split(value, level)

    if (isAscii) {
      // Compute exact length of leading chunk
      let first = numChunks[0]
      let firstLen = 0
      for (let t = first; t > 0; t = Math.floor(t / BASE)) {
        firstLen++
      }

      const totalLen = zeroes + firstLen + (numChunks.length - 1) * CHUNK_LEN
      const out = new Uint8Array(totalLen)
      out.fill(LEADER_CODE, 0, zeroes)

      let pos = zeroes + firstLen
      for (let i = pos - 1; i >= zeroes; i--) {
        const q = Math.floor(first / BASE)
        out[i] = ALPHABET_CODES[first - q * BASE]
        first = q
      }

      for (let c = 1; c < numChunks.length; c++) {
        pos += CHUNK_LEN
        writeFixedChunkAscii(numChunks[c], out, pos)
      }

      return textDecoder.decode(out)
    }

    const parts = new Array(numChunks.length + (zeroes > 0 ? 1 : 0))
    let idx = 0
    if (zeroes > 0) {
      parts[idx++] = LEADER.repeat(zeroes)
    }

    let first = numChunks[0]
    let top = ''
    while (first > 0) {
      const q = Math.floor(first / BASE)
      top = ALPHABET[first - q * BASE] + top
      first = q
    }
    parts[idx++] = top

    for (let c = 1; c < numChunks.length; c++) {
      parts[idx++] = formatFixedChunk(numChunks[c])
    }
    return parts.join('')
  }

  /**
   * Encodes a Uint8Array to a base-x string
   * @param {Uint8Array} source
   * @returns {string}
   */
  function encode(source) {
    if (!isUint8Array(source)) {
      throw new TypeError('Expected Uint8Array')
    }

    const srcLength = source.length
    if (srcLength === 0) {
      return ''
    }

    let zeroes = 0
    while (zeroes < srcLength && source[zeroes] === 0) {
      zeroes++
    }

    if (zeroes === srcLength) {
      return LEADER.repeat(srcLength)
    }

    const remainingBytes = srcLength - zeroes
    const value = bytesToBigInt(source, zeroes)

    return remainingBytes <= 128
      ? encodeChunked(value, zeroes, remainingBytes)
      : encodeDivideAndConquer(value, zeroes)
  }

  /**
   * Decodes a base-x string to Uint8Array, returns undefined on invalid input
   * @param {string} source
   * @returns {Uint8Array | undefined}
   */
  function decodeUnsafe(source) {
    if (typeof source !== 'string') {
      throw new TypeError('Expected String')
    }

    const sourceLength = source.length
    if (sourceLength === 0) {
      return new Uint8Array(0)
    }

    let zeroes = 0
    while (zeroes < sourceLength && source.charCodeAt(zeroes) === LEADER_CODE) {
      zeroes++
    }

    if (zeroes === sourceLength) {
      return new Uint8Array(zeroes)
    }

    const remLen = sourceLength - zeroes
    const nFull = Math.floor(remLen / CHUNK_LEN)
    let value = 0n
    let i = zeroes

    if (nFull <= 16) {
      const fullEnd = zeroes + nFull * CHUNK_LEN
      while (i < fullEnd) {
        let chunk = 0
        for (let j = 0; j < CHUNK_LEN; j++) {
          const cc = source.charCodeAt(i++)
          if (cc > 255) {
            return undefined
          }
          const d = BASE_MAP[cc]
          if (d === 255) {
            return undefined
          }
          chunk = chunk * BASE + d
        }
        value = value * CHUNK_RADIX_BIG + BigInt(chunk)
      }
    } else {
      /** @type {bigint[]} */
      const chunks = new Array(nFull)
      for (let c = 0; c < nFull; c++) {
        let chunk = 0
        for (let j = 0; j < CHUNK_LEN; j++) {
          const cc = source.charCodeAt(i++)
          if (cc > 255) {
            return undefined
          }
          const d = BASE_MAP[cc]
          if (d === 255) {
            return undefined
          }
          chunk = chunk * BASE + d
        }
        chunks[c] = BigInt(chunk)
      }

      /**
       * @param {number} lo
       * @param {number} hi
       * @returns {bigint}
       */
      function combine(lo, hi) {
        const count = hi - lo
        if (count === 1) {
          return chunks[lo]
        }
        if (count === 2) {
          return chunks[lo] * CHUNK_RADIX_BIG + chunks[lo + 1]
        }
        let half = 1
        let level = 0
        while (half * 2 < count) {
          half *= 2
          level++
        }
        const mid = hi - half
        return combine(lo, mid) * getPower(level) + combine(mid, hi)
      }

      value = combine(0, nFull)
    }

    if (i < sourceLength) {
      let chunk = 0
      let radix = 1
      while (i < sourceLength) {
        const cc = source.charCodeAt(i++)
        if (cc > 255) {
          return undefined
        }
        const d = BASE_MAP[cc]
        if (d === 255) {
          return undefined
        }
        chunk = chunk * BASE + d
        radix *= BASE
      }
      value = value * BigInt(radix) + BigInt(chunk)
    }

    return bigIntToBytes(value, zeroes)
  }

  /**
   * Decodes a base-x string to Uint8Array, throws on invalid input
   * @param {string} source
   * @returns {Uint8Array}
   */
  function decode(source) {
    const buffer = decodeUnsafe(source)
    if (buffer) {
      return buffer
    }
    throw new Error(`Non-base${BASE} character`)
  }

  return {
    encode,
    decodeUnsafe,
    decode,
  }
}
