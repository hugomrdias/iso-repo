/**
 * Incremental, O(depth)-memory length-delimited Protocol Buffers stream scanner
 * and framing helpers (`DelimitedScanner`, `readDelimited`, `readDelimitedSync`,
 * `writeDelimited`, `scanFrameBoundary`, `validateWire`).
 *
 * Handles standard base-128 varint-length-prefixed Protobuf frames across
 * arbitrary `Uint8Array` chunk boundaries, `Iterable`, `AsyncIterable`, and
 * Web `ReadableStream` sources without upfront allocation for spoofed lengths.
 *
 * @module
 */

import { ProtobufError } from './errors.js'
import { isUint8Array, toLocalUint8Array } from './utf8.js'
import {
  readVarint32,
  readVarint64,
  varintLengthUint32,
  WireType,
  writeVarint32,
} from './wire.js'

/**
 * @import { DelimitedScannerOptions, FrameBoundary } from './types.js'
 */

const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024 // 16 MiB
const DEFAULT_MAX_DEPTH = 64
const DEFAULT_MAX_FIELDS = 100_000
const EMPTY_BYTES = new Uint8Array(0)

/**
 * Encode a `Uint8Array` payload as a varint-length-prefixed frame
 * (`varint(payload.length) || payload`).
 *
 * @param {Uint8Array} payload
 * @returns {Uint8Array}
 */
export function writeDelimited(payload) {
  if (!isUint8Array(payload)) {
    throw new ProtobufError(
      'invalid-value',
      'writeDelimited payload must be a Uint8Array'
    )
  }
  const local = toLocalUint8Array(payload)
  const len = local.length
  const prefixLen = varintLengthUint32(len)
  const out = new Uint8Array(prefixLen + len)
  writeVarint32(out, 0, len)
  if (len > 0) {
    out.set(local, prefixLen)
  }
  return out
}

/**
 * Validate Protocol Buffers wire framing of `bytes` iteratively using `O(depth)`
 * memory (zero decoded JS objects, zero recursion).
 *
 * Rejects truncated input, overlong (>10-byte) varints, field number `0`,
 * wire types `6`/`7`, unmatched/mismatched groups, length bombs, and excessive
 * nesting depth or field counts.
 *
 * @param {Uint8Array} bytes
 * @param {{ offset?: number, end?: number, maxDepth?: number, maxFields?: number }} [options]
 */
export function validateWire(bytes, options) {
  if (!isUint8Array(bytes)) {
    throw new ProtobufError(
      'invalid-value',
      'validateWire input must be a Uint8Array'
    )
  }
  const local = toLocalUint8Array(bytes)
  let pos = options?.offset ?? 0
  const end = options?.end ?? local.length
  if (
    !Number.isInteger(pos) ||
    !Number.isInteger(end) ||
    pos < 0 ||
    end < pos ||
    end > local.length
  ) {
    throw new ProtobufError(
      'invalid-value',
      'Invalid validateWire offset/end bounds',
      Number.isInteger(pos) ? pos : -1
    )
  }
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxFields = options?.maxFields ?? DEFAULT_MAX_FIELDS
  let fields = 0
  /** @type {number[]} */
  const groupStack = []

  while (pos < end) {
    if (fields >= maxFields) {
      throw new ProtobufError(
        'max-fields',
        `Wire message exceeds maximum field count of ${maxFields}`,
        pos
      )
    }
    fields++
    const tagStart = pos
    const b0 = local[pos]
    let tagVal
    if (b0 < 0x80) {
      tagVal = b0
      pos++
    } else {
      const res = readVarint64(local, pos, end)
      if (res.value > 0xffff_ffffn) {
        throw new ProtobufError(
          'invalid-tag',
          'Protobuf tag overflows uint32',
          tagStart
        )
      }
      tagVal = Number(res.value)
      pos = res.nextOffset
    }

    const fn = tagVal >>> 3
    const wt = tagVal & 7
    if (fn === 0) {
      throw new ProtobufError(
        'invalid-tag',
        'Protobuf field number cannot be 0',
        tagStart
      )
    }
    if (wt === WireType.Varint) {
      pos = readVarint32(local, pos, end).nextOffset
    } else if (wt === WireType.Fixed64) {
      if (pos + 8 > end) {
        throw new ProtobufError(
          'truncated',
          'Fixed64 field runs past end of input',
          pos
        )
      }
      pos += 8
    } else if (wt === WireType.Bytes) {
      const lenRes = readVarint64(local, pos, end)
      const start = lenRes.nextOffset
      if (lenRes.value > BigInt(end - start)) {
        throw new ProtobufError(
          'truncated',
          'Length-delimited field runs past end of input',
          pos
        )
      }
      pos = start + Number(lenRes.value)
    } else if (wt === WireType.Fixed32) {
      if (pos + 4 > end) {
        throw new ProtobufError(
          'truncated',
          'Fixed32 field runs past end of input',
          pos
        )
      }
      pos += 4
    } else if (wt === WireType.StartGroup) {
      if (groupStack.length >= maxDepth) {
        throw new ProtobufError(
          'max-depth',
          `Group nesting exceeds maximum depth of ${maxDepth}`,
          tagStart
        )
      }
      groupStack.push(fn)
    } else if (wt === WireType.EndGroup) {
      if (groupStack.length === 0) {
        throw new ProtobufError(
          'invalid-wire-type',
          'Unexpected EndGroup wire type',
          tagStart
        )
      }
      const expected = groupStack.pop()
      if (fn !== expected) {
        throw new ProtobufError(
          'invalid-wire-type',
          'Mismatched EndGroup field number',
          tagStart
        )
      }
    } else {
      throw new ProtobufError(
        'invalid-wire-type',
        `Invalid protobuf wire type: ${wt}`,
        tagStart
      )
    }
  }

  if (groupStack.length > 0) {
    throw new ProtobufError('truncated', 'Unterminated protobuf group', pos)
  }
}

/**
 * Inspect `bytes` starting at `offset` for a complete leading varint-length-
 * prefixed frame, returning its `{ offset, length, nextOffset }` boundary or
 * `undefined` if more bytes are needed.
 *
 * Throws `ProtobufError` on malformed/overlong length varint or `maxFrameBytes`
 * overflow.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @param {{ maxFrameBytes?: number }} [options]
 * @returns {FrameBoundary | undefined}
 */
export function scanFrameBoundary(bytes, offset = 0, options = undefined) {
  if (!isUint8Array(bytes)) {
    throw new ProtobufError(
      'invalid-value',
      'scanFrameBoundary input must be a Uint8Array'
    )
  }
  const local = toLocalUint8Array(bytes)
  const end = local.length
  if (!Number.isInteger(offset) || offset < 0) {
    throw new ProtobufError(
      'invalid-value',
      'Invalid scanFrameBoundary offset',
      -1
    )
  }
  const maxFrameBytes = options?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
  if (offset >= end) return undefined

  let pos = offset
  let shift = 0
  let frameLen = 0
  while (pos < end) {
    const b = local[pos++]
    if (shift === 28) {
      if (b > 0x0f) {
        throw new ProtobufError(
          'varint-overflow',
          'Frame length varint overflows uint32',
          offset
        )
      }
      frameLen = (frameLen | (b << 28)) >>> 0
      break
    }
    frameLen |= (b & 0x7f) << shift
    if (b < 0x80) {
      frameLen = frameLen >>> 0
      break
    }
    shift += 7
    if (pos >= end) return undefined
  }

  if (frameLen > maxFrameBytes) {
    throw new ProtobufError(
      'max-bytes',
      `Frame length exceeds maximum of ${maxFrameBytes} bytes`,
      offset
    )
  }

  const nextOffset = pos + frameLen
  if (nextOffset > end) return undefined
  return { offset: pos, length: frameLen, nextOffset }
}

/**
 * Stateful, incremental length-delimited Protocol Buffers frame scanner.
 *
 * Feeds arbitrary `Uint8Array` chunks via {@link update} and emits complete
 * frame payloads with zero upfront allocation for spoofed frame lengths
 * (multi-chunk frames buffer only received slices until complete, bounded by
 * `maxFrameBytes`). Call {@link finish} at EOF to reject truncated trailing data.
 */
export class DelimitedScanner {
  /** @type {number} */
  #maxFrameBytes
  /** @type {number} */
  #maxBytes
  /** @type {number} */
  #maxFrames
  /** @type {boolean} */
  #validateWire
  /** @type {number} */
  #maxDepth
  /** @type {number} */
  #maxFields
  /** @type {boolean} */
  #copyFrames

  // State: reading varint length header vs accumulating frame payload.
  /** @type {boolean} */
  #readingBody = false
  /** @type {number} */
  #varintValue = 0
  /** @type {number} */
  #varintShift = 0
  /** @type {number} */
  #varintStartOffset = 0
  /** @type {number} */
  #frameLen = 0
  /** @type {number} */
  #frameHave = 0
  /** @type {Uint8Array | null} */
  #frameBuf = null
  /** @type {number} */
  #totalBytes = 0
  /** @type {number} */
  #frameCount = 0

  /**
   * @param {DelimitedScannerOptions} [options]
   */
  constructor(options) {
    this.#maxFrameBytes = options?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
    this.#maxBytes = options?.maxBytes ?? Number.POSITIVE_INFINITY
    this.#maxFrames = options?.maxFrames ?? Number.POSITIVE_INFINITY
    this.#validateWire = options?.validateWire ?? false
    this.#maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH
    this.#maxFields = options?.maxFields ?? DEFAULT_MAX_FIELDS
    this.#copyFrames = options?.copyFrames ?? false
  }

  /** Total stream bytes consumed across all chunks so far. */
  get totalBytes() {
    return this.#totalBytes
  }

  /** Total complete frames emitted so far. */
  get frameCount() {
    return this.#frameCount
  }

  /** Whether a partial length varint or incomplete frame payload is buffered. */
  get pending() {
    return this.#readingBody || this.#varintShift > 0
  }

  /** Reset scanner state to scan a fresh stream. */
  reset() {
    this.#readingBody = false
    this.#varintValue = 0
    this.#varintShift = 0
    this.#varintStartOffset = 0
    this.#frameLen = 0
    this.#frameHave = 0
    this.#frameBuf = null
    this.#totalBytes = 0
    this.#frameCount = 0
  }

  /**
   * Finalize and emit a completed frame.
   *
   * @param {Uint8Array} frame
   * @param {Uint8Array[]} frames
   */
  #emitFrame(frame, frames) {
    if (this.#frameCount >= this.#maxFrames) {
      throw new ProtobufError(
        'max-repeated',
        `Stream exceeds maximum frame count of ${this.#maxFrames}`,
        this.#totalBytes
      )
    }
    if (this.#validateWire && frame.length > 0) {
      validateWire(frame, {
        maxDepth: this.#maxDepth,
        maxFields: this.#maxFields,
      })
    }
    this.#frameCount++
    frames.push(frame)
  }

  /**
   * Feed the next `Uint8Array` chunk and return all complete frames extracted
   * from it.
   *
   * @param {Uint8Array} chunk
   * @returns {Uint8Array[]}
   */
  update(chunk) {
    if (!isUint8Array(chunk)) {
      throw new ProtobufError(
        'invalid-value',
        'DelimitedScanner.update expects a Uint8Array chunk'
      )
    }
    const local = toLocalUint8Array(chunk)
    const len = local.length
    /** @type {Uint8Array[]} */
    const frames = []
    let pos = 0

    while (pos < len) {
      if (!this.#readingBody) {
        if (this.#varintShift === 0) {
          this.#varintStartOffset = this.#totalBytes
        }
        // Read varint length byte-by-byte until termination.
        let doneVarint = false
        while (pos < len) {
          if (this.#totalBytes + 1 > this.#maxBytes) {
            throw new ProtobufError(
              'max-bytes',
              `Stream exceeds maximum byte budget of ${this.#maxBytes}`,
              this.#totalBytes
            )
          }
          const b = local[pos++]
          this.#totalBytes++
          if (this.#varintShift === 28) {
            if (b > 0x0f) {
              throw new ProtobufError(
                'varint-overflow',
                'Frame length varint overflows uint32',
                this.#varintStartOffset
              )
            }
            this.#varintValue = (this.#varintValue | (b << 28)) >>> 0
            this.#varintShift = 0
            doneVarint = true
            break
          }
          this.#varintValue |= (b & 0x7f) << this.#varintShift
          if (b < 0x80) {
            this.#varintValue = this.#varintValue >>> 0
            this.#varintShift = 0
            doneVarint = true
            break
          }
          this.#varintShift += 7
        }

        if (!doneVarint) break

        const frameLen = this.#varintValue
        this.#varintValue = 0

        if (frameLen > this.#maxFrameBytes) {
          throw new ProtobufError(
            'max-bytes',
            `Frame length exceeds maximum of ${this.#maxFrameBytes} bytes`,
            this.#varintStartOffset
          )
        }
        if (this.#totalBytes + frameLen > this.#maxBytes) {
          throw new ProtobufError(
            'max-bytes',
            `Stream exceeds maximum byte budget of ${this.#maxBytes}`,
            this.#varintStartOffset
          )
        }

        // Zero-length frame (valid empty protobuf message).
        if (frameLen === 0) {
          this.#emitFrame(
            this.#copyFrames ? new Uint8Array(0) : EMPTY_BYTES,
            frames
          )
          continue
        }

        // Fast path: full frame lies contiguously inside the current chunk.
        if (pos + frameLen <= len) {
          const slice = this.#copyFrames
            ? local.slice(pos, pos + frameLen)
            : local.subarray(pos, pos + frameLen)
          pos += frameLen
          this.#totalBytes += frameLen
          this.#emitFrame(slice, frames)
          continue
        }

        // Multi-chunk frame: lazily grow a single buffer up to `frameLen`
        // without upfront allocation for spoofed large headers and without
        // per-chunk slice accumulation overhead.
        this.#readingBody = true
        this.#frameLen = frameLen
        this.#frameHave = 0
        this.#frameBuf = null
      }

      // Accumulate body bytes for a frame spanning multiple chunks.
      const need = this.#frameLen - this.#frameHave
      const avail = len - pos
      const take = Math.min(avail, need)
      const nextHave = this.#frameHave + take

      if (this.#frameBuf === null) {
        const initialCap = Math.min(this.#frameLen, Math.max(take, 256))
        this.#frameBuf = new Uint8Array(initialCap)
      } else if (nextHave > this.#frameBuf.length) {
        let nextCap = this.#frameBuf.length * 2
        while (nextCap < nextHave) {
          nextCap *= 2
        }
        if (nextCap > this.#frameLen) {
          nextCap = this.#frameLen
        }
        const grown = new Uint8Array(nextCap)
        grown.set(this.#frameBuf.subarray(0, this.#frameHave))
        this.#frameBuf = grown
      }

      this.#frameBuf.set(local.subarray(pos, pos + take), this.#frameHave)
      pos += take
      this.#frameHave = nextHave
      this.#totalBytes += take

      if (this.#frameHave === this.#frameLen) {
        const assembled =
          this.#frameBuf.length === this.#frameLen
            ? this.#frameBuf
            : this.#frameBuf.subarray(0, this.#frameLen)
        this.#readingBody = false
        this.#frameLen = 0
        this.#frameHave = 0
        this.#frameBuf = null
        this.#emitFrame(assembled, frames)
      }
    }

    return frames
  }

  /**
   * Signal end-of-stream. Throws `ProtobufError('truncated')` if an incomplete
   * length varint or truncated frame payload remains buffered.
   */
  finish() {
    if (this.#readingBody || this.#varintShift > 0) {
      throw new ProtobufError(
        'truncated',
        'Unexpected end of delimited protobuf stream',
        this.#totalBytes
      )
    }
  }
}

/**
 * Synchronously yield all varint-length-prefixed frames from a `Uint8Array` or
 * synchronous `Iterable<Uint8Array>`.
 *
 * @param {Uint8Array | Iterable<Uint8Array>} source
 * @param {DelimitedScannerOptions} [options]
 * @returns {Generator<Uint8Array, void, undefined>}
 */
export function* readDelimitedSync(source, options) {
  const scanner = new DelimitedScanner(options)
  if (isUint8Array(source)) {
    const frames = scanner.update(source)
    for (let i = 0; i < frames.length; i++) {
      yield frames[i]
    }
  } else {
    for (const chunk of source) {
      const frames = scanner.update(chunk)
      for (let i = 0; i < frames.length; i++) {
        yield frames[i]
      }
    }
  }
  scanner.finish()
}

/**
 * Asynchronously yield all varint-length-prefixed frames from a `Uint8Array`,
 * `Iterable<Uint8Array>`, `AsyncIterable<Uint8Array>`, or `ReadableStream<Uint8Array>`.
 *
 * @param {Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>} source
 * @param {DelimitedScannerOptions} [options]
 * @returns {AsyncGenerator<Uint8Array, void, undefined>}
 */
export async function* readDelimited(source, options) {
  const scanner = new DelimitedScanner(options)
  if (isUint8Array(source)) {
    const frames = scanner.update(source)
    for (let i = 0; i < frames.length; i++) {
      yield frames[i]
    }
    scanner.finish()
    return
  }

  if (
    typeof source === 'object' &&
    source !== null &&
    'getReader' in source &&
    typeof source.getReader === 'function'
  ) {
    const reader = source.getReader()
    let finished = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          finished = true
          break
        }
        const frames = scanner.update(value)
        for (let i = 0; i < frames.length; i++) {
          yield frames[i]
        }
      }
    } finally {
      if (!finished) {
        try {
          await reader.cancel()
        } catch {
          // ignore stream cancel errors on abort
        }
      }
      reader.releaseLock()
    }
    scanner.finish()
    return
  }

  for await (const chunk of /** @type {AsyncIterable<Uint8Array> | Iterable<Uint8Array>} */ (
    source
  )) {
    const frames = scanner.update(chunk)
    for (let i = 0; i < frames.length; i++) {
      yield frames[i]
    }
  }
  scanner.finish()
}
