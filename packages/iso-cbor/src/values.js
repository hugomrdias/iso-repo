/**
 * CBOR Tag and Simple value wrappers (RFC 8949 §3.4 & §3.3).
 *
 * @module
 */

const MAX_UINT64 = 0xffff_ffff_ffff_ffffn

/**
 * Represents a CBOR tagged data item (Major Type 6).
 *
 * @template [T=unknown]
 */
export class Tag {
  /** @type {number | bigint} */
  tag
  /** @type {T} */
  value

  /**
   * @param {number | bigint} tag - Non-negative CBOR tag number (uint64).
   * @param {T} value - Tagged content.
   */
  constructor(tag, value) {
    if (typeof tag === 'bigint') {
      if (tag < 0n || tag > MAX_UINT64) {
        throw new RangeError(
          `Invalid CBOR tag number: ${tag} (must be in range 0..2^64-1)`
        )
      }
    } else if (!Number.isSafeInteger(tag) || tag < 0) {
      throw new RangeError(
        `Invalid CBOR tag number: ${tag} (must be a non-negative safe integer or uint64 bigint)`
      )
    }
    this.tag = tag
    this.value = value
  }
}

/**
 * Represents an unassigned or explicit CBOR simple value (Major Type 7,
 * values 0..19 or 32..255).
 */
export class Simple {
  /** @type {number} */
  value

  /**
   * @param {number} value - Simple value integer in 0..23 or 32..255.
   */
  constructor(value) {
    if (
      !Number.isInteger(value) ||
      value < 0 ||
      value > 255 ||
      (value >= 24 && value <= 31)
    ) {
      throw new RangeError(
        `Invalid CBOR simple value: ${value} (must be 0..23 or 32..255)`
      )
    }
    this.value = value
  }
}
