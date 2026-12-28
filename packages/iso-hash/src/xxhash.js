/**
 * Synchronous pure-JS `xxHash32`, `xxHash64`, and `XXH3-64` one-shot and
 * incremental streaming implementations.
 *
 * No async WASM bootstrap and zero `BigInt` allocations inside hot loops.
 *
 * @see https://github.com/Cyan4973/xxHash/blob/dev/doc/xxhash_spec.md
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
  encodeUtf8,
  encodeUtf8Range,
  SCRATCH,
  SCRATCH_MAX_UTF16_CHUNK,
  safeUtf16ChunkEnd,
} from './internal/utf8.js'

export { Xxh364, xxh364 } from './internal/xxh3.js'

/**
 * @import { ByteOrder, Hash32, Hash64, HashInput } from './types.js'
 */

// ---------------------------------------------------------------------------
// xxHash32
// ---------------------------------------------------------------------------

const P32_1 = 0x9e3779b1 | 0
const P32_2 = 0x85ebca77 | 0
const P32_3 = 0xc2b2ae3d | 0
const P32_4 = 0x27d4eb2f | 0
const P32_5 = 0x165667b1 | 0

/**
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} seed
 * @returns {number}
 */
function xxh32Bytes(bytes, len, seed) {
  let h32 = 0
  let i = 0

  if (len >= 16) {
    let v1 = (seed + P32_1 + P32_2) | 0
    let v2 = (seed + P32_2) | 0
    let v3 = seed | 0
    let v4 = (seed - P32_1) | 0

    const limit = len - 15
    while (i < limit) {
      let k =
        bytes[i] |
        (bytes[i + 1] << 8) |
        (bytes[i + 2] << 16) |
        (bytes[i + 3] << 24)
      v1 = (v1 + Math.imul(k, P32_2)) | 0
      v1 = Math.imul((v1 << 13) | (v1 >>> 19), P32_1)

      k =
        bytes[i + 4] |
        (bytes[i + 5] << 8) |
        (bytes[i + 6] << 16) |
        (bytes[i + 7] << 24)
      v2 = (v2 + Math.imul(k, P32_2)) | 0
      v2 = Math.imul((v2 << 13) | (v2 >>> 19), P32_1)

      k =
        bytes[i + 8] |
        (bytes[i + 9] << 8) |
        (bytes[i + 10] << 16) |
        (bytes[i + 11] << 24)
      v3 = (v3 + Math.imul(k, P32_2)) | 0
      v3 = Math.imul((v3 << 13) | (v3 >>> 19), P32_1)

      k =
        bytes[i + 12] |
        (bytes[i + 13] << 8) |
        (bytes[i + 14] << 16) |
        (bytes[i + 15] << 24)
      v4 = (v4 + Math.imul(k, P32_2)) | 0
      v4 = Math.imul((v4 << 13) | (v4 >>> 19), P32_1)

      i += 16
    }

    h32 =
      (((v1 << 1) | (v1 >>> 31)) +
        ((v2 << 7) | (v2 >>> 25)) +
        ((v3 << 12) | (v3 >>> 20)) +
        ((v4 << 18) | (v4 >>> 14))) |
      0
  } else {
    h32 = (seed + P32_5) | 0
  }

  h32 = (h32 + len) | 0

  const end4 = len - 3
  while (i < end4) {
    const k =
      bytes[i] |
      (bytes[i + 1] << 8) |
      (bytes[i + 2] << 16) |
      (bytes[i + 3] << 24)
    h32 = (h32 + Math.imul(k, P32_3)) | 0
    h32 = Math.imul((h32 << 17) | (h32 >>> 15), P32_4)
    i += 4
  }

  while (i < len) {
    h32 = (h32 + Math.imul(bytes[i++], P32_5)) | 0
    h32 = Math.imul((h32 << 11) | (h32 >>> 21), P32_1)
  }

  h32 ^= h32 >>> 15
  h32 = Math.imul(h32, P32_2)
  h32 ^= h32 >>> 13
  h32 = Math.imul(h32, P32_3)
  h32 ^= h32 >>> 16
  return h32 >>> 0
}

/**
 * Direct inline ASCII fast-path for `xxh32`.
 *
 * @param {string} str
 * @param {number} seed
 * @returns {number}
 */
function xxh32String(str, seed) {
  const len = str.length
  if (len > 512) {
    const bytes = encodeUtf8(str)
    return xxh32Bytes(bytes, bytes.length, seed)
  }
  let h32 = 0
  let i = 0

  if (len >= 16) {
    let v1 = (seed + P32_1 + P32_2) | 0
    let v2 = (seed + P32_2) | 0
    let v3 = seed | 0
    let v4 = (seed - P32_1) | 0

    const limit = len - 15
    while (i < limit) {
      const c0 = str.charCodeAt(i)
      const c1 = str.charCodeAt(i + 1)
      const c2 = str.charCodeAt(i + 2)
      const c3 = str.charCodeAt(i + 3)
      const c4 = str.charCodeAt(i + 4)
      const c5 = str.charCodeAt(i + 5)
      const c6 = str.charCodeAt(i + 6)
      const c7 = str.charCodeAt(i + 7)
      const c8 = str.charCodeAt(i + 8)
      const c9 = str.charCodeAt(i + 9)
      const c10 = str.charCodeAt(i + 10)
      const c11 = str.charCodeAt(i + 11)
      const c12 = str.charCodeAt(i + 12)
      const c13 = str.charCodeAt(i + 13)
      const c14 = str.charCodeAt(i + 14)
      const c15 = str.charCodeAt(i + 15)
      if (
        (c0 |
          c1 |
          c2 |
          c3 |
          c4 |
          c5 |
          c6 |
          c7 |
          c8 |
          c9 |
          c10 |
          c11 |
          c12 |
          c13 |
          c14 |
          c15) >
        0x7f
      ) {
        const scratchLen = encodeStringToScratch(str)
        if (scratchLen >= 0) return xxh32Bytes(SCRATCH, scratchLen, seed)
        const bytes = encodeUtf8(str)
        return xxh32Bytes(bytes, bytes.length, seed)
      }

      let k = c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)
      v1 = (v1 + Math.imul(k, P32_2)) | 0
      v1 = Math.imul((v1 << 13) | (v1 >>> 19), P32_1)

      k = c4 | (c5 << 8) | (c6 << 16) | (c7 << 24)
      v2 = (v2 + Math.imul(k, P32_2)) | 0
      v2 = Math.imul((v2 << 13) | (v2 >>> 19), P32_1)

      k = c8 | (c9 << 8) | (c10 << 16) | (c11 << 24)
      v3 = (v3 + Math.imul(k, P32_2)) | 0
      v3 = Math.imul((v3 << 13) | (v3 >>> 19), P32_1)

      k = c12 | (c13 << 8) | (c14 << 16) | (c15 << 24)
      v4 = (v4 + Math.imul(k, P32_2)) | 0
      v4 = Math.imul((v4 << 13) | (v4 >>> 19), P32_1)

      i += 16
    }

    h32 =
      (((v1 << 1) | (v1 >>> 31)) +
        ((v2 << 7) | (v2 >>> 25)) +
        ((v3 << 12) | (v3 >>> 20)) +
        ((v4 << 18) | (v4 >>> 14))) |
      0
  } else {
    h32 = (seed + P32_5) | 0
  }

  h32 = (h32 + len) | 0

  const end4 = len - 3
  while (i < end4) {
    const c0 = str.charCodeAt(i)
    const c1 = str.charCodeAt(i + 1)
    const c2 = str.charCodeAt(i + 2)
    const c3 = str.charCodeAt(i + 3)
    if ((c0 | c1 | c2 | c3) > 0x7f) {
      const scratchLen = encodeStringToScratch(str)
      if (scratchLen >= 0) return xxh32Bytes(SCRATCH, scratchLen, seed)
      const bytes = encodeUtf8(str)
      return xxh32Bytes(bytes, bytes.length, seed)
    }
    const k = c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)
    h32 = (h32 + Math.imul(k, P32_3)) | 0
    h32 = Math.imul((h32 << 17) | (h32 >>> 15), P32_4)
    i += 4
  }

  while (i < len) {
    const c = str.charCodeAt(i++)
    if (c > 0x7f) {
      const scratchLen = encodeStringToScratch(str)
      if (scratchLen >= 0) return xxh32Bytes(SCRATCH, scratchLen, seed)
      const bytes = encodeUtf8(str)
      return xxh32Bytes(bytes, bytes.length, seed)
    }
    h32 = (h32 + Math.imul(c, P32_5)) | 0
    h32 = Math.imul((h32 << 11) | (h32 >>> 21), P32_1)
  }

  h32 ^= h32 >>> 15
  h32 = Math.imul(h32, P32_2)
  h32 ^= h32 >>> 13
  h32 = Math.imul(h32, P32_3)
  h32 ^= h32 >>> 16
  return h32 >>> 0
}

/**
 * Compute the 32-bit `xxHash32` hash of `data`.
 *
 * @param {HashInput} data
 * @param {number} [seed=0]
 * @returns {number} Unsigned 32-bit hash (`0..0xffffffff`).
 */
export function xxh32(data, seed = 0) {
  if (typeof data === 'string') return xxh32String(data, seed)
  return xxh32Bytes(data, data.length, seed)
}

/**
 * Incremental streaming `xxHash32` hasher.
 *
 * @implements {Hash32}
 */
export class Xxh32 {
  #seed = 0
  #v1 = 0
  #v2 = 0
  #v3 = 0
  #v4 = 0
  #buf = new Uint8Array(16)
  #bufLen = 0
  #totalLen = 0

  /**
   * @param {number} [seed=0]
   */
  constructor(seed = 0) {
    this.reset(seed)
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} off
   */
  #stripe(bytes, off) {
    let k =
      bytes[off] |
      (bytes[off + 1] << 8) |
      (bytes[off + 2] << 16) |
      (bytes[off + 3] << 24)
    let v = (this.#v1 + Math.imul(k, P32_2)) | 0
    this.#v1 = Math.imul((v << 13) | (v >>> 19), P32_1)

    k =
      bytes[off + 4] |
      (bytes[off + 5] << 8) |
      (bytes[off + 6] << 16) |
      (bytes[off + 7] << 24)
    v = (this.#v2 + Math.imul(k, P32_2)) | 0
    this.#v2 = Math.imul((v << 13) | (v >>> 19), P32_1)

    k =
      bytes[off + 8] |
      (bytes[off + 9] << 8) |
      (bytes[off + 10] << 16) |
      (bytes[off + 11] << 24)
    v = (this.#v3 + Math.imul(k, P32_2)) | 0
    this.#v3 = Math.imul((v << 13) | (v >>> 19), P32_1)

    k =
      bytes[off + 12] |
      (bytes[off + 13] << 8) |
      (bytes[off + 14] << 16) |
      (bytes[off + 15] << 24)
    v = (this.#v4 + Math.imul(k, P32_2)) | 0
    this.#v4 = Math.imul((v << 13) | (v >>> 19), P32_1)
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
      this.#stripe(this.#buf, 0)
      this.#bufLen = 0
      offset = need
    }

    const limit = len - 15
    while (offset < limit) {
      this.#stripe(bytes, offset)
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
    let offset = 0
    const len = data.length
    while (offset < len) {
      const end = safeUtf16ChunkEnd(data, offset, SCRATCH_MAX_UTF16_CHUNK)
      const written = encodeUtf8Range(data, offset, end, SCRATCH, 0)
      this.#updateBytes(SCRATCH, written)
      offset = end
    }
    return this
  }

  /**
   * @returns {number}
   */
  digest() {
    let h32 = 0
    if (this.#totalLen >= 16) {
      const v1 = this.#v1
      const v2 = this.#v2
      const v3 = this.#v3
      const v4 = this.#v4
      h32 =
        (((v1 << 1) | (v1 >>> 31)) +
          ((v2 << 7) | (v2 >>> 25)) +
          ((v3 << 12) | (v3 >>> 20)) +
          ((v4 << 18) | (v4 >>> 14))) |
        0
    } else {
      h32 = (this.#seed + P32_5) | 0
    }

    h32 = (h32 + (this.#totalLen | 0)) | 0

    let i = 0
    const len = this.#bufLen
    const end4 = len - 3
    while (i < end4) {
      const k =
        this.#buf[i] |
        (this.#buf[i + 1] << 8) |
        (this.#buf[i + 2] << 16) |
        (this.#buf[i + 3] << 24)
      h32 = (h32 + Math.imul(k, P32_3)) | 0
      h32 = Math.imul((h32 << 17) | (h32 >>> 15), P32_4)
      i += 4
    }

    while (i < len) {
      h32 = (h32 + Math.imul(this.#buf[i++], P32_5)) | 0
      h32 = Math.imul((h32 << 11) | (h32 >>> 21), P32_1)
    }

    h32 ^= h32 >>> 15
    h32 = Math.imul(h32, P32_2)
    h32 ^= h32 >>> 13
    h32 = Math.imul(h32, P32_3)
    h32 ^= h32 >>> 16
    return h32 >>> 0
  }

  /**
   * @returns {string}
   */
  digestHex() {
    return hex32(this.digest())
  }

  /**
   * @param {number} [seed]
   * @returns {this}
   */
  reset(seed) {
    if (seed !== undefined) this.#seed = seed | 0
    const s = this.#seed
    this.#v1 = (s + P32_1 + P32_2) | 0
    this.#v2 = (s + P32_2) | 0
    this.#v3 = s
    this.#v4 = (s - P32_1) | 0
    this.#bufLen = 0
    this.#totalLen = 0
    return this
  }
}

// ---------------------------------------------------------------------------
// xxHash64 (pure 32-bit Math.imul arithmetic)
// ---------------------------------------------------------------------------

// PRIME64_1 = 0x9E3779B1_85EBCA87
const P64_1_HI = 0x9e3779b1 | 0
const P64_1_LO = 0x85ebca87 | 0
const P64_1_LO_H = 0x85eb
const P64_1_LO_L = 0xca87

// PRIME64_2 = 0xC2B2AE3D_27D4EB4F
const P64_2_HI = 0xc2b2ae3d | 0
const P64_2_LO = 0x27d4eb4f | 0
const P64_2_LO_H = 0x27d4
const P64_2_LO_L = 0xeb4f

// PRIME64_3 = 0x165667B1_9E3779F9
const P64_3_HI = 0x165667b1 | 0
const P64_3_LO = 0x9e3779f9 | 0
const P64_3_LO_H = 0x9e37
const P64_3_LO_L = 0x79f9

// PRIME64_4 = 0x85EBCA77_C2B2AE63
const P64_4_HI = 0x85ebca77 | 0
const P64_4_LO = 0xc2b2ae63 | 0

// PRIME64_5 = 0x27D4EB2F_165667C5
const P64_5_HI = 0x27d4eb2f | 0
const P64_5_LO = 0x165667c5 | 0
const P64_5_LO_H = 0x1656
const P64_5_LO_L = 0x67c5

// Module-level output registers for zero-alloc internal 64-bit returns
let r64Hi = 0
let r64Lo = 0

/**
 * `round64(acc, input)` = `rotl64(acc + input * P64_2, 31) * P64_1`,
 * writing into `(r64Hi, r64Lo)`.
 *
 * @param {number} accHi
 * @param {number} accLo
 * @param {number} inHi
 * @param {number} inLo
 */
function round64(accHi, accLo, inHi, inLo) {
  // input * P64_2
  let a0 = inLo & 0xffff
  let a1 = inLo >>> 16
  let p00 = Math.imul(a0, P64_2_LO_L)
  let p01 = Math.imul(a0, P64_2_LO_H)
  let p10 = Math.imul(a1, P64_2_LO_L)
  let p11 = Math.imul(a1, P64_2_LO_H)
  let mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  const mLo = (mid << 16) | (p00 & 0xffff) | 0
  const mHi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(inHi, P64_2_LO) +
      Math.imul(inLo, P64_2_HI)) |
    0

  // acc += m (branchless carry)
  const sLo = (accLo + mLo) | 0
  const sHi =
    (accHi + mHi + (((accLo & mLo) | ((accLo | mLo) & ~sLo)) >>> 31)) | 0

  // rotl64(s, 31)
  const rotHi = (sHi << 31) | (sLo >>> 1)
  const rotLo = (sLo << 31) | (sHi >>> 1)

  // rot * P64_1
  a0 = rotLo & 0xffff
  a1 = rotLo >>> 16
  p00 = Math.imul(a0, P64_1_LO_L)
  p01 = Math.imul(a0, P64_1_LO_H)
  p10 = Math.imul(a1, P64_1_LO_L)
  p11 = Math.imul(a1, P64_1_LO_H)
  mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  r64Lo = (mid << 16) | (p00 & 0xffff) | 0
  r64Hi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(rotHi, P64_1_LO) +
      Math.imul(rotLo, P64_1_HI)) |
    0
}

/**
 * `mergeRound64(acc, val)` = `(acc ^ round64(0, val)) * P64_1 + P64_4`,
 * writing into `(r64Hi, r64Lo)`.
 *
 * @param {number} accHi
 * @param {number} accLo
 * @param {number} valHi
 * @param {number} valLo
 */
function mergeRound64(accHi, accLo, valHi, valLo) {
  round64(0, 0, valHi, valLo)
  const xHi = accHi ^ r64Hi
  const xLo = accLo ^ r64Lo

  const a0 = xLo & 0xffff
  const a1 = xLo >>> 16
  const p00 = Math.imul(a0, P64_1_LO_L)
  const p01 = Math.imul(a0, P64_1_LO_H)
  const p10 = Math.imul(a1, P64_1_LO_L)
  const p11 = Math.imul(a1, P64_1_LO_H)
  const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  const mLo = (mid << 16) | (p00 & 0xffff) | 0
  const mHi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(xHi, P64_1_LO) +
      Math.imul(xLo, P64_1_HI)) |
    0

  const sLo = (mLo + P64_4_LO) | 0
  r64Hi = (mHi + P64_4_HI + (sLo >>> 0 < mLo >>> 0 ? 1 : 0)) | 0
  r64Lo = sLo
}

/**
 * Finalize `xxh64` over `tail[tailOff..tailOff + tailLen)` with total byte
 * length `totalLen`, writing result into `(r64Hi, r64Lo)`.
 *
 * @param {number} hHi
 * @param {number} hLo
 * @param {Uint8Array} tail
 * @param {number} tailOff
 * @param {number} tailLen
 * @param {number} totalLen
 */
function xxh64Finalize(hHi, hLo, tail, tailOff, tailLen, totalLen) {
  // h64 += totalLen
  const lenLo = totalLen | 0
  const lenHi = Math.floor(totalLen / 0x1_0000_0000) | 0
  const sLo = (hLo + lenLo) | 0
  hHi = (hHi + lenHi + (sLo >>> 0 < hLo >>> 0 ? 1 : 0)) | 0
  hLo = sLo

  let i = tailOff
  const end = tailOff + tailLen

  // 8-byte chunks
  const end8 = end - 7
  while (i < end8) {
    const kLo =
      tail[i] | (tail[i + 1] << 8) | (tail[i + 2] << 16) | (tail[i + 3] << 24)
    const kHi =
      tail[i + 4] |
      (tail[i + 5] << 8) |
      (tail[i + 6] << 16) |
      (tail[i + 7] << 24)
    round64(0, 0, kHi, kLo)
    hHi ^= r64Hi
    hLo ^= r64Lo
    // rotl64(h, 27) * P64_1 + P64_4
    const rotHi = (hHi << 27) | (hLo >>> 5)
    const rotLo = (hLo << 27) | (hHi >>> 5)
    const a0 = rotLo & 0xffff
    const a1 = rotLo >>> 16
    const p00 = Math.imul(a0, P64_1_LO_L)
    const p01 = Math.imul(a0, P64_1_LO_H)
    const p10 = Math.imul(a1, P64_1_LO_L)
    const p11 = Math.imul(a1, P64_1_LO_H)
    const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    const mLo = (mid << 16) | (p00 & 0xffff) | 0
    const mHi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(rotHi, P64_1_LO) +
        Math.imul(rotLo, P64_1_HI)) |
      0
    hLo = (mLo + P64_4_LO) | 0
    hHi = (mHi + P64_4_HI + (hLo >>> 0 < mLo >>> 0 ? 1 : 0)) | 0
    i += 8
  }

  // Optional 4-byte chunk
  if (i + 4 <= end) {
    const kLo =
      tail[i] | (tail[i + 1] << 8) | (tail[i + 2] << 16) | (tail[i + 3] << 24)
    // u32(kLo) * P64_1
    let a0 = kLo & 0xffff
    let a1 = kLo >>> 16
    let p00 = Math.imul(a0, P64_1_LO_L)
    let p01 = Math.imul(a0, P64_1_LO_H)
    let p10 = Math.imul(a1, P64_1_LO_L)
    let p11 = Math.imul(a1, P64_1_LO_H)
    let mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    let mLo = (mid << 16) | (p00 & 0xffff) | 0
    let mHi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(kLo, P64_1_HI)) |
      0
    hHi ^= mHi
    hLo ^= mLo
    // rotl64(h, 23) * P64_2 + P64_3
    const rotHi = (hHi << 23) | (hLo >>> 9)
    const rotLo = (hLo << 23) | (hHi >>> 9)
    a0 = rotLo & 0xffff
    a1 = rotLo >>> 16
    p00 = Math.imul(a0, P64_2_LO_L)
    p01 = Math.imul(a0, P64_2_LO_H)
    p10 = Math.imul(a1, P64_2_LO_L)
    p11 = Math.imul(a1, P64_2_LO_H)
    mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    mLo = (mid << 16) | (p00 & 0xffff) | 0
    mHi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(rotHi, P64_2_LO) +
        Math.imul(rotLo, P64_2_HI)) |
      0
    hLo = (mLo + P64_3_LO) | 0
    hHi = (mHi + P64_3_HI + (hLo >>> 0 < mLo >>> 0 ? 1 : 0)) | 0
    i += 4
  }

  // Remaining 1-byte tail
  while (i < end) {
    const b = tail[i++]
    // b * P64_5 (b in 0..255)
    let p00 = Math.imul(b, P64_5_LO_L)
    let p01 = Math.imul(b, P64_5_LO_H)
    let mid = (p00 >>> 16) + (p01 & 0xffff)
    const mLo = (mid << 16) | (p00 & 0xffff) | 0
    const mHi = ((p01 >>> 16) + (mid >>> 16) + Math.imul(b, P64_5_HI)) | 0
    hHi ^= mHi
    hLo ^= mLo
    // rotl64(h, 11) * P64_1
    const rotHi = (hHi << 11) | (hLo >>> 21)
    const rotLo = (hLo << 11) | (hHi >>> 21)
    const a0 = rotLo & 0xffff
    const a1 = rotLo >>> 16
    p00 = Math.imul(a0, P64_1_LO_L)
    p01 = Math.imul(a0, P64_1_LO_H)
    const p10 = Math.imul(a1, P64_1_LO_L)
    const p11 = Math.imul(a1, P64_1_LO_H)
    mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    hLo = (mid << 16) | (p00 & 0xffff) | 0
    hHi =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(rotHi, P64_1_LO) +
        Math.imul(rotLo, P64_1_HI)) |
      0
  }

  // Avalanche
  hLo ^= hHi >>> 1
  let a0 = hLo & 0xffff
  let a1 = hLo >>> 16
  let p00 = Math.imul(a0, P64_2_LO_L)
  let p01 = Math.imul(a0, P64_2_LO_H)
  let p10 = Math.imul(a1, P64_2_LO_L)
  let p11 = Math.imul(a1, P64_2_LO_H)
  let mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  let tLo = (mid << 16) | (p00 & 0xffff) | 0
  hHi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(hHi, P64_2_LO) +
      Math.imul(hLo, P64_2_HI)) |
    0
  hLo = tLo

  hLo ^= (hLo >>> 29) | (hHi << 3)
  hHi ^= hHi >>> 29

  a0 = hLo & 0xffff
  a1 = hLo >>> 16
  p00 = Math.imul(a0, P64_3_LO_L)
  p01 = Math.imul(a0, P64_3_LO_H)
  p10 = Math.imul(a1, P64_3_LO_L)
  p11 = Math.imul(a1, P64_3_LO_H)
  mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  tLo = (mid << 16) | (p00 & 0xffff) | 0
  hHi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(hHi, P64_3_LO) +
      Math.imul(hLo, P64_3_HI)) |
    0
  hLo = tLo

  r64Lo = hLo ^ hHi
  r64Hi = hHi
}

/**
 * Converge 4 64-bit accumulators into `(r64Hi, r64Lo)`.
 *
 * @param {number} v1Hi
 * @param {number} v1Lo
 * @param {number} v2Hi
 * @param {number} v2Lo
 * @param {number} v3Hi
 * @param {number} v3Lo
 * @param {number} v4Hi
 * @param {number} v4Lo
 */
function xxh64Converge(v1Hi, v1Lo, v2Hi, v2Lo, v3Hi, v3Lo, v4Hi, v4Lo) {
  const r1Hi = (v1Hi << 1) | (v1Lo >>> 31)
  const r1Lo = (v1Lo << 1) | (v1Hi >>> 31)
  const r2Hi = (v2Hi << 7) | (v2Lo >>> 25)
  const r2Lo = (v2Lo << 7) | (v2Hi >>> 25)
  const r3Hi = (v3Hi << 12) | (v3Lo >>> 20)
  const r3Lo = (v3Lo << 12) | (v3Hi >>> 20)
  const r4Hi = (v4Hi << 18) | (v4Lo >>> 14)
  const r4Lo = (v4Lo << 18) | (v4Hi >>> 14)

  let hLo = (r1Lo + r2Lo) | 0
  let hHi = (r1Hi + r2Hi + (hLo >>> 0 < r1Lo >>> 0 ? 1 : 0)) | 0
  let tLo = (hLo + r3Lo) | 0
  hHi = (hHi + r3Hi + (tLo >>> 0 < hLo >>> 0 ? 1 : 0)) | 0
  hLo = tLo
  tLo = (hLo + r4Lo) | 0
  hHi = (hHi + r4Hi + (tLo >>> 0 < hLo >>> 0 ? 1 : 0)) | 0
  hLo = tLo

  mergeRound64(hHi, hLo, v1Hi, v1Lo)
  mergeRound64(r64Hi, r64Lo, v2Hi, v2Lo)
  mergeRound64(r64Hi, r64Lo, v3Hi, v3Lo)
  mergeRound64(r64Hi, r64Lo, v4Hi, v4Lo)
}

/**
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} seedHi
 * @param {number} seedLo
 */
function xxh64Bytes(bytes, len, seedHi, seedLo) {
  let hHi = 0
  let hLo = 0
  let i = 0

  if (len >= 32) {
    // v1 = seed + P64_1 + P64_2
    const tLo = (seedLo + P64_1_LO) | 0
    const tHi = (seedHi + P64_1_HI + (tLo >>> 0 < seedLo >>> 0 ? 1 : 0)) | 0
    let v1Lo = (tLo + P64_2_LO) | 0
    let v1Hi = (tHi + P64_2_HI + (v1Lo >>> 0 < tLo >>> 0 ? 1 : 0)) | 0

    // v2 = seed + P64_2
    let v2Lo = (seedLo + P64_2_LO) | 0
    let v2Hi = (seedHi + P64_2_HI + (v2Lo >>> 0 < seedLo >>> 0 ? 1 : 0)) | 0

    // v3 = seed
    let v3Lo = seedLo
    let v3Hi = seedHi

    // v4 = seed - P64_1
    let v4Lo = (seedLo - P64_1_LO) | 0
    let v4Hi = (seedHi - P64_1_HI - (seedLo >>> 0 < P64_1_LO >>> 0 ? 1 : 0)) | 0

    const limit = len - 31
    while (i < limit) {
      round64(
        v1Hi,
        v1Lo,
        bytes[i + 4] |
          (bytes[i + 5] << 8) |
          (bytes[i + 6] << 16) |
          (bytes[i + 7] << 24),
        bytes[i] |
          (bytes[i + 1] << 8) |
          (bytes[i + 2] << 16) |
          (bytes[i + 3] << 24)
      )
      v1Hi = r64Hi
      v1Lo = r64Lo

      round64(
        v2Hi,
        v2Lo,
        bytes[i + 12] |
          (bytes[i + 13] << 8) |
          (bytes[i + 14] << 16) |
          (bytes[i + 15] << 24),
        bytes[i + 8] |
          (bytes[i + 9] << 8) |
          (bytes[i + 10] << 16) |
          (bytes[i + 11] << 24)
      )
      v2Hi = r64Hi
      v2Lo = r64Lo

      round64(
        v3Hi,
        v3Lo,
        bytes[i + 20] |
          (bytes[i + 21] << 8) |
          (bytes[i + 22] << 16) |
          (bytes[i + 23] << 24),
        bytes[i + 16] |
          (bytes[i + 17] << 8) |
          (bytes[i + 18] << 16) |
          (bytes[i + 19] << 24)
      )
      v3Hi = r64Hi
      v3Lo = r64Lo

      round64(
        v4Hi,
        v4Lo,
        bytes[i + 28] |
          (bytes[i + 29] << 8) |
          (bytes[i + 30] << 16) |
          (bytes[i + 31] << 24),
        bytes[i + 24] |
          (bytes[i + 25] << 8) |
          (bytes[i + 26] << 16) |
          (bytes[i + 27] << 24)
      )
      v4Hi = r64Hi
      v4Lo = r64Lo

      i += 32
    }

    xxh64Converge(v1Hi, v1Lo, v2Hi, v2Lo, v3Hi, v3Lo, v4Hi, v4Lo)
    hHi = r64Hi
    hLo = r64Lo
  } else {
    hLo = (seedLo + P64_5_LO) | 0
    hHi = (seedHi + P64_5_HI + (hLo >>> 0 < seedLo >>> 0 ? 1 : 0)) | 0
  }

  xxh64Finalize(hHi, hLo, bytes, i, len - i, len)
}

/**
 * Compute the 64-bit `xxHash64` hash of `data`.
 *
 * @param {HashInput} data
 * @param {number | bigint} [seed=0]
 * @returns {bigint} Unsigned 64-bit hash.
 */
export function xxh64(data, seed = 0) {
  const sHi = seedHi64(seed)
  const sLo = seedLo64(seed)
  if (typeof data === 'string') {
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      xxh64Bytes(SCRATCH, scratchLen, sHi, sLo)
      return u64ToBigInt(r64Hi, r64Lo)
    }
    const bytes = encodeUtf8(data)
    xxh64Bytes(bytes, bytes.length, sHi, sLo)
    return u64ToBigInt(r64Hi, r64Lo)
  }
  xxh64Bytes(data, data.length, sHi, sLo)
  return u64ToBigInt(r64Hi, r64Lo)
}

/**
 * Incremental streaming `xxHash64` hasher.
 *
 * @implements {Hash64}
 */
export class Xxh64 {
  #seedHi = 0
  #seedLo = 0
  #v1Hi = 0
  #v1Lo = 0
  #v2Hi = 0
  #v2Lo = 0
  #v3Hi = 0
  #v3Lo = 0
  #v4Hi = 0
  #v4Lo = 0
  #buf = new Uint8Array(32)
  #bufLen = 0
  #totalLen = 0

  /**
   * @param {number | bigint} [seed=0]
   */
  constructor(seed = 0) {
    this.reset(seed)
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} off
   */
  #stripe(bytes, off) {
    round64(
      this.#v1Hi,
      this.#v1Lo,
      bytes[off + 4] |
        (bytes[off + 5] << 8) |
        (bytes[off + 6] << 16) |
        (bytes[off + 7] << 24),
      bytes[off] |
        (bytes[off + 1] << 8) |
        (bytes[off + 2] << 16) |
        (bytes[off + 3] << 24)
    )
    this.#v1Hi = r64Hi
    this.#v1Lo = r64Lo

    round64(
      this.#v2Hi,
      this.#v2Lo,
      bytes[off + 12] |
        (bytes[off + 13] << 8) |
        (bytes[off + 14] << 16) |
        (bytes[off + 15] << 24),
      bytes[off + 8] |
        (bytes[off + 9] << 8) |
        (bytes[off + 10] << 16) |
        (bytes[off + 11] << 24)
    )
    this.#v2Hi = r64Hi
    this.#v2Lo = r64Lo

    round64(
      this.#v3Hi,
      this.#v3Lo,
      bytes[off + 20] |
        (bytes[off + 21] << 8) |
        (bytes[off + 22] << 16) |
        (bytes[off + 23] << 24),
      bytes[off + 16] |
        (bytes[off + 17] << 8) |
        (bytes[off + 18] << 16) |
        (bytes[off + 19] << 24)
    )
    this.#v3Hi = r64Hi
    this.#v3Lo = r64Lo

    round64(
      this.#v4Hi,
      this.#v4Lo,
      bytes[off + 28] |
        (bytes[off + 29] << 8) |
        (bytes[off + 30] << 16) |
        (bytes[off + 31] << 24),
      bytes[off + 24] |
        (bytes[off + 25] << 8) |
        (bytes[off + 26] << 16) |
        (bytes[off + 27] << 24)
    )
    this.#v4Hi = r64Hi
    this.#v4Lo = r64Lo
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
      const need = 32 - this.#bufLen
      if (len < need) {
        for (let i = 0; i < len; i++) this.#buf[this.#bufLen++] = bytes[i]
        return
      }
      for (let i = 0; i < need; i++) this.#buf[this.#bufLen++] = bytes[i]
      this.#stripe(this.#buf, 0)
      this.#bufLen = 0
      offset = need
    }

    const limit = len - 31
    while (offset < limit) {
      this.#stripe(bytes, offset)
      offset += 32
    }

    if (offset < len) {
      while (offset < len) this.#buf[this.#bufLen++] = bytes[offset++]
    }
  }

  #finalize() {
    let hHi = 0
    let hLo = 0
    if (this.#totalLen >= 32) {
      xxh64Converge(
        this.#v1Hi,
        this.#v1Lo,
        this.#v2Hi,
        this.#v2Lo,
        this.#v3Hi,
        this.#v3Lo,
        this.#v4Hi,
        this.#v4Lo
      )
      hHi = r64Hi
      hLo = r64Lo
    } else {
      hLo = (this.#seedLo + P64_5_LO) | 0
      hHi =
        (this.#seedHi + P64_5_HI + (hLo >>> 0 < this.#seedLo >>> 0 ? 1 : 0)) | 0
    }
    xxh64Finalize(hHi, hLo, this.#buf, 0, this.#bufLen, this.#totalLen)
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
    let offset = 0
    const len = data.length
    while (offset < len) {
      const end = safeUtf16ChunkEnd(data, offset, SCRATCH_MAX_UTF16_CHUNK)
      const written = encodeUtf8Range(data, offset, end, SCRATCH, 0)
      this.#updateBytes(SCRATCH, written)
      offset = end
    }
    return this
  }

  /**
   * @returns {bigint}
   */
  digest() {
    this.#finalize()
    return u64ToBigInt(r64Hi, r64Lo)
  }

  /**
   * @param {Uint8Array} [out]
   * @param {ByteOrder} [byteOrder='be']
   * @returns {Uint8Array}
   */
  digestBytes(out, byteOrder = 'be') {
    this.#finalize()
    const target = prepareOut(out, 8)
    if (byteOrder === 'le') {
      writeU64LE(target, 0, r64Hi, r64Lo)
    } else {
      writeU64BE(target, 0, r64Hi, r64Lo)
    }
    return target
  }

  /**
   * @param {ByteOrder} [byteOrder='be']
   * @returns {string}
   */
  digestHex(byteOrder = 'be') {
    this.#finalize()
    return hex64(r64Hi, r64Lo, byteOrder)
  }

  /**
   * @param {number | bigint} [seed]
   * @returns {this}
   */
  reset(seed) {
    if (seed !== undefined) {
      this.#seedHi = seedHi64(seed)
      this.#seedLo = seedLo64(seed)
    }
    const sHi = this.#seedHi
    const sLo = this.#seedLo

    const tLo = (sLo + P64_1_LO) | 0
    const tHi = (sHi + P64_1_HI + (tLo >>> 0 < sLo >>> 0 ? 1 : 0)) | 0
    this.#v1Lo = (tLo + P64_2_LO) | 0
    this.#v1Hi = (tHi + P64_2_HI + (this.#v1Lo >>> 0 < tLo >>> 0 ? 1 : 0)) | 0

    this.#v2Lo = (sLo + P64_2_LO) | 0
    this.#v2Hi = (sHi + P64_2_HI + (this.#v2Lo >>> 0 < sLo >>> 0 ? 1 : 0)) | 0

    this.#v3Lo = sLo
    this.#v3Hi = sHi

    this.#v4Lo = (sLo - P64_1_LO) | 0
    this.#v4Hi = (sHi - P64_1_HI - (sLo >>> 0 < P64_1_LO >>> 0 ? 1 : 0)) | 0

    this.#bufLen = 0
    this.#totalLen = 0
    return this
  }
}
