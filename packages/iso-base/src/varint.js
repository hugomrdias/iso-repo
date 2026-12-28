/**
 * Unsigned variable length integer encoding with helpers for tagging Uint8Arrays with multicodec prefixes.
 * Same as unsigned leb128 encoding but with js safe integers limitations and multiformats rules.
 *
 *
 * @see https://github.com/multiformats/unsigned-varint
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
 * Compute the encoded byte length of a non-negative safe integer.
 *
 * @param {number} value
 */
export function encodingLength(value) {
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
 * Encodes value into buffer starting at offset.
 * Returns Uint8Array, with the encoded varint written into it.
 * If Uint8Array is not provided, it will default to a new Uint8Array.
 *
 * @param {number} value
 * @param {Uint8Array} [buf]
 * @param {number} [offset]
 * @returns {[buf: Uint8Array, size: number]} - The buffer and the size of the encoded varint
 */
export function encode(value, buf, offset = 0) {
  const size = encodingLength(value)
  if (!buf) {
    buf = new Uint8Array(size)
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

export const varint = {
  encode,
  decode,
  tryDecode,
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
