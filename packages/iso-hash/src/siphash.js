/**
 * SipHash-2-4 (64-bit and 128-bit) keyed pseudorandom function with
 * incremental streaming.
 *
 * Pure split 32-bit ARX arithmetic (zero `BigInt` allocations and zero
 * multiplications in hot loops).
 *
 * @see https://cr.yp.to/siphash/siphash-20120918.pdf
 * @module
 */

import { bytesToHex, hex64 } from './internal/hex.js'
import {
  prepareOut,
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

/**
 * @import { ByteOrder, Hash64, HashBytes, HashInput } from './types.js'
 */

// "somepseudorandomlygeneratedbytes"
const INIT0_HI = 0x736f6d65 | 0
const INIT0_LO = 0x70736575 | 0
const INIT1_HI = 0x646f7261 | 0
const INIT1_LO = 0x6e646f6d | 0
const INIT2_HI = 0x6c796765 | 0
const INIT2_LO = 0x6e657261 | 0
const INIT3_HI = 0x74656462 | 0
const INIT3_LO = 0x79746573 | 0

// Module-level output registers for zero-alloc internal 64-bit / 128-bit returns
let r0Hi = 0
let r0Lo = 0
let r1Hi = 0
let r1Lo = 0

/**
 * Validate that `key` is a 16-byte `Uint8Array`.
 *
 * @param {Uint8Array} key
 */
function assertKey(key) {
  if (!(key instanceof Uint8Array) || key.length !== 16) {
    throw new RangeError(
      `SipHash key must be a 16-byte Uint8Array, got ${key instanceof Uint8Array ? `${key.length} bytes` : typeof key}`
    )
  }
}

/**
 * Core SipHash-2-4 over `bytes[0..len)`, writing 64-bit result into
 * `(r0Hi, r0Lo)` and (when `out128` is `true`) upper 64-bit word into
 * `(r1Hi, r1Lo)`.
 *
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {Uint8Array} key
 * @param {boolean} out128
 */
function siphashCore(bytes, len, key, out128) {
  const k0Lo = key[0] | (key[1] << 8) | (key[2] << 16) | (key[3] << 24)
  const k0Hi = key[4] | (key[5] << 8) | (key[6] << 16) | (key[7] << 24)
  const k1Lo = key[8] | (key[9] << 8) | (key[10] << 16) | (key[11] << 24)
  const k1Hi = key[12] | (key[13] << 8) | (key[14] << 16) | (key[15] << 24)

  let v0Hi = k0Hi ^ INIT0_HI
  let v0Lo = k0Lo ^ INIT0_LO
  let v1Hi = k1Hi ^ INIT1_HI
  let v1Lo = k1Lo ^ INIT1_LO ^ (out128 ? 0xee : 0)
  let v2Hi = k0Hi ^ INIT2_HI
  let v2Lo = k0Lo ^ INIT2_LO
  let v3Hi = k1Hi ^ INIT3_HI
  let v3Lo = k1Lo ^ INIT3_LO

  const tailLen = len & 7
  const end = len - tailLen

  let tLo = 0
  let rHi = 0
  let rLo = 0

  for (let i = 0; i < end; i += 8) {
    const mLo =
      bytes[i] |
      (bytes[i + 1] << 8) |
      (bytes[i + 2] << 16) |
      (bytes[i + 3] << 24)
    const mHi =
      bytes[i + 4] |
      (bytes[i + 5] << 8) |
      (bytes[i + 6] << 16) |
      (bytes[i + 7] << 24)

    v3Hi ^= mHi
    v3Lo ^= mLo

    // 2 SipRounds (branchless 64-bit carries)
    for (let r = 0; r < 2; r++) {
      // v0 += v1; v1 = rotl(v1, 13) ^ v0; v0 = rotl(v0, 32)
      tLo = (v0Lo + v1Lo) | 0
      v0Hi =
        (v0Hi + v1Hi + (((v0Lo & v1Lo) | ((v0Lo | v1Lo) & ~tLo)) >>> 31)) | 0
      v0Lo = tLo
      rHi = (v1Hi << 13) | (v1Lo >>> 19)
      rLo = (v1Lo << 13) | (v1Hi >>> 19)
      v1Hi = rHi ^ v0Hi
      v1Lo = rLo ^ v0Lo
      tLo = v0Hi
      v0Hi = v0Lo
      v0Lo = tLo

      // v2 += v3; v3 = rotl(v3, 16) ^ v2
      tLo = (v2Lo + v3Lo) | 0
      v2Hi =
        (v2Hi + v3Hi + (((v2Lo & v3Lo) | ((v2Lo | v3Lo) & ~tLo)) >>> 31)) | 0
      v2Lo = tLo
      rHi = (v3Hi << 16) | (v3Lo >>> 16)
      rLo = (v3Lo << 16) | (v3Hi >>> 16)
      v3Hi = rHi ^ v2Hi
      v3Lo = rLo ^ v2Lo

      // v0 += v3; v3 = rotl(v3, 21) ^ v0
      tLo = (v0Lo + v3Lo) | 0
      v0Hi =
        (v0Hi + v3Hi + (((v0Lo & v3Lo) | ((v0Lo | v3Lo) & ~tLo)) >>> 31)) | 0
      v0Lo = tLo
      rHi = (v3Hi << 21) | (v3Lo >>> 11)
      rLo = (v3Lo << 21) | (v3Hi >>> 11)
      v3Hi = rHi ^ v0Hi
      v3Lo = rLo ^ v0Lo

      // v2 += v1; v1 = rotl(v1, 17) ^ v2; v2 = rotl(v2, 32)
      tLo = (v2Lo + v1Lo) | 0
      v2Hi =
        (v2Hi + v1Hi + (((v2Lo & v1Lo) | ((v2Lo | v1Lo) & ~tLo)) >>> 31)) | 0
      v2Lo = tLo
      rHi = (v1Hi << 17) | (v1Lo >>> 15)
      rLo = (v1Lo << 17) | (v1Hi >>> 15)
      v1Hi = rHi ^ v2Hi
      v1Lo = rLo ^ v2Lo
      tLo = v2Hi
      v2Hi = v2Lo
      v2Lo = tLo
    }

    v0Hi ^= mHi
    v0Lo ^= mLo
  }

  // Final padded block: (len & 0xff) << 56 | tail bytes LE
  let bHi = (len & 0xff) << 24
  let bLo = 0
  if (tailLen >= 7) bHi |= bytes[end + 6] << 16
  if (tailLen >= 6) bHi |= bytes[end + 5] << 8
  if (tailLen >= 5) bHi |= bytes[end + 4]
  if (tailLen >= 4) bLo |= bytes[end + 3] << 24
  if (tailLen >= 3) bLo |= bytes[end + 2] << 16
  if (tailLen >= 2) bLo |= bytes[end + 1] << 8
  if (tailLen >= 1) bLo |= bytes[end]

  siphashFinalize(
    v0Hi,
    v0Lo,
    v1Hi,
    v1Lo,
    v2Hi,
    v2Lo,
    v3Hi,
    v3Lo,
    bHi,
    bLo,
    out128
  )
}

/**
 * Shared finalization for one-shot and streaming SipHash-2-4.
 *
 * @param {number} v0Hi
 * @param {number} v0Lo
 * @param {number} v1Hi
 * @param {number} v1Lo
 * @param {number} v2Hi
 * @param {number} v2Lo
 * @param {number} v3Hi
 * @param {number} v3Lo
 * @param {number} bHi
 * @param {number} bLo
 * @param {boolean} out128
 */
function siphashFinalize(
  v0Hi,
  v0Lo,
  v1Hi,
  v1Lo,
  v2Hi,
  v2Lo,
  v3Hi,
  v3Lo,
  bHi,
  bLo,
  out128
) {
  let tLo = 0
  let rHi = 0
  let rLo = 0

  v3Hi ^= bHi
  v3Lo ^= bLo

  for (let r = 0; r < 2; r++) {
    tLo = (v0Lo + v1Lo) | 0
    v0Hi = (v0Hi + v1Hi + (tLo >>> 0 < v0Lo >>> 0 ? 1 : 0)) | 0
    v0Lo = tLo
    rHi = (v1Hi << 13) | (v1Lo >>> 19)
    rLo = (v1Lo << 13) | (v1Hi >>> 19)
    v1Hi = rHi ^ v0Hi
    v1Lo = rLo ^ v0Lo
    tLo = v0Hi
    v0Hi = v0Lo
    v0Lo = tLo

    tLo = (v2Lo + v3Lo) | 0
    v2Hi = (v2Hi + v3Hi + (tLo >>> 0 < v2Lo >>> 0 ? 1 : 0)) | 0
    v2Lo = tLo
    rHi = (v3Hi << 16) | (v3Lo >>> 16)
    rLo = (v3Lo << 16) | (v3Hi >>> 16)
    v3Hi = rHi ^ v2Hi
    v3Lo = rLo ^ v2Lo

    tLo = (v0Lo + v3Lo) | 0
    v0Hi = (v0Hi + v3Hi + (tLo >>> 0 < v0Lo >>> 0 ? 1 : 0)) | 0
    v0Lo = tLo
    rHi = (v3Hi << 21) | (v3Lo >>> 11)
    rLo = (v3Lo << 21) | (v3Hi >>> 11)
    v3Hi = rHi ^ v0Hi
    v3Lo = rLo ^ v0Lo

    tLo = (v2Lo + v1Lo) | 0
    v2Hi = (v2Hi + v1Hi + (tLo >>> 0 < v2Lo >>> 0 ? 1 : 0)) | 0
    v2Lo = tLo
    rHi = (v1Hi << 17) | (v1Lo >>> 15)
    rLo = (v1Lo << 17) | (v1Hi >>> 15)
    v1Hi = rHi ^ v2Hi
    v1Lo = rLo ^ v2Lo
    tLo = v2Hi
    v2Hi = v2Lo
    v2Lo = tLo
  }

  v0Hi ^= bHi
  v0Lo ^= bLo

  v2Lo ^= out128 ? 0xee : 0xff

  for (let r = 0; r < 4; r++) {
    tLo = (v0Lo + v1Lo) | 0
    v0Hi = (v0Hi + v1Hi + (tLo >>> 0 < v0Lo >>> 0 ? 1 : 0)) | 0
    v0Lo = tLo
    rHi = (v1Hi << 13) | (v1Lo >>> 19)
    rLo = (v1Lo << 13) | (v1Hi >>> 19)
    v1Hi = rHi ^ v0Hi
    v1Lo = rLo ^ v0Lo
    tLo = v0Hi
    v0Hi = v0Lo
    v0Lo = tLo

    tLo = (v2Lo + v3Lo) | 0
    v2Hi = (v2Hi + v3Hi + (tLo >>> 0 < v2Lo >>> 0 ? 1 : 0)) | 0
    v2Lo = tLo
    rHi = (v3Hi << 16) | (v3Lo >>> 16)
    rLo = (v3Lo << 16) | (v3Hi >>> 16)
    v3Hi = rHi ^ v2Hi
    v3Lo = rLo ^ v2Lo

    tLo = (v0Lo + v3Lo) | 0
    v0Hi = (v0Hi + v3Hi + (tLo >>> 0 < v0Lo >>> 0 ? 1 : 0)) | 0
    v0Lo = tLo
    rHi = (v3Hi << 21) | (v3Lo >>> 11)
    rLo = (v3Lo << 21) | (v3Hi >>> 11)
    v3Hi = rHi ^ v0Hi
    v3Lo = rLo ^ v0Lo

    tLo = (v2Lo + v1Lo) | 0
    v2Hi = (v2Hi + v1Hi + (tLo >>> 0 < v2Lo >>> 0 ? 1 : 0)) | 0
    v2Lo = tLo
    rHi = (v1Hi << 17) | (v1Lo >>> 15)
    rLo = (v1Lo << 17) | (v1Hi >>> 15)
    v1Hi = rHi ^ v2Hi
    v1Lo = rLo ^ v2Lo
    tLo = v2Hi
    v2Hi = v2Lo
    v2Lo = tLo
  }

  r0Hi = v0Hi ^ v1Hi ^ v2Hi ^ v3Hi
  r0Lo = v0Lo ^ v1Lo ^ v2Lo ^ v3Lo

  if (out128) {
    v1Lo ^= 0xdd
    for (let r = 0; r < 4; r++) {
      tLo = (v0Lo + v1Lo) | 0
      v0Hi = (v0Hi + v1Hi + (tLo >>> 0 < v0Lo >>> 0 ? 1 : 0)) | 0
      v0Lo = tLo
      rHi = (v1Hi << 13) | (v1Lo >>> 19)
      rLo = (v1Lo << 13) | (v1Hi >>> 19)
      v1Hi = rHi ^ v0Hi
      v1Lo = rLo ^ v0Lo
      tLo = v0Hi
      v0Hi = v0Lo
      v0Lo = tLo

      tLo = (v2Lo + v3Lo) | 0
      v2Hi = (v2Hi + v3Hi + (tLo >>> 0 < v2Lo >>> 0 ? 1 : 0)) | 0
      v2Lo = tLo
      rHi = (v3Hi << 16) | (v3Lo >>> 16)
      rLo = (v3Lo << 16) | (v3Hi >>> 16)
      v3Hi = rHi ^ v2Hi
      v3Lo = rLo ^ v2Lo

      tLo = (v0Lo + v3Lo) | 0
      v0Hi = (v0Hi + v3Hi + (tLo >>> 0 < v0Lo >>> 0 ? 1 : 0)) | 0
      v0Lo = tLo
      rHi = (v3Hi << 21) | (v3Lo >>> 11)
      rLo = (v3Lo << 21) | (v3Hi >>> 11)
      v3Hi = rHi ^ v0Hi
      v3Lo = rLo ^ v0Lo

      tLo = (v2Lo + v1Lo) | 0
      v2Hi = (v2Hi + v1Hi + (tLo >>> 0 < v2Lo >>> 0 ? 1 : 0)) | 0
      v2Lo = tLo
      rHi = (v1Hi << 17) | (v1Lo >>> 15)
      rLo = (v1Lo << 17) | (v1Hi >>> 15)
      v1Hi = rHi ^ v2Hi
      v1Lo = rLo ^ v2Lo
      tLo = v2Hi
      v2Hi = v2Lo
      v2Lo = tLo
    }

    r1Hi = v0Hi ^ v1Hi ^ v2Hi ^ v3Hi
    r1Lo = v0Lo ^ v1Lo ^ v2Lo ^ v3Lo
  }
}

/**
 * Compute the 64-bit SipHash-2-4 MAC of `data` using a 16-byte `key`.
 *
 * @param {HashInput} data
 * @param {Uint8Array} key - Exactly 16 bytes.
 * @returns {bigint} Unsigned 64-bit SipHash-2-4 value.
 */
export function siphash24(data, key) {
  assertKey(key)
  if (typeof data === 'string') {
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      siphashCore(SCRATCH, scratchLen, key, false)
      return u64ToBigInt(r0Hi, r0Lo)
    }
    const bytes = encodeUtf8(data)
    siphashCore(bytes, bytes.length, key, false)
    return u64ToBigInt(r0Hi, r0Lo)
  }
  siphashCore(data, data.length, key, false)
  return u64ToBigInt(r0Hi, r0Lo)
}

/**
 * Compute the 128-bit SipHash-2-4 digest of `data` using a 16-byte `key`.
 * Returns 16 bytes in reference little-endian word order (`h0_le || h1_le`).
 *
 * @param {HashInput} data
 * @param {Uint8Array} key - Exactly 16 bytes.
 * @param {Uint8Array} [out] - Optional 16-byte destination buffer.
 * @returns {Uint8Array} 16-byte digest.
 */
export function siphash24128(data, key, out) {
  assertKey(key)
  const target = prepareOut(out, 16)
  if (typeof data === 'string') {
    const scratchLen = encodeStringToScratch(data)
    if (scratchLen >= 0) {
      siphashCore(SCRATCH, scratchLen, key, true)
    } else {
      const bytes = encodeUtf8(data)
      siphashCore(bytes, bytes.length, key, true)
    }
  } else {
    siphashCore(data, data.length, key, true)
  }
  writeU64LE(target, 0, r0Hi, r0Lo)
  writeU64LE(target, 8, r1Hi, r1Lo)
  return target
}

/**
 * Shared streaming base for SipHash-2-4 (64-bit and 128-bit).
 */
class SipHash24Base {
  #k0Hi = 0
  #k0Lo = 0
  #k1Hi = 0
  #k1Lo = 0
  #v0Hi = 0
  #v0Lo = 0
  #v1Hi = 0
  #v1Lo = 0
  #v2Hi = 0
  #v2Lo = 0
  #v3Hi = 0
  #v3Lo = 0
  #out128 = false
  #buf = new Uint8Array(8)
  #bufLen = 0
  #totalLen = 0

  /**
   * @param {Uint8Array} key
   * @param {boolean} out128
   */
  constructor(key, out128) {
    this.#out128 = out128
    this.reset(key)
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} off
   */
  #block(bytes, off) {
    const mLo =
      bytes[off] |
      (bytes[off + 1] << 8) |
      (bytes[off + 2] << 16) |
      (bytes[off + 3] << 24)
    const mHi =
      bytes[off + 4] |
      (bytes[off + 5] << 8) |
      (bytes[off + 6] << 16) |
      (bytes[off + 7] << 24)

    let v0Hi = this.#v0Hi
    let v0Lo = this.#v0Lo
    let v1Hi = this.#v1Hi
    let v1Lo = this.#v1Lo
    let v2Hi = this.#v2Hi
    let v2Lo = this.#v2Lo
    let v3Hi = this.#v3Hi ^ mHi
    let v3Lo = this.#v3Lo ^ mLo

    let tLo = 0
    let rHi = 0
    let rLo = 0

    for (let r = 0; r < 2; r++) {
      tLo = (v0Lo + v1Lo) | 0
      v0Hi =
        (v0Hi + v1Hi + (((v0Lo & v1Lo) | ((v0Lo | v1Lo) & ~tLo)) >>> 31)) | 0
      v0Lo = tLo
      rHi = (v1Hi << 13) | (v1Lo >>> 19)
      rLo = (v1Lo << 13) | (v1Hi >>> 19)
      v1Hi = rHi ^ v0Hi
      v1Lo = rLo ^ v0Lo
      tLo = v0Hi
      v0Hi = v0Lo
      v0Lo = tLo

      tLo = (v2Lo + v3Lo) | 0
      v2Hi =
        (v2Hi + v3Hi + (((v2Lo & v3Lo) | ((v2Lo | v3Lo) & ~tLo)) >>> 31)) | 0
      v2Lo = tLo
      rHi = (v3Hi << 16) | (v3Lo >>> 16)
      rLo = (v3Lo << 16) | (v3Hi >>> 16)
      v3Hi = rHi ^ v2Hi
      v3Lo = rLo ^ v2Lo

      tLo = (v0Lo + v3Lo) | 0
      v0Hi =
        (v0Hi + v3Hi + (((v0Lo & v3Lo) | ((v0Lo | v3Lo) & ~tLo)) >>> 31)) | 0
      v0Lo = tLo
      rHi = (v3Hi << 21) | (v3Lo >>> 11)
      rLo = (v3Lo << 21) | (v3Hi >>> 11)
      v3Hi = rHi ^ v0Hi
      v3Lo = rLo ^ v0Lo

      tLo = (v2Lo + v1Lo) | 0
      v2Hi =
        (v2Hi + v1Hi + (((v2Lo & v1Lo) | ((v2Lo | v1Lo) & ~tLo)) >>> 31)) | 0
      v2Lo = tLo
      rHi = (v1Hi << 17) | (v1Lo >>> 15)
      rLo = (v1Lo << 17) | (v1Hi >>> 15)
      v1Hi = rHi ^ v2Hi
      v1Lo = rLo ^ v2Lo
      tLo = v2Hi
      v2Hi = v2Lo
      v2Lo = tLo
    }

    this.#v0Hi = v0Hi ^ mHi
    this.#v0Lo = v0Lo ^ mLo
    this.#v1Hi = v1Hi
    this.#v1Lo = v1Lo
    this.#v2Hi = v2Hi
    this.#v2Lo = v2Lo
    this.#v3Hi = v3Hi
    this.#v3Lo = v3Lo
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
      const need = 8 - this.#bufLen
      if (len < need) {
        for (let i = 0; i < len; i++) this.#buf[this.#bufLen++] = bytes[i]
        return
      }
      for (let i = 0; i < need; i++) this.#buf[this.#bufLen++] = bytes[i]
      this.#block(this.#buf, 0)
      this.#bufLen = 0
      offset = need
    }

    const end = len - 7
    while (offset < end) {
      this.#block(bytes, offset)
      offset += 8
    }

    if (offset < len) {
      while (offset < len) this.#buf[this.#bufLen++] = bytes[offset++]
    }
  }

  /**
   * Compute finalized state into `(r0Hi, r0Lo)` (and `(r1Hi, r1Lo)` for 128-bit)
   * without mutating internal state.
   */
  _finalize() {
    let bHi = (this.#totalLen & 0xff) << 24
    let bLo = 0
    const tailLen = this.#bufLen
    if (tailLen >= 7) bHi |= this.#buf[6] << 16
    if (tailLen >= 6) bHi |= this.#buf[5] << 8
    if (tailLen >= 5) bHi |= this.#buf[4]
    if (tailLen >= 4) bLo |= this.#buf[3] << 24
    if (tailLen >= 3) bLo |= this.#buf[2] << 16
    if (tailLen >= 2) bLo |= this.#buf[1] << 8
    if (tailLen >= 1) bLo |= this.#buf[0]
    siphashFinalize(
      this.#v0Hi,
      this.#v0Lo,
      this.#v1Hi,
      this.#v1Lo,
      this.#v2Hi,
      this.#v2Lo,
      this.#v3Hi,
      this.#v3Lo,
      bHi,
      bLo,
      this.#out128
    )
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
   * Reset the hasher to its initial state (optionally with a new 16-byte key).
   *
   * @param {Uint8Array} [key]
   * @returns {this}
   */
  reset(key) {
    if (key !== undefined) {
      assertKey(key)
      this.#k0Lo = key[0] | (key[1] << 8) | (key[2] << 16) | (key[3] << 24)
      this.#k0Hi = key[4] | (key[5] << 8) | (key[6] << 16) | (key[7] << 24)
      this.#k1Lo = key[8] | (key[9] << 8) | (key[10] << 16) | (key[11] << 24)
      this.#k1Hi = key[12] | (key[13] << 8) | (key[14] << 16) | (key[15] << 24)
    }
    this.#v0Hi = this.#k0Hi ^ INIT0_HI
    this.#v0Lo = this.#k0Lo ^ INIT0_LO
    this.#v1Hi = this.#k1Hi ^ INIT1_HI
    this.#v1Lo = this.#k1Lo ^ INIT1_LO ^ (this.#out128 ? 0xee : 0)
    this.#v2Hi = this.#k0Hi ^ INIT2_HI
    this.#v2Lo = this.#k0Lo ^ INIT2_LO
    this.#v3Hi = this.#k1Hi ^ INIT3_HI
    this.#v3Lo = this.#k1Lo ^ INIT3_LO
    this.#bufLen = 0
    this.#totalLen = 0
    return this
  }
}

/**
 * Incremental streaming 64-bit SipHash-2-4 hasher.
 *
 * @implements {Hash64}
 */
export class SipHash24 extends SipHash24Base {
  /**
   * @param {Uint8Array} key - Exactly 16 bytes.
   */
  constructor(key) {
    super(key, false)
  }

  /**
   * @returns {bigint}
   */
  digest() {
    this._finalize()
    return u64ToBigInt(r0Hi, r0Lo)
  }

  /**
   * @param {Uint8Array} [out]
   * @param {ByteOrder} [byteOrder='be']
   * @returns {Uint8Array}
   */
  digestBytes(out, byteOrder = 'be') {
    this._finalize()
    const target = prepareOut(out, 8)
    if (byteOrder === 'le') {
      writeU64LE(target, 0, r0Hi, r0Lo)
    } else {
      writeU64BE(target, 0, r0Hi, r0Lo)
    }
    return target
  }

  /**
   * @param {ByteOrder} [byteOrder='be']
   * @returns {string}
   */
  digestHex(byteOrder = 'be') {
    this._finalize()
    return hex64(r0Hi, r0Lo, byteOrder)
  }
}

/**
 * Incremental streaming 128-bit SipHash-2-4 hasher.
 *
 * @implements {HashBytes}
 */
export class SipHash24128 extends SipHash24Base {
  /**
   * @param {Uint8Array} key - Exactly 16 bytes.
   */
  constructor(key) {
    super(key, true)
  }

  /**
   * @param {Uint8Array} [out]
   * @returns {Uint8Array}
   */
  digest(out) {
    this._finalize()
    const target = prepareOut(out, 16)
    writeU64LE(target, 0, r0Hi, r0Lo)
    writeU64LE(target, 8, r1Hi, r1Lo)
    return target
  }

  /**
   * @returns {string}
   */
  digestHex() {
    return bytesToHex(this.digest())
  }
}
