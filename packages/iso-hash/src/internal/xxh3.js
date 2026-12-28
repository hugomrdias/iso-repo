/**
 * Synchronous pure-JS `XXH3-64` one-shot and incremental streaming
 * implementation using split 32-bit `Math.imul` arithmetic (zero `BigInt` in
 * hot loops).
 *
 * Isolated in an internal module so bundlers tree-shake it completely when
 * callers only import `xxh32` or `xxh64` from `iso-hash/xxhash`.
 *
 * @see https://github.com/Cyan4973/xxHash/blob/dev/doc/xxhash_spec.md
 * @module
 */

import { hex64 } from './hex.js'
import {
  prepareOut,
  seedHi64,
  seedLo64,
  u64ToBigInt,
  writeU64BE,
  writeU64LE,
} from './u64.js'
import {
  encodeStringToScratch,
  encodeUtf8,
  encodeUtf8Range,
  SCRATCH,
  SCRATCH_MAX_UTF16_CHUNK,
  safeUtf16ChunkEnd,
} from './utf8.js'

/**
 * @import { ByteOrder, Hash64, HashInput } from '../types.js'
 */

// Official XXH3 default secret (192 bytes)
const DEFAULT_SECRET = new Uint8Array([
  0xb8, 0xfe, 0x6c, 0x39, 0x23, 0xa4, 0x4b, 0xbe, 0x7c, 0x01, 0x81, 0x2c, 0xf7,
  0x21, 0xad, 0x1c, 0xde, 0xd4, 0x6d, 0xe9, 0x83, 0x90, 0x97, 0xdb, 0x72, 0x40,
  0xa4, 0xa4, 0xb7, 0xb3, 0x67, 0x1f, 0xcb, 0x79, 0xe6, 0x4e, 0xcc, 0xc0, 0xe5,
  0x78, 0x82, 0x5a, 0xd0, 0x7d, 0xcc, 0xff, 0x72, 0x21, 0xb8, 0x08, 0x46, 0x74,
  0xf7, 0x43, 0x24, 0x8e, 0xe0, 0x35, 0x90, 0xe6, 0x81, 0x3a, 0x26, 0x4c, 0x3c,
  0x28, 0x52, 0xbb, 0x91, 0xc3, 0x00, 0xcb, 0x88, 0xd0, 0x65, 0x8b, 0x1b, 0x53,
  0x2e, 0xa3, 0x71, 0x64, 0x48, 0x97, 0xa2, 0x0d, 0xf9, 0x4e, 0x38, 0x19, 0xef,
  0x46, 0xa9, 0xde, 0xac, 0xd8, 0xa8, 0xfa, 0x76, 0x3f, 0xe3, 0x9c, 0x34, 0x3f,
  0xf9, 0xdc, 0xbb, 0xc7, 0xc7, 0x0b, 0x4f, 0x1d, 0x8a, 0x51, 0xe0, 0x4b, 0xcd,
  0xb4, 0x59, 0x31, 0xc8, 0x9f, 0x7e, 0xc9, 0xd9, 0x78, 0x73, 0x64, 0xea, 0xc5,
  0xac, 0x83, 0x34, 0xd3, 0xeb, 0xc3, 0xc5, 0x81, 0xa0, 0xff, 0xfa, 0x13, 0x63,
  0xeb, 0x17, 0x0d, 0xdd, 0x51, 0xb7, 0xf0, 0xda, 0x49, 0xd3, 0x16, 0x55, 0x26,
  0x29, 0xd4, 0x68, 0x9e, 0x2b, 0x16, 0xbe, 0x58, 0x7d, 0x47, 0xa1, 0xfc, 0x8f,
  0xf8, 0xb8, 0xd1, 0x7a, 0xd0, 0x31, 0xce, 0x45, 0xcb, 0x3a, 0x8f, 0x95, 0x16,
  0x04, 0x28, 0xaf, 0xd7, 0xfb, 0xca, 0xbb, 0x4b, 0x40, 0x7e,
])

// Primes
const P32_1 = 0x9e3779b1 | 0
const P32_1_H = 0x9e37
const P32_1_L = 0x79b1
const P32_2 = 0x85ebca77 | 0
const P32_3 = 0xc2b2ae3d | 0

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

// PRIME_MX1 = 0x16566791_9E3779F9
const MX1_HI = 0x16566791 | 0
const MX1_LO = 0x9e3779f9 | 0
const MX1_LO_H = 0x9e37
const MX1_LO_L = 0x79f9

// PRIME_MX2 = 0x9FB21C65_1E98DF25
const MX2_HI = 0x9fb21c65 | 0
const MX2_LO = 0x1e98df25 | 0
const MX2_LO_H = 0x1e98
const MX2_LO_L = 0xdf25

// Initial 8 accumulator lanes (hi, lo)
const INIT_ACC_HI = new Int32Array([
  0,
  P64_1_HI,
  P64_2_HI,
  P64_3_HI,
  P64_4_HI,
  0,
  P64_5_HI,
  0,
])
const INIT_ACC_LO = new Int32Array([
  P32_3,
  P64_1_LO,
  P64_2_LO,
  P64_3_LO,
  P64_4_LO,
  P32_2,
  P64_5_LO,
  P32_1,
])

// Module-level output registers for zero-allocation internal 64-bit returns
let rHi = 0
let rLo = 0

// Reusable buffers for one-shot long inputs
const WORK_ACC_HI = new Int32Array(8)
const WORK_ACC_LO = new Int32Array(8)
const CUSTOM_SECRET = new Uint8Array(192)
const FINAL_STRIPE = new Uint8Array(64)

/**
 * Read little-endian 32-bit integer at `offset`.
 *
 * @param {Uint8Array} b
 * @param {number} o
 * @returns {number}
 */
function u32(b, o) {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)
}

/**
 * Byte-swap a 32-bit integer.
 *
 * @param {number} x
 * @returns {number}
 */
function bswap32(x) {
  return (
    ((x & 0xff) << 24) |
    ((x & 0xff00) << 8) |
    ((x >>> 8) & 0xff00) |
    ((x >>> 24) & 0xff)
  )
}

/**
 * Unsigned 64x64 -> low 64 multiplication by a split constant, writing into `(rHi, rLo)`.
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
  rLo = (mid << 16) | (p00 & 0xffff) | 0
  rHi =
    (p11 +
      (p01 >>> 16) +
      (p10 >>> 16) +
      (mid >>> 16) +
      Math.imul(aHi, cLo) +
      Math.imul(aLo, cHi)) |
    0
}

/**
 * Full 64x64 -> 128-bit unsigned multiplication folded via `lo64 ^ hi64`,
 * writing the 64-bit result into `(rHi, rLo)`.
 *
 * @param {number} aHi
 * @param {number} aLo
 * @param {number} bHi
 * @param {number} bLo
 */
function mul128Fold64(aHi, aLo, bHi, bLo) {
  const a0 = aLo & 0xffff
  const a1 = aLo >>> 16
  const a2 = aHi & 0xffff
  const a3 = aHi >>> 16
  const b0 = bLo & 0xffff
  const b1 = bLo >>> 16
  const b2 = bHi & 0xffff
  const b3 = bHi >>> 16

  // ll = aLo * bLo
  let p00 = Math.imul(a0, b0)
  let p01 = Math.imul(a0, b1)
  let p10 = Math.imul(a1, b0)
  let p11 = Math.imul(a1, b1)
  let mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  const llLo = (mid << 16) | (p00 & 0xffff) | 0
  const llHi = (p11 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) | 0

  // lh = aLo * bHi
  p00 = Math.imul(a0, b2)
  p01 = Math.imul(a0, b3)
  p10 = Math.imul(a1, b2)
  p11 = Math.imul(a1, b3)
  mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  const lhLo = (mid << 16) | (p00 & 0xffff) | 0
  const lhHi = (p11 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) | 0

  // hl = aHi * bLo
  p00 = Math.imul(a2, b0)
  p01 = Math.imul(a2, b1)
  p10 = Math.imul(a3, b0)
  p11 = Math.imul(a3, b1)
  mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  const hlLo = (mid << 16) | (p00 & 0xffff) | 0
  const hlHi = (p11 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) | 0

  // hh = aHi * bHi
  p00 = Math.imul(a2, b2)
  p01 = Math.imul(a2, b3)
  p10 = Math.imul(a3, b2)
  p11 = Math.imul(a3, b3)
  mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  const hhLo = (mid << 16) | (p00 & 0xffff) | 0
  const hhHi = (p11 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) | 0

  const sum1 = (llHi >>> 0) + (lhLo >>> 0) + (hlLo >>> 0)
  const w1 = sum1 | 0
  const carry1 = Math.floor(sum1 / 0x1_0000_0000)

  const sum2 = (hhLo >>> 0) + (lhHi >>> 0) + (hlHi >>> 0) + carry1
  const w2 = sum2 | 0
  const carry2 = Math.floor(sum2 / 0x1_0000_0000)

  const w3 = (hhHi + carry2) | 0

  rLo = llLo ^ w2
  rHi = w1 ^ w3
}

/**
 * XXH3 avalanche, writing into `(rHi, rLo)`.
 *
 * @param {number} hi
 * @param {number} lo
 */
function xxh3Avalanche(hi, lo) {
  // h ^= h >>> 37
  lo ^= hi >>> 5
  // h *= PRIME_MX1
  mul64Const(hi, lo, MX1_HI, MX1_LO, MX1_LO_H, MX1_LO_L)
  // h ^= h >>> 32
  rLo ^= rHi
}

/**
 * XXH64 avalanche (used by XXH3 for lengths 0..3), writing into `(rHi, rLo)`.
 *
 * @param {number} hi
 * @param {number} lo
 */
function xxh64Avalanche(hi, lo) {
  lo ^= hi >>> 1
  mul64Const(hi, lo, P64_2_HI, P64_2_LO, P64_2_LO_H, P64_2_LO_L)
  let h = rHi
  let l = rLo
  l ^= (l >>> 29) | (h << 3)
  h ^= h >>> 29
  mul64Const(h, l, P64_3_HI, P64_3_LO, P64_3_LO_H, P64_3_LO_L)
  rLo ^= rHi
}

/**
 * XXH3 `rrmxmx` finalizer (used for lengths 4..8), writing into `(rHi, rLo)`.
 *
 * @param {number} hi
 * @param {number} lo
 * @param {number} len
 */
function rrmxmx(hi, lo, len) {
  // h ^= rotl64(h, 49) ^ rotl64(h, 24)
  // rotl64(h, 49) = rotl64(h, 32 + 17)
  const r49Hi = (lo << 17) | (hi >>> 15)
  const r49Lo = (hi << 17) | (lo >>> 15)
  const r24Hi = (hi << 24) | (lo >>> 8)
  const r24Lo = (lo << 24) | (hi >>> 8)
  hi ^= r49Hi ^ r24Hi
  lo ^= r49Lo ^ r24Lo

  mul64Const(hi, lo, MX2_HI, MX2_LO, MX2_LO_H, MX2_LO_L)
  hi = rHi
  lo = rLo

  // h ^= (h >>> 35) + len
  const shLo = hi >>> 3
  const addLo = (shLo + (len | 0)) | 0
  const addHi = addLo >>> 0 < shLo >>> 0 ? 1 : 0
  hi ^= addHi
  lo ^= addLo

  mul64Const(hi, lo, MX2_HI, MX2_LO, MX2_LO_H, MX2_LO_L)
  hi = rHi
  lo = rLo

  // h ^= h >>> 28
  rLo = lo ^ ((lo >>> 28) | (hi << 4))
  rHi = hi ^ (hi >>> 28)
}

/**
 * `XXH3_mix16B`: XOR two 64-bit input words with seeded secret words and
 * `mul128Fold64`, writing into `(rHi, rLo)`.
 *
 * @param {Uint8Array} input
 * @param {number} inOff
 * @param {Uint8Array} secret
 * @param {number} secOff
 * @param {number} seedHi
 * @param {number} seedLo
 */
function mix16B(input, inOff, secret, secOff, seedHi, seedLo) {
  const in0Lo = u32(input, inOff)
  const in0Hi = u32(input, inOff + 4)
  const in1Lo = u32(input, inOff + 8)
  const in1Hi = u32(input, inOff + 12)

  const s0Lo = u32(secret, secOff)
  const s0Hi = u32(secret, secOff + 4)
  const s1Lo = u32(secret, secOff + 8)
  const s1Hi = u32(secret, secOff + 12)

  // key0 = s0 + seed
  const k0Lo = (s0Lo + seedLo) | 0
  const k0Hi = (s0Hi + seedHi + (k0Lo >>> 0 < s0Lo >>> 0 ? 1 : 0)) | 0

  // key1 = s1 - seed
  const k1Lo = (s1Lo - seedLo) | 0
  const k1Hi = (s1Hi - seedHi - (s1Lo >>> 0 < seedLo >>> 0 ? 1 : 0)) | 0

  mul128Fold64(in0Hi ^ k0Hi, in0Lo ^ k0Lo, in1Hi ^ k1Hi, in1Lo ^ k1Lo)
}

/**
 * Derive a 192-byte custom secret from `DEFAULT_SECRET` and `(seedHi, seedLo)`
 * into `target`.
 *
 * @param {Uint8Array} target
 * @param {number} seedHi
 * @param {number} seedLo
 */
function initCustomSecret(target, seedHi, seedLo) {
  for (let i = 0; i < 12; i++) {
    const off = i << 4
    const s0Lo = u32(DEFAULT_SECRET, off)
    const s0Hi = u32(DEFAULT_SECRET, off + 4)
    const k0Lo = (s0Lo + seedLo) | 0
    const k0Hi = (s0Hi + seedHi + (k0Lo >>> 0 < s0Lo >>> 0 ? 1 : 0)) | 0
    writeU64LE(target, off, k0Hi, k0Lo)

    const s1Lo = u32(DEFAULT_SECRET, off + 8)
    const s1Hi = u32(DEFAULT_SECRET, off + 12)
    const k1Lo = (s1Lo - seedLo) | 0
    const k1Hi = (s1Hi - seedHi - (s1Lo >>> 0 < seedLo >>> 0 ? 1 : 0)) | 0
    writeU64LE(target, off + 8, k1Hi, k1Lo)
  }
}

/**
 * Accumulate one 64-byte stripe into the 8 64-bit accumulators.
 *
 * @param {Int32Array} accHi
 * @param {Int32Array} accLo
 * @param {Uint8Array} input
 * @param {number} inOff
 * @param {Uint8Array} secret
 * @param {number} secOff
 */
function accumulate512(accHi, accLo, input, inOff, secret, secOff) {
  for (let i = 0; i < 8; i++) {
    const laneOff = i << 3
    const dLo = u32(input, inOff + laneOff)
    const dHi = u32(input, inOff + laneOff + 4)

    const kLo = dLo ^ u32(secret, secOff + laneOff)
    const kHi = dHi ^ u32(secret, secOff + laneOff + 4)

    // acc[i ^ 1] += dataVal (branchless carry)
    const swap = i ^ 1
    const swLo = accLo[swap]
    const nSwLo = (swLo + dLo) | 0
    accLo[swap] = nSwLo
    accHi[swap] =
      (accHi[swap] + dHi + (((swLo & dLo) | ((swLo | dLo) & ~nSwLo)) >>> 31)) |
      0

    // acc[i] += u32(kLo) * u32(kHi)
    const a0 = kLo & 0xffff
    const a1 = kLo >>> 16
    const b0 = kHi & 0xffff
    const b1 = kHi >>> 16
    const p00 = Math.imul(a0, b0)
    const p01 = Math.imul(a0, b1)
    const p10 = Math.imul(a1, b0)
    const p11 = Math.imul(a1, b1)
    const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    const prodLo = (mid << 16) | (p00 & 0xffff) | 0
    const prodHi = (p11 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) | 0

    const curLo = accLo[i]
    const nLo = (curLo + prodLo) | 0
    accLo[i] = nLo
    accHi[i] =
      (accHi[i] +
        prodHi +
        (((curLo & prodLo) | ((curLo | prodLo) & ~nLo)) >>> 31)) |
      0
  }
}

/**
 * Scramble all 8 accumulators at the end of a 1024-byte block.
 *
 * @param {Int32Array} accHi
 * @param {Int32Array} accLo
 * @param {Uint8Array} secret
 */
function scrambleAcc(accHi, accLo, secret) {
  for (let i = 0; i < 8; i++) {
    const off = 128 + (i << 3)
    let hi = accHi[i]
    let lo = accLo[i]
    // acc ^= acc >>> 47
    lo ^= hi >>> 15
    lo ^= u32(secret, off)
    hi ^= u32(secret, off + 4)

    // acc *= PRIME32_1 (zero-extended 32-bit multiply)
    const a0 = lo & 0xffff
    const a1 = lo >>> 16
    const p00 = Math.imul(a0, P32_1_L)
    const p01 = Math.imul(a0, P32_1_H)
    const p10 = Math.imul(a1, P32_1_L)
    const p11 = Math.imul(a1, P32_1_H)
    const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
    accLo[i] = (mid << 16) | (p00 & 0xffff) | 0
    accHi[i] =
      (p11 +
        (p01 >>> 16) +
        (p10 >>> 16) +
        (mid >>> 16) +
        Math.imul(hi, P32_1)) |
      0
  }
}

/**
 * Merge all 8 accumulators into a final 64-bit digest in `(rHi, rLo)`.
 *
 * @param {Int32Array} accHi
 * @param {Int32Array} accLo
 * @param {Uint8Array} secret
 * @param {number} totalLen
 */
function mergeAccs(accHi, accLo, secret, totalLen) {
  const lenLo = totalLen | 0
  const lenHi = Math.floor(totalLen / 0x1_0000_0000) | 0
  mul64Const(lenHi, lenLo, P64_1_HI, P64_1_LO, P64_1_LO_H, P64_1_LO_L)
  let resHi = rHi
  let resLo = rLo

  for (let i = 0; i < 4; i++) {
    const lane = i << 1
    const secOff = 11 + (i << 4)
    const a0Lo = accLo[lane] ^ u32(secret, secOff)
    const a0Hi = accHi[lane] ^ u32(secret, secOff + 4)
    const a1Lo = accLo[lane + 1] ^ u32(secret, secOff + 8)
    const a1Hi = accHi[lane + 1] ^ u32(secret, secOff + 12)
    mul128Fold64(a0Hi, a0Lo, a1Hi, a1Lo)
    const nLo = (resLo + rLo) | 0
    resHi = (resHi + rHi + (nLo >>> 0 < resLo >>> 0 ? 1 : 0)) | 0
    resLo = nLo
  }

  xxh3Avalanche(resHi, resLo)
}

/**
 * Compute XXH3-64 over `bytes[0..len)` with `(seedHi, seedLo)`, writing result
 * into `(rHi, rLo)`.
 *
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} seedHi
 * @param {number} seedLo
 */
function xxh364Core(bytes, len, seedHi, seedLo) {
  if (len <= 16) {
    if (len > 8) {
      // 9..16 bytes
      const bf1Lo =
        ((u32(DEFAULT_SECRET, 24) ^ u32(DEFAULT_SECRET, 32)) + seedLo) | 0
      const bf1Hi =
        ((u32(DEFAULT_SECRET, 28) ^ u32(DEFAULT_SECRET, 36)) +
          seedHi +
          (bf1Lo >>> 0 < seedLo >>> 0 ? 1 : 0)) |
        0
      const x2Lo = u32(DEFAULT_SECRET, 40) ^ u32(DEFAULT_SECRET, 48)
      const x2Hi = u32(DEFAULT_SECRET, 44) ^ u32(DEFAULT_SECRET, 52)
      const bf2Lo = (x2Lo - seedLo) | 0
      const bf2Hi = (x2Hi - seedHi - (x2Lo >>> 0 < seedLo >>> 0 ? 1 : 0)) | 0

      const inLoLo = u32(bytes, 0) ^ bf1Lo
      const inLoHi = u32(bytes, 4) ^ bf1Hi
      const inHiLo = u32(bytes, len - 8) ^ bf2Lo
      const inHiHi = u32(bytes, len - 4) ^ bf2Hi

      mul128Fold64(inLoHi, inLoLo, inHiHi, inHiLo)
      // acc = len + bswap64(inLo) + inHi + mul128Fold64(inLo, inHi)
      const swLo = bswap32(inLoHi)
      const swHi = bswap32(inLoLo)

      let accLo = (len + swLo) | 0
      let accHi = (swHi + (accLo >>> 0 < len >>> 0 ? 1 : 0)) | 0
      let tLo = (accLo + inHiLo) | 0
      accHi = (accHi + inHiHi + (tLo >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
      accLo = tLo
      tLo = (accLo + rLo) | 0
      accHi = (accHi + rHi + (tLo >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
      accLo = tLo
      xxh3Avalanche(accHi, accLo)
      return
    }

    if (len >= 4) {
      // 4..8 bytes
      const sHi = seedHi ^ bswap32(seedLo)
      const sLo = seedLo
      const xLo = u32(DEFAULT_SECRET, 8) ^ u32(DEFAULT_SECRET, 16)
      const xHi = u32(DEFAULT_SECRET, 12) ^ u32(DEFAULT_SECRET, 20)
      const bfLo = (xLo - sLo) | 0
      const bfHi = (xHi - sHi - (xLo >>> 0 < sLo >>> 0 ? 1 : 0)) | 0
      const in1 = u32(bytes, 0)
      const in2 = u32(bytes, len - 4)
      rrmxmx(in1 ^ bfHi, in2 ^ bfLo, len)
      return
    }

    if (len !== 0) {
      // 1..3 bytes
      const c1 = bytes[0]
      const c2 = bytes[len >>> 1]
      const c3 = bytes[len - 1]
      const combined = (c1 << 16) | (c2 << 24) | c3 | (len << 8)
      const secXor = u32(DEFAULT_SECRET, 0) ^ u32(DEFAULT_SECRET, 4)
      const bfLo = (secXor + seedLo) | 0
      const bfHi = (seedHi + (bfLo >>> 0 < secXor >>> 0 ? 1 : 0)) | 0
      xxh64Avalanche(bfHi, combined ^ bfLo)
      return
    }

    // 0 bytes
    const sLo = seedLo ^ u32(DEFAULT_SECRET, 56) ^ u32(DEFAULT_SECRET, 64)
    const sHi = seedHi ^ u32(DEFAULT_SECRET, 60) ^ u32(DEFAULT_SECRET, 68)
    xxh64Avalanche(sHi, sLo)
    return
  }

  if (len <= 128) {
    mul64Const(0, len, P64_1_HI, P64_1_LO, P64_1_LO_H, P64_1_LO_L)
    let accHi = rHi
    let accLo = rLo

    if (len > 32) {
      if (len > 64) {
        if (len > 96) {
          mix16B(bytes, 48, DEFAULT_SECRET, 96, seedHi, seedLo)
          let t = (accLo + rLo) | 0
          accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
          accLo = t
          mix16B(bytes, len - 64, DEFAULT_SECRET, 112, seedHi, seedLo)
          t = (accLo + rLo) | 0
          accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
          accLo = t
        }
        mix16B(bytes, 32, DEFAULT_SECRET, 64, seedHi, seedLo)
        let t = (accLo + rLo) | 0
        accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
        accLo = t
        mix16B(bytes, len - 48, DEFAULT_SECRET, 80, seedHi, seedLo)
        t = (accLo + rLo) | 0
        accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
        accLo = t
      }
      mix16B(bytes, 16, DEFAULT_SECRET, 32, seedHi, seedLo)
      let t = (accLo + rLo) | 0
      accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
      accLo = t
      mix16B(bytes, len - 32, DEFAULT_SECRET, 48, seedHi, seedLo)
      t = (accLo + rLo) | 0
      accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
      accLo = t
    }
    mix16B(bytes, 0, DEFAULT_SECRET, 0, seedHi, seedLo)
    let t = (accLo + rLo) | 0
    accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
    accLo = t
    mix16B(bytes, len - 16, DEFAULT_SECRET, 16, seedHi, seedLo)
    t = (accLo + rLo) | 0
    accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
    accLo = t

    xxh3Avalanche(accHi, accLo)
    return
  }

  if (len <= 240) {
    mul64Const(0, len, P64_1_HI, P64_1_LO, P64_1_LO_H, P64_1_LO_L)
    let accHi = rHi
    let accLo = rLo
    const nbRounds = len >>> 4

    for (let i = 0; i < 8; i++) {
      mix16B(bytes, i << 4, DEFAULT_SECRET, i << 4, seedHi, seedLo)
      const t = (accLo + rLo) | 0
      accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
      accLo = t
    }
    xxh3Avalanche(accHi, accLo)
    accHi = rHi
    accLo = rLo

    for (let i = 8; i < nbRounds; i++) {
      mix16B(bytes, i << 4, DEFAULT_SECRET, ((i - 8) << 4) + 3, seedHi, seedLo)
      const t = (accLo + rLo) | 0
      accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
      accLo = t
    }
    mix16B(bytes, len - 16, DEFAULT_SECRET, 119, seedHi, seedLo)
    const t = (accLo + rLo) | 0
    accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
    accLo = t

    xxh3Avalanche(accHi, accLo)
    return
  }

  // len > 240
  let secret = DEFAULT_SECRET
  if ((seedHi | seedLo) !== 0) {
    initCustomSecret(CUSTOM_SECRET, seedHi, seedLo)
    secret = CUSTOM_SECRET
  }

  for (let i = 0; i < 8; i++) {
    WORK_ACC_HI[i] = INIT_ACC_HI[i]
    WORK_ACC_LO[i] = INIT_ACC_LO[i]
  }

  const nbBlocks = Math.floor((len - 1) / 1024)
  for (let b = 0; b < nbBlocks; b++) {
    const blockOff = b * 1024
    for (let s = 0; s < 16; s++) {
      accumulate512(
        WORK_ACC_HI,
        WORK_ACC_LO,
        bytes,
        blockOff + (s << 6),
        secret,
        s << 3
      )
    }
    scrambleAcc(WORK_ACC_HI, WORK_ACC_LO, secret)
  }

  const tailStart = nbBlocks * 1024
  const nbStripes = Math.floor((len - 1 - tailStart) / 64)
  for (let s = 0; s < nbStripes; s++) {
    accumulate512(
      WORK_ACC_HI,
      WORK_ACC_LO,
      bytes,
      tailStart + (s << 6),
      secret,
      s << 3
    )
  }
  accumulate512(WORK_ACC_HI, WORK_ACC_LO, bytes, len - 64, secret, 121)

  mergeAccs(WORK_ACC_HI, WORK_ACC_LO, secret, len)
}

/**
 * Compute the 64-bit `XXH3-64` hash of `data`.
 *
 * @param {HashInput} data
 * @param {number | bigint} [seed=0]
 * @returns {bigint} Unsigned 64-bit hash.
 */
export function xxh364(data, seed = 0) {
  const sHi = seedHi64(seed)
  const sLo = seedLo64(seed)
  if (typeof data === 'string') {
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      xxh364Core(SCRATCH, scratchLen, sHi, sLo)
      return u64ToBigInt(rHi, rLo)
    }
    const bytes = encodeUtf8(data)
    xxh364Core(bytes, bytes.length, sHi, sLo)
    return u64ToBigInt(rHi, rLo)
  }
  xxh364Core(data, data.length, sHi, sLo)
  return u64ToBigInt(rHi, rLo)
}

/**
 * Incremental streaming `XXH3-64` hasher.
 *
 * @implements {Hash64}
 */
export class Xxh364 {
  #seedHi = 0
  #seedLo = 0
  /** @type {Uint8Array} */
  #secret = DEFAULT_SECRET
  #accHi = new Int32Array(8)
  #accLo = new Int32Array(8)
  #buf = new Uint8Array(256)
  #bufLen = 0
  #lastStripe = new Uint8Array(64)
  #stripesSoFar = 0
  #totalLen = 0
  #longMode = false

  /**
   * @param {number | bigint} [seed=0]
   */
  constructor(seed = 0) {
    this.reset(seed)
  }

  /**
   * Consume one 64-byte stripe, scrambling every 16 stripes.
   *
   * @param {Uint8Array} bytes
   * @param {number} off
   */
  #consumeStripe(bytes, off) {
    accumulate512(
      this.#accHi,
      this.#accLo,
      bytes,
      off,
      this.#secret,
      this.#stripesSoFar << 3
    )
    this.#stripesSoFar++
    if (this.#stripesSoFar === 16) {
      scrambleAcc(this.#accHi, this.#accLo, this.#secret)
      this.#stripesSoFar = 0
    }
    for (let i = 0; i < 64; i++) {
      this.#lastStripe[i] = bytes[off + i]
    }
  }

  /**
   * Transition from short-buffer mode (`<= 240 B`) to long streaming mode
   * once buffered bytes exceed 240. Always leaves at least 1 byte buffered so
   * the final overlapping 64-byte stripe is never prematurely consumed as a
   * regular stripe.
   */
  #enterLongMode() {
    this.#longMode = true
    if ((this.#seedHi | this.#seedLo) !== 0) {
      if (this.#secret === DEFAULT_SECRET) {
        this.#secret = new Uint8Array(192)
      }
      initCustomSecret(this.#secret, this.#seedHi, this.#seedLo)
    }
    for (let i = 0; i < 8; i++) {
      this.#accHi[i] = INIT_ACC_HI[i]
      this.#accLo[i] = INIT_ACC_LO[i]
    }
    this.#stripesSoFar = 0
    let pos = 0
    while (this.#bufLen - pos > 64) {
      this.#consumeStripe(this.#buf, pos)
      pos += 64
    }
    const rem = this.#bufLen - pos
    if (pos > 0) {
      this.#buf.copyWithin(0, pos, this.#bufLen)
      this.#bufLen = rem
    }
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} len
   */
  #updateBytes(bytes, len) {
    if (len === 0) return
    this.#totalLen += len
    let offset = 0

    if (!this.#longMode) {
      if (this.#bufLen + len <= 240) {
        this.#buf.set(bytes.subarray(0, len), this.#bufLen)
        this.#bufLen += len
        return
      }
      // Fill up to 241 bytes to trigger long mode cleanly
      const fill = Math.min(256 - this.#bufLen, len)
      this.#buf.set(bytes.subarray(0, fill), this.#bufLen)
      this.#bufLen += fill
      offset = fill
      this.#enterLongMode()
      if (offset === len) return
    }

    // Long mode: keep 1..64 bytes in #buf at all times
    const remaining = len - offset
    if (this.#bufLen + remaining <= 64) {
      this.#buf.set(bytes.subarray(offset, len), this.#bufLen)
      this.#bufLen += remaining
      return
    }

    // Complete current stripe from #buf if we have >= 65 bytes total
    if (this.#bufLen < 64) {
      const need = 64 - this.#bufLen
      this.#buf.set(bytes.subarray(offset, offset + need), this.#bufLen)
      this.#bufLen = 64
      offset += need
    }
    // Now #bufLen === 64 and there is at least 1 byte left in bytes[offset..len)
    this.#consumeStripe(this.#buf, 0)
    this.#bufLen = 0

    // Process full 64-byte stripes while leaving at least 1 trailing byte
    while (len - offset > 64) {
      this.#consumeStripe(bytes, offset)
      offset += 64
    }

    // Buffer remaining 1..64 bytes
    const tail = len - offset
    this.#buf.set(bytes.subarray(offset, len), 0)
    this.#bufLen = tail
  }

  /**
   * Compute final `(rHi, rLo)` without mutating internal state.
   */
  #finalize() {
    if (!this.#longMode) {
      xxh364Core(this.#buf, this.#bufLen, this.#seedHi, this.#seedLo)
      return
    }
    for (let i = 0; i < 8; i++) {
      WORK_ACC_HI[i] = this.#accHi[i]
      WORK_ACC_LO[i] = this.#accLo[i]
    }
    if (this.#bufLen === 64) {
      accumulate512(WORK_ACC_HI, WORK_ACC_LO, this.#buf, 0, this.#secret, 121)
    } else {
      const fromLast = 64 - this.#bufLen
      FINAL_STRIPE.set(this.#lastStripe.subarray(this.#bufLen, 64), 0)
      FINAL_STRIPE.set(this.#buf.subarray(0, this.#bufLen), fromLast)
      accumulate512(
        WORK_ACC_HI,
        WORK_ACC_LO,
        FINAL_STRIPE,
        0,
        this.#secret,
        121
      )
    }
    mergeAccs(WORK_ACC_HI, WORK_ACC_LO, this.#secret, this.#totalLen)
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
   * Compute the unsigned 64-bit hash as `bigint` without mutating state.
   *
   * @returns {bigint}
   */
  digest() {
    this.#finalize()
    return u64ToBigInt(rHi, rLo)
  }

  /**
   * Compute the 8-byte digest without mutating state.
   *
   * @param {Uint8Array} [out]
   * @param {ByteOrder} [byteOrder='be']
   * @returns {Uint8Array}
   */
  digestBytes(out, byteOrder = 'be') {
    this.#finalize()
    const target = prepareOut(out, 8)
    if (byteOrder === 'le') {
      writeU64LE(target, 0, rHi, rLo)
    } else {
      writeU64BE(target, 0, rHi, rLo)
    }
    return target
  }

  /**
   * Compute the 16-character lowercase hex digest without mutating state.
   *
   * @param {ByteOrder} [byteOrder='be']
   * @returns {string}
   */
  digestHex(byteOrder = 'be') {
    this.#finalize()
    return hex64(rHi, rLo, byteOrder)
  }

  /**
   * Reset the hasher to its initial state.
   *
   * @param {number | bigint} [seed]
   * @returns {this}
   */
  reset(seed) {
    if (seed !== undefined) {
      this.#seedHi = seedHi64(seed)
      this.#seedLo = seedLo64(seed)
    }
    this.#secret = DEFAULT_SECRET
    this.#bufLen = 0
    this.#stripesSoFar = 0
    this.#totalLen = 0
    this.#longMode = false
    return this
  }
}
