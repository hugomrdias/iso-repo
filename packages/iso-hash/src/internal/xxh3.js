/**
 * Synchronous pure-JS `XXH3-64` one-shot and incremental streaming
 * implementation using branchless split 32-bit `Math.imul` arithmetic.
 *
 * Isolated in an internal module so bundlers tree-shake it completely when
 * callers only import `xxh32` or `xxh64` from `iso-hash/xxhash`.
 *
 * @see https://github.com/Cyan4973/xxHash/blob/dev/doc/xxhash_spec.md
 * @module
 */

import { hex64 } from './hex.js'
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
} from './u64.js'
import { encodeStringToScratch, encodeUtf8, SCRATCH } from './utf8.js'

/**
 * @import { ByteOrder, Hash64, HashInput } from '../types.js'
 */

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

const MX1_HI = 0x16566791 | 0
const MX1_LO = 0x9e3779f9 | 0
const MX1_LO_H = 0x9e37
const MX1_LO_L = 0x79f9

const MX2_HI = 0x9fb21c65 | 0
const MX2_LO = 0x1e98df25 | 0
const MX2_LO_H = 0x1e98
const MX2_LO_L = 0xdf25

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

let rHi = 0
let rLo = 0
let t32Hi = 0
let t32Lo = 0

const WORK_ACC_HI = new Int32Array(8)
const WORK_ACC_LO = new Int32Array(8)
const CUSTOM_SECRET = new Uint8Array(192)
const FINAL_STRIPE = new Uint8Array(64)

/**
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
 * Unsigned 32x32 -> 64 multiplication into `(t32Hi, t32Lo)`.
 *
 * @param {number} a
 * @param {number} b
 */
function mul32x32(a, b) {
  const a0 = a & 0xffff
  const a1 = a >>> 16
  const b0 = b & 0xffff
  const b1 = b >>> 16
  const p00 = Math.imul(a0, b0)
  const p01 = Math.imul(a0, b1)
  const p10 = Math.imul(a1, b0)
  const p11 = Math.imul(a1, b1)
  const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  t32Lo = (mid << 16) | (p00 & 0xffff) | 0
  t32Hi = (p11 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) | 0
}

/**
 * Full 64x64 -> 128-bit unsigned multiplication folded via `lo64 ^ hi64`
 * into `(rHi, rLo)`.
 *
 * @param {number} aHi
 * @param {number} aLo
 * @param {number} bHi
 * @param {number} bLo
 */
function mul128Fold64(aHi, aLo, bHi, bLo) {
  mul32x32(aLo, bLo)
  const llLo = t32Lo
  const llHi = t32Hi
  mul32x32(aLo, bHi)
  const lhLo = t32Lo
  const lhHi = t32Hi
  mul32x32(aHi, bLo)
  const hlLo = t32Lo
  const hlHi = t32Hi
  mul32x32(aHi, bHi)
  const hhLo = t32Lo
  const hhHi = t32Hi

  const sum1 = (llHi >>> 0) + (lhLo >>> 0) + (hlLo >>> 0)
  const sum2 =
    (hhLo >>> 0) +
    (lhHi >>> 0) +
    (hlHi >>> 0) +
    Math.floor(sum1 / 0x1_0000_0000)

  rLo = llLo ^ (sum2 | 0)
  rHi = (sum1 | 0) ^ ((hhHi + Math.floor(sum2 / 0x1_0000_0000)) | 0)
}

/**
 * @param {number} hi
 * @param {number} lo
 */
function xxh3Avalanche(hi, lo) {
  mul64Const(hi, lo ^ (hi >>> 5), MX1_HI, MX1_LO, MX1_LO_H, MX1_LO_L)
  rHi = m64Hi
  rLo = m64Lo ^ m64Hi
}

/**
 * @param {number} hi
 * @param {number} lo
 */
function xxh64Avalanche(hi, lo) {
  mul64Const(hi, lo ^ (hi >>> 1), P64_2_HI, P64_2_LO, P64_2_LO_H, P64_2_LO_L)
  const h = m64Hi ^ (m64Hi >>> 29)
  const l = m64Lo ^ ((m64Lo >>> 29) | (m64Hi << 3))
  mul64Const(h, l, P64_3_HI, P64_3_LO, P64_3_LO_H, P64_3_LO_L)
  rHi = m64Hi
  rLo = m64Lo ^ m64Hi
}

/**
 * @param {number} hi
 * @param {number} lo
 * @param {number} len
 */
function rrmxmx(hi, lo, len) {
  const nHi = hi ^ ((lo << 17) | (hi >>> 15)) ^ ((hi << 24) | (lo >>> 8))
  const nLo = lo ^ ((hi << 17) | (lo >>> 15)) ^ ((lo << 24) | (hi >>> 8))
  mul64Const(nHi, nLo, MX2_HI, MX2_LO, MX2_LO_H, MX2_LO_L)

  const shLo = m64Hi >>> 3
  const addLo = (shLo + (len | 0)) | 0
  mul64Const(
    m64Hi ^ (addLo >>> 0 < shLo >>> 0 ? 1 : 0),
    m64Lo ^ addLo,
    MX2_HI,
    MX2_LO,
    MX2_LO_H,
    MX2_LO_L
  )

  rLo = m64Lo ^ ((m64Lo >>> 28) | (m64Hi << 4))
  rHi = m64Hi ^ (m64Hi >>> 28)
}

/**
 * `XXH3_mix16B` writing into `(rHi, rLo)`.
 *
 * @param {Uint8Array} input
 * @param {number} inOff
 * @param {Uint8Array} secret
 * @param {number} secOff
 * @param {number} seedHi
 * @param {number} seedLo
 */
function mix16B(input, inOff, secret, secOff, seedHi, seedLo) {
  const s0Lo = u32LE(secret, secOff)
  const s0Hi = u32LE(secret, secOff + 4)
  const s1Lo = u32LE(secret, secOff + 8)
  const s1Hi = u32LE(secret, secOff + 12)

  const k0Lo = (s0Lo + seedLo) | 0
  const k0Hi = (s0Hi + seedHi + (k0Lo >>> 0 < s0Lo >>> 0 ? 1 : 0)) | 0
  const k1Lo = (s1Lo - seedLo) | 0
  const k1Hi = (s1Hi - seedHi - (s1Lo >>> 0 < seedLo >>> 0 ? 1 : 0)) | 0

  mul128Fold64(
    u32LE(input, inOff + 4) ^ k0Hi,
    u32LE(input, inOff) ^ k0Lo,
    u32LE(input, inOff + 12) ^ k1Hi,
    u32LE(input, inOff + 8) ^ k1Lo
  )
}

/**
 * @param {Uint8Array} target
 * @param {number} seedHi
 * @param {number} seedLo
 */
function initCustomSecret(target, seedHi, seedLo) {
  for (let i = 0; i < 12; i++) {
    const off = i << 4
    const s0Lo = u32LE(DEFAULT_SECRET, off)
    const k0Lo = (s0Lo + seedLo) | 0
    writeU64LE(
      target,
      off,
      (u32LE(DEFAULT_SECRET, off + 4) +
        seedHi +
        (k0Lo >>> 0 < s0Lo >>> 0 ? 1 : 0)) |
        0,
      k0Lo
    )
    const s1Lo = u32LE(DEFAULT_SECRET, off + 8)
    const k1Lo = (s1Lo - seedLo) | 0
    writeU64LE(
      target,
      off + 8,
      (u32LE(DEFAULT_SECRET, off + 12) -
        seedHi -
        (s1Lo >>> 0 < seedLo >>> 0 ? 1 : 0)) |
        0,
      k1Lo
    )
  }
}

/**
 * Accumulate one 64-byte stripe into the 8 64-bit accumulators.
 * Inner 32x32 multiply and branchless carries stay fully inline in registers.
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
    const off = inOff + (i << 3)
    const dLo =
      input[off] |
      (input[off + 1] << 8) |
      (input[off + 2] << 16) |
      (input[off + 3] << 24)
    const dHi =
      input[off + 4] |
      (input[off + 5] << 8) |
      (input[off + 6] << 16) |
      (input[off + 7] << 24)

    const sOff = secOff + (i << 3)
    const kLo =
      dLo ^
      (secret[sOff] |
        (secret[sOff + 1] << 8) |
        (secret[sOff + 2] << 16) |
        (secret[sOff + 3] << 24))
    const kHi =
      dHi ^
      (secret[sOff + 4] |
        (secret[sOff + 5] << 8) |
        (secret[sOff + 6] << 16) |
        (secret[sOff + 7] << 24))

    const swap = i ^ 1
    const swLo = accLo[swap]
    const nSwLo = (swLo + dLo) | 0
    accLo[swap] = nSwLo
    accHi[swap] =
      (accHi[swap] + dHi + (((swLo & dLo) | ((swLo | dLo) & ~nSwLo)) >>> 31)) |
      0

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
 * @param {Int32Array} accHi
 * @param {Int32Array} accLo
 * @param {Uint8Array} secret
 */
function scrambleAcc(accHi, accLo, secret) {
  for (let i = 0; i < 8; i++) {
    const off = 128 + (i << 3)
    const hi = accHi[i] ^ u32LE(secret, off + 4)
    const lo = accLo[i] ^ (accHi[i] >>> 15) ^ u32LE(secret, off)
    mul64Const(hi, lo, 0, P32_1, P32_1_H, P32_1_L)
    accHi[i] = m64Hi
    accLo[i] = m64Lo
  }
}

/**
 * @param {Int32Array} accHi
 * @param {Int32Array} accLo
 * @param {Uint8Array} secret
 * @param {number} totalLen
 */
function mergeAccs(accHi, accLo, secret, totalLen) {
  mul64Const(
    Math.floor(totalLen / 0x1_0000_0000) | 0,
    totalLen | 0,
    P64_1_HI,
    P64_1_LO,
    P64_1_LO_H,
    P64_1_LO_L
  )
  let resHi = m64Hi
  let resLo = m64Lo

  for (let i = 0; i < 4; i++) {
    const lane = i << 1
    const secOff = 11 + (i << 4)
    mul128Fold64(
      accHi[lane] ^ u32LE(secret, secOff + 4),
      accLo[lane] ^ u32LE(secret, secOff),
      accHi[lane + 1] ^ u32LE(secret, secOff + 12),
      accLo[lane + 1] ^ u32LE(secret, secOff + 8)
    )
    const nLo = (resLo + rLo) | 0
    resHi = (resHi + rHi + (nLo >>> 0 < resLo >>> 0 ? 1 : 0)) | 0
    resLo = nLo
  }

  xxh3Avalanche(resHi, resLo)
}

/**
 * Compute XXH3-64 over `bytes[0..len)` into `(rHi, rLo)`.
 *
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} seedHi
 * @param {number} seedLo
 */
function xxh364Core(bytes, len, seedHi, seedLo) {
  if (len <= 16) {
    if (len > 8) {
      const bf1Lo =
        ((u32LE(DEFAULT_SECRET, 24) ^ u32LE(DEFAULT_SECRET, 32)) + seedLo) | 0
      const bf1Hi =
        ((u32LE(DEFAULT_SECRET, 28) ^ u32LE(DEFAULT_SECRET, 36)) +
          seedHi +
          (bf1Lo >>> 0 < seedLo >>> 0 ? 1 : 0)) |
        0
      const x2Lo = u32LE(DEFAULT_SECRET, 40) ^ u32LE(DEFAULT_SECRET, 48)
      const bf2Lo = (x2Lo - seedLo) | 0
      const bf2Hi =
        ((u32LE(DEFAULT_SECRET, 44) ^ u32LE(DEFAULT_SECRET, 52)) -
          seedHi -
          (x2Lo >>> 0 < seedLo >>> 0 ? 1 : 0)) |
        0

      const inLoLo = u32LE(bytes, 0) ^ bf1Lo
      const inLoHi = u32LE(bytes, 4) ^ bf1Hi
      const inHiLo = u32LE(bytes, len - 8) ^ bf2Lo
      const inHiHi = u32LE(bytes, len - 4) ^ bf2Hi

      mul128Fold64(inLoHi, inLoLo, inHiHi, inHiLo)
      let accLo = (len + bswap32(inLoHi)) | 0
      let accHi = (bswap32(inLoLo) + (accLo >>> 0 < len >>> 0 ? 1 : 0)) | 0
      let tLo = (accLo + inHiLo) | 0
      accHi = (accHi + inHiHi + (tLo >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
      accLo = tLo
      tLo = (accLo + rLo) | 0
      accHi = (accHi + rHi + (tLo >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
      xxh3Avalanche(accHi, tLo)
      return
    }

    if (len >= 4) {
      const sHi = seedHi ^ bswap32(seedLo)
      const xLo = u32LE(DEFAULT_SECRET, 8) ^ u32LE(DEFAULT_SECRET, 16)
      const bfLo = (xLo - seedLo) | 0
      const bfHi =
        ((u32LE(DEFAULT_SECRET, 12) ^ u32LE(DEFAULT_SECRET, 20)) -
          sHi -
          (xLo >>> 0 < seedLo >>> 0 ? 1 : 0)) |
        0
      rrmxmx(u32LE(bytes, 0) ^ bfHi, u32LE(bytes, len - 4) ^ bfLo, len)
      return
    }

    if (len !== 0) {
      const combined =
        (bytes[0] << 16) |
        (bytes[len >>> 1] << 24) |
        bytes[len - 1] |
        (len << 8)
      const secXor = u32LE(DEFAULT_SECRET, 0) ^ u32LE(DEFAULT_SECRET, 4)
      const bfLo = (secXor + seedLo) | 0
      xxh64Avalanche(
        (seedHi + (bfLo >>> 0 < secXor >>> 0 ? 1 : 0)) | 0,
        combined ^ bfLo
      )
      return
    }

    xxh64Avalanche(
      seedHi ^ u32LE(DEFAULT_SECRET, 60) ^ u32LE(DEFAULT_SECRET, 68),
      seedLo ^ u32LE(DEFAULT_SECRET, 56) ^ u32LE(DEFAULT_SECRET, 64)
    )
    return
  }

  if (len <= 128) {
    mul64Const(0, len, P64_1_HI, P64_1_LO, P64_1_LO_H, P64_1_LO_L)
    let accHi = m64Hi
    let accLo = m64Lo

    for (let i = (len - 1) >>> 5; i >= 0; i--) {
      const off = i << 4
      const sec = i << 5
      mix16B(bytes, off, DEFAULT_SECRET, sec, seedHi, seedLo)
      let t = (accLo + rLo) | 0
      accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
      accLo = t
      mix16B(bytes, len - off - 16, DEFAULT_SECRET, sec + 16, seedHi, seedLo)
      t = (accLo + rLo) | 0
      accHi = (accHi + rHi + (t >>> 0 < accLo >>> 0 ? 1 : 0)) | 0
      accLo = t
    }

    xxh3Avalanche(accHi, accLo)
    return
  }

  if (len <= 240) {
    mul64Const(0, len, P64_1_HI, P64_1_LO, P64_1_LO_H, P64_1_LO_L)
    let accHi = m64Hi
    let accLo = m64Lo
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
    xxh3Avalanche(accHi, t)
    return
  }

  let secret = DEFAULT_SECRET
  if ((seedHi | seedLo) !== 0) {
    initCustomSecret(CUSTOM_SECRET, seedHi, seedLo)
    secret = CUSTOM_SECRET
  }

  WORK_ACC_HI.set(INIT_ACC_HI)
  WORK_ACC_LO.set(INIT_ACC_LO)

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
    const n = encodeStringToScratch(data)
    if (n >= 0) {
      xxh364Core(SCRATCH, n, sHi, sLo)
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
 * Copy `count` bytes from `src[srcOff..]` to `dst[dstOff..]` without allocating
 * a temporary `subarray` view.
 *
 * @param {Uint8Array} dst
 * @param {number} dstOff
 * @param {Uint8Array} src
 * @param {number} srcOff
 * @param {number} count
 */
function copyBytes(dst, dstOff, src, srcOff, count) {
  for (let i = 0; i < count; i++) dst[dstOff + i] = src[srcOff + i]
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
  /** @type {Uint8Array | null} */
  #customSecret = null
  #accHi = new Int32Array(8)
  #accLo = new Int32Array(8)
  #buf = new Uint8Array(256)
  #bufLen = 0
  #lastStripe = new Uint8Array(64)
  #stripesSoFar = 0
  #totalLen = 0
  #longMode = false

  /** @param {number | bigint} [seed=0] */
  constructor(seed = 0) {
    this.reset(seed)
  }

  /**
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
    if (++this.#stripesSoFar === 16) {
      scrambleAcc(this.#accHi, this.#accLo, this.#secret)
      this.#stripesSoFar = 0
    }
    for (let i = 0; i < 64; i++) this.#lastStripe[i] = bytes[off + i]
  }

  #enterLongMode() {
    this.#longMode = true
    if ((this.#seedHi | this.#seedLo) === 0) {
      this.#secret = DEFAULT_SECRET
    } else {
      if (this.#customSecret === null) this.#customSecret = new Uint8Array(192)
      if (this.#secret !== this.#customSecret) {
        initCustomSecret(this.#customSecret, this.#seedHi, this.#seedLo)
        this.#secret = this.#customSecret
      }
    }
    this.#accHi.set(INIT_ACC_HI)
    this.#accLo.set(INIT_ACC_LO)
    this.#stripesSoFar = 0
    let pos = 0
    while (this.#bufLen - pos > 64) {
      this.#consumeStripe(this.#buf, pos)
      pos += 64
    }
    if (pos > 0) {
      this.#buf.copyWithin(0, pos, this.#bufLen)
      this.#bufLen -= pos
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
        copyBytes(this.#buf, this.#bufLen, bytes, 0, len)
        this.#bufLen += len
        return
      }
      const fill = Math.min(256 - this.#bufLen, len)
      copyBytes(this.#buf, this.#bufLen, bytes, 0, fill)
      this.#bufLen += fill
      offset = fill
      this.#enterLongMode()
      if (offset === len) return
    }

    const remaining = len - offset
    if (this.#bufLen + remaining <= 64) {
      copyBytes(this.#buf, this.#bufLen, bytes, offset, remaining)
      this.#bufLen += remaining
      return
    }

    if (this.#bufLen < 64) {
      const need = 64 - this.#bufLen
      copyBytes(this.#buf, this.#bufLen, bytes, offset, need)
      this.#bufLen = 64
      offset += need
    }
    this.#consumeStripe(this.#buf, 0)
    this.#bufLen = 0

    while (len - offset > 64) {
      this.#consumeStripe(bytes, offset)
      offset += 64
    }

    const tailLen = len - offset
    copyBytes(this.#buf, 0, bytes, offset, tailLen)
    this.#bufLen = tailLen
  }

  #finalize() {
    if (!this.#longMode) {
      xxh364Core(this.#buf, this.#bufLen, this.#seedHi, this.#seedLo)
      return
    }
    WORK_ACC_HI.set(this.#accHi)
    WORK_ACC_LO.set(this.#accLo)
    if (this.#bufLen === 64) {
      accumulate512(WORK_ACC_HI, WORK_ACC_LO, this.#buf, 0, this.#secret, 121)
    } else {
      const fromLast = 64 - this.#bufLen
      copyBytes(FINAL_STRIPE, 0, this.#lastStripe, this.#bufLen, fromLast)
      copyBytes(FINAL_STRIPE, fromLast, this.#buf, 0, this.#bufLen)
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
    return u64ToBigInt(rHi, rLo)
  }

  /**
   * @param {Uint8Array} [out]
   * @param {ByteOrder} [byteOrder='be']
   * @returns {Uint8Array}
   */
  digestBytes(out, byteOrder = 'be') {
    this.#finalize()
    const target = prepareOut(out, 8)
    if (byteOrder === 'le') writeU64LE(target, 0, rHi, rLo)
    else writeU64BE(target, 0, rHi, rLo)
    return target
  }

  /**
   * @param {ByteOrder} [byteOrder='be']
   * @returns {string}
   */
  digestHex(byteOrder = 'be') {
    this.#finalize()
    return hex64(rHi, rLo, byteOrder)
  }

  /**
   * @param {number | bigint} [seed]
   * @returns {this}
   */
  reset(seed) {
    if (seed !== undefined) {
      this.#seedHi = seedHi64(seed)
      this.#seedLo = seedLo64(seed)
      this.#secret = DEFAULT_SECRET
    }
    this.#bufLen = 0
    this.#stripesSoFar = 0
    this.#totalLen = 0
    this.#longMode = false
    return this
  }
}
