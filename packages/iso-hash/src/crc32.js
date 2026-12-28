/**
 * Slicing-by-8 IEEE 802.3 CRC-32 and Castagnoli CRC-32C checksums with
 * incremental streaming and GF(2) `combine`.
 *
 * Lookup tables (8 KiB each) are lazily initialized on first use so unused
 * polynomials incur zero startup or memory overhead.
 *
 * @module
 */

import { hex32 } from './internal/hex.js'
import { encodeStringToScratch, encodeUtf8, SCRATCH } from './internal/utf8.js'

/**
 * @import { Hash32, HashInput } from './types.js'
 */

const POLY_IEEE = 0xedb88320
const POLY_CASTAGNOLI = 0x82f63b78
const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

/** @type {Int32Array | null} */
let ieeeTable = null

/** @type {Int32Array | null} */
let castagnoliTable = null

/**
 * Build a flat 16x256 slicing-by-16 lookup table (`Int32Array(4096)`).
 *
 * @param {number} poly - Reflected 32-bit CRC polynomial.
 * @returns {Int32Array}
 */
function buildSlicing16Table(poly) {
  const t = new Int32Array(4096)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? poly ^ (c >>> 1) : c >>> 1
    }
    t[i] = c
  }
  for (let i = 0; i < 256; i++) {
    let c = t[i]
    for (let s = 1; s < 16; s++) {
      c = (c >>> 8) ^ t[c & 0xff]
      t[(s << 8) + i] = c
    }
  }
  return t
}

/** @returns {Int32Array} */
function getIeeeTable() {
  if (ieeeTable === null) ieeeTable = buildSlicing16Table(POLY_IEEE)
  return ieeeTable
}

/** @returns {Int32Array} */
function getCastagnoliTable() {
  if (castagnoliTable === null) {
    castagnoliTable = buildSlicing16Table(POLY_CASTAGNOLI)
  }
  return castagnoliTable
}

/**
 * Slicing-by-16 / slicing-by-8 CRC update over `bytes[0..len)`.
 *
 * Uses an aligned `Int32Array` view on little-endian hosts for buffers
 * `>= 128 B` and zero-allocation byte loads for short inputs.
 *
 * @param {Int32Array} t
 * @param {Uint8Array} bytes
 * @param {number} len
 * @param {number} crc
 * @returns {number}
 */
function updateBytes(t, bytes, len, crc) {
  let c = ~crc
  let i = 0

  if (IS_LE && len >= 128) {
    const align = (4 - (bytes.byteOffset & 3)) & 3
    while (i < align) {
      c = (c >>> 8) ^ t[(c ^ bytes[i++]) & 0xff]
    }
    const n32 = (len - i) >>> 2
    const w = new Int32Array(bytes.buffer, bytes.byteOffset + i, n32)
    let j = 0
    const end32 = n32 - 3
    while (j < end32) {
      const w0 = w[j] ^ c
      const w1 = w[j + 1]
      const w2 = w[j + 2]
      const w3 = w[j + 3]
      c =
        t[3840 + (w0 & 0xff)] ^
        t[3584 + ((w0 >>> 8) & 0xff)] ^
        t[3328 + ((w0 >>> 16) & 0xff)] ^
        t[3072 + (w0 >>> 24)] ^
        t[2816 + (w1 & 0xff)] ^
        t[2560 + ((w1 >>> 8) & 0xff)] ^
        t[2304 + ((w1 >>> 16) & 0xff)] ^
        t[2048 + (w1 >>> 24)] ^
        t[1792 + (w2 & 0xff)] ^
        t[1536 + ((w2 >>> 8) & 0xff)] ^
        t[1280 + ((w2 >>> 16) & 0xff)] ^
        t[1024 + (w2 >>> 24)] ^
        t[768 + (w3 & 0xff)] ^
        t[512 + ((w3 >>> 8) & 0xff)] ^
        t[256 + ((w3 >>> 16) & 0xff)] ^
        t[w3 >>> 24]
      j += 4
    }
    i += j << 2
  } else {
    const end = len - 7
    while (i < end) {
      const lo =
        (bytes[i] |
          (bytes[i + 1] << 8) |
          (bytes[i + 2] << 16) |
          (bytes[i + 3] << 24)) ^
        c
      const hi =
        bytes[i + 4] |
        (bytes[i + 5] << 8) |
        (bytes[i + 6] << 16) |
        (bytes[i + 7] << 24)
      c =
        t[1792 + (lo & 0xff)] ^
        t[1536 + ((lo >>> 8) & 0xff)] ^
        t[1280 + ((lo >>> 16) & 0xff)] ^
        t[1024 + (lo >>> 24)] ^
        t[768 + (hi & 0xff)] ^
        t[512 + ((hi >>> 8) & 0xff)] ^
        t[256 + ((hi >>> 16) & 0xff)] ^
        t[hi >>> 24]
      i += 8
    }
  }

  while (i < len) {
    c = (c >>> 8) ^ t[(c ^ bytes[i++]) & 0xff]
  }

  return ~c >>> 0
}

/**
 * Direct inline ASCII slicing-by-8 fast-path for short strings (`<= 512`),
 * delegating long strings to native `TextEncoder` + slicing-by-16 `updateBytes`.
 *
 * @param {Int32Array} t
 * @param {string} str
 * @param {number} crc
 * @returns {number}
 */
function updateString(t, str, crc) {
  const len = str.length
  if (len > 512) {
    const bytes = encodeUtf8(str)
    return updateBytes(t, bytes, bytes.length, crc)
  }

  let c = ~crc
  let i = 0
  const end = len - 7

  while (i < end) {
    const c0 = str.charCodeAt(i)
    const c1 = str.charCodeAt(i + 1)
    const c2 = str.charCodeAt(i + 2)
    const c3 = str.charCodeAt(i + 3)
    const c4 = str.charCodeAt(i + 4)
    const c5 = str.charCodeAt(i + 5)
    const c6 = str.charCodeAt(i + 6)
    const c7 = str.charCodeAt(i + 7)
    if ((c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7) > 0x7f) {
      const scratchLen = encodeStringToScratch(str)
      if (scratchLen >= 0) return updateBytes(t, SCRATCH, scratchLen, crc)
      const bytes = encodeUtf8(str)
      return updateBytes(t, bytes, bytes.length, crc)
    }
    const lo = (c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)) ^ c
    const hi = c4 | (c5 << 8) | (c6 << 16) | (c7 << 24)
    c =
      t[1792 + (lo & 0xff)] ^
      t[1536 + ((lo >>> 8) & 0xff)] ^
      t[1280 + ((lo >>> 16) & 0xff)] ^
      t[1024 + (lo >>> 24)] ^
      t[768 + (hi & 0xff)] ^
      t[512 + ((hi >>> 8) & 0xff)] ^
      t[256 + ((hi >>> 16) & 0xff)] ^
      t[hi >>> 24]
    i += 8
  }

  while (i < len) {
    const ch = str.charCodeAt(i)
    if (ch > 0x7f) {
      const scratchLen = encodeStringToScratch(str)
      if (scratchLen >= 0) return updateBytes(t, SCRATCH, scratchLen, crc)
      const bytes = encodeUtf8(str)
      return updateBytes(t, bytes, bytes.length, crc)
    }
    c = (c >>> 8) ^ t[(c ^ ch) & 0xff]
    i++
  }

  return ~c >>> 0
}

// ---------------------------------------------------------------------------
// GF(2) CRC combination (zlib crc32_combine algorithm)
// ---------------------------------------------------------------------------

/**
 * Multiply a 32x32 GF(2) matrix by a 32-bit vector.
 *
 * @param {Uint32Array} mat
 * @param {number} vec
 * @returns {number}
 */
function gf2MatrixTimes(mat, vec) {
  let sum = 0
  let i = 0
  let v = vec >>> 0
  while (v !== 0) {
    if (v & 1) sum ^= mat[i]
    v >>>= 1
    i++
  }
  return sum >>> 0
}

/**
 * Square a 32x32 GF(2) matrix into `square`.
 *
 * @param {Uint32Array} square
 * @param {Uint32Array} mat
 */
function gf2MatrixSquare(square, mat) {
  for (let n = 0; n < 32; n++) {
    square[n] = gf2MatrixTimes(mat, mat[n])
  }
}

/**
 * Combine two CRCs for a given reflected polynomial (`crc(a || b)` from
 * `crc(a)`, `crc(b)`, and `b.length`).
 *
 * @param {number} crc1
 * @param {number} crc2
 * @param {number} len2
 * @param {number} poly
 * @returns {number}
 */
function combineCrc(crc1, crc2, len2, poly) {
  if (len2 <= 0) return crc1 >>> 0

  const odd = new Uint32Array(32)
  const even = new Uint32Array(32)

  // Operator for 1 zero bit
  odd[0] = poly
  let row = 1
  for (let n = 1; n < 32; n++) {
    odd[n] = row
    row <<= 1
  }

  // Operator for 2, 4, 8 zero bits (1 byte)
  gf2MatrixSquare(even, odd)
  gf2MatrixSquare(odd, even)

  let c1 = crc1 >>> 0
  let rem = Math.floor(len2)
  while (rem > 0) {
    gf2MatrixSquare(even, odd)
    if (rem % 2 !== 0) {
      c1 = gf2MatrixTimes(even, c1)
    }
    rem = Math.floor(rem / 2)
    if (rem === 0) break

    gf2MatrixSquare(odd, even)
    if (rem % 2 !== 0) {
      c1 = gf2MatrixTimes(odd, c1)
    }
    rem = Math.floor(rem / 2)
  }

  return (c1 ^ crc2) >>> 0
}

// ---------------------------------------------------------------------------
// Public API: IEEE CRC-32
// ---------------------------------------------------------------------------

/**
 * Compute the IEEE 802.3 CRC-32 checksum of `data` (zlib / gzip / PNG / ZIP).
 *
 * Pass a previous checksum as `init` to chain chunks without allocating a
 * streaming instance: `crc = crc32(chunk2, crc)`.
 *
 * @param {HashInput} data
 * @param {number} [init=0]
 * @returns {number} Unsigned 32-bit checksum (`0..0xffffffff`).
 */
export function crc32(data, init = 0) {
  const t = getIeeeTable()
  if (typeof data === 'string') return updateString(t, data, init)
  return updateBytes(t, data, data.length, init)
}

/**
 * Combine two IEEE CRC-32 checksums in O(log len2) time:
 * `crc32Combine(crc32(a), crc32(b), b.length) === crc32(concat(a, b))`.
 *
 * @param {number} crc1
 * @param {number} crc2
 * @param {number} len2 - Byte length of the second buffer.
 * @returns {number} Unsigned 32-bit combined checksum.
 */
export function crc32Combine(crc1, crc2, len2) {
  return combineCrc(crc1, crc2, len2, POLY_IEEE)
}

/**
 * Incremental streaming IEEE 802.3 CRC-32 hasher.
 *
 * @implements {Hash32}
 */
export class Crc32 {
  #crc = 0
  #init = 0

  /**
   * @param {number} [init=0]
   */
  constructor(init = 0) {
    this.#init = init >>> 0
    this.#crc = this.#init
  }

  /**
   * @param {HashInput} data
   * @returns {this}
   */
  update(data) {
    const t = getIeeeTable()
    this.#crc =
      typeof data === 'string'
        ? updateString(t, data, this.#crc)
        : updateBytes(t, data, data.length, this.#crc)
    return this
  }

  /**
   * @returns {number}
   */
  digest() {
    return this.#crc >>> 0
  }

  /**
   * @returns {string}
   */
  digestHex() {
    return hex32(this.#crc)
  }

  /**
   * @param {number} [init]
   * @returns {this}
   */
  reset(init) {
    if (init !== undefined) this.#init = init >>> 0
    this.#crc = this.#init
    return this
  }
}

// ---------------------------------------------------------------------------
// Public API: Castagnoli CRC-32C
// ---------------------------------------------------------------------------

/**
 * Compute the Castagnoli CRC-32C checksum of `data` (iSCSI / RFC 3720 /
 * LevelDB / RocksDB / GCS / NVMe).
 *
 * Pass a previous checksum as `init` to chain chunks without allocating a
 * streaming instance: `crc = crc32c(chunk2, crc)`.
 *
 * @param {HashInput} data
 * @param {number} [init=0]
 * @returns {number} Unsigned 32-bit checksum (`0..0xffffffff`).
 */
export function crc32c(data, init = 0) {
  const t = getCastagnoliTable()
  if (typeof data === 'string') return updateString(t, data, init)
  return updateBytes(t, data, data.length, init)
}

/**
 * Combine two Castagnoli CRC-32C checksums in O(log len2) time:
 * `crc32cCombine(crc32c(a), crc32c(b), b.length) === crc32c(concat(a, b))`.
 *
 * @param {number} crc1
 * @param {number} crc2
 * @param {number} len2 - Byte length of the second buffer.
 * @returns {number} Unsigned 32-bit combined checksum.
 */
export function crc32cCombine(crc1, crc2, len2) {
  return combineCrc(crc1, crc2, len2, POLY_CASTAGNOLI)
}

/**
 * Incremental streaming Castagnoli CRC-32C hasher.
 *
 * @implements {Hash32}
 */
export class Crc32c {
  #crc = 0
  #init = 0

  /**
   * @param {number} [init=0]
   */
  constructor(init = 0) {
    this.#init = init >>> 0
    this.#crc = this.#init
  }

  /**
   * @param {HashInput} data
   * @returns {this}
   */
  update(data) {
    const t = getCastagnoliTable()
    this.#crc =
      typeof data === 'string'
        ? updateString(t, data, this.#crc)
        : updateBytes(t, data, data.length, this.#crc)
    return this
  }

  /**
   * @returns {number}
   */
  digest() {
    return this.#crc >>> 0
  }

  /**
   * @returns {string}
   */
  digestHex() {
    return hex32(this.#crc)
  }

  /**
   * @param {number} [init]
   * @returns {this}
   */
  reset(init) {
    if (init !== undefined) this.#init = init >>> 0
    this.#crc = this.#init
    return this
  }
}
