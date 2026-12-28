/**
 * Split 32-bit `(hi, lo)` 64-bit serialization and seed helpers.
 *
 * @module
 */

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
  if (typeof seed === 'bigint') {
    return Number(seed & 0xffff_ffffn) | 0
  }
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
  if (typeof seed === 'bigint') {
    return Number((seed >> 32n) & 0xffff_ffffn) | 0
  }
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
 * @returns {void}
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
 * @returns {void}
 */
export function writeU32BE(out, offset, v) {
  out[offset] = (v >>> 24) & 0xff
  out[offset + 1] = (v >>> 16) & 0xff
  out[offset + 2] = (v >>> 8) & 0xff
  out[offset + 3] = v & 0xff
}

/**
 * Write a split 64-bit integer `(hi, lo)` in little-endian order into `out` at `offset`.
 *
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} hi
 * @param {number} lo
 * @returns {void}
 */
export function writeU64LE(out, offset, hi, lo) {
  out[offset] = lo & 0xff
  out[offset + 1] = (lo >>> 8) & 0xff
  out[offset + 2] = (lo >>> 16) & 0xff
  out[offset + 3] = (lo >>> 24) & 0xff
  out[offset + 4] = hi & 0xff
  out[offset + 5] = (hi >>> 8) & 0xff
  out[offset + 6] = (hi >>> 16) & 0xff
  out[offset + 7] = (hi >>> 24) & 0xff
}

/**
 * Write a split 64-bit integer `(hi, lo)` in big-endian order into `out` at `offset`.
 *
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} hi
 * @param {number} lo
 * @returns {void}
 */
export function writeU64BE(out, offset, hi, lo) {
  out[offset] = (hi >>> 24) & 0xff
  out[offset + 1] = (hi >>> 16) & 0xff
  out[offset + 2] = (hi >>> 8) & 0xff
  out[offset + 3] = hi & 0xff
  out[offset + 4] = (lo >>> 24) & 0xff
  out[offset + 5] = (lo >>> 16) & 0xff
  out[offset + 6] = (lo >>> 8) & 0xff
  out[offset + 7] = lo & 0xff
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
