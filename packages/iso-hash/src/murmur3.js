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
  const end = len - (len & 3)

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

  const rem = len & 3
  if (rem !== 0) {
    let k1 = bytes[end]
    if (rem >= 2) k1 |= bytes[end + 1] << 8
    if (rem === 3) k1 |= bytes[end + 2] << 16
    k1 = Math.imul(k1, 0xcc9e2d51)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, 0x1b873593)
    h1 ^= k1
  }

  return fmix32(h1 ^ len) >>> 0
}

/**
 * Direct inline ASCII fast-path for short strings (`<= 512`), delegating
 * non-ASCII or long strings to `SCRATCH` / `TextEncoder`.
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
  const end = len - (len & 3)
  let i = 0

  for (; i < end; i += 4) {
    const c0 = str.charCodeAt(i)
    const c1 = str.charCodeAt(i + 1)
    const c2 = str.charCodeAt(i + 2)
    const c3 = str.charCodeAt(i + 3)
    if ((c0 | c1 | c2 | c3) > 0x7f) {
      return x8632Bytes(SCRATCH, encodeStringToScratch(str), seed)
    }
    let k1 = c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)
    k1 = Math.imul(k1, 0xcc9e2d51)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, 0x1b873593)

    h1 ^= k1
    h1 = (h1 << 13) | (h1 >>> 19)
    h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0
  }

  const rem = len & 3
  if (rem !== 0) {
    let k1 = 0
    for (let j = 0; j < rem; j++) {
      const c = str.charCodeAt(i + j)
      if (c > 0x7f) return x8632Bytes(SCRATCH, encodeStringToScratch(str), seed)
      k1 |= c << (j << 3)
    }
    k1 = Math.imul(k1, 0xcc9e2d51)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, 0x1b873593)
    h1 ^= k1
  }

  return fmix32(h1 ^ len) >>> 0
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

  /** @param {number} [seed=0] */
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
   * @param {HashInput} data
   * @returns {this}
   */
  update(data) {
    if (typeof data !== 'string') {
      this.#updateBytes(data, data.length)
      return this
    }
    const n = encodeStringToScratch(data)
    if (n >= 0) {
      this.#updateBytes(SCRATCH, n)
      return this
    }
    const bytes = encodeUtf8(data)
    this.#updateBytes(bytes, bytes.length)
    return this
  }

  /** @returns {number} */
  digest() {
    let h1 = this.#h1
    if (this.#remLen !== 0) {
      let k1 = Math.imul(this.#rem, 0xcc9e2d51)
      k1 = (k1 << 15) | (k1 >>> 17)
      k1 = Math.imul(k1, 0x1b873593)
      h1 ^= k1
    }
    return fmix32(h1 ^ (this.#totalLen | 0)) >>> 0
  }

  /** @returns {string} */
  digestHex() {
    return hex32(this.digest())
  }

  /**
   * @param {number} [seed]
   * @returns {this}
   */
  reset(seed) {
    if (seed !== undefined) this.#seed = seed | 0
    this.#h1 = this.#seed
    this.#rem = 0
    this.#remLen = 0
    this.#totalLen = 0
    return this
  }
}

// ---------------------------------------------------------------------------
// MurmurHash3_x86_128 (shared block compressor for one-shot & streaming)
// ---------------------------------------------------------------------------

const X86_C1 = 0x239b961b | 0
const X86_C2 = 0xab0e9789 | 0
const X86_C3 = 0x38b34ae5 | 0
const X86_C4 = 0xa1e38b93 | 0

let s86h1 = 0
let s86h2 = 0
let s86h3 = 0
let s86h4 = 0

/**
 * Compress full 16-byte blocks in `bytes[offset..end)` into `(s86h1..s86h4)`.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 * @param {number} h1
 * @param {number} h2
 * @param {number} h3
 * @param {number} h4
 */
function x86128Compress(bytes, offset, end, h1, h2, h3, h4) {
  for (let i = offset; i < end; i += 16) {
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

    k1 = Math.imul(k1, X86_C1)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, X86_C2)
    h1 ^= k1
    h1 = (h1 << 19) | (h1 >>> 13)
    h1 = (Math.imul((h1 + h2) | 0, 5) + 0x561ccd1b) | 0

    k2 = Math.imul(k2, X86_C2)
    k2 = (k2 << 16) | (k2 >>> 16)
    k2 = Math.imul(k2, X86_C3)
    h2 ^= k2
    h2 = (h2 << 17) | (h2 >>> 15)
    h2 = (Math.imul((h2 + h3) | 0, 5) + 0x0bcaa747) | 0

    k3 = Math.imul(k3, X86_C3)
    k3 = (k3 << 17) | (k3 >>> 15)
    k3 = Math.imul(k3, X86_C4)
    h3 ^= k3
    h3 = (h3 << 15) | (h3 >>> 17)
    h3 = (Math.imul((h3 + h4) | 0, 5) + 0x96cd1c35) | 0

    k4 = Math.imul(k4, X86_C4)
    k4 = (k4 << 18) | (k4 >>> 14)
    k4 = Math.imul(k4, X86_C1)
    h4 ^= k4
    h4 = (h4 << 13) | (h4 >>> 19)
    h4 = (Math.imul((h4 + h1) | 0, 5) + 0x32ac3b17) | 0
  }
  s86h1 = h1
  s86h2 = h2
  s86h3 = h3
  s86h4 = h4
}

/**
 * @param {number} h1
 * @param {number} h2
 * @param {number} h3
 * @param {number} h4
 * @param {Uint8Array} tail
 * @param {number} tailOff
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
  tailOff,
  tailLen,
  totalLen,
  byteOrder,
  out
) {
  if (tailLen > 12) {
    let k4 = tail[tailOff + 12]
    if (tailLen >= 14) k4 |= tail[tailOff + 13] << 8
    if (tailLen >= 15) k4 |= tail[tailOff + 14] << 16
    k4 = Math.imul(k4, X86_C4)
    k4 = (k4 << 18) | (k4 >>> 14)
    h4 ^= Math.imul(k4, X86_C1)
  }
  if (tailLen > 8) {
    let k3 = tail[tailOff + 8]
    if (tailLen >= 10) k3 |= tail[tailOff + 9] << 8
    if (tailLen >= 11) k3 |= tail[tailOff + 10] << 16
    if (tailLen >= 12) k3 |= tail[tailOff + 11] << 24
    k3 = Math.imul(k3, X86_C3)
    k3 = (k3 << 17) | (k3 >>> 15)
    h3 ^= Math.imul(k3, X86_C4)
  }
  if (tailLen > 4) {
    let k2 = tail[tailOff + 4]
    if (tailLen >= 6) k2 |= tail[tailOff + 5] << 8
    if (tailLen >= 7) k2 |= tail[tailOff + 6] << 16
    if (tailLen >= 8) k2 |= tail[tailOff + 7] << 24
    k2 = Math.imul(k2, X86_C2)
    k2 = (k2 << 16) | (k2 >>> 16)
    h2 ^= Math.imul(k2, X86_C3)
  }
  if (tailLen > 0) {
    let k1 = tail[tailOff]
    if (tailLen >= 2) k1 |= tail[tailOff + 1] << 8
    if (tailLen >= 3) k1 |= tail[tailOff + 2] << 16
    if (tailLen >= 4) k1 |= tail[tailOff + 3] << 24
    k1 = Math.imul(k1, X86_C1)
    k1 = (k1 << 15) | (k1 >>> 17)
    h1 ^= Math.imul(k1, X86_C2)
  }

  const len32 = totalLen | 0
  h1 ^= len32
  h2 ^= len32
  h3 ^= len32
  h4 ^= len32

  h1 = (h1 + h2 + h3 + h4) | 0
  h2 = (h2 + h1) | 0
  h3 = (h3 + h1) | 0
  h4 = (h4 + h1) | 0

  h1 = fmix32(h1)
  h2 = fmix32(h2)
  h3 = fmix32(h3)
  h4 = fmix32(h4)

  h1 = (h1 + h2 + h3 + h4) | 0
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
 * @param {HashInput} data
 * @param {number} seed
 * @param {ByteOrder} byteOrder
 * @param {Uint8Array | undefined} out
 * @returns {Uint8Array}
 */
function x86128Hash(data, seed, byteOrder, out) {
  let bytes
  let len
  if (typeof data === 'string') {
    const n = encodeStringToScratch(data)
    if (n >= 0) {
      bytes = SCRATCH
      len = n
    } else {
      bytes = encodeUtf8(data)
      len = bytes.length
    }
  } else {
    bytes = data
    len = data.length
  }
  const s = seed | 0
  const tailLen = len & 15
  const end = len - tailLen
  x86128Compress(bytes, 0, end, s, s, s, s)
  return x86128Finalize(
    s86h1,
    s86h2,
    s86h3,
    s86h4,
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
  return x86128Hash(
    data,
    options?.seed ?? 0,
    options?.byteOrder ?? 'le',
    options?.out
  )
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
  return x86128Hash(data, seed, 'be', out)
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

  /** @param {Murmur3StreamOptions} [options] */
  constructor(options) {
    this.reset({
      seed: options?.seed ?? 0,
      byteOrder: options?.byteOrder ?? 'le',
    })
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
      x86128Compress(this.#buf, 0, 16, this.#h1, this.#h2, this.#h3, this.#h4)
      this.#h1 = s86h1
      this.#h2 = s86h2
      this.#h3 = s86h3
      this.#h4 = s86h4
      this.#bufLen = 0
      offset = need
    }

    const blocksEnd = len - ((len - offset) & 15)
    if (blocksEnd > offset) {
      x86128Compress(
        bytes,
        offset,
        blocksEnd,
        this.#h1,
        this.#h2,
        this.#h3,
        this.#h4
      )
      this.#h1 = s86h1
      this.#h2 = s86h2
      this.#h3 = s86h3
      this.#h4 = s86h4
      offset = blocksEnd
    }

    while (offset < len) this.#buf[this.#bufLen++] = bytes[offset++]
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
    const n = encodeStringToScratch(data)
    if (n >= 0) {
      this.#updateBytes(SCRATCH, n)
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

  /** @returns {string} */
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
// MurmurHash3_x64_128 & MurmurHash3_x64_64 (branchless split-32 Math.imul)
// ---------------------------------------------------------------------------

const X64_C1_HI = 0x87c37b91 | 0
const X64_C1_LO = 0x114253d5 | 0
const X64_C1_LO_H = 0x1142
const X64_C1_LO_L = 0x53d5

const X64_C2_HI = 0x4cf5ad43 | 0
const X64_C2_LO = 0x2745937f | 0
const X64_C2_LO_H = 0x2745
const X64_C2_LO_L = 0x937f

const FM1_HI = 0xff51afd7 | 0
const FM1_LO = 0xed558ccd | 0
const FM1_LO_H = 0xed55
const FM1_LO_L = 0x8ccd

const FM2_HI = 0xc4ceb9fe | 0
const FM2_LO = 0x1a85ec53 | 0
const FM2_LO_H = 0x1a85
const FM2_LO_L = 0xec53

let s64h1Hi = 0
let s64h1Lo = 0
let s64h2Hi = 0
let s64h2Lo = 0
let m64Hi = 0
let m64Lo = 0

/**
 * Module-local 64x64 constant multiply (avoids cross-module live-binding reads).
 *
 * @param {number} aHi
 * @param {number} aLo
 * @param {number} cHi
 * @param {number} cLo
 * @param {number} cLoH
 * @param {number} cLoL
 */
function mul64Const(aHi, aLo, cHi, cLo, cLoH, cLoL) {
  const a0 = aLo & 0xffff
  const a1 = aLo >>> 16
  const p00 = Math.imul(a0, cLoL)
  const p01 = Math.imul(a0, cLoH)
  const p10 = Math.imul(a1, cLoL)
  const p11 = Math.imul(a1, cLoH)
  const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  m64Lo = (mid << 16) | (p00 & 0xffff) | 0
  m64Hi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(aHi, cLo) +
      Math.imul(aLo, cHi)) |
    0
}

/**
 * Compress full 16-byte blocks in `bytes[offset..end)` into `(s64h1Hi..s64h2Lo)`.
 * All inner arithmetic stays in local CPU registers with branchless carries.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 * @param {number} h1Hi
 * @param {number} h1Lo
 * @param {number} h2Hi
 * @param {number} h2Lo
 */
function x64Compress(bytes, offset, end, h1Hi, h1Lo, h2Hi, h2Lo) {
  h1Hi |= 0
  h1Lo |= 0
  h2Hi |= 0
  h2Lo |= 0
  for (let i = offset | 0; i < end; i += 16) {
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

    // k1 = rotl64(k1 * C1, 31) * C2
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

    // h1 = (rotl64(h1 ^ k1, 27) + h2) * 5 + 0x52dce729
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

    // k2 = rotl64(k2 * C2, 33) * C1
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

    // h2 = (rotl64(h2 ^ k2, 31) + h1) * 5 + 0x38495ab5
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

  s64h1Hi = h1Hi
  s64h1Lo = h1Lo
  s64h2Hi = h2Hi
  s64h2Lo = h2Lo
}

/**
 * `fmix64` avalanche writing result into `(s64h1Hi, s64h1Lo)`.
 *
 * @param {number} hi
 * @param {number} lo
 */
function fmix64(hi, lo) {
  lo ^= hi >>> 1
  let a0 = lo & 0xffff
  let a1 = lo >>> 16
  let p00 = Math.imul(a0, FM1_LO_L)
  let p01 = Math.imul(a0, FM1_LO_H)
  let p10 = Math.imul(a1, FM1_LO_L)
  let p11 = Math.imul(a1, FM1_LO_H)
  let mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  let tLo = (mid << 16) | (p00 & 0xffff) | 0
  hi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(hi, FM1_LO) +
      Math.imul(lo, FM1_HI)) |
    0
  lo = tLo ^ (hi >>> 1)

  a0 = lo & 0xffff
  a1 = lo >>> 16
  p00 = Math.imul(a0, FM2_LO_L)
  p01 = Math.imul(a0, FM2_LO_H)
  p10 = Math.imul(a1, FM2_LO_L)
  p11 = Math.imul(a1, FM2_LO_H)
  mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  tLo = (mid << 16) | (p00 & 0xffff) | 0
  hi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(hi, FM2_LO) +
      Math.imul(lo, FM2_HI)) |
    0
  s64h1Hi = hi
  s64h1Lo = tLo ^ (hi >>> 1)
}

/**
 * Finalize `x64-128` / `x64-64` state in `(s64h1Hi..s64h2Lo)` and write
 * `outLen` (`8` or `16`) bytes.
 *
 * @param {Uint8Array} tail
 * @param {number} tailOff
 * @param {number} tailLen
 * @param {number} totalLen
 * @param {8 | 16} outLen
 * @param {ByteOrder} byteOrder
 * @param {Uint8Array} out
 * @returns {Uint8Array}
 */
function x64Finalize(tail, tailOff, tailLen, totalLen, outLen, byteOrder, out) {
  let h1Hi = s64h1Hi | 0
  let h1Lo = s64h1Lo | 0
  let h2Hi = s64h2Hi | 0
  let h2Lo = s64h2Lo | 0
  if (tailLen !== 0) {
    if (tailLen > 8) {
      let k2Hi = 0
      let k2Lo = tail[tailOff + 8]
      if (tailLen >= 10) k2Lo |= tail[tailOff + 9] << 8
      if (tailLen >= 11) k2Lo |= tail[tailOff + 10] << 16
      if (tailLen >= 12) k2Lo |= tail[tailOff + 11] << 24
      if (tailLen >= 13) k2Hi |= tail[tailOff + 12]
      if (tailLen >= 14) k2Hi |= tail[tailOff + 13] << 8
      if (tailLen >= 15) k2Hi |= tail[tailOff + 14] << 16
      mul64Const(k2Hi, k2Lo, X64_C2_HI, X64_C2_LO, X64_C2_LO_H, X64_C2_LO_L)
      mul64Const(
        (m64Lo << 1) | (m64Hi >>> 31),
        (m64Hi << 1) | (m64Lo >>> 31),
        X64_C1_HI,
        X64_C1_LO,
        X64_C1_LO_H,
        X64_C1_LO_L
      )
      h2Hi ^= m64Hi
      h2Lo ^= m64Lo
    }

    let k1Hi = 0
    let k1Lo = tail[tailOff]
    if (tailLen >= 2) k1Lo |= tail[tailOff + 1] << 8
    if (tailLen >= 3) k1Lo |= tail[tailOff + 2] << 16
    if (tailLen >= 4) k1Lo |= tail[tailOff + 3] << 24
    if (tailLen >= 5) k1Hi |= tail[tailOff + 4]
    if (tailLen >= 6) k1Hi |= tail[tailOff + 5] << 8
    if (tailLen >= 7) k1Hi |= tail[tailOff + 6] << 16
    if (tailLen >= 8) k1Hi |= tail[tailOff + 7] << 24
    mul64Const(k1Hi, k1Lo, X64_C1_HI, X64_C1_LO, X64_C1_LO_H, X64_C1_LO_L)
    mul64Const(
      (m64Hi << 31) | (m64Lo >>> 1),
      (m64Lo << 31) | (m64Hi >>> 1),
      X64_C2_HI,
      X64_C2_LO,
      X64_C2_LO_H,
      X64_C2_LO_L
    )
    h1Hi ^= m64Hi
    h1Lo ^= m64Lo
  }

  const lenLo = totalLen | 0
  const lenHi = Math.floor(totalLen / 0x1_0000_0000) | 0
  h1Lo ^= lenLo
  h1Hi ^= lenHi
  h2Lo ^= lenLo
  h2Hi ^= lenHi

  let tLo = (h1Lo + h2Lo) | 0
  h1Hi = (h1Hi + h2Hi + (tLo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0
  h1Lo = tLo

  tLo = (h2Lo + h1Lo) | 0
  h2Hi = (h2Hi + h1Hi + (tLo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0
  h2Lo = tLo

  fmix64(h1Hi, h1Lo)
  h1Hi = s64h1Hi
  h1Lo = s64h1Lo

  fmix64(h2Hi, h2Lo)
  h2Hi = s64h1Hi
  h2Lo = s64h1Lo

  tLo = (h1Lo + h2Lo) | 0
  h1Hi = (h1Hi + h2Hi + (tLo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0
  h1Lo = tLo

  if (byteOrder === 'be') {
    writeU64BE(out, 0, h1Hi, h1Lo)
    if (outLen === 16) {
      tLo = (h2Lo + h1Lo) | 0
      h2Hi = (h2Hi + h1Hi + (tLo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0
      writeU64BE(out, 8, h2Hi, tLo)
    }
  } else {
    writeU64LE(out, 0, h1Hi, h1Lo)
    if (outLen === 16) {
      tLo = (h2Lo + h1Lo) | 0
      h2Hi = (h2Hi + h1Hi + (tLo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0
      writeU64LE(out, 8, h2Hi, tLo)
    }
  }
  return out
}

/**
 * @param {HashInput} data
 * @param {number} seed
 * @param {8 | 16} outLen
 * @param {ByteOrder} byteOrder
 * @param {Uint8Array | undefined} out
 * @returns {Uint8Array}
 */
function x64Hash(data, seed, outLen, byteOrder, out) {
  let bytes
  let len
  if (typeof data === 'string') {
    const n = encodeStringToScratch(data)
    if (n >= 0) {
      bytes = SCRATCH
      len = n
    } else {
      bytes = encodeUtf8(data)
      len = bytes.length
    }
  } else {
    bytes = data
    len = data.length
  }
  const s = seed | 0
  const tailLen = len & 15
  const end = len - tailLen
  if (end === 0) {
    s64h1Hi = 0
    s64h1Lo = s
    s64h2Hi = 0
    s64h2Lo = s
  } else {
    x64Compress(bytes, 0, end, 0, s, 0, s)
  }
  return x64Finalize(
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
  return x64Hash(
    data,
    options?.seed ?? 0,
    16,
    options?.byteOrder ?? 'le',
    options?.out
  )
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
  return x64Hash(data, seed, 16, 'be', out)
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
  return x64Hash(
    data,
    options?.seed ?? 0,
    8,
    options?.byteOrder ?? 'le',
    options?.out
  )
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
  return x64Hash(data, seed, 8, 'be', out)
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
    this.#outLen = outLen
    this.reset({
      seed: options?.seed ?? 0,
      byteOrder: options?.byteOrder ?? 'le',
    })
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
      x64Compress(
        this.#buf,
        0,
        16,
        this.#h1Hi,
        this.#h1Lo,
        this.#h2Hi,
        this.#h2Lo
      )
      this.#h1Hi = s64h1Hi
      this.#h1Lo = s64h1Lo
      this.#h2Hi = s64h2Hi
      this.#h2Lo = s64h2Lo
      this.#bufLen = 0
      offset = need
    }

    const blocksEnd = len - ((len - offset) & 15)
    if (blocksEnd > offset) {
      x64Compress(
        bytes,
        offset,
        blocksEnd,
        this.#h1Hi,
        this.#h1Lo,
        this.#h2Hi,
        this.#h2Lo
      )
      this.#h1Hi = s64h1Hi
      this.#h1Lo = s64h1Lo
      this.#h2Hi = s64h2Hi
      this.#h2Lo = s64h2Lo
      offset = blocksEnd
    }

    while (offset < len) this.#buf[this.#bufLen++] = bytes[offset++]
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
    const n = encodeStringToScratch(data)
    if (n >= 0) {
      this.#updateBytes(SCRATCH, n)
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
    s64h1Hi = this.#h1Hi
    s64h1Lo = this.#h1Lo
    s64h2Hi = this.#h2Hi
    s64h2Lo = this.#h2Lo
    return x64Finalize(
      this.#buf,
      0,
      this.#bufLen,
      this.#totalLen,
      this.#outLen,
      this.#byteOrder,
      prepareOut(out, this.#outLen)
    )
  }

  /** @returns {string} */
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
  /** @param {Murmur3StreamOptions} [options] */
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
  /** @param {Murmur3StreamOptions} [options] */
  constructor(options) {
    super(8, options)
  }
}
