/**
 * FNV-1a 32-bit and 64-bit hashes with incremental streaming.
 *
 * `fnv1a64` uses split 32-bit `Math.imul` arithmetic (exploiting
 * `0x00000100_000001b3 = 2^40 + 0x1b3`) with zero `BigInt` allocations in hot
 * loops.
 *
 * @see https://datatracker.ietf.org/doc/html/draft-eastlake-fnv
 * @module
 */

import { hex32, hex64 } from './internal/hex.js'
import {
  prepareOut,
  seedHi64,
  seedLo64,
  u64ToBigInt,
  writeU64BE,
  writeU64LE,
} from './internal/u64.js'
import {
  encodeStringToScratch,
  encodeUtf8Range,
  SCRATCH,
  SCRATCH_MAX_UTF16_CHUNK,
  safeUtf16ChunkEnd,
} from './internal/utf8.js'

/**
 * @import { ByteOrder, Hash32, Hash64, HashInput } from './types.js'
 */

// ---------------------------------------------------------------------------
// FNV-1a 32-bit
// ---------------------------------------------------------------------------

const FNV32_OFFSET = 0x811c9dc5 | 0
const FNV32_PRIME = 0x01000193

/**
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} h
 * @returns {number}
 */
function fnv32Bytes(bytes, len, h) {
  let hash = h | 0
  for (let i = 0; i < len; i++) {
    hash ^= bytes[i]
    hash = Math.imul(hash, FNV32_PRIME)
  }
  return hash >>> 0
}

/**
 * @param {string} str
 * @param {number} offset
 * @param {number} hash
 * @returns {number}
 */
function fnv32Utf8Tail(str, offset, hash) {
  if (offset === 0) {
    const scratchLen = encodeStringToScratch(str)
    if (scratchLen >= 0) return fnv32Bytes(SCRATCH, scratchLen, hash)
  }
  const len = str.length
  let cur = hash
  let pos = offset
  while (pos < len) {
    const end = safeUtf16ChunkEnd(str, pos, SCRATCH_MAX_UTF16_CHUNK)
    const written = encodeUtf8Range(str, pos, end, SCRATCH, 0)
    cur = fnv32Bytes(SCRATCH, written, cur)
    pos = end
  }
  return cur
}

/**
 * @param {string} str
 * @param {number} h
 * @returns {number}
 */
function fnv32String(str, h) {
  let hash = h | 0
  const len = str.length
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c > 0x7f) {
      return fnv32Utf8Tail(str, i, hash >>> 0)
    }
    hash ^= c
    hash = Math.imul(hash, FNV32_PRIME)
  }
  return hash >>> 0
}

/**
 * Compute the 32-bit FNV-1a hash of `data`.
 *
 * @param {HashInput} data
 * @param {number} [init=0x811c9dc5]
 * @returns {number} Unsigned 32-bit hash (`0..0xffffffff`).
 */
export function fnv1a32(data, init = FNV32_OFFSET) {
  if (typeof data === 'string') return fnv32String(data, init)
  return fnv32Bytes(data, data.length, init)
}

/**
 * Incremental streaming 32-bit FNV-1a hasher.
 *
 * @implements {Hash32}
 */
export class Fnv1a32 {
  #hash = FNV32_OFFSET
  #init = FNV32_OFFSET

  /**
   * @param {number} [init=0x811c9dc5]
   */
  constructor(init = FNV32_OFFSET) {
    this.#init = init | 0
    this.#hash = this.#init
  }

  /**
   * @param {HashInput} data
   * @returns {this}
   */
  update(data) {
    this.#hash =
      typeof data === 'string'
        ? fnv32String(data, this.#hash) | 0
        : fnv32Bytes(data, data.length, this.#hash) | 0
    return this
  }

  /**
   * @returns {number}
   */
  digest() {
    return this.#hash >>> 0
  }

  /**
   * @returns {string}
   */
  digestHex() {
    return hex32(this.#hash)
  }

  /**
   * @param {number} [init]
   * @returns {this}
   */
  reset(init) {
    if (init !== undefined) this.#init = init | 0
    this.#hash = this.#init
    return this
  }
}

// ---------------------------------------------------------------------------
// FNV-1a 64-bit (split-32 Math.imul, zero BigInt in hot loop)
// ---------------------------------------------------------------------------

// Offset basis = 0xcbf29ce4_84222325
const FNV64_OFFSET_HI = 0xcbf29ce4 | 0
const FNV64_OFFSET_LO = 0x84222325 | 0
const FNV64_PRIME_LO = 0x1b3

// Module-level output registers for zero-alloc internal 64-bit returns
let rHi = 0
let rLo = 0

/**
 * Update `(hHi, hLo)` over `bytes[0..len)` and store result in `(rHi, rLo)`.
 *
 * Uses `h * (2^40 + 0x1b3) = h * 0x1b3 + (hLo << 8) * 2^32 (mod 2^64)`.
 *
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} hHi
 * @param {number} hLo
 */
function fnv64Bytes(bytes, len, hHi, hLo) {
  let hi = hHi | 0
  let lo = hLo | 0
  for (let i = 0; i < len; i++) {
    lo ^= bytes[i]
    const p0 = Math.imul(lo & 0xffff, FNV64_PRIME_LO)
    const p1 = Math.imul(lo >>> 16, FNV64_PRIME_LO)
    const mid = (p0 >>> 16) + p1
    hi = ((mid >>> 16) + Math.imul(hi, FNV64_PRIME_LO) + (lo << 8)) | 0
    lo = (mid << 16) | (p0 & 0xffff) | 0
  }
  rHi = hi
  rLo = lo
}

/**
 * Stream UTF-8 tail `str[offset..]` into `(rHi, rLo)`.
 *
 * @param {string} str
 * @param {number} offset
 * @param {number} hHi
 * @param {number} hLo
 */
function fnv64Utf8Tail(str, offset, hHi, hLo) {
  if (offset === 0) {
    const scratchLen = encodeStringToScratch(str)
    if (scratchLen >= 0) {
      fnv64Bytes(SCRATCH, scratchLen, hHi, hLo)
      return
    }
  }
  const len = str.length
  let hi = hHi
  let lo = hLo
  let pos = offset
  while (pos < len) {
    const end = safeUtf16ChunkEnd(str, pos, SCRATCH_MAX_UTF16_CHUNK)
    const written = encodeUtf8Range(str, pos, end, SCRATCH, 0)
    fnv64Bytes(SCRATCH, written, hi, lo)
    hi = rHi
    lo = rLo
    pos = end
  }
  rHi = hi
  rLo = lo
}

/**
 * Direct inline ASCII fast-path for `fnv1a64`, storing result in `(rHi, rLo)`.
 *
 * @param {string} str
 * @param {number} hHi
 * @param {number} hLo
 */
function fnv64String(str, hHi, hLo) {
  let hi = hHi | 0
  let lo = hLo | 0
  const len = str.length
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c > 0x7f) {
      fnv64Utf8Tail(str, i, hi, lo)
      return
    }
    lo ^= c
    const p0 = Math.imul(lo & 0xffff, FNV64_PRIME_LO)
    const p1 = Math.imul(lo >>> 16, FNV64_PRIME_LO)
    const mid = (p0 >>> 16) + p1
    hi = ((mid >>> 16) + Math.imul(hi, FNV64_PRIME_LO) + (lo << 8)) | 0
    lo = (mid << 16) | (p0 & 0xffff) | 0
  }
  rHi = hi
  rLo = lo
}

/**
 * Compute the 64-bit FNV-1a hash of `data`.
 *
 * @param {HashInput} data
 * @param {bigint} [init]
 * @returns {bigint} Unsigned 64-bit hash.
 */
export function fnv1a64(data, init) {
  const initHi = init === undefined ? FNV64_OFFSET_HI : seedHi64(init)
  const initLo = init === undefined ? FNV64_OFFSET_LO : seedLo64(init)
  if (typeof data === 'string') {
    fnv64String(data, initHi, initLo)
  } else {
    fnv64Bytes(data, data.length, initHi, initLo)
  }
  return u64ToBigInt(rHi, rLo)
}

/**
 * Incremental streaming 64-bit FNV-1a hasher.
 *
 * @implements {Hash64}
 */
export class Fnv1a64 {
  #hi = FNV64_OFFSET_HI
  #lo = FNV64_OFFSET_LO
  #initHi = FNV64_OFFSET_HI
  #initLo = FNV64_OFFSET_LO

  /**
   * @param {bigint} [init]
   */
  constructor(init) {
    if (init !== undefined) {
      this.#initHi = seedHi64(init)
      this.#initLo = seedLo64(init)
      this.#hi = this.#initHi
      this.#lo = this.#initLo
    }
  }

  /**
   * @param {HashInput} data
   * @returns {this}
   */
  update(data) {
    if (typeof data === 'string') {
      fnv64String(data, this.#hi, this.#lo)
    } else {
      fnv64Bytes(data, data.length, this.#hi, this.#lo)
    }
    this.#hi = rHi
    this.#lo = rLo
    return this
  }

  /**
   * @returns {bigint}
   */
  digest() {
    return u64ToBigInt(this.#hi, this.#lo)
  }

  /**
   * @param {Uint8Array} [out]
   * @param {ByteOrder} [byteOrder='be']
   * @returns {Uint8Array}
   */
  digestBytes(out, byteOrder = 'be') {
    const target = prepareOut(out, 8)
    if (byteOrder === 'le') {
      writeU64LE(target, 0, this.#hi, this.#lo)
    } else {
      writeU64BE(target, 0, this.#hi, this.#lo)
    }
    return target
  }

  /**
   * @param {ByteOrder} [byteOrder='be']
   * @returns {string}
   */
  digestHex(byteOrder = 'be') {
    return hex64(this.#hi, this.#lo, byteOrder)
  }

  /**
   * @param {bigint} [init]
   * @returns {this}
   */
  reset(init) {
    if (init !== undefined) {
      this.#initHi = seedHi64(init)
      this.#initLo = seedLo64(init)
    }
    this.#hi = this.#initHi
    this.#lo = this.#initLo
    return this
  }
}
