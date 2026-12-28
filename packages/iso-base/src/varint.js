/**
 * Unsigned variable length integer (LEB128) encoding and decoding for both
 * safe JavaScript `number`s (up to 53 bits / 8 bytes, multiformats rules) and
 * arbitrary-precision / bounded `bigint`s (e.g. 64-bit protobuf & multiformats).
 *
 * Includes helpers for tagging `Uint8Array`s with multicodec prefixes.
 *
 * @see https://github.com/multiformats/unsigned-varint
 * @see https://en.wikipedia.org/wiki/LEB128
 *
 * @module
 */
/** biome-ignore-all lint/suspicious/noFallthroughSwitchClause: needed */

/** Most significant bit of a byte */
const MSB = 0x80
/** Rest of the bits in a byte */
const REST = 0x7f

const N1 = 2 ** 7
const N2 = 2 ** 14
const N3 = 2 ** 21
const N4 = 2 ** 28
const N5 = 2 ** 35
const N6 = 2 ** 42
const N7 = 2 ** 49

/**
 * @typedef {object} VarintDecodeOptions
 * @property {boolean} [minimal] - Reject non-minimal (overlong) encodings whose final byte is `0x00`.
 * @property {number} [maxBits] - Maximum allowed unsigned bit width (e.g. `64` for uint64, max 10 bytes with 10th byte `<= 0x01`).
 */

/**
 * Compute byte length for a 32-bit unsigned integer.
 *
 * @param {number} n
 * @returns {number}
 */
function uint32EncodingLength(n) {
  if (n < N1) return 1
  if (n < N2) return 2
  if (n < N3) return 3
  if (n < N4) return 4
  return 5
}

/**
 * Compute the encoded byte length of a non-negative integer (`number` or `bigint`).
 *
 * @param {number | bigint} value
 * @returns {number}
 */
export function encodingLength(value) {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new RangeError('Could not encode varint')
    }
    if (value <= 0xffff_ffffn) {
      return uint32EncodingLength(Number(value))
    }
    if (value <= 0xffff_ffff_ffff_ffffn) {
      const hi = Number(value >> 35n)
      return hi === 0 ? 5 : 5 + uint32EncodingLength(hi)
    }
    let len = 0
    let n = value
    while (n > 0n) {
      n >>= 7n
      len++
    }
    return len
  }

  if (value < 0) {
    throw new RangeError('Could not encode varint')
  }

  if (value < N1) {
    return 1
  }

  if (value < N2) {
    return 2
  }

  if (value < N3) {
    return 3
  }

  if (value < N4) {
    return 4
  }

  if (value < N5) {
    return 5
  }

  if (value < N6) {
    return 6
  }

  if (value < N7) {
    return 7
  }

  if (value <= Number.MAX_SAFE_INTEGER) {
    return 8
  }

  throw new RangeError('Could not encode varint')
}

/**
 * Write a pre-validated non-negative `bigint` into `buf` at `offset`.
 *
 * @param {bigint} value
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {number}
 */
function writeBigIntRaw(value, buf, offset) {
  let n = value
  let pos = offset
  if (n <= 0xffff_ffffn) {
    let v = Number(n)
    while (v >= MSB) {
      buf[pos++] = (v & REST) | MSB
      v >>>= 7
    }
    buf[pos++] = v
    return pos
  }
  while (n >= 0x80n) {
    buf[pos++] = Number(n & 0x7fn) | MSB
    n >>= 7n
  }
  buf[pos++] = Number(n)
  return pos
}

/**
 * Write `value` (`number` or `bigint`) as an unsigned varint directly into `buf`
 * starting at `offset`, returning the byte offset immediately after the written bytes.
 *
 * Throws `RangeError` if `value` is negative/out of range, `offset` is invalid,
 * or `buf` does not have enough remaining space.
 *
 * @param {number | bigint} value
 * @param {Uint8Array} buf
 * @param {number} [offset=0]
 * @returns {number}
 */
export function write(value, buf, offset = 0) {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError('Byte offset must be a non-negative integer')
  }

  const size = encodingLength(value)
  if (offset + size > buf.length) {
    throw new RangeError('Target buffer is too small for varint')
  }

  if (typeof value === 'bigint') {
    return writeBigIntRaw(value, buf, offset)
  }

  let v = value
  let pos = offset
  switch (size) {
    case 8: {
      buf[pos++] = (v & 0xff) | MSB
      v /= 128
    }
    case 7: {
      buf[pos++] = (v & 0xff) | MSB
      v /= 128
    }
    case 6: {
      buf[pos++] = (v & 0xff) | MSB
      v /= 128
    }
    case 5: {
      buf[pos++] = (v & 0xff) | MSB
      v /= 128
    }
    case 4: {
      buf[pos++] = (v & 0xff) | MSB
      v >>>= 7
    }
    case 3: {
      buf[pos++] = (v & 0xff) | MSB
      v >>>= 7
    }
    case 2: {
      buf[pos++] = (v & 0xff) | MSB
      v >>>= 7
    }
    case 1: {
      buf[pos++] = v & 0xff
      break
    }
    default: {
      throw new Error('unreachable')
    }
  }
  return pos
}

/**
 * Encodes `value` (`number` or `bigint`) into buffer starting at `offset`.
 * Returns `[buf, size]`. If `buf` is not provided, allocates a new `Uint8Array`.
 *
 * @param {number | bigint} value
 * @param {Uint8Array} [buf]
 * @param {number} [offset]
 * @returns {[buf: Uint8Array, size: number]} - The buffer and the size of the encoded varint
 */
export function encode(value, buf, offset = 0) {
  const size = encodingLength(value)
  if (!buf) {
    buf = new Uint8Array(size)
  }

  if (typeof value === 'bigint') {
    writeBigIntRaw(value, buf, offset)
    return [buf, size]
  }

  switch (size) {
    case 8: {
      buf[offset++] = (value & 0xff) | MSB
      value /= 128
    }
    case 7: {
      buf[offset++] = (value & 0xff) | MSB
      value /= 128
    }
    case 6: {
      buf[offset++] = (value & 0xff) | MSB
      value /= 128
    }
    case 5: {
      buf[offset++] = (value & 0xff) | MSB
      value /= 128
    }
    case 4: {
      buf[offset++] = (value & 0xff) | MSB
      value >>>= 7
    }
    case 3: {
      buf[offset++] = (value & 0xff) | MSB
      value >>>= 7
    }
    case 2: {
      buf[offset++] = (value & 0xff) | MSB
      value >>>= 7
    }
    case 1: {
      buf[offset] = value & 0xff
      break
    }
    default: {
      throw new Error('unreachable')
    }
  }
  return [buf, size]
}

/**
 * Decodes a minimally-encoded unsigned varint (up to 8 bytes / `Number.MAX_SAFE_INTEGER`)
 * from `buf` starting at `offset`.
 *
 * @param {Uint8Array} buf
 * @param {number} [offset]
 * @returns {[code: number, size: number]} - The decoded integer and the size of the encoded varint
 */
export function decode(buf, offset = 0) {
  let b = buf[offset]
  let res = 0

  res += b & REST
  if (b < MSB) {
    return [res, 1]
  }

  b = buf[offset + 1]
  res += (b & REST) << 7
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 2]
  }

  b = buf[offset + 2]
  res += (b & REST) << 14
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 3]
  }

  b = buf[offset + 3]
  res += (b & REST) << 21
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 4]
  }

  b = buf[offset + 4]
  res += (b & REST) * N4
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 5]
  }

  b = buf[offset + 5]
  res += (b & REST) * N5
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 6]
  }

  b = buf[offset + 6]
  res += (b & REST) * N6
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 7]
  }

  b = buf[offset + 7]
  res += (b & REST) * N7
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    if (b > 0x0f) {
      throw new RangeError('Could not decode varint')
    }
    return [res, 8]
  }

  throw new RangeError('Could not decode varint')
}

/**
 * Streaming-friendly decoder for a minimally-encoded unsigned varint
 * (up to 8 bytes / `Number.MAX_SAFE_INTEGER`) starting at `offset`.
 *
 * Returns `undefined` when `buf` ends before a terminating byte (more bytes needed),
 * or `[value, size]` once complete. Throws `RangeError` on invalid offsets,
 * non-minimal encodings, values past `Number.MAX_SAFE_INTEGER`, or varints > 8 bytes.
 *
 * @param {Uint8Array} buf
 * @param {number} [offset]
 * @returns {[code: number, size: number] | undefined}
 */
export function tryDecode(buf, offset = 0) {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError('Byte offset must be a non-negative integer')
  }

  const len = buf.byteLength
  if (offset >= len) {
    return undefined
  }

  let b = buf[offset]
  let res = b & REST
  if (b < MSB) {
    return [res, 1]
  }

  if (offset + 1 >= len) return undefined
  b = buf[offset + 1]
  res += (b & REST) << 7
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 2]
  }

  if (offset + 2 >= len) return undefined
  b = buf[offset + 2]
  res += (b & REST) << 14
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 3]
  }

  if (offset + 3 >= len) return undefined
  b = buf[offset + 3]
  res += (b & REST) << 21
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 4]
  }

  if (offset + 4 >= len) return undefined
  b = buf[offset + 4]
  res += (b & REST) * N4
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 5]
  }

  if (offset + 5 >= len) return undefined
  b = buf[offset + 5]
  res += (b & REST) * N5
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 6]
  }

  if (offset + 6 >= len) return undefined
  b = buf[offset + 6]
  res += (b & REST) * N6
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    return [res, 7]
  }

  if (offset + 7 >= len) return undefined
  b = buf[offset + 7]
  res += (b & REST) * N7
  if (b < MSB) {
    if (b === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    if (b > 0x0f) {
      throw new RangeError('Varint exceeds safe integer range')
    }
    return [res, 8]
  }

  throw new RangeError('Varint exceeds 8 bytes')
}

/**
 * Internal bounded/streaming decoder for unsigned BigInt varints (LEB128).
 *
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {boolean} throwOnTruncated
 * @param {boolean} minimal
 * @param {number | undefined} maxBits
 * @returns {[bigint, number] | undefined}
 */
function decodeBigIntInternal(buf, offset, throwOnTruncated, minimal, maxBits) {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError('Byte offset must be a non-negative integer')
  }

  let maxBytes = Number.POSITIVE_INFINITY
  let maxLastByte = REST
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
      throw new RangeError(`Varint overflows ${maxBits} bits`)
    }

    if (byteIndex < 4) {
      low |= (b & REST) << (byteIndex * 7)
    } else if (byteIndex === 4) {
      low += (b & REST) * N4
    } else if (byteIndex === 5) {
      low += (b & REST) * N5
    } else {
      low += (b & REST) * N6
    }

    byteIndex++
    if (b < MSB) {
      if (minimal && byteIndex > 1 && b === 0) {
        throw new RangeError('Varint is not minimally encoded')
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
      throw new RangeError(`Varint overflows ${maxBits} bits`)
    }

    n |= BigInt(b & REST) << shiftVal
    shiftVal += 7n
    byteIndex++

    if (b < MSB) {
      if (minimal && b === 0) {
        throw new RangeError('Varint is not minimally encoded')
      }
      return [n, byteIndex]
    }
  }
}

/**
 * Decode an arbitrary-precision (or bit-bounded) unsigned varint into a `bigint`.
 *
 * @param {Uint8Array} buf
 * @param {number} [offset=0]
 * @param {VarintDecodeOptions} [options]
 * @returns {[bigint, number]}
 */
export function decodeBigInt(buf, offset, options) {
  const start = offset ?? 0
  if (options !== undefined) {
    return /** @type {[bigint, number]} */ (
      decodeBigIntInternal(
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
  let low = b & REST
  if (b < MSB) {
    return [BigInt(low), 1]
  }

  if (count >= len) {
    throw new RangeError(
      'This is not a LEB128-encoded Uint8Array, no ending found!'
    )
  }
  b = buf[count++]
  low |= (b & REST) << 7
  if (b < MSB) {
    return [BigInt(low), 2]
  }

  if (count >= len) {
    throw new RangeError(
      'This is not a LEB128-encoded Uint8Array, no ending found!'
    )
  }
  b = buf[count++]
  low |= (b & REST) << 14
  if (b < MSB) {
    return [BigInt(low), 3]
  }

  if (count >= len) {
    throw new RangeError(
      'This is not a LEB128-encoded Uint8Array, no ending found!'
    )
  }
  b = buf[count++]
  low |= (b & REST) << 21
  if (b < MSB) {
    return [BigInt(low), 4]
  }

  if (count >= len) {
    throw new RangeError(
      'This is not a LEB128-encoded Uint8Array, no ending found!'
    )
  }
  b = buf[count++]
  low += (b & REST) * N4
  if (b < MSB) {
    return [BigInt(low), 5]
  }

  if (count >= len) {
    throw new RangeError(
      'This is not a LEB128-encoded Uint8Array, no ending found!'
    )
  }
  b = buf[count++]
  low += (b & REST) * N5
  if (b < MSB) {
    return [BigInt(low), 6]
  }

  if (count >= len) {
    throw new RangeError(
      'This is not a LEB128-encoded Uint8Array, no ending found!'
    )
  }
  b = buf[count++]
  low += (b & REST) * N6
  if (b < MSB) {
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
    n |= BigInt(b & REST) << shiftVal
    shiftVal += 7n
  } while (b & MSB)

  return [n, count - start]
}

/**
 * Streaming-friendly unsigned `bigint` varint decoder.
 *
 * Returns `undefined` when `buf` ends before a terminating byte (more bytes needed),
 * or `[value, bytesRead]` once complete. Throws `RangeError` on invalid offsets,
 * non-minimal encodings (`options.minimal`), or bit-width overflow (`options.maxBits`).
 *
 * @param {Uint8Array} buf
 * @param {number} [offset=0]
 * @param {VarintDecodeOptions} [options]
 * @returns {[bigint, number] | undefined}
 */
export function tryDecodeBigInt(buf, offset, options) {
  return decodeBigIntInternal(
    buf,
    offset ?? 0,
    false,
    options?.minimal === true,
    options?.maxBits
  )
}

export const varint = {
  encode,
  write,
  decode,
  tryDecode,
  decodeBigInt,
  tryDecodeBigInt,
  encodingLength,
}

/**
 * Tag a Uint8Array with a multicodec prefix
 *
 * @param {number} code
 * @param {Uint8Array} bytes
 */
export function tag(code, bytes) {
  if (code >= 0 && code < N1) {
    const taggedBytes = new Uint8Array(bytes.byteLength + 1)
    taggedBytes[0] = code & 0xff
    taggedBytes.set(bytes, 1)
    return taggedBytes
  }
  if (code >= 0 && code < N2) {
    const taggedBytes = new Uint8Array(bytes.byteLength + 2)
    taggedBytes[0] = (code & REST) | MSB
    taggedBytes[1] = code >>> 7
    taggedBytes.set(bytes, 2)
    return taggedBytes
  }
  const offset = encodingLength(code)
  const taggedBytes = new Uint8Array(bytes.byteLength + offset)
  encode(code, taggedBytes, 0)
  taggedBytes.set(bytes, offset)

  return taggedBytes
}

/**
 * Untag a Uint8Array with a multicodec prefix
 *
 * @param {number} code
 * @param {Uint8Array} taggedBytes
 */
export function untag(code, taggedBytes) {
  const b0 = taggedBytes[0]
  if (b0 < MSB) {
    if (b0 === code) {
      return new Uint8Array(
        taggedBytes.buffer,
        taggedBytes.byteOffset + 1,
        taggedBytes.byteLength - 1
      )
    }
    throw new Error(
      `Expected multiformat with codec 0x${code.toString(
        16
      )} tag instead got 0x${b0.toString(16)}`
    )
  }

  const b1 = taggedBytes[1]
  if (b1 < MSB) {
    if (b1 === 0) {
      throw new RangeError('Varint is not minimally encoded')
    }
    const found = (b0 & REST) + ((b1 & REST) << 7)
    if (found === code) {
      return new Uint8Array(
        taggedBytes.buffer,
        taggedBytes.byteOffset + 2,
        taggedBytes.byteLength - 2
      )
    }
    throw new Error(
      `Expected multiformat with codec 0x${code.toString(
        16
      )} tag instead got 0x${found.toString(16)}`
    )
  }

  const [found, size] = decode(taggedBytes)
  if (found === code) {
    return new Uint8Array(
      taggedBytes.buffer,
      taggedBytes.byteOffset + size,
      taggedBytes.byteLength - size
    )
  }
  throw new Error(
    `Expected multiformat with codec 0x${code.toString(
      16
    )} tag instead got 0x${found.toString(16)}`
  )
}
