/**
 * Unsigned LEB128 encoding and decoding.
 *
 * Supports arbitrary-precision bigints and numbers, with optional minimal-encoding
 * and bit-width bounds checks (e.g. 64-bit protobuf / multiformats varints) and
 * streaming `tryDecode`.
 *
 * @see https://en.wikipedia.org/wiki/LEB128
 *
 * @module
 */

const N4 = 2 ** 28
const N5 = 2 ** 35
const N6 = 2 ** 42

// Reusable scratch buffer for encoding up to 64-byte (448-bit) LEB128 values without intermediate arrays
const ENCODE_SCRATCH = new Uint8Array(64)

/**
 * @typedef {object} Leb128DecodeOptions
 * @property {boolean} [minimal] - Reject non-minimal (overlong) encodings whose final byte is `0x00`.
 * @property {number} [maxBits] - Maximum allowed unsigned bit width (e.g. `64` for uint64, max 10 bytes with 10th byte `<= 0x01`).
 */

/**
 * Compute byte length for a 32-bit unsigned integer.
 *
 * @param {number} n
 * @returns {number}
 */
function uint32ByteLength(n) {
  if (n < 0x80) return 1
  if (n < 0x4000) return 2
  if (n < 0x20_0000) return 3
  if (n < 0x1000_0000) return 4
  return 5
}

/**
 * Internal bounded/streaming decoder for unsigned LEB128.
 *
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {boolean} throwOnTruncated
 * @param {boolean} minimal
 * @param {number | undefined} maxBits
 * @returns {[bigint, number] | undefined}
 */
function decodeInternal(buf, offset, throwOnTruncated, minimal, maxBits) {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError('Byte offset must be a non-negative integer')
  }

  let maxBytes = Number.POSITIVE_INFINITY
  let maxLastByte = 0x7f
  if (maxBits !== undefined) {
    if (!Number.isInteger(maxBits) || maxBits < 1) {
      throw new RangeError('maxBits must be a positive integer')
    }
    maxBytes = Math.ceil(maxBits / 7)
    const remBits = maxBits - (maxBytes - 1) * 7
    maxLastByte = (1 << remBits) - 1
  }

  const len = buf.byteLength
  let count = offset
  let low = 0
  let byteIndex = 0

  // Fast path: up to 7 bytes (49 bits) in JS number arithmetic
  while (byteIndex < 7) {
    if (count >= len) {
      if (throwOnTruncated) {
        throw new RangeError(
          'This is not a LEB128-encoded Uint8Array, no ending found!'
        )
      }
      return undefined
    }

    const b = buf[count++]
    if (byteIndex + 1 === maxBytes && b > maxLastByte) {
      throw new RangeError(`LEB128 overflows ${maxBits} bits`)
    }

    if (byteIndex < 4) {
      low |= (b & 0x7f) << (byteIndex * 7)
    } else if (byteIndex === 4) {
      low += (b & 0x7f) * N4
    } else if (byteIndex === 5) {
      low += (b & 0x7f) * N5
    } else {
      low += (b & 0x7f) * N6
    }

    byteIndex++
    if (b < 0x80) {
      if (minimal && byteIndex > 1 && b === 0) {
        throw new RangeError('LEB128 is not minimally encoded')
      }
      return [BigInt(low), byteIndex]
    }
  }

  // Continuation past 49 bits in BigInt arithmetic
  let n = BigInt(low)
  let shiftVal = 49n
  while (true) {
    if (count >= len) {
      if (throwOnTruncated) {
        throw new RangeError(
          'This is not a LEB128-encoded Uint8Array, no ending found!'
        )
      }
      return undefined
    }

    const b = buf[count++]
    if (byteIndex + 1 === maxBytes && b > maxLastByte) {
      throw new RangeError(`LEB128 overflows ${maxBits} bits`)
    }

    n |= BigInt(b & 0x7f) << shiftVal
    shiftVal += 7n
    byteIndex++

    if (b < 0x80) {
      if (minimal && b === 0) {
        throw new RangeError('LEB128 is not minimally encoded')
      }
      return [n, byteIndex]
    }
  }
}

export const unsigned = {
  /**
   * Decode a Uint8Array into a bigint.
   *
   * @param {Uint8Array} buf - Uint8Array containing the representation in LEB128
   * @param {number} [offset=0] - Offset to read from
   * @param {Leb128DecodeOptions} [options] - Optional strict/bounded decoding rules
   * @returns {[bigint, number]} - The decoded number and the number of bytes read
   */
  decode(buf, offset, options) {
    const start = offset ?? 0
    if (options !== undefined) {
      return /** @type {[bigint, number]} */ (
        decodeInternal(
          buf,
          start,
          true,
          options.minimal === true,
          options.maxBits
        )
      )
    }

    const len = buf.byteLength
    let count = start

    if (count >= len) {
      throw new RangeError(
        'This is not a LEB128-encoded Uint8Array, no ending found!'
      )
    }

    let b = buf[count++]
    let low = b & 0x7f
    if (b < 0x80) {
      return [BigInt(low), 1]
    }

    if (count >= len) {
      throw new RangeError(
        'This is not a LEB128-encoded Uint8Array, no ending found!'
      )
    }
    b = buf[count++]
    low |= (b & 0x7f) << 7
    if (b < 0x80) {
      return [BigInt(low), 2]
    }

    if (count >= len) {
      throw new RangeError(
        'This is not a LEB128-encoded Uint8Array, no ending found!'
      )
    }
    b = buf[count++]
    low |= (b & 0x7f) << 14
    if (b < 0x80) {
      return [BigInt(low), 3]
    }

    if (count >= len) {
      throw new RangeError(
        'This is not a LEB128-encoded Uint8Array, no ending found!'
      )
    }
    b = buf[count++]
    low |= (b & 0x7f) << 21
    if (b < 0x80) {
      return [BigInt(low), 4]
    }

    if (count >= len) {
      throw new RangeError(
        'This is not a LEB128-encoded Uint8Array, no ending found!'
      )
    }
    b = buf[count++]
    low += (b & 0x7f) * N4
    if (b < 0x80) {
      return [BigInt(low), 5]
    }

    if (count >= len) {
      throw new RangeError(
        'This is not a LEB128-encoded Uint8Array, no ending found!'
      )
    }
    b = buf[count++]
    low += (b & 0x7f) * N5
    if (b < 0x80) {
      return [BigInt(low), 6]
    }

    if (count >= len) {
      throw new RangeError(
        'This is not a LEB128-encoded Uint8Array, no ending found!'
      )
    }
    b = buf[count++]
    low += (b & 0x7f) * N6
    if (b < 0x80) {
      return [BigInt(low), 7]
    }

    let n = BigInt(low)
    let shiftVal = 49n
    do {
      if (count >= len) {
        throw new RangeError(
          'This is not a LEB128-encoded Uint8Array, no ending found!'
        )
      }
      b = buf[count++]
      n |= BigInt(b & 0x7f) << shiftVal
      shiftVal += 7n
    } while (b & 0x80)

    return [n, count - start]
  },

  /**
   * Streaming-friendly unsigned LEB128 decoder.
   *
   * Returns `undefined` when `buf` ends before a terminating byte (more bytes needed),
   * or `[value, bytesRead]` once complete. Throws `RangeError` on invalid offsets,
   * non-minimal encodings (when `options.minimal` is true), or bit-width overflow
   * (when `options.maxBits` is set).
   *
   * @param {Uint8Array} buf
   * @param {number} [offset=0]
   * @param {Leb128DecodeOptions} [options]
   * @returns {[bigint, number] | undefined}
   */
  tryDecode(buf, offset, options) {
    return decodeInternal(
      buf,
      offset ?? 0,
      false,
      options?.minimal === true,
      options?.maxBits
    )
  },

  /**
   * Compute the encoded LEB128 byte length of an unsigned integer before encoding.
   *
   * @param {number | string | bigint} num
   * @returns {number}
   */
  byteLength(num) {
    if (typeof num === 'number' && num >= 0 && Number.isSafeInteger(num)) {
      if (num < 0x1000_0000) return uint32ByteLength(num)
      if (num < 0x8_0000_0000) return 5
      if (num < 0x400_0000_0000) return 6
      if (num < 0x2_0000_0000_0000) return 7
      return 8
    }

    let n = BigInt(num)
    if (n < 0n) {
      throw new Error(`An unsigned number must NOT be negative, ${num} is!`)
    }
    if (n <= 0xffff_ffffn) {
      return uint32ByteLength(Number(n))
    }
    if (n <= 0xffff_ffff_ffff_ffffn) {
      const hi = Number(n >> 35n)
      return hi === 0 ? 5 : 5 + uint32ByteLength(hi)
    }

    let len = 0
    while (n > 0n) {
      n >>= 7n
      len++
    }
    return len
  },

  /**
   * Write an unsigned LEB128 integer directly into `buf` starting at `offset`.
   *
   * @param {number | string | bigint} num - Unsigned integer to encode
   * @param {Uint8Array} buf - Destination buffer
   * @param {number} [offset=0] - Starting byte offset
   * @returns {number} Byte offset immediately after the written LEB128 bytes
   */
  write(num, buf, offset = 0) {
    if (!Number.isInteger(offset) || offset < 0) {
      throw new RangeError('Byte offset must be a non-negative integer')
    }

    const size = this.byteLength(num)
    if (offset + size > buf.length) {
      throw new RangeError('Target buffer is too small for LEB128')
    }

    if (typeof num === 'number' && num >= 0 && Number.isSafeInteger(num)) {
      let pos = offset
      let v = num
      if (v <= 0xffff_ffff) {
        while (v >= 0x80) {
          buf[pos++] = (v & 0x7f) | 0x80
          v >>>= 7
        }
        buf[pos++] = v
        return pos
      }
      while (v >= 0x80) {
        buf[pos++] = (v & 0x7f) | 0x80
        v = Math.floor(v / 128)
      }
      buf[pos++] = v
      return pos
    }

    let n = BigInt(num)
    let pos = offset
    while (n >= 0x80n) {
      buf[pos++] = Number(n & 0x7fn) | 0x80
      n >>= 7n
    }
    buf[pos++] = Number(n)
    return pos
  },

  /**
   * Create a LEB128 Uint8Array from a number
   *
   * @param {number | string | bigint} num - Number to convert from
   */
  encode(num) {
    if (typeof num === 'number' && num >= 0 && Number.isSafeInteger(num)) {
      if (num < 0x80) {
        const out = new Uint8Array(1)
        out[0] = num
        return out
      }
      if (num < 0x4000) {
        const out = new Uint8Array(2)
        out[0] = (num & 0x7f) | 0x80
        out[1] = num >>> 7
        return out
      }
      let len = 0
      let v = num
      while (v >= 0x80) {
        ENCODE_SCRATCH[len++] = (v & 0x7f) | 0x80
        v = Math.floor(v / 128)
      }
      ENCODE_SCRATCH[len++] = v
      return ENCODE_SCRATCH.slice(0, len)
    }

    let n = BigInt(num)
    if (n < 0n) {
      throw new Error(`An unsigned number must NOT be negative, ${num} is!`)
    }
    if (n < 128n) {
      const out = new Uint8Array(1)
      out[0] = Number(n)
      return out
    }

    let len = 0
    while (len < ENCODE_SCRATCH.length) {
      const byte = Number(n & 127n)
      n >>= 7n
      if (n === 0n) {
        ENCODE_SCRATCH[len++] = byte
        return ENCODE_SCRATCH.slice(0, len)
      }
      ENCODE_SCRATCH[len++] = byte | 128
    }

    /** @type {number[]} */
    const overflow = Array.from(ENCODE_SCRATCH)
    while (true) {
      const byte = Number(n & 127n)
      n >>= 7n
      if (n === 0n) {
        overflow.push(byte)
        return new Uint8Array(overflow)
      }
      overflow.push(byte | 128)
    }
  },

  /**
   * Measure the encoded byte length of a LEB128 integer stored in `buf` at `offset`.
   *
   * @param {Uint8Array} buf
   * @param {number} [offset=0]
   */
  encodingLength(buf, offset = 0) {
    const len = buf.byteLength
    let count = offset
    while (true) {
      if (count >= len) {
        throw new RangeError(
          'This is not a LEB128-encoded Uint8Array, no ending found!'
        )
      }
      if ((buf[count++] & 0x80) === 0) {
        return count - offset
      }
    }
  },
}
