/**
 * SipHash-2-4 (64-bit and 128-bit) keyed pseudorandom function with
 * incremental streaming.
 *
 * Pure branchless split 32-bit ARX arithmetic (zero `BigInt` allocations and
 * zero multiplications in hot loops).
 *
 * @see https://cr.yp.to/siphash/siphash-20120918.pdf
 * @module
 */

import { bytesToHex, hex64 } from './internal/hex.js'
import {
  prepareOut,
  u32LE,
  u64ToBigInt,
  writeU64BE,
  writeU64LE,
} from './internal/u64.js'
import { encodeStringToScratch, encodeUtf8, SCRATCH } from './internal/utf8.js'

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

// Shared state registers for zero-alloc block compression & finalization
let sv0Hi = 0
let sv0Lo = 0
let sv1Hi = 0
let sv1Lo = 0
let sv2Hi = 0
let sv2Lo = 0
let sv3Hi = 0
let sv3Lo = 0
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
 * Compress all full 8-byte blocks in `bytes[offset..end)` using `(sv0..sv3)`
 * as input/output state registers (all loop work stays in local registers).
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 */
function sipCompress(bytes, offset, end) {
  let v0Hi = sv0Hi | 0
  let v0Lo = sv0Lo | 0
  let v1Hi = sv1Hi | 0
  let v1Lo = sv1Lo | 0
  let v2Hi = sv2Hi | 0
  let v2Lo = sv2Lo | 0
  let v3Hi = sv3Hi | 0
  let v3Lo = sv3Lo | 0
  let tLo = 0
  let rHi = 0
  let rLo = 0

  for (let i = offset | 0; i < end; i += 8) {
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

    v0Hi ^= mHi
    v0Lo ^= mLo
  }

  sv0Hi = v0Hi
  sv0Lo = v0Lo
  sv1Hi = v1Hi
  sv1Lo = v1Lo
  sv2Hi = v2Hi
  sv2Lo = v2Lo
  sv3Hi = v3Hi
  sv3Lo = v3Lo
}

/**
 * Run `rounds` SipRounds on `(sv0..sv3)` (used only during finalization).
 *
 * @param {number} rounds
 */
function sipRounds(rounds) {
  let v0Hi = sv0Hi | 0
  let v0Lo = sv0Lo | 0
  let v1Hi = sv1Hi | 0
  let v1Lo = sv1Lo | 0
  let v2Hi = sv2Hi | 0
  let v2Lo = sv2Lo | 0
  let v3Hi = sv3Hi | 0
  let v3Lo = sv3Lo | 0
  let tLo = 0
  let rHi = 0
  let rLo = 0

  for (let r = 0; r < rounds; r++) {
    tLo = (v0Lo + v1Lo) | 0
    v0Hi = (v0Hi + v1Hi + (((v0Lo & v1Lo) | ((v0Lo | v1Lo) & ~tLo)) >>> 31)) | 0
    v0Lo = tLo
    rHi = (v1Hi << 13) | (v1Lo >>> 19)
    rLo = (v1Lo << 13) | (v1Hi >>> 19)
    v1Hi = rHi ^ v0Hi
    v1Lo = rLo ^ v0Lo
    tLo = v0Hi
    v0Hi = v0Lo
    v0Lo = tLo

    tLo = (v2Lo + v3Lo) | 0
    v2Hi = (v2Hi + v3Hi + (((v2Lo & v3Lo) | ((v2Lo | v3Lo) & ~tLo)) >>> 31)) | 0
    v2Lo = tLo
    rHi = (v3Hi << 16) | (v3Lo >>> 16)
    rLo = (v3Lo << 16) | (v3Hi >>> 16)
    v3Hi = rHi ^ v2Hi
    v3Lo = rLo ^ v2Lo

    tLo = (v0Lo + v3Lo) | 0
    v0Hi = (v0Hi + v3Hi + (((v0Lo & v3Lo) | ((v0Lo | v3Lo) & ~tLo)) >>> 31)) | 0
    v0Lo = tLo
    rHi = (v3Hi << 21) | (v3Lo >>> 11)
    rLo = (v3Lo << 21) | (v3Hi >>> 11)
    v3Hi = rHi ^ v0Hi
    v3Lo = rLo ^ v0Lo

    tLo = (v2Lo + v1Lo) | 0
    v2Hi = (v2Hi + v1Hi + (((v2Lo & v1Lo) | ((v2Lo | v1Lo) & ~tLo)) >>> 31)) | 0
    v2Lo = tLo
    rHi = (v1Hi << 17) | (v1Lo >>> 15)
    rLo = (v1Lo << 17) | (v1Hi >>> 15)
    v1Hi = rHi ^ v2Hi
    v1Lo = rLo ^ v2Lo
    tLo = v2Hi
    v2Hi = v2Lo
    v2Lo = tLo
  }

  sv0Hi = v0Hi
  sv0Lo = v0Lo
  sv1Hi = v1Hi
  sv1Lo = v1Lo
  sv2Hi = v2Hi
  sv2Lo = v2Lo
  sv3Hi = v3Hi
  sv3Lo = v3Lo
}

/**
 * Shared finalization operating on `(sv0..sv3)` and writing `(r0Hi, r0Lo)`
 * (and `(r1Hi, r1Lo)` for 128-bit).
 *
 * @param {Uint8Array} tail
 * @param {number} tailOff
 * @param {number} tailLen
 * @param {number} totalLen
 * @param {boolean} out128
 */
function sipFinalize(tail, tailOff, tailLen, totalLen, out128) {
  let bHi = (totalLen & 0xff) << 24
  let bLo = 0
  if (tailLen >= 7) bHi |= tail[tailOff + 6] << 16
  if (tailLen >= 6) bHi |= tail[tailOff + 5] << 8
  if (tailLen >= 5) bHi |= tail[tailOff + 4]
  if (tailLen >= 4) bLo |= tail[tailOff + 3] << 24
  if (tailLen >= 3) bLo |= tail[tailOff + 2] << 16
  if (tailLen >= 2) bLo |= tail[tailOff + 1] << 8
  if (tailLen >= 1) bLo |= tail[tailOff]

  sv3Hi ^= bHi
  sv3Lo ^= bLo
  sipRounds(2)
  sv0Hi ^= bHi
  sv0Lo ^= bLo
  sv2Lo ^= out128 ? 0xee : 0xff
  sipRounds(4)
  r0Hi = sv0Hi ^ sv1Hi ^ sv2Hi ^ sv3Hi
  r0Lo = sv0Lo ^ sv1Lo ^ sv2Lo ^ sv3Lo

  if (out128) {
    sv1Lo ^= 0xdd
    sipRounds(4)
    r1Hi = sv0Hi ^ sv1Hi ^ sv2Hi ^ sv3Hi
    r1Lo = sv0Lo ^ sv1Lo ^ sv2Lo ^ sv3Lo
  }
}

/**
 * @param {HashInput} data
 * @param {Uint8Array} key
 * @param {boolean} out128
 */
function sipHash(data, key, out128) {
  assertKey(key)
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

  const k0Lo = u32LE(key, 0)
  const k0Hi = u32LE(key, 4)
  const k1Lo = u32LE(key, 8)
  const k1Hi = u32LE(key, 12)

  sv0Hi = k0Hi ^ INIT0_HI
  sv0Lo = k0Lo ^ INIT0_LO
  sv1Hi = k1Hi ^ INIT1_HI
  sv1Lo = k1Lo ^ INIT1_LO ^ (out128 ? 0xee : 0)
  sv2Hi = k0Hi ^ INIT2_HI
  sv2Lo = k0Lo ^ INIT2_LO
  sv3Hi = k1Hi ^ INIT3_HI
  sv3Lo = k1Lo ^ INIT3_LO

  const tailLen = len & 7
  const end = len - tailLen
  if (end !== 0) sipCompress(bytes, 0, end)
  sipFinalize(bytes, end, tailLen, len, out128)
}

/**
 * Compute the 64-bit SipHash-2-4 MAC of `data` using a 16-byte `key`.
 *
 * @param {HashInput} data
 * @param {Uint8Array} key - Exactly 16 bytes.
 * @returns {bigint} Unsigned 64-bit SipHash-2-4 value.
 */
export function siphash24(data, key) {
  sipHash(data, key, false)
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
  const target = prepareOut(out, 16)
  sipHash(data, key, true)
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

  #loadState() {
    sv0Hi = this.#v0Hi
    sv0Lo = this.#v0Lo
    sv1Hi = this.#v1Hi
    sv1Lo = this.#v1Lo
    sv2Hi = this.#v2Hi
    sv2Lo = this.#v2Lo
    sv3Hi = this.#v3Hi
    sv3Lo = this.#v3Lo
  }

  #syncFromState() {
    this.#v0Hi = sv0Hi
    this.#v0Lo = sv0Lo
    this.#v1Hi = sv1Hi
    this.#v1Lo = sv1Lo
    this.#v2Hi = sv2Hi
    this.#v2Lo = sv2Lo
    this.#v3Hi = sv3Hi
    this.#v3Lo = sv3Lo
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
      this.#loadState()
      sipCompress(this.#buf, 0, 8)
      this.#syncFromState()
      this.#bufLen = 0
      offset = need
    }

    const blocksEnd = offset + ((len - offset) & ~7)
    if (blocksEnd > offset) {
      this.#loadState()
      sipCompress(bytes, offset, blocksEnd)
      this.#syncFromState()
      offset = blocksEnd
    }

    while (offset < len) this.#buf[this.#bufLen++] = bytes[offset++]
  }

  _finalize() {
    this.#loadState()
    sipFinalize(this.#buf, 0, this.#bufLen, this.#totalLen, this.#out128)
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
   * @param {Uint8Array} [key]
   * @returns {this}
   */
  reset(key) {
    if (key !== undefined) {
      assertKey(key)
      this.#k0Lo = u32LE(key, 0)
      this.#k0Hi = u32LE(key, 4)
      this.#k1Lo = u32LE(key, 8)
      this.#k1Hi = u32LE(key, 12)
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
  /** @param {Uint8Array} key - Exactly 16 bytes. */
  constructor(key) {
    super(key, false)
  }

  /** @returns {bigint} */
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
    if (byteOrder === 'le') writeU64LE(target, 0, r0Hi, r0Lo)
    else writeU64BE(target, 0, r0Hi, r0Lo)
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
  /** @param {Uint8Array} key - Exactly 16 bytes. */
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

  /** @returns {string} */
  digestHex() {
    return bytesToHex(this.digest())
  }
}
