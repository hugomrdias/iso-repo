/**
 * Unsigned LEB128 encoding and decoding.
 *
 * Supports bigints and numbers.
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

export const unsigned = {
  /**
   * Decode a Uint8Array into a bigint.
   *
   * @param {Uint8Array} buf - Uint8Array containing the representation in LEB128
   * @param {number} offset - Offset to read from
   * @returns {[bigint, number]} - The decoded number and the number of bytes read
   */
  decode(buf, offset = 0) {
    const len = buf.byteLength
    let count = offset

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

    return [n, count - offset]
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
   * @param {Uint8Array} buf
   * @param {number} offset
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
