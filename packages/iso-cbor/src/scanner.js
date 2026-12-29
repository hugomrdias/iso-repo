/**
 * Incremental, zero-decode streaming CBOR item boundary scanner.
 *
 * Determines the exact byte length of the leading CBOR data item across
 * arbitrary chunk boundaries (e.g. `COSE_header || ciphertext` streams)
 * without allocating decoded JS objects or re-scanning from byte 0.
 *
 * @module
 */

import { CborError } from './errors.js'

/**
 * @import { MajorType, ScannerOptions, ScanStepResult } from './types.js'
 */

// Scanner stack entry tags:
//   > 0  : definite container with N remaining sub-items
//   -1   : indefinite-length array
//   -2   : indefinite-length map expecting a key (or break)
//   -3   : indefinite-length map expecting a value (break invalid)
//   -4   : indefinite-length byte string (only definite major-2 chunks or break)
//   -5   : indefinite-length text string (only definite major-3 chunks or break)
const INDEF_ARRAY = -1
const INDEF_MAP_KEY = -2
const INDEF_MAP_VAL = -3
const INDEF_BSTR = -4
const INDEF_TSTR = -5

const MAX_UINT32 = 0x1_0000_0000

/**
 * Peek at the CBOR major type (`0..7`) of the item starting at `offset`,
 * or `undefined` if `offset >= bytes.length`.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @returns {MajorType | undefined}
 */
export function peekMajorType(bytes, offset = 0) {
  if (offset >= bytes.length) return undefined
  return /** @type {MajorType} */ (bytes[offset] >>> 5)
}

/**
 * Stateful, O(depth)-memory streaming CBOR item boundary scanner.
 *
 * Push incoming stream chunks via {@link update}; once the leading CBOR item
 * finishes, `update()` returns `{ done: true, bytesConsumed, totalBytes }` so
 * the caller can slice the exact trailing payload (`chunk.subarray(bytesConsumed)`).
 */
export class CborScanner {
  /** @type {number} */
  #maxDepth
  /** @type {number} */
  #maxBytes
  /** @type {boolean} */
  #allowIndefinite
  /** @type {boolean} */
  #strictIntegers

  /** @type {number[]} */
  #stack = [1]
  /** @type {number} */
  #totalBytes = 0
  /** @type {number} */
  #skipBytes = 0

  // Partial multi-byte head accumulator when a CBOR head splits across chunks.
  /** @type {number} */
  #headMajor = 0
  /** @type {number} */
  #headInfo = 0
  /** @type {number} */
  #headNeeded = 0
  /** @type {number} */
  #headHave = 0
  /** @type {Uint8Array} */
  #headBuf = new Uint8Array(8)

  /**
   * @param {ScannerOptions} [options]
   */
  constructor(options) {
    this.#maxDepth = options?.maxDepth ?? 128
    this.#maxBytes = options?.maxBytes ?? Number.POSITIVE_INFINITY
    this.#allowIndefinite = options?.allowIndefinite ?? false
    this.#strictIntegers = options?.strictIntegers ?? false
  }

  /** Whether a complete CBOR item has been scanned. */
  get done() {
    return (
      this.#stack.length === 0 &&
      this.#skipBytes === 0 &&
      this.#headNeeded === 0
    )
  }

  /** Total bytes consumed belonging to the CBOR item so far. */
  get totalBytes() {
    return this.#totalBytes
  }

  /** Reset scanner state to scan another CBOR item. */
  reset() {
    this.#stack = [1]
    this.#totalBytes = 0
    this.#skipBytes = 0
    this.#headMajor = 0
    this.#headInfo = 0
    this.#headNeeded = 0
    this.#headHave = 0
  }

  /**
   * Consume one finished sub-item from the top of the container stack and pop
   * any completed definite containers.
   */
  #finishItem() {
    const stack = this.#stack
    while (stack.length > 0) {
      const topIdx = stack.length - 1
      const top = stack[topIdx]
      if (top > 0) {
        const next = top - 1
        if (next === 0) {
          stack.pop()
          continue
        }
        stack[topIdx] = next
        return
      }
      if (top === INDEF_MAP_KEY) {
        stack[topIdx] = INDEF_MAP_VAL
        return
      }
      if (top === INDEF_MAP_VAL) {
        stack[topIdx] = INDEF_MAP_KEY
        return
      }
      // INDEF_ARRAY, INDEF_BSTR, INDEF_TSTR stay open until 0xff break.
      return
    }
  }

  /**
   * Apply a fully assembled CBOR head (`major`, `info`, and `extra` argument bytes).
   *
   * @param {number} major
   * @param {number} info
   * @param {Uint8Array} argBytes
   * @param {number} argOffset
   * @param {number} extra
   */
  #applyHead(major, info, argBytes, argOffset, extra) {
    const stack = this.#stack
    const parentTop = stack.length > 0 ? stack[stack.length - 1] : 0

    // Inside indefinite byte/text strings, only definite chunks of the matching
    // major type are well-formed (RFC 8949 §3.2.3).
    if (parentTop === INDEF_BSTR && major !== 2) {
      throw new CborError(
        'ERR_CBOR_INDEFINITE_LENGTH',
        'Indefinite byte string chunk must have major type 2'
      )
    }
    if (parentTop === INDEF_TSTR && major !== 3) {
      throw new CborError(
        'ERR_CBOR_INDEFINITE_LENGTH',
        'Indefinite text string chunk must have major type 3'
      )
    }

    // Major type 7: simple values and floats (no nested payload).
    if (major === 7) {
      if (info === 24 && argBytes[argOffset] < 32) {
        throw new CborError(
          'ERR_CBOR_INVALID_SIMPLE',
          'Non-well-formed 2-byte CBOR simple value'
        )
      }
      this.#finishItem()
      return
    }

    // Parse unsigned argument value for major types 0..6.
    let val = info
    let overflowUint32 = false
    if (extra === 1) {
      val = argBytes[argOffset]
      if (this.#strictIntegers && val < 24) {
        throw new CborError(
          'ERR_CBOR_NON_CANONICAL',
          'Non-minimal CBOR uint8 argument'
        )
      }
    } else if (extra === 2) {
      val = (argBytes[argOffset] << 8) | argBytes[argOffset + 1]
      if (this.#strictIntegers && val < 0x100) {
        throw new CborError(
          'ERR_CBOR_NON_CANONICAL',
          'Non-minimal CBOR uint16 argument'
        )
      }
    } else if (extra === 4) {
      val =
        ((argBytes[argOffset] << 24) |
          (argBytes[argOffset + 1] << 16) |
          (argBytes[argOffset + 2] << 8) |
          argBytes[argOffset + 3]) >>>
        0
      if (this.#strictIntegers && val < 0x10000) {
        throw new CborError(
          'ERR_CBOR_NON_CANONICAL',
          'Non-minimal CBOR uint32 argument'
        )
      }
    } else if (extra === 8) {
      const hi =
        ((argBytes[argOffset] << 24) |
          (argBytes[argOffset + 1] << 16) |
          (argBytes[argOffset + 2] << 8) |
          argBytes[argOffset + 3]) >>>
        0
      const lo =
        ((argBytes[argOffset + 4] << 24) |
          (argBytes[argOffset + 5] << 16) |
          (argBytes[argOffset + 6] << 8) |
          argBytes[argOffset + 7]) >>>
        0
      if (this.#strictIntegers && hi === 0) {
        throw new CborError(
          'ERR_CBOR_NON_CANONICAL',
          'Non-minimal CBOR uint64 argument'
        )
      }
      if (hi > 0x1f_ffff) {
        overflowUint32 = true
        val = Number.POSITIVE_INFINITY
      } else {
        val = hi * MAX_UINT32 + lo
      }
    }

    // Major types 0 & 1: integers have no trailing payload.
    if (major === 0 || major === 1) {
      this.#finishItem()
      return
    }

    const remainingBudget = this.#maxBytes - this.#totalBytes

    // Major types 2 & 3: byte/text strings.
    if (major === 2 || major === 3) {
      if (overflowUint32 || val > remainingBudget) {
        throw new CborError(
          'ERR_CBOR_MAX_BYTES',
          'CBOR string length exceeds maximum byte budget'
        )
      }
      if (val === 0) {
        this.#finishItem()
      } else {
        this.#skipBytes = val
      }
      return
    }

    // Major types 4, 5, 6: array, map, tag.
    if (major === 4 || major === 5 || major === 6) {
      const subItems = major === 6 ? 1 : major === 5 ? val * 2 : val
      if ((major !== 6 && overflowUint32) || subItems > remainingBudget) {
        throw new CborError(
          'ERR_CBOR_MAX_BYTES',
          'CBOR container size exceeds maximum byte budget'
        )
      }
      // Note: stack initially has 1 sentinel slot for the root item, so
      // open container nesting depth is `stack.length - 1`.
      // Pushing before finishing the parent item ensures tail-nested containers
      // (e.g. `[[[[...]]]]`) cannot bypass maxDepth.
      const currentDepth = stack.length - 1
      if (currentDepth + 1 > this.#maxDepth) {
        throw new CborError(
          'ERR_CBOR_MAX_DEPTH',
          `CBOR nesting exceeds maximum depth of ${this.#maxDepth}`
        )
      }
      if (subItems === 0) {
        this.#finishItem()
        return
      }
      stack.push(subItems)
    }
  }

  /**
   * Feed the next chunk of bytes into the scanner.
   *
   * @param {Uint8Array} chunk
   * @returns {ScanStepResult}
   */
  update(chunk) {
    if (this.done) {
      return { done: true, bytesConsumed: 0, totalBytes: this.#totalBytes }
    }

    let pos = 0
    const len = chunk.length

    while (pos < len) {
      // 1. Skip remaining bytes of an active byte/text string payload.
      if (this.#skipBytes > 0) {
        const avail = len - pos
        const take = Math.min(avail, this.#skipBytes)
        this.#totalBytes += take
        if (this.#totalBytes > this.#maxBytes) {
          throw new CborError(
            'ERR_CBOR_MAX_BYTES',
            'CBOR item exceeds maximum byte budget'
          )
        }
        pos += take
        this.#skipBytes -= take
        if (this.#skipBytes === 0) {
          this.#finishItem()
          if (this.#stack.length === 0) {
            return {
              done: true,
              bytesConsumed: pos,
              totalBytes: this.#totalBytes,
            }
          }
        }
        continue
      }

      // 2. Finish accumulating a multi-byte CBOR head split across chunks.
      if (this.#headNeeded > 0) {
        const need = this.#headNeeded - this.#headHave
        const avail = len - pos
        const take = Math.min(avail, need)
        this.#headBuf.set(chunk.subarray(pos, pos + take), this.#headHave)
        this.#headHave += take
        this.#totalBytes += take
        if (this.#totalBytes > this.#maxBytes) {
          throw new CborError(
            'ERR_CBOR_MAX_BYTES',
            'CBOR item exceeds maximum byte budget'
          )
        }
        pos += take
        if (this.#headHave === this.#headNeeded) {
          const extra = this.#headNeeded
          this.#headNeeded = 0
          this.#headHave = 0
          this.#applyHead(
            this.#headMajor,
            this.#headInfo,
            this.#headBuf,
            0,
            extra
          )
          if (this.#stack.length === 0 && this.#skipBytes === 0) {
            return {
              done: true,
              bytesConsumed: pos,
              totalBytes: this.#totalBytes,
            }
          }
        }
        continue
      }

      // 3. Read next CBOR initial byte.
      if (this.#totalBytes + 1 > this.#maxBytes) {
        throw new CborError(
          'ERR_CBOR_MAX_BYTES',
          'CBOR item exceeds maximum byte budget'
        )
      }
      const first = chunk[pos++]
      this.#totalBytes++

      // Handle break stop code (0xff).
      if (first === 0xff) {
        const stack = this.#stack
        const top = stack.length > 0 ? stack[stack.length - 1] : 0
        if (
          top === INDEF_ARRAY ||
          top === INDEF_MAP_KEY ||
          top === INDEF_BSTR ||
          top === INDEF_TSTR
        ) {
          stack.pop()
          this.#finishItem()
          if (stack.length === 0) {
            return {
              done: true,
              bytesConsumed: pos,
              totalBytes: this.#totalBytes,
            }
          }
          continue
        }
        throw new CborError(
          'ERR_CBOR_INVALID_BREAK',
          'Unexpected CBOR break stop code (0xff)'
        )
      }

      const major = first >>> 5
      const info = first & 0x1f

      // Handle indefinite-length containers and strings (ai === 31).
      if (info === 31) {
        if (!this.#allowIndefinite) {
          throw new CborError(
            'ERR_CBOR_INDEFINITE_LENGTH',
            'Indefinite-length CBOR items are not permitted'
          )
        }
        if (major < 2 || major > 5) {
          throw new CborError(
            'ERR_CBOR_INDEFINITE_LENGTH',
            `Indefinite length is invalid for CBOR major type ${major}`
          )
        }
        const stack = this.#stack
        const parentTop = stack.length > 0 ? stack[stack.length - 1] : 0
        if (parentTop === INDEF_BSTR || parentTop === INDEF_TSTR) {
          throw new CborError(
            'ERR_CBOR_INDEFINITE_LENGTH',
            'Nested indefinite string chunk is not well-formed'
          )
        }
        const currentDepth = stack.length - 1
        if (currentDepth + 1 > this.#maxDepth) {
          throw new CborError(
            'ERR_CBOR_MAX_DEPTH',
            `CBOR nesting exceeds maximum depth of ${this.#maxDepth}`
          )
        }
        if (major === 2) stack.push(INDEF_BSTR)
        else if (major === 3) stack.push(INDEF_TSTR)
        else if (major === 4) stack.push(INDEF_ARRAY)
        else stack.push(INDEF_MAP_KEY)
        continue
      }

      let extra = 0
      if (info < 24) extra = 0
      else if (info === 24) extra = 1
      else if (info === 25) extra = 2
      else if (info === 26) extra = 4
      else if (info === 27) extra = 8
      else {
        throw new CborError(
          'ERR_CBOR_NON_CANONICAL',
          `Invalid CBOR additional info: ${info}`
        )
      }

      if (extra === 0) {
        this.#applyHead(major, info, chunk, pos, 0)
      } else if (pos + extra <= len) {
        if (this.#totalBytes + extra > this.#maxBytes) {
          throw new CborError(
            'ERR_CBOR_MAX_BYTES',
            'CBOR item exceeds maximum byte budget'
          )
        }
        const argOffset = pos
        pos += extra
        this.#totalBytes += extra
        this.#applyHead(major, info, chunk, argOffset, extra)
      } else {
        const avail = len - pos
        this.#headMajor = major
        this.#headInfo = info
        this.#headNeeded = extra
        this.#headHave = avail
        if (avail > 0) {
          if (this.#totalBytes + avail > this.#maxBytes) {
            throw new CborError(
              'ERR_CBOR_MAX_BYTES',
              'CBOR item exceeds maximum byte budget'
            )
          }
          this.#headBuf.set(chunk.subarray(pos, len), 0)
          this.#totalBytes += avail
          pos = len
        }
      }

      if (this.#stack.length === 0 && this.#skipBytes === 0) {
        return {
          done: true,
          bytesConsumed: pos,
          totalBytes: this.#totalBytes,
        }
      }
    }

    return { done: false, totalBytes: this.#totalBytes }
  }
}

/**
 * Scan `bytes` for the exact byte offset where the first complete CBOR data
 * item ends, or return `undefined` if `bytes` is truncated before the end.
 *
 * Throws `CborError` on malformed CBOR, depth overflow, or exceeding `maxBytes`.
 *
 * @param {Uint8Array} bytes
 * @param {ScannerOptions} [options]
 * @returns {number | undefined} End byte offset (length of first CBOR item), or `undefined` if incomplete.
 */
export function scanCborEnd(bytes, options) {
  const scanner = new CborScanner(options)
  const result = scanner.update(bytes)
  return result.done ? result.totalBytes : undefined
}
