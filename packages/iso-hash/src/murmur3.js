/**
 * MurmurHash3 (`x86-32`, `x86-128`, `x64-128`, `x64-64`) one-shot and
 * incremental streaming implementations.
 *
 * Uses pure 32-bit `Math.imul` arithmetic (zero `BigInt` allocations in hot
 * loops) and supports both SMHasher little-endian (`'le'`) and Go
 * `spaolacci/murmur3` / `@multiformats/murmur3` / UnixFS HAMT big-endian
 * (`'be'`) output byte orders.
 *
 * @see https://github.com/aappleby/smhasher/blob/master/src/MurmurHash3.cpp
 * @module
 */

import { bytesToHex, hex32 } from './internal/hex.js'
import {
  prepareOut,
  writeU32BE,
  writeU32LE,
  writeU64BE,
  writeU64LE,
} from './internal/u64.js'
import { encodeStringToScratch, encodeUtf8, SCRATCH } from './internal/utf8.js'

/**
 * @import { ByteOrder, Hash32, HashBytes, HashInput, Murmur3Options, Murmur3StreamOptions } from './types.js'
 */

/**
 * Frozen option preset for SMHasher C++ / Python `mmh3` / Rust `murmur3`
 * little-endian output (`h1_le || h2_le`).
 *
 * @type {Readonly<{ byteOrder: 'le' }>}
 */
export const murmur3SmhasherOptions = Object.freeze({ byteOrder: 'le' })

/**
 * Frozen option preset for Go `spaolacci/murmur3` / `@multiformats/murmur3` /
 * UnixFS HAMT big-endian output (`h1_be || h2_be`).
 *
 * @type {Readonly<{ byteOrder: 'be' }>}
 */
export const murmur3MultiformatsOptions = Object.freeze({ byteOrder: 'be' })

// ---------------------------------------------------------------------------
// MurmurHash3_x86_32
// ---------------------------------------------------------------------------

/**
 * @param {number} h
 * @returns {number}
 */
function fmix32(h) {
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h
}

/**
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} seed
 * @returns {number}
 */
function x8632Bytes(bytes, len, seed) {
  let h1 = seed | 0
  const nblocks = len >>> 2
  const end = nblocks << 2

  for (let i = 0; i < end; i += 4) {
    let k1 =
      bytes[i] |
      (bytes[i + 1] << 8) |
      (bytes[i + 2] << 16) |
      (bytes[i + 3] << 24)
    k1 = Math.imul(k1, 0xcc9e2d51)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, 0x1b873593)

    h1 ^= k1
    h1 = (h1 << 13) | (h1 >>> 19)
    h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0
  }

  let k1 = 0
  const rem = len & 3
  if (rem === 3) {
    k1 = bytes[end] | (bytes[end + 1] << 8) | (bytes[end + 2] << 16)
  } else if (rem === 2) {
    k1 = bytes[end] | (bytes[end + 1] << 8)
  } else if (rem === 1) {
    k1 = bytes[end]
  }
  if (rem !== 0) {
    k1 = Math.imul(k1, 0xcc9e2d51)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, 0x1b873593)
    h1 ^= k1
  }

  h1 ^= len
  return fmix32(h1) >>> 0
}

/**
 * Direct inline ASCII fast-path for `murmur3X8632`, falling back to UTF-8
 * encoding on the first non-ASCII code unit.
 *
 * @param {string} str
 * @param {number} seed
 * @returns {number}
 */
function x8632String(str, seed) {
  const len = str.length
  if (len > 512) {
    const bytes = encodeUtf8(str)
    return x8632Bytes(bytes, bytes.length, seed)
  }
  let h1 = seed | 0
  const end = len & ~3
  let i = 0

  for (; i < end; i += 4) {
    const c0 = str.charCodeAt(i)
    const c1 = str.charCodeAt(i + 1)
    const c2 = str.charCodeAt(i + 2)
    const c3 = str.charCodeAt(i + 3)
    if ((c0 | c1 | c2 | c3) > 0x7f) {
      const scratchLen = encodeStringToScratch(str)
      if (scratchLen >= 0) return x8632Bytes(SCRATCH, scratchLen, seed)
      const bytes = encodeUtf8(str)
      return x8632Bytes(bytes, bytes.length, seed)
    }
    let k1 = c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)
    k1 = Math.imul(k1, 0xcc9e2d51)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, 0x1b873593)

    h1 ^= k1
    h1 = (h1 << 13) | (h1 >>> 19)
    h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0
  }

  let k1 = 0
  const rem = len & 3
  if (rem === 3) {
    const c0 = str.charCodeAt(i)
    const c1 = str.charCodeAt(i + 1)
    const c2 = str.charCodeAt(i + 2)
    if ((c0 | c1 | c2) > 0x7f) {
      const scratchLen = encodeStringToScratch(str)
      if (scratchLen >= 0) return x8632Bytes(SCRATCH, scratchLen, seed)
      const bytes = encodeUtf8(str)
      return x8632Bytes(bytes, bytes.length, seed)
    }
    k1 = c0 | (c1 << 8) | (c2 << 16)
  } else if (rem === 2) {
    const c0 = str.charCodeAt(i)
    const c1 = str.charCodeAt(i + 1)
    if ((c0 | c1) > 0x7f) {
      const scratchLen = encodeStringToScratch(str)
      if (scratchLen >= 0) return x8632Bytes(SCRATCH, scratchLen, seed)
      const bytes = encodeUtf8(str)
      return x8632Bytes(bytes, bytes.length, seed)
    }
    k1 = c0 | (c1 << 8)
  } else if (rem === 1) {
    const c0 = str.charCodeAt(i)
    if (c0 > 0x7f) {
      const scratchLen = encodeStringToScratch(str)
      if (scratchLen >= 0) return x8632Bytes(SCRATCH, scratchLen, seed)
      const bytes = encodeUtf8(str)
      return x8632Bytes(bytes, bytes.length, seed)
    }
    k1 = c0
  }
  if (rem !== 0) {
    k1 = Math.imul(k1, 0xcc9e2d51)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, 0x1b873593)
    h1 ^= k1
  }

  h1 ^= len
  return fmix32(h1) >>> 0
}

/**
 * Compute the 32-bit MurmurHash3 (`x86-32`) hash of `data`.
 *
 * @param {HashInput} data
 * @param {number} [seed=0]
 * @returns {number} Unsigned 32-bit hash (`0..0xffffffff`).
 */
export function murmur3X8632(data, seed = 0) {
  if (typeof data === 'string') return x8632String(data, seed)
  return x8632Bytes(data, data.length, seed)
}

/**
 * Incremental streaming MurmurHash3 (`x86-32`) hasher.
 *
 * @implements {Hash32}
 */
export class Murmur3X8632 {
  #h1 = 0
  #rem = 0
  #remLen = 0
  #totalLen = 0
  #seed = 0

  /**
   * @param {number} [seed=0]
   */
  constructor(seed = 0) {
    this.#seed = seed | 0
    this.#h1 = seed | 0
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} len
   */
  #updateBytes(bytes, len) {
    if (len === 0) return
    this.#totalLen += len
    let h1 = this.#h1
    let i = 0

    if (this.#remLen !== 0) {
      let rem = this.#rem
      let shift = this.#remLen << 3
      while (i < len && shift < 32) {
        rem |= bytes[i++] << shift
        shift += 8
      }
      if (shift < 32) {
        this.#rem = rem
        this.#remLen = shift >>> 3
        return
      }
      let k1 = Math.imul(rem, 0xcc9e2d51)
      k1 = (k1 << 15) | (k1 >>> 17)
      k1 = Math.imul(k1, 0x1b873593)
      h1 ^= k1
      h1 = (h1 << 13) | (h1 >>> 19)
      h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0
      this.#rem = 0
      this.#remLen = 0
    }

    const end = len - 3
    while (i < end) {
      let k1 =
        bytes[i] |
        (bytes[i + 1] << 8) |
        (bytes[i + 2] << 16) |
        (bytes[i + 3] << 24)
      k1 = Math.imul(k1, 0xcc9e2d51)
      k1 = (k1 << 15) | (k1 >>> 17)
      k1 = Math.imul(k1, 0x1b873593)

      h1 ^= k1
      h1 = (h1 << 13) | (h1 >>> 19)
      h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0
      i += 4
    }

    if (i < len) {
      let rem = 0
      let shift = 0
      while (i < len) {
        rem |= bytes[i++] << shift
        shift += 8
      }
      this.#rem = rem
      this.#remLen = shift >>> 3
    }

    this.#h1 = h1
  }

  /**
   * Feed additional bytes or UTF-8 string data into the hash state.
   *
   * @param {HashInput} data
   * @returns {this}
   */
  update(data) {
    if (typeof data !== 'string') {
      this.#updateBytes(data, data.length)
      return this
    }
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      this.#updateBytes(SCRATCH, scratchLen)
      return this
    }
    const bytes = encodeUtf8(data)
    this.#updateBytes(bytes, bytes.length)
    return this
  }

  /**
   * Compute the unsigned 32-bit hash without mutating internal state.
   *
   * @returns {number}
   */
  digest() {
    let h1 = this.#h1
    if (this.#remLen !== 0) {
      let k1 = Math.imul(this.#rem, 0xcc9e2d51)
      k1 = (k1 << 15) | (k1 >>> 17)
      k1 = Math.imul(k1, 0x1b873593)
      h1 ^= k1
    }
    h1 ^= this.#totalLen | 0
    return fmix32(h1) >>> 0
  }

  /**
   * Compute the 8-character lowercase hexadecimal digest without mutating state.
   *
   * @returns {string}
   */
  digestHex() {
    return hex32(this.digest())
  }

  /**
   * Reset the hasher to its initial state.
   *
   * @param {number} [seed]
   * @returns {this}
   */
  reset(seed) {
    if (seed !== undefined) {
      this.#seed = seed | 0
    }
    this.#h1 = this.#seed
    this.#rem = 0
    this.#remLen = 0
    this.#totalLen = 0
    return this
  }
}

// ---------------------------------------------------------------------------
// MurmurHash3_x86_128
// ---------------------------------------------------------------------------

const X86_128_C1 = 0x239b961b | 0
const X86_128_C2 = 0xab0e9789 | 0
const X86_128_C3 = 0x38b34ae5 | 0
const X86_128_C4 = 0xa1e38b93 | 0

/**
 * Finalize `x86-128` state and write 16 bytes into `out`.
 *
 * @param {number} h1
 * @param {number} h2
 * @param {number} h3
 * @param {number} h4
 * @param {Uint8Array} tail
 * @param {number} tailOffset
 * @param {number} tailLen
 * @param {number} totalLen
 * @param {ByteOrder} byteOrder
 * @param {Uint8Array} out
 * @returns {Uint8Array}
 */
function x86128Finalize(
  h1,
  h2,
  h3,
  h4,
  tail,
  tailOffset,
  tailLen,
  totalLen,
  byteOrder,
  out
) {
  let k1 = 0
  let k2 = 0
  let k3 = 0
  let k4 = 0

  if (tailLen > 12) {
    if (tailLen >= 15) k4 ^= tail[tailOffset + 14] << 16
    if (tailLen >= 14) k4 ^= tail[tailOffset + 13] << 8
    k4 ^= tail[tailOffset + 12]
    k4 = Math.imul(k4, X86_128_C4)
    k4 = (k4 << 18) | (k4 >>> 14)
    k4 = Math.imul(k4, X86_128_C1)
    h4 ^= k4
  }
  if (tailLen > 8) {
    if (tailLen >= 12) k3 ^= tail[tailOffset + 11] << 24
    if (tailLen >= 11) k3 ^= tail[tailOffset + 10] << 16
    if (tailLen >= 10) k3 ^= tail[tailOffset + 9] << 8
    k3 ^= tail[tailOffset + 8]
    k3 = Math.imul(k3, X86_128_C3)
    k3 = (k3 << 17) | (k3 >>> 15)
    k3 = Math.imul(k3, X86_128_C4)
    h3 ^= k3
  }
  if (tailLen > 4) {
    if (tailLen >= 8) k2 ^= tail[tailOffset + 7] << 24
    if (tailLen >= 7) k2 ^= tail[tailOffset + 6] << 16
    if (tailLen >= 6) k2 ^= tail[tailOffset + 5] << 8
    k2 ^= tail[tailOffset + 4]
    k2 = Math.imul(k2, X86_128_C2)
    k2 = (k2 << 16) | (k2 >>> 16)
    k2 = Math.imul(k2, X86_128_C3)
    h2 ^= k2
  }
  if (tailLen > 0) {
    if (tailLen >= 4) k1 ^= tail[tailOffset + 3] << 24
    if (tailLen >= 3) k1 ^= tail[tailOffset + 2] << 16
    if (tailLen >= 2) k1 ^= tail[tailOffset + 1] << 8
    k1 ^= tail[tailOffset]
    k1 = Math.imul(k1, X86_128_C1)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, X86_128_C2)
    h1 ^= k1
  }

  const len32 = totalLen | 0
  h1 ^= len32
  h2 ^= len32
  h3 ^= len32
  h4 ^= len32

  h1 = (h1 + h2) | 0
  h1 = (h1 + h3) | 0
  h1 = (h1 + h4) | 0
  h2 = (h2 + h1) | 0
  h3 = (h3 + h1) | 0
  h4 = (h4 + h1) | 0

  h1 = fmix32(h1)
  h2 = fmix32(h2)
  h3 = fmix32(h3)
  h4 = fmix32(h4)

  h1 = (h1 + h2) | 0
  h1 = (h1 + h3) | 0
  h1 = (h1 + h4) | 0
  h2 = (h2 + h1) | 0
  h3 = (h3 + h1) | 0
  h4 = (h4 + h1) | 0

  if (byteOrder === 'be') {
    writeU32BE(out, 0, h1)
    writeU32BE(out, 4, h2)
    writeU32BE(out, 8, h3)
    writeU32BE(out, 12, h4)
  } else {
    writeU32LE(out, 0, h1)
    writeU32LE(out, 4, h2)
    writeU32LE(out, 8, h3)
    writeU32LE(out, 12, h4)
  }
  return out
}

/**
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} seed
 * @param {ByteOrder} byteOrder
 * @param {Uint8Array | undefined} out
 * @returns {Uint8Array}
 */
function x86128Bytes(bytes, len, seed, byteOrder, out) {
  let h1 = seed | 0
  let h2 = h1
  let h3 = h1
  let h4 = h1

  const tailLen = len & 15
  const end = len - tailLen

  for (let i = 0; i < end; i += 16) {
    let k1 =
      bytes[i] |
      (bytes[i + 1] << 8) |
      (bytes[i + 2] << 16) |
      (bytes[i + 3] << 24)
    let k2 =
      bytes[i + 4] |
      (bytes[i + 5] << 8) |
      (bytes[i + 6] << 16) |
      (bytes[i + 7] << 24)
    let k3 =
      bytes[i + 8] |
      (bytes[i + 9] << 8) |
      (bytes[i + 10] << 16) |
      (bytes[i + 11] << 24)
    let k4 =
      bytes[i + 12] |
      (bytes[i + 13] << 8) |
      (bytes[i + 14] << 16) |
      (bytes[i + 15] << 24)

    k1 = Math.imul(k1, X86_128_C1)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, X86_128_C2)
    h1 ^= k1
    h1 = (h1 << 19) | (h1 >>> 13)
    h1 = (h1 + h2) | 0
    h1 = (Math.imul(h1, 5) + 0x561ccd1b) | 0

    k2 = Math.imul(k2, X86_128_C2)
    k2 = (k2 << 16) | (k2 >>> 16)
    k2 = Math.imul(k2, X86_128_C3)
    h2 ^= k2
    h2 = (h2 << 17) | (h2 >>> 15)
    h2 = (h2 + h3) | 0
    h2 = (Math.imul(h2, 5) + 0x0bcaa747) | 0

    k3 = Math.imul(k3, X86_128_C3)
    k3 = (k3 << 17) | (k3 >>> 15)
    k3 = Math.imul(k3, X86_128_C4)
    h3 ^= k3
    h3 = (h3 << 15) | (h3 >>> 17)
    h3 = (h3 + h4) | 0
    h3 = (Math.imul(h3, 5) + 0x96cd1c35) | 0

    k4 = Math.imul(k4, X86_128_C4)
    k4 = (k4 << 18) | (k4 >>> 14)
    k4 = Math.imul(k4, X86_128_C1)
    h4 ^= k4
    h4 = (h4 << 13) | (h4 >>> 19)
    h4 = (h4 + h1) | 0
    h4 = (Math.imul(h4, 5) + 0x32ac3b17) | 0
  }

  return x86128Finalize(
    h1,
    h2,
    h3,
    h4,
    bytes,
    end,
    tailLen,
    len,
    byteOrder,
    prepareOut(out, 16)
  )
}

/**
 * Compute the 128-bit MurmurHash3 (`x86-128`) digest of `data`.
 *
 * Defaults to SMHasher little-endian word order (`'le'`).
 *
 * @param {HashInput} data
 * @param {Murmur3Options} [options]
 * @returns {Uint8Array} 16-byte digest.
 */
export function murmur3X86128(data, options) {
  const seed = options?.seed ?? 0
  const byteOrder = options?.byteOrder ?? 'le'
  const out = options?.out
  if (typeof data === 'string') {
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      return x86128Bytes(SCRATCH, scratchLen, seed, byteOrder, out)
    }
    const bytes = encodeUtf8(data)
    return x86128Bytes(bytes, bytes.length, seed, byteOrder, out)
  }
  return x86128Bytes(data, data.length, seed, byteOrder, out)
}

/**
 * Zero-options big-endian convenience helper for `murmur3X86128`.
 *
 * @param {HashInput} data
 * @param {number} [seed=0]
 * @param {Uint8Array} [out]
 * @returns {Uint8Array} 16-byte big-endian digest.
 */
export function murmur3X86128Be(data, seed = 0, out = undefined) {
  if (typeof data === 'string') {
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      return x86128Bytes(SCRATCH, scratchLen, seed, 'be', out)
    }
    const bytes = encodeUtf8(data)
    return x86128Bytes(bytes, bytes.length, seed, 'be', out)
  }
  return x86128Bytes(data, data.length, seed, 'be', out)
}

/**
 * Incremental streaming MurmurHash3 (`x86-128`) hasher.
 *
 * @implements {HashBytes}
 */
export class Murmur3X86128 {
  #h1 = 0
  #h2 = 0
  #h3 = 0
  #h4 = 0
  #seed = 0
  /** @type {ByteOrder} */
  #byteOrder = 'le'
  #buf = new Uint8Array(16)
  #bufLen = 0
  #totalLen = 0

  /**
   * @param {Murmur3StreamOptions} [options]
   */
  constructor(options) {
    const seed = (options?.seed ?? 0) | 0
    this.#seed = seed
    this.#byteOrder = options?.byteOrder ?? 'le'
    this.#h1 = seed
    this.#h2 = seed
    this.#h3 = seed
    this.#h4 = seed
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} offset
   */
  #block(bytes, offset) {
    let k1 =
      bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)
    let k2 =
      bytes[offset + 4] |
      (bytes[offset + 5] << 8) |
      (bytes[offset + 6] << 16) |
      (bytes[offset + 7] << 24)
    let k3 =
      bytes[offset + 8] |
      (bytes[offset + 9] << 8) |
      (bytes[offset + 10] << 16) |
      (bytes[offset + 11] << 24)
    let k4 =
      bytes[offset + 12] |
      (bytes[offset + 13] << 8) |
      (bytes[offset + 14] << 16) |
      (bytes[offset + 15] << 24)

    let h1 = this.#h1
    let h2 = this.#h2
    let h3 = this.#h3
    let h4 = this.#h4

    k1 = Math.imul(k1, X86_128_C1)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, X86_128_C2)
    h1 ^= k1
    h1 = (h1 << 19) | (h1 >>> 13)
    h1 = (h1 + h2) | 0
    h1 = (Math.imul(h1, 5) + 0x561ccd1b) | 0

    k2 = Math.imul(k2, X86_128_C2)
    k2 = (k2 << 16) | (k2 >>> 16)
    k2 = Math.imul(k2, X86_128_C3)
    h2 ^= k2
    h2 = (h2 << 17) | (h2 >>> 15)
    h2 = (h2 + h3) | 0
    h2 = (Math.imul(h2, 5) + 0x0bcaa747) | 0

    k3 = Math.imul(k3, X86_128_C3)
    k3 = (k3 << 17) | (k3 >>> 15)
    k3 = Math.imul(k3, X86_128_C4)
    h3 ^= k3
    h3 = (h3 << 15) | (h3 >>> 17)
    h3 = (h3 + h4) | 0
    h3 = (Math.imul(h3, 5) + 0x96cd1c35) | 0

    k4 = Math.imul(k4, X86_128_C4)
    k4 = (k4 << 18) | (k4 >>> 14)
    k4 = Math.imul(k4, X86_128_C1)
    h4 ^= k4
    h4 = (h4 << 13) | (h4 >>> 19)
    h4 = (h4 + h1) | 0
    h4 = (Math.imul(h4, 5) + 0x32ac3b17) | 0

    this.#h1 = h1
    this.#h2 = h2
    this.#h3 = h3
    this.#h4 = h4
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} len
   */
  #updateBytes(bytes, len) {
    if (len === 0) return
    this.#totalLen += len
    let offset = 0

    if (this.#bufLen !== 0) {
      const need = 16 - this.#bufLen
      if (len < need) {
        for (let i = 0; i < len; i++) this.#buf[this.#bufLen++] = bytes[i]
        return
      }
      for (let i = 0; i < need; i++) this.#buf[this.#bufLen++] = bytes[i]
      this.#block(this.#buf, 0)
      this.#bufLen = 0
      offset = need
    }

    const end = len - 15
    while (offset < end) {
      this.#block(bytes, offset)
      offset += 16
    }

    if (offset < len) {
      while (offset < len) this.#buf[this.#bufLen++] = bytes[offset++]
    }
  }

  /**
   * @param {HashInput} data
   * @returns {this}
   */
  update(data) {
    if (typeof data !== 'string') {
      this.#updateBytes(data, data.length)
      return this
    }
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      this.#updateBytes(SCRATCH, scratchLen)
      return this
    }
    const bytes = encodeUtf8(data)
    this.#updateBytes(bytes, bytes.length)
    return this
  }

  /**
   * @param {Uint8Array} [out]
   * @returns {Uint8Array}
   */
  digest(out) {
    return x86128Finalize(
      this.#h1,
      this.#h2,
      this.#h3,
      this.#h4,
      this.#buf,
      0,
      this.#bufLen,
      this.#totalLen,
      this.#byteOrder,
      prepareOut(out, 16)
    )
  }

  /**
   * @returns {string}
   */
  digestHex() {
    return bytesToHex(this.digest())
  }

  /**
   * @param {Murmur3StreamOptions} [options]
   * @returns {this}
   */
  reset(options) {
    if (options?.seed !== undefined) this.#seed = options.seed | 0
    if (options?.byteOrder !== undefined) this.#byteOrder = options.byteOrder
    this.#h1 = this.#seed
    this.#h2 = this.#seed
    this.#h3 = this.#seed
    this.#h4 = this.#seed
    this.#bufLen = 0
    this.#totalLen = 0
    return this
  }
}

// ---------------------------------------------------------------------------
// MurmurHash3_x64_128 & MurmurHash3_x64_64 (pure 32-bit Math.imul arithmetic)
// ---------------------------------------------------------------------------

// C1 = 0x87c37b91_114253d5
const X64_C1_HI = 0x87c37b91 | 0
const X64_C1_LO = 0x114253d5 | 0
const X64_C1_LO_H = 0x1142
const X64_C1_LO_L = 0x53d5

// C2 = 0x4cf5ad43_2745937f
const X64_C2_HI = 0x4cf5ad43 | 0
const X64_C2_LO = 0x2745937f | 0
const X64_C2_LO_H = 0x2745
const X64_C2_LO_L = 0x937f

// FMIX1 = 0xff51afd7_ed558ccd
const FM1_HI = 0xff51afd7 | 0
const FM1_LO = 0xed558ccd | 0
const FM1_LO_H = 0xed55
const FM1_LO_L = 0x8ccd

// FMIX2 = 0xc4ceb9fe_1a85ec53
const FM2_HI = 0xc4ceb9fe | 0
const FM2_LO = 0x1a85ec53 | 0
const FM2_LO_H = 0x1a85
const FM2_LO_L = 0xec53

/**
 * Finalize `x64-128` / `x64-64` state and write `outLen` (`8` or `16`) bytes
 * into `out`.
 *
 * @param {number} h1Hi
 * @param {number} h1Lo
 * @param {number} h2Hi
 * @param {number} h2Lo
 * @param {Uint8Array} tail
 * @param {number} tailOffset
 * @param {number} tailLen
 * @param {number} totalLen
 * @param {8 | 16} outLen
 * @param {ByteOrder} byteOrder
 * @param {Uint8Array} out
 * @returns {Uint8Array}
 */
function x64Finalize(
  h1Hi,
  h1Lo,
  h2Hi,
  h2Lo,
  tail,
  tailOffset,
  tailLen,
  totalLen,
  outLen,
  byteOrder,
  out
) {
  if (tailLen !== 0) {
    let k1Hi = 0
    let k1Lo = 0
    let k2Hi = 0
    let k2Lo = 0

    if (tailLen > 8) {
      if (tailLen >= 15) k2Hi ^= tail[tailOffset + 14] << 16
      if (tailLen >= 14) k2Hi ^= tail[tailOffset + 13] << 8
      if (tailLen >= 13) k2Hi ^= tail[tailOffset + 12]
      if (tailLen >= 12) k2Lo ^= tail[tailOffset + 11] << 24
      if (tailLen >= 11) k2Lo ^= tail[tailOffset + 10] << 16
      if (tailLen >= 10) k2Lo ^= tail[tailOffset + 9] << 8
      k2Lo ^= tail[tailOffset + 8]
      // k2 *= C2
      let a0 = k2Lo & 0xffff
      let a1 = k2Lo >>> 16
      let p00 = Math.imul(a0, X64_C2_LO_L)
      let p01 = Math.imul(a0, X64_C2_LO_H)
      let p10 = Math.imul(a1, X64_C2_LO_L)
      let p11 = Math.imul(a1, X64_C2_LO_H)
      let mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
      let lo = (mid << 16) | (p00 & 0xffff) | 0
      let hi =
        (p11 +
          (p01 >>> 16) +
          (p10 >>> 16) +
          (mid >>> 16) +
          Math.imul(k2Hi, X64_C2_LO) +
          Math.imul(k2Lo, X64_C2_HI)) |
        0
      // rotl64(k2, 33)
      k2Hi = (lo << 1) | (hi >>> 31)
      k2Lo = (hi << 1) | (lo >>> 31)
      // k2 *= C1
      a0 = k2Lo & 0xffff
      a1 = k2Lo >>> 16
      p00 = Math.imul(a0, X64_C1_LO_L)
      p01 = Math.imul(a0, X64_C1_LO_H)
      p10 = Math.imul(a1, X64_C1_LO_L)
      p11 = Math.imul(a1, X64_C1_LO_H)
      mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
      lo = (mid << 16) | (p00 & 0xffff) | 0
      hi =
        (p11 +
          (p01 >>> 16) +
          (p10 >>> 16) +
          (mid >>> 16) +
          Math.imul(k2Hi, X64_C1_LO) +
          Math.imul(k2Lo, X64_C1_HI)) |
        0
      h2Hi ^= hi
      h2Lo ^= lo
    }

    if (tailLen >= 8) k1Hi ^= tail[tailOffset + 7] << 24
    if (tailLen >= 7) k1Hi ^= tail[tailOffset + 6] << 16
    if (tailLen >= 6) k1Hi ^= tail[tailOffset + 5] << 8
    if (tailLen >= 5) k1Hi ^= tail[tailOffset + 4]
    if (tailLen >= 4) k1Lo ^= tail[tailOffset + 3] << 24
    if (tailLen >= 3) k1Lo ^= tail[tailOffset + 2] << 16
    if (tailLen >= 2) k1Lo ^= tail[tailOffset + 1] << 8
    k1Lo ^= tail[tailOffset]
    // k1 *= C1
    let a0 = k1Lo & 0xffff
    let a1 = k1Lo >>> 16
    let p00 = Math.imul(a0, X64_C1_LO_L)
    let p01 = Math.imul(a0, X64_C1_LO_H)
    let p10 = Math.imul(a1, X64_C1_LO_L)
    let p11 = Math.imul(a1, X64_C1_LO_H)
    let mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    let lo = (mid << 16) | (p00 & 0xffff) | 0
    let hi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(k1Hi, X64_C1_LO) +
        Math.imul(k1Lo, X64_C1_HI)) |
      0
    // rotl64(k1, 31)
    k1Hi = (hi << 31) | (lo >>> 1)
    k1Lo = (lo << 31) | (hi >>> 1)
    // k1 *= C2
    a0 = k1Lo & 0xffff
    a1 = k1Lo >>> 16
    p00 = Math.imul(a0, X64_C2_LO_L)
    p01 = Math.imul(a0, X64_C2_LO_H)
    p10 = Math.imul(a1, X64_C2_LO_L)
    p11 = Math.imul(a1, X64_C2_LO_H)
    mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    lo = (mid << 16) | (p00 & 0xffff) | 0
    hi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(k1Hi, X64_C2_LO) +
        Math.imul(k1Lo, X64_C2_HI)) |
      0
    h1Hi ^= hi
    h1Lo ^= lo
  }

  // h1 ^= len; h2 ^= len
  const lenLo = totalLen | 0
  const lenHi = Math.floor(totalLen / 0x1_0000_0000) | 0
  h1Lo ^= lenLo
  h1Hi ^= lenHi
  h2Lo ^= lenLo
  h2Hi ^= lenHi

  // h1 += h2
  let tLo = (h1Lo + h2Lo) | 0
  h1Hi = (h1Hi + h2Hi + (tLo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0
  h1Lo = tLo

  // h2 += h1
  tLo = (h2Lo + h1Lo) | 0
  h2Hi = (h2Hi + h1Hi + (tLo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0
  h2Lo = tLo

  // fmix64(h1)
  h1Lo ^= h1Hi >>> 1
  let a0 = h1Lo & 0xffff
  let a1 = h1Lo >>> 16
  let p00 = Math.imul(a0, FM1_LO_L)
  let p01 = Math.imul(a0, FM1_LO_H)
  let p10 = Math.imul(a1, FM1_LO_L)
  let p11 = Math.imul(a1, FM1_LO_H)
  let mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  tLo = (mid << 16) | (p00 & 0xffff) | 0
  h1Hi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(h1Hi, FM1_LO) +
      Math.imul(h1Lo, FM1_HI)) |
    0
  h1Lo = tLo ^ (h1Hi >>> 1)

  a0 = h1Lo & 0xffff
  a1 = h1Lo >>> 16
  p00 = Math.imul(a0, FM2_LO_L)
  p01 = Math.imul(a0, FM2_LO_H)
  p10 = Math.imul(a1, FM2_LO_L)
  p11 = Math.imul(a1, FM2_LO_H)
  mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  tLo = (mid << 16) | (p00 & 0xffff) | 0
  h1Hi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(h1Hi, FM2_LO) +
      Math.imul(h1Lo, FM2_HI)) |
    0
  h1Lo = tLo ^ (h1Hi >>> 1)

  // fmix64(h2)
  h2Lo ^= h2Hi >>> 1
  a0 = h2Lo & 0xffff
  a1 = h2Lo >>> 16
  p00 = Math.imul(a0, FM1_LO_L)
  p01 = Math.imul(a0, FM1_LO_H)
  p10 = Math.imul(a1, FM1_LO_L)
  p11 = Math.imul(a1, FM1_LO_H)
  mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  tLo = (mid << 16) | (p00 & 0xffff) | 0
  h2Hi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(h2Hi, FM1_LO) +
      Math.imul(h2Lo, FM1_HI)) |
    0
  h2Lo = tLo ^ (h2Hi >>> 1)

  a0 = h2Lo & 0xffff
  a1 = h2Lo >>> 16
  p00 = Math.imul(a0, FM2_LO_L)
  p01 = Math.imul(a0, FM2_LO_H)
  p10 = Math.imul(a1, FM2_LO_L)
  p11 = Math.imul(a1, FM2_LO_H)
  mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  tLo = (mid << 16) | (p00 & 0xffff) | 0
  h2Hi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(h2Hi, FM2_LO) +
      Math.imul(h2Lo, FM2_HI)) |
    0
  h2Lo = tLo ^ (h2Hi >>> 1)

  // h1 += h2
  tLo = (h1Lo + h2Lo) | 0
  h1Hi = (h1Hi + h2Hi + (tLo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0
  h1Lo = tLo

  if (byteOrder === 'be') {
    writeU64BE(out, 0, h1Hi, h1Lo)
    if (outLen === 16) {
      tLo = (h2Lo + h1Lo) | 0
      h2Hi = (h2Hi + h1Hi + (tLo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0
      h2Lo = tLo
      writeU64BE(out, 8, h2Hi, h2Lo)
    }
  } else {
    writeU64LE(out, 0, h1Hi, h1Lo)
    if (outLen === 16) {
      tLo = (h2Lo + h1Lo) | 0
      h2Hi = (h2Hi + h1Hi + (tLo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0
      h2Lo = tLo
      writeU64LE(out, 8, h2Hi, h2Lo)
    }
  }
  return out
}

/**
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} seed
 * @param {8 | 16} outLen
 * @param {ByteOrder} byteOrder
 * @param {Uint8Array | undefined} out
 * @returns {Uint8Array}
 */
function x64Bytes(bytes, len, seed, outLen, byteOrder, out) {
  let h1Hi = 0
  let h1Lo = seed | 0
  let h2Hi = 0
  let h2Lo = h1Lo

  const tailLen = len & 15
  const end = len - tailLen

  for (let i = 0; i < end; i += 16) {
    let k1Lo =
      bytes[i] |
      (bytes[i + 1] << 8) |
      (bytes[i + 2] << 16) |
      (bytes[i + 3] << 24)
    let k1Hi =
      bytes[i + 4] |
      (bytes[i + 5] << 8) |
      (bytes[i + 6] << 16) |
      (bytes[i + 7] << 24)
    let k2Lo =
      bytes[i + 8] |
      (bytes[i + 9] << 8) |
      (bytes[i + 10] << 16) |
      (bytes[i + 11] << 24)
    let k2Hi =
      bytes[i + 12] |
      (bytes[i + 13] << 8) |
      (bytes[i + 14] << 16) |
      (bytes[i + 15] << 24)

    // k1 *= C1
    let a0 = k1Lo & 0xffff
    let a1 = k1Lo >>> 16
    let p00 = Math.imul(a0, X64_C1_LO_L)
    let p01 = Math.imul(a0, X64_C1_LO_H)
    let p10 = Math.imul(a1, X64_C1_LO_L)
    let p11 = Math.imul(a1, X64_C1_LO_H)
    let mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    let lo = (mid << 16) | (p00 & 0xffff) | 0
    let hi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(k1Hi, X64_C1_LO) +
        Math.imul(k1Lo, X64_C1_HI)) |
      0
    // rotl64(k1, 31)
    k1Hi = (hi << 31) | (lo >>> 1)
    k1Lo = (lo << 31) | (hi >>> 1)
    // k1 *= C2
    a0 = k1Lo & 0xffff
    a1 = k1Lo >>> 16
    p00 = Math.imul(a0, X64_C2_LO_L)
    p01 = Math.imul(a0, X64_C2_LO_H)
    p10 = Math.imul(a1, X64_C2_LO_L)
    p11 = Math.imul(a1, X64_C2_LO_H)
    mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    lo = (mid << 16) | (p00 & 0xffff) | 0
    hi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(k1Hi, X64_C2_LO) +
        Math.imul(k1Lo, X64_C2_HI)) |
      0

    // h1 ^= k1; h1 = (rotl64(h1, 27) + h2) * 5 + 0x52dce729 (branchless carry)
    h1Hi ^= hi
    h1Lo ^= lo
    let rHi = (h1Hi << 27) | (h1Lo >>> 5)
    let rLo = (h1Lo << 27) | (h1Hi >>> 5)
    let tLo = (rLo + h2Lo) | 0
    let tHi = (rHi + h2Hi + (((rLo & h2Lo) | ((rLo | h2Lo) & ~tLo)) >>> 31)) | 0
    let s4Hi = (tHi << 2) | (tLo >>> 30)
    let s4Lo = tLo << 2
    let mLo = (s4Lo + tLo) | 0
    let mHi = (s4Hi + tHi + (((s4Lo & tLo) | ((s4Lo | tLo) & ~mLo)) >>> 31)) | 0
    h1Lo = (mLo + 0x52dce729) | 0
    h1Hi =
      (mHi + (((mLo & 0x52dce729) | ((mLo | 0x52dce729) & ~h1Lo)) >>> 31)) | 0

    // k2 *= C2
    a0 = k2Lo & 0xffff
    a1 = k2Lo >>> 16
    p00 = Math.imul(a0, X64_C2_LO_L)
    p01 = Math.imul(a0, X64_C2_LO_H)
    p10 = Math.imul(a1, X64_C2_LO_L)
    p11 = Math.imul(a1, X64_C2_LO_H)
    mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    lo = (mid << 16) | (p00 & 0xffff) | 0
    hi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(k2Hi, X64_C2_LO) +
        Math.imul(k2Lo, X64_C2_HI)) |
      0
    // rotl64(k2, 33)
    k2Hi = (lo << 1) | (hi >>> 31)
    k2Lo = (hi << 1) | (lo >>> 31)
    // k2 *= C1
    a0 = k2Lo & 0xffff
    a1 = k2Lo >>> 16
    p00 = Math.imul(a0, X64_C1_LO_L)
    p01 = Math.imul(a0, X64_C1_LO_H)
    p10 = Math.imul(a1, X64_C1_LO_L)
    p11 = Math.imul(a1, X64_C1_LO_H)
    mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    lo = (mid << 16) | (p00 & 0xffff) | 0
    hi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(k2Hi, X64_C1_LO) +
        Math.imul(k2Lo, X64_C1_HI)) |
      0

    // h2 ^= k2; h2 = (rotl64(h2, 31) + h1) * 5 + 0x38495ab5 (branchless carry)
    h2Hi ^= hi
    h2Lo ^= lo
    rHi = (h2Hi << 31) | (h2Lo >>> 1)
    rLo = (h2Lo << 31) | (h2Hi >>> 1)
    tLo = (rLo + h1Lo) | 0
    tHi = (rHi + h1Hi + (((rLo & h1Lo) | ((rLo | h1Lo) & ~tLo)) >>> 31)) | 0
    s4Hi = (tHi << 2) | (tLo >>> 30)
    s4Lo = tLo << 2
    mLo = (s4Lo + tLo) | 0
    mHi = (s4Hi + tHi + (((s4Lo & tLo) | ((s4Lo | tLo) & ~mLo)) >>> 31)) | 0
    h2Lo = (mLo + 0x38495ab5) | 0
    h2Hi =
      (mHi + (((mLo & 0x38495ab5) | ((mLo | 0x38495ab5) & ~h2Lo)) >>> 31)) | 0
  }

  return x64Finalize(
    h1Hi,
    h1Lo,
    h2Hi,
    h2Lo,
    bytes,
    end,
    tailLen,
    len,
    outLen,
    byteOrder,
    prepareOut(out, outLen)
  )
}

/**
 * Compute the 128-bit MurmurHash3 (`x64-128`) digest of `data`.
 *
 * Defaults to SMHasher little-endian (`'le'`, `h1_le || h2_le`). Pass
 * `murmur3MultiformatsOptions` (`{ byteOrder: 'be' }`) or use
 * {@link murmur3X64128Be} for Go `spaolacci/murmur3` / `@multiformats/murmur3`
 * big-endian output (`h1_be || h2_be`).
 *
 * @param {HashInput} data
 * @param {Murmur3Options} [options]
 * @returns {Uint8Array} 16-byte digest.
 */
export function murmur3X64128(data, options) {
  const seed = options?.seed ?? 0
  const byteOrder = options?.byteOrder ?? 'le'
  const out = options?.out
  if (typeof data === 'string') {
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      return x64Bytes(SCRATCH, scratchLen, seed, 16, byteOrder, out)
    }
    const bytes = encodeUtf8(data)
    return x64Bytes(bytes, bytes.length, seed, 16, byteOrder, out)
  }
  return x64Bytes(data, data.length, seed, 16, byteOrder, out)
}

/**
 * Zero-options big-endian convenience helper for `murmur3X64128`
 * (`h1_be || h2_be`, matching Go `spaolacci/murmur3` and `@multiformats/murmur3`).
 *
 * @param {HashInput} data
 * @param {number} [seed=0]
 * @param {Uint8Array} [out]
 * @returns {Uint8Array} 16-byte big-endian digest.
 */
export function murmur3X64128Be(data, seed = 0, out = undefined) {
  if (typeof data === 'string') {
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      return x64Bytes(SCRATCH, scratchLen, seed, 16, 'be', out)
    }
    const bytes = encodeUtf8(data)
    return x64Bytes(bytes, bytes.length, seed, 16, 'be', out)
  }
  return x64Bytes(data, data.length, seed, 16, 'be', out)
}

/**
 * Compute the 64-bit MurmurHash3 (`x64-64`, first 8 bytes of `x64-128`).
 *
 * Defaults to SMHasher little-endian (`'le'`). Pass `murmur3MultiformatsOptions`
 * (`{ byteOrder: 'be' }`) or use {@link murmur3X6464Be} for Multiformats
 * `0x22` / UnixFS HAMT big-endian `h1_be` digests.
 *
 * @param {HashInput} data
 * @param {Murmur3Options} [options]
 * @returns {Uint8Array} 8-byte digest.
 */
export function murmur3X6464(data, options) {
  const seed = options?.seed ?? 0
  const byteOrder = options?.byteOrder ?? 'le'
  const out = options?.out
  if (typeof data === 'string') {
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      return x64Bytes(SCRATCH, scratchLen, seed, 8, byteOrder, out)
    }
    const bytes = encodeUtf8(data)
    return x64Bytes(bytes, bytes.length, seed, 8, byteOrder, out)
  }
  return x64Bytes(data, data.length, seed, 8, byteOrder, out)
}

/**
 * Zero-options big-endian convenience helper for `murmur3X6464` (`h1_be`),
 * matching Multiformats `0x22` (`murmur3-x64-64`), Go `spaolacci/murmur3`,
 * and UnixFS HAMT directory sharding.
 *
 * @param {HashInput} data
 * @param {number} [seed=0]
 * @param {Uint8Array} [out]
 * @returns {Uint8Array} 8-byte big-endian digest.
 */
export function murmur3X6464Be(data, seed = 0, out = undefined) {
  if (typeof data === 'string') {
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      return x64Bytes(SCRATCH, scratchLen, seed, 8, 'be', out)
    }
    const bytes = encodeUtf8(data)
    return x64Bytes(bytes, bytes.length, seed, 8, 'be', out)
  }
  return x64Bytes(data, data.length, seed, 8, 'be', out)
}

/**
 * Shared streaming base for MurmurHash3 `x64-128` and `x64-64`.
 */
class Murmur3X64Base {
  #h1Hi = 0
  #h1Lo = 0
  #h2Hi = 0
  #h2Lo = 0
  #seed = 0
  /** @type {ByteOrder} */
  #byteOrder = 'le'
  /** @type {8 | 16} */
  #outLen
  #buf = new Uint8Array(16)
  #bufLen = 0
  #totalLen = 0

  /**
   * @param {8 | 16} outLen
   * @param {Murmur3StreamOptions} [options]
   */
  constructor(outLen, options) {
    const seed = (options?.seed ?? 0) | 0
    this.#outLen = outLen
    this.#seed = seed
    this.#byteOrder = options?.byteOrder ?? 'le'
    this.#h1Lo = seed
    this.#h2Lo = seed
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} offset
   */
  #block(bytes, offset) {
    let k1Lo =
      bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)
    let k1Hi =
      bytes[offset + 4] |
      (bytes[offset + 5] << 8) |
      (bytes[offset + 6] << 16) |
      (bytes[offset + 7] << 24)
    let k2Lo =
      bytes[offset + 8] |
      (bytes[offset + 9] << 8) |
      (bytes[offset + 10] << 16) |
      (bytes[offset + 11] << 24)
    let k2Hi =
      bytes[offset + 12] |
      (bytes[offset + 13] << 8) |
      (bytes[offset + 14] << 16) |
      (bytes[offset + 15] << 24)

    let h1Hi = this.#h1Hi
    let h1Lo = this.#h1Lo
    let h2Hi = this.#h2Hi
    let h2Lo = this.#h2Lo

    // k1 *= C1
    let a0 = k1Lo & 0xffff
    let a1 = k1Lo >>> 16
    let p00 = Math.imul(a0, X64_C1_LO_L)
    let p01 = Math.imul(a0, X64_C1_LO_H)
    let p10 = Math.imul(a1, X64_C1_LO_L)
    let p11 = Math.imul(a1, X64_C1_LO_H)
    let mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    let lo = (mid << 16) | (p00 & 0xffff) | 0
    let hi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(k1Hi, X64_C1_LO) +
        Math.imul(k1Lo, X64_C1_HI)) |
      0
    k1Hi = (hi << 31) | (lo >>> 1)
    k1Lo = (lo << 31) | (hi >>> 1)
    a0 = k1Lo & 0xffff
    a1 = k1Lo >>> 16
    p00 = Math.imul(a0, X64_C2_LO_L)
    p01 = Math.imul(a0, X64_C2_LO_H)
    p10 = Math.imul(a1, X64_C2_LO_L)
    p11 = Math.imul(a1, X64_C2_LO_H)
    mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    lo = (mid << 16) | (p00 & 0xffff) | 0
    hi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(k1Hi, X64_C2_LO) +
        Math.imul(k1Lo, X64_C2_HI)) |
      0

    h1Hi ^= hi
    h1Lo ^= lo
    let rHi = (h1Hi << 27) | (h1Lo >>> 5)
    let rLo = (h1Lo << 27) | (h1Hi >>> 5)
    let tLo = (rLo + h2Lo) | 0
    let tHi = (rHi + h2Hi + (tLo >>> 0 < rLo >>> 0 ? 1 : 0)) | 0
    let s4Hi = (tHi << 2) | (tLo >>> 30)
    let s4Lo = tLo << 2
    let mLo = (s4Lo + tLo) | 0
    let mHi = (s4Hi + tHi + (mLo >>> 0 < tLo >>> 0 ? 1 : 0)) | 0
    h1Lo = (mLo + 0x52dce729) | 0
    h1Hi = (mHi + (h1Lo >>> 0 < mLo >>> 0 ? 1 : 0)) | 0

    // k2 *= C2
    a0 = k2Lo & 0xffff
    a1 = k2Lo >>> 16
    p00 = Math.imul(a0, X64_C2_LO_L)
    p01 = Math.imul(a0, X64_C2_LO_H)
    p10 = Math.imul(a1, X64_C2_LO_L)
    p11 = Math.imul(a1, X64_C2_LO_H)
    mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    lo = (mid << 16) | (p00 & 0xffff) | 0
    hi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(k2Hi, X64_C2_LO) +
        Math.imul(k2Lo, X64_C2_HI)) |
      0
    k2Hi = (lo << 1) | (hi >>> 31)
    k2Lo = (hi << 1) | (lo >>> 31)
    a0 = k2Lo & 0xffff
    a1 = k2Lo >>> 16
    p00 = Math.imul(a0, X64_C1_LO_L)
    p01 = Math.imul(a0, X64_C1_LO_H)
    p10 = Math.imul(a1, X64_C1_LO_L)
    p11 = Math.imul(a1, X64_C1_LO_H)
    mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    lo = (mid << 16) | (p00 & 0xffff) | 0
    hi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(k2Hi, X64_C1_LO) +
        Math.imul(k2Lo, X64_C1_HI)) |
      0

    h2Hi ^= hi
    h2Lo ^= lo
    rHi = (h2Hi << 31) | (h2Lo >>> 1)
    rLo = (h2Lo << 31) | (h2Hi >>> 1)
    tLo = (rLo + h1Lo) | 0
    tHi = (rHi + h1Hi + (tLo >>> 0 < rLo >>> 0 ? 1 : 0)) | 0
    s4Hi = (tHi << 2) | (tLo >>> 30)
    s4Lo = tLo << 2
    mLo = (s4Lo + tLo) | 0
    mHi = (s4Hi + tHi + (mLo >>> 0 < tLo >>> 0 ? 1 : 0)) | 0
    h2Lo = (mLo + 0x38495ab5) | 0
    h2Hi = (mHi + (h2Lo >>> 0 < mLo >>> 0 ? 1 : 0)) | 0

    this.#h1Hi = h1Hi
    this.#h1Lo = h1Lo
    this.#h2Hi = h2Hi
    this.#h2Lo = h2Lo
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} len
   */
  #updateBytes(bytes, len) {
    if (len === 0) return
    this.#totalLen += len
    let offset = 0

    if (this.#bufLen !== 0) {
      const need = 16 - this.#bufLen
      if (len < need) {
        for (let i = 0; i < len; i++) this.#buf[this.#bufLen++] = bytes[i]
        return
      }
      for (let i = 0; i < need; i++) this.#buf[this.#bufLen++] = bytes[i]
      this.#block(this.#buf, 0)
      this.#bufLen = 0
      offset = need
    }

    const end = len - 15
    while (offset < end) {
      this.#block(bytes, offset)
      offset += 16
    }

    if (offset < len) {
      while (offset < len) this.#buf[this.#bufLen++] = bytes[offset++]
    }
  }

  /**
   * Feed additional bytes or UTF-8 string data into the hash state.
   *
   * @param {HashInput} data
   * @returns {this}
   */
  update(data) {
    if (typeof data !== 'string') {
      this.#updateBytes(data, data.length)
      return this
    }
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      this.#updateBytes(SCRATCH, scratchLen)
      return this
    }
    const bytes = encodeUtf8(data)
    this.#updateBytes(bytes, bytes.length)
    return this
  }

  /**
   * Compute the digest bytes without mutating internal state.
   *
   * @param {Uint8Array} [out]
   * @returns {Uint8Array}
   */
  digest(out) {
    return x64Finalize(
      this.#h1Hi,
      this.#h1Lo,
      this.#h2Hi,
      this.#h2Lo,
      this.#buf,
      0,
      this.#bufLen,
      this.#totalLen,
      this.#outLen,
      this.#byteOrder,
      prepareOut(out, this.#outLen)
    )
  }

  /**
   * Compute the lowercase hexadecimal digest without mutating state.
   *
   * @returns {string}
   */
  digestHex() {
    return bytesToHex(this.digest())
  }

  /**
   * Reset the hasher to its initial state.
   *
   * @param {Murmur3StreamOptions} [options]
   * @returns {this}
   */
  reset(options) {
    if (options?.seed !== undefined) this.#seed = options.seed | 0
    if (options?.byteOrder !== undefined) this.#byteOrder = options.byteOrder
    this.#h1Hi = 0
    this.#h1Lo = this.#seed
    this.#h2Hi = 0
    this.#h2Lo = this.#seed
    this.#bufLen = 0
    this.#totalLen = 0
    return this
  }
}

/**
 * Incremental streaming MurmurHash3 (`x64-128`) hasher.
 *
 * @implements {HashBytes}
 */
export class Murmur3X64128 extends Murmur3X64Base {
  /**
   * @param {Murmur3StreamOptions} [options]
   */
  constructor(options) {
    super(16, options)
  }
}

/**
 * Incremental streaming MurmurHash3 (`x64-64`) hasher.
 *
 * @implements {HashBytes}
 */
export class Murmur3X6464 extends Murmur3X64Base {
  /**
   * @param {Murmur3StreamOptions} [options]
   */
  constructor(options) {
    super(8, options)
  }
}
