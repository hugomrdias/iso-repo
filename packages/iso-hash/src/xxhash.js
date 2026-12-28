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
  m64Hi,
  m64Lo,
  mul64Const,
  prepareOut,
  seedHi64,
  seedLo64,
  u32LE,
  u64ToBigInt,
  writeU64BE,
  writeU64LE,
} from './internal/u64.js'
import { encodeStringToScratch, encodeUtf8, SCRATCH } from './internal/utf8.js'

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

let s32v1 = 0
let s32v2 = 0
let s32v3 = 0
let s32v4 = 0

/**
 * Process full 16-byte stripes in `bytes[offset..end)` into `(s32v1..s32v4)`.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 * @param {number} v1
 * @param {number} v2
 * @param {number} v3
 * @param {number} v4
 */
function xxh32Stripes(bytes, offset, end, v1, v2, v3, v4) {
  v1 |= 0
  v2 |= 0
  v3 |= 0
  v4 |= 0
  for (let i = offset | 0; i < end; i += 16) {
    v1 =
      (v1 +
        Math.imul(
          bytes[i] |
            (bytes[i + 1] << 8) |
            (bytes[i + 2] << 16) |
            (bytes[i + 3] << 24),
          P32_2
        )) |
      0
    v1 = Math.imul((v1 << 13) | (v1 >>> 19), P32_1)
    v2 =
      (v2 +
        Math.imul(
          bytes[i + 4] |
            (bytes[i + 5] << 8) |
            (bytes[i + 6] << 16) |
            (bytes[i + 7] << 24),
          P32_2
        )) |
      0
    v2 = Math.imul((v2 << 13) | (v2 >>> 19), P32_1)
    v3 =
      (v3 +
        Math.imul(
          bytes[i + 8] |
            (bytes[i + 9] << 8) |
            (bytes[i + 10] << 16) |
            (bytes[i + 11] << 24),
          P32_2
        )) |
      0
    v3 = Math.imul((v3 << 13) | (v3 >>> 19), P32_1)
    v4 =
      (v4 +
        Math.imul(
          bytes[i + 12] |
            (bytes[i + 13] << 8) |
            (bytes[i + 14] << 16) |
            (bytes[i + 15] << 24),
          P32_2
        )) |
      0
    v4 = Math.imul((v4 << 13) | (v4 >>> 19), P32_1)
  }
  s32v1 = v1
  s32v2 = v2
  s32v3 = v3
  s32v4 = v4
}

/**
 * @param {number} h32
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 * @returns {number}
 */
function xxh32Finalize(h32, bytes, offset, end) {
  let i = offset
  const end4 = end - 3
  while (i < end4) {
    h32 = (h32 + Math.imul(u32LE(bytes, i), P32_3)) | 0
    h32 = Math.imul((h32 << 17) | (h32 >>> 15), P32_4)
    i += 4
  }
  while (i < end) {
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
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} seed
 * @returns {number}
 */
function xxh32Bytes(bytes, len, seed) {
  let h32
  let i = 0
  if (len >= 16) {
    const end = len - (len & 15)
    xxh32Stripes(
      bytes,
      0,
      end,
      (seed + P32_1 + P32_2) | 0,
      (seed + P32_2) | 0,
      seed | 0,
      (seed - P32_1) | 0
    )
    h32 =
      (((s32v1 << 1) | (s32v1 >>> 31)) +
        ((s32v2 << 7) | (s32v2 >>> 25)) +
        ((s32v3 << 12) | (s32v3 >>> 20)) +
        ((s32v4 << 18) | (s32v4 >>> 14))) |
      0
    i = end
  } else {
    h32 = (seed + P32_5) | 0
  }
  return xxh32Finalize((h32 + len) | 0, bytes, i, len)
}

/**
 * Direct inline ASCII fast-path for short strings (`<= 512`), delegating
 * non-ASCII or long strings to `SCRATCH` / `TextEncoder`.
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
  if (len >= 16) {
    return xxh32Bytes(SCRATCH, encodeStringToScratch(str), seed)
  }
  let h32 = (seed + P32_5 + len) | 0
  let i = 0
  const end4 = len - 3
  while (i < end4) {
    const c0 = str.charCodeAt(i)
    const c1 = str.charCodeAt(i + 1)
    const c2 = str.charCodeAt(i + 2)
    const c3 = str.charCodeAt(i + 3)
    if ((c0 | c1 | c2 | c3) > 0x7f) {
      return xxh32Bytes(SCRATCH, encodeStringToScratch(str), seed)
    }
    h32 = (h32 + Math.imul(c0 | (c1 << 8) | (c2 << 16) | (c3 << 24), P32_3)) | 0
    h32 = Math.imul((h32 << 17) | (h32 >>> 15), P32_4)
    i += 4
  }
  while (i < len) {
    const c = str.charCodeAt(i++)
    if (c > 0x7f) return xxh32Bytes(SCRATCH, encodeStringToScratch(str), seed)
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

  /** @param {number} [seed=0] */
  constructor(seed = 0) {
    this.reset(seed)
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
      xxh32Stripes(this.#buf, 0, 16, this.#v1, this.#v2, this.#v3, this.#v4)
      this.#v1 = s32v1
      this.#v2 = s32v2
      this.#v3 = s32v3
      this.#v4 = s32v4
      this.#bufLen = 0
      offset = need
    }

    const stripesEnd = len - ((len - offset) & 15)
    if (stripesEnd > offset) {
      xxh32Stripes(
        bytes,
        offset,
        stripesEnd,
        this.#v1,
        this.#v2,
        this.#v3,
        this.#v4
      )
      this.#v1 = s32v1
      this.#v2 = s32v2
      this.#v3 = s32v3
      this.#v4 = s32v4
      offset = stripesEnd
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

  /** @returns {number} */
  digest() {
    const h32 =
      this.#totalLen >= 16
        ? (((this.#v1 << 1) | (this.#v1 >>> 31)) +
            ((this.#v2 << 7) | (this.#v2 >>> 25)) +
            ((this.#v3 << 12) | (this.#v3 >>> 20)) +
            ((this.#v4 << 18) | (this.#v4 >>> 14))) |
          0
        : (this.#seed + P32_5) | 0
    return xxh32Finalize(
      (h32 + (this.#totalLen | 0)) | 0,
      this.#buf,
      0,
      this.#bufLen
    )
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
// xxHash64 (branchless split-32 Math.imul arithmetic)
// ---------------------------------------------------------------------------

const P64_1_HI = 0x9e3779b1 | 0
const P64_1_LO = 0x85ebca87 | 0
const P64_1_LO_H = 0x85eb
const P64_1_LO_L = 0xca87

const P64_2_HI = 0xc2b2ae3d | 0
const P64_2_LO = 0x27d4eb4f | 0
const P64_2_LO_H = 0x27d4
const P64_2_LO_L = 0xeb4f

const P64_3_HI = 0x165667b1 | 0
const P64_3_LO = 0x9e3779f9 | 0
const P64_3_LO_H = 0x9e37
const P64_3_LO_L = 0x79f9

const P64_4_HI = 0x85ebca77 | 0
const P64_4_LO = 0xc2b2ae63 | 0

const P64_5_HI = 0x27d4eb2f | 0
const P64_5_LO = 0x165667c5 | 0
const P64_5_LO_H = 0x1656
const P64_5_LO_L = 0x67c5

let r64Hi = 0
let r64Lo = 0
let s64v1Hi = 0
let s64v1Lo = 0
let s64v2Hi = 0
let s64v2Lo = 0
let s64v3Hi = 0
let s64v3Lo = 0
let s64v4Hi = 0
let s64v4Lo = 0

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

  const sLo = (accLo + mLo) | 0
  const sHi =
    (accHi + mHi + (((accLo & mLo) | ((accLo | mLo) & ~sLo)) >>> 31)) | 0

  const rotHi = (sHi << 31) | (sLo >>> 1)
  const rotLo = (sLo << 31) | (sHi >>> 1)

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
 * Process full 32-byte stripes in `bytes[offset..end)` into `(s64v1..s64v4)`.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 * @param {number} v1Hi
 * @param {number} v1Lo
 * @param {number} v2Hi
 * @param {number} v2Lo
 * @param {number} v3Hi
 * @param {number} v3Lo
 * @param {number} v4Hi
 * @param {number} v4Lo
 */
function xxh64Stripes(
  bytes,
  offset,
  end,
  v1Hi,
  v1Lo,
  v2Hi,
  v2Lo,
  v3Hi,
  v3Lo,
  v4Hi,
  v4Lo
) {
  for (let i = offset; i < end; i += 32) {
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
  }
  s64v1Hi = v1Hi
  s64v1Lo = v1Lo
  s64v2Hi = v2Hi
  s64v2Lo = v2Lo
  s64v3Hi = v3Hi
  s64v3Lo = v3Lo
  s64v4Hi = v4Hi
  s64v4Lo = v4Lo
}

/**
 * `mergeRound64(acc, val)` = `(acc ^ round64(0, val)) * P64_1 + P64_4`.
 *
 * @param {number} accHi
 * @param {number} accLo
 * @param {number} valHi
 * @param {number} valLo
 */
function mergeRound64(accHi, accLo, valHi, valLo) {
  round64(0, 0, valHi, valLo)
  mul64Const(
    accHi ^ r64Hi,
    accLo ^ r64Lo,
    P64_1_HI,
    P64_1_LO,
    P64_1_LO_H,
    P64_1_LO_L
  )
  const sLo = (m64Lo + P64_4_LO) | 0
  r64Hi = (m64Hi + P64_4_HI + (sLo >>> 0 < m64Lo >>> 0 ? 1 : 0)) | 0
  r64Lo = sLo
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
 * Finalize `xxh64` over `tail[tailOff..tailOff + tailLen)` into `(r64Hi, r64Lo)`.
 *
 * @param {number} hHi
 * @param {number} hLo
 * @param {Uint8Array} tail
 * @param {number} tailOff
 * @param {number} tailLen
 * @param {number} totalLen
 */
function xxh64Finalize(hHi, hLo, tail, tailOff, tailLen, totalLen) {
  const lenLo = totalLen | 0
  const lenHi = Math.floor(totalLen / 0x1_0000_0000) | 0
  const sLo = (hLo + lenLo) | 0
  hHi = (hHi + lenHi + (sLo >>> 0 < hLo >>> 0 ? 1 : 0)) | 0
  hLo = sLo

  let i = tailOff
  const end = tailOff + tailLen

  const end8 = end - 7
  while (i < end8) {
    round64(0, 0, u32LE(tail, i + 4), u32LE(tail, i))
    hHi ^= r64Hi
    hLo ^= r64Lo
    mul64Const(
      (hHi << 27) | (hLo >>> 5),
      (hLo << 27) | (hHi >>> 5),
      P64_1_HI,
      P64_1_LO,
      P64_1_LO_H,
      P64_1_LO_L
    )
    hLo = (m64Lo + P64_4_LO) | 0
    hHi = (m64Hi + P64_4_HI + (hLo >>> 0 < m64Lo >>> 0 ? 1 : 0)) | 0
    i += 8
  }

  if (i + 4 <= end) {
    mul64Const(0, u32LE(tail, i), P64_1_HI, P64_1_LO, P64_1_LO_H, P64_1_LO_L)
    hHi ^= m64Hi
    hLo ^= m64Lo
    mul64Const(
      (hHi << 23) | (hLo >>> 9),
      (hLo << 23) | (hHi >>> 9),
      P64_2_HI,
      P64_2_LO,
      P64_2_LO_H,
      P64_2_LO_L
    )
    hLo = (m64Lo + P64_3_LO) | 0
    hHi = (m64Hi + P64_3_HI + (hLo >>> 0 < m64Lo >>> 0 ? 1 : 0)) | 0
    i += 4
  }

  while (i < end) {
    mul64Const(0, tail[i++], P64_5_HI, P64_5_LO, P64_5_LO_H, P64_5_LO_L)
    hHi ^= m64Hi
    hLo ^= m64Lo
    mul64Const(
      (hHi << 11) | (hLo >>> 21),
      (hLo << 11) | (hHi >>> 21),
      P64_1_HI,
      P64_1_LO,
      P64_1_LO_H,
      P64_1_LO_L
    )
    hHi = m64Hi
    hLo = m64Lo
  }

  mul64Const(hHi, hLo ^ (hHi >>> 1), P64_2_HI, P64_2_LO, P64_2_LO_H, P64_2_LO_L)
  hHi = m64Hi
  hLo = m64Lo
  hLo ^= (hLo >>> 29) | (hHi << 3)
  hHi ^= hHi >>> 29
  mul64Const(hHi, hLo, P64_3_HI, P64_3_LO, P64_3_LO_H, P64_3_LO_L)
  r64Lo = m64Lo ^ m64Hi
  r64Hi = m64Hi
}

/**
 * Compute initial `xxh64` 4-lane state from `(sHi, sLo)` into `(s64v1..s64v4)`.
 *
 * @param {number} sHi
 * @param {number} sLo
 */
function xxh64InitLanes(sHi, sLo) {
  const tLo = (sLo + P64_1_LO) | 0
  const tHi = (sHi + P64_1_HI + (tLo >>> 0 < sLo >>> 0 ? 1 : 0)) | 0
  s64v1Lo = (tLo + P64_2_LO) | 0
  s64v1Hi = (tHi + P64_2_HI + (s64v1Lo >>> 0 < tLo >>> 0 ? 1 : 0)) | 0

  s64v2Lo = (sLo + P64_2_LO) | 0
  s64v2Hi = (sHi + P64_2_HI + (s64v2Lo >>> 0 < sLo >>> 0 ? 1 : 0)) | 0

  s64v3Lo = sLo
  s64v3Hi = sHi

  s64v4Lo = (sLo - P64_1_LO) | 0
  s64v4Hi = (sHi - P64_1_HI - (sLo >>> 0 < P64_1_LO >>> 0 ? 1 : 0)) | 0
}

/**
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} seedHi
 * @param {number} seedLo
 */
function xxh64Bytes(bytes, len, seedHi, seedLo) {
  let hHi
  let hLo
  let i = 0
  if (len >= 32) {
    xxh64InitLanes(seedHi, seedLo)
    const end = len - (len & 31)
    xxh64Stripes(
      bytes,
      0,
      end,
      s64v1Hi,
      s64v1Lo,
      s64v2Hi,
      s64v2Lo,
      s64v3Hi,
      s64v3Lo,
      s64v4Hi,
      s64v4Lo
    )
    xxh64Converge(
      s64v1Hi,
      s64v1Lo,
      s64v2Hi,
      s64v2Lo,
      s64v3Hi,
      s64v3Lo,
      s64v4Hi,
      s64v4Lo
    )
    hHi = r64Hi
    hLo = r64Lo
    i = end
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
    const n = encodeStringToScratch(data)
    if (n >= 0) {
      xxh64Bytes(SCRATCH, n, sHi, sLo)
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

  /** @param {number | bigint} [seed=0] */
  constructor(seed = 0) {
    this.reset(seed)
  }

  #syncLanes() {
    this.#v1Hi = s64v1Hi
    this.#v1Lo = s64v1Lo
    this.#v2Hi = s64v2Hi
    this.#v2Lo = s64v2Lo
    this.#v3Hi = s64v3Hi
    this.#v3Lo = s64v3Lo
    this.#v4Hi = s64v4Hi
    this.#v4Lo = s64v4Lo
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
      xxh64Stripes(
        this.#buf,
        0,
        32,
        this.#v1Hi,
        this.#v1Lo,
        this.#v2Hi,
        this.#v2Lo,
        this.#v3Hi,
        this.#v3Lo,
        this.#v4Hi,
        this.#v4Lo
      )
      this.#syncLanes()
      this.#bufLen = 0
      offset = need
    }

    const stripesEnd = len - ((len - offset) & 31)
    if (stripesEnd > offset) {
      xxh64Stripes(
        bytes,
        offset,
        stripesEnd,
        this.#v1Hi,
        this.#v1Lo,
        this.#v2Hi,
        this.#v2Lo,
        this.#v3Hi,
        this.#v3Lo,
        this.#v4Hi,
        this.#v4Lo
      )
      this.#syncLanes()
      offset = stripesEnd
    }

    while (offset < len) this.#buf[this.#bufLen++] = bytes[offset++]
  }

  #finalize() {
    let hHi
    let hLo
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
    const n = encodeStringToScratch(data)
    if (n >= 0) {
      this.#updateBytes(SCRATCH, n)
      return this
    }
    const bytes = encodeUtf8(data)
    this.#updateBytes(bytes, bytes.length)
    return this
  }

  /** @returns {bigint} */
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
    if (byteOrder === 'le') writeU64LE(target, 0, r64Hi, r64Lo)
    else writeU64BE(target, 0, r64Hi, r64Lo)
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
    xxh64InitLanes(this.#seedHi, this.#seedLo)
    this.#syncLanes()
    this.#bufLen = 0
    this.#totalLen = 0
    return this
  }
}
