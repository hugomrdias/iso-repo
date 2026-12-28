/**
 * Split 32-bit `(hi, lo)` 64-bit arithmetic, serialization, and seed helpers.
 *
 * @module
 */

/** Shared output high word written by {@link mul64Const}. */
export let m64Hi = 0
/** Shared output low word written by {@link mul64Const}. */
export let m64Lo = 0

/**
 * Unsigned 64x64 -> low 64 multiplication by a split constant, writing into
 * `(m64Hi, m64Lo)`. Used outside inner hot loops to avoid duplicating 64-bit
 * multiply logic across modules.
 *
 * @param {number} aHi
 * @param {number} aLo
 * @param {number} cHi
 * @param {number} cLo
 * @param {number} cLoH
 * @param {number} cLoL
 */
export function mul64Const(aHi, aLo, cHi, cLo, cLoH, cLoL) {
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
 * Read a little-endian 32-bit integer at `offset`.
 *
 * @param {Uint8Array} b
 * @param {number} o
 * @returns {number}
 */
export function u32LE(b, o) {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)
}

/**
 * Convert unsigned 32-bit `(hi, lo)` pair to an unsigned 64-bit `bigint`.
 *
 * @param {number} hi
 * @param {number} lo
 * @returns {bigint}
 */
export function u64ToBigInt(hi, lo) {
  return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)
}

/**
 * Extract low 32 bits from an optional `number | bigint` seed.
 *
 * @param {number | bigint | undefined} seed
 * @returns {number}
 */
export function seedLo64(seed) {
  if (seed === undefined || seed === 0 || seed === 0n) return 0
  if (typeof seed === 'bigint') return Number(seed & 0xffff_ffffn) | 0
  if (seed < 0) {
    return (
      Number(BigInt.asUintN(64, BigInt(Math.trunc(seed))) & 0xffff_ffffn) | 0
    )
  }
  return seed >>> 0
}

/**
 * Extract high 32 bits from an optional `number | bigint` seed.
 *
 * @param {number | bigint | undefined} seed
 * @returns {number}
 */
export function seedHi64(seed) {
  if (seed === undefined || seed === 0 || seed === 0n) return 0
  if (typeof seed === 'bigint') return Number((seed >> 32n) & 0xffff_ffffn) | 0
  if (seed < 0) {
    return (
      Number(
        (BigInt.asUintN(64, BigInt(Math.trunc(seed))) >> 32n) & 0xffff_ffffn
      ) | 0
    )
  }
  return Math.floor(seed / 0x1_0000_0000) >>> 0
}

/**
 * Write a 32-bit integer in little-endian order into `out` at `offset`.
 *
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} v
 */
export function writeU32LE(out, offset, v) {
  out[offset] = v & 0xff
  out[offset + 1] = (v >>> 8) & 0xff
  out[offset + 2] = (v >>> 16) & 0xff
  out[offset + 3] = (v >>> 24) & 0xff
}

/**
 * Write a 32-bit integer in big-endian order into `out` at `offset`.
 *
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} v
 */
export function writeU32BE(out, offset, v) {
  out[offset] = (v >>> 24) & 0xff
  out[offset + 1] = (v >>> 16) & 0xff
  out[offset + 2] = (v >>> 8) & 0xff
  out[offset + 3] = v & 0xff
}

/**
 * Write a split 64-bit integer `(hi, lo)` in little-endian order into `out`.
 *
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} hi
 * @param {number} lo
 */
export function writeU64LE(out, offset, hi, lo) {
  writeU32LE(out, offset, lo)
  writeU32LE(out, offset + 4, hi)
}

/**
 * Write a split 64-bit integer `(hi, lo)` in big-endian order into `out`.
 *
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} hi
 * @param {number} lo
 */
export function writeU64BE(out, offset, hi, lo) {
  writeU32BE(out, offset, hi)
  writeU32BE(out, offset + 4, lo)
}

/**
 * Validate or allocate an output `Uint8Array` of at least `size` bytes.
 *
 * @param {Uint8Array | undefined} out
 * @param {number} size
 * @returns {Uint8Array}
 */
export function prepareOut(out, size) {
  if (out === undefined) return new Uint8Array(size)
  if (out.length < size) {
    throw new RangeError(
      `Output buffer must be at least ${size} bytes, got ${out.length}`
    )
  }
  return out
}
