/**
 * Shared big-endian wire readers and growable bounded `ByteWriter`.
 *
 * @module
 */

import { DnsError } from './errors.js'

const DEFAULT_MAX_BYTES = 65535

/**
 * Read a 16-bit big-endian unsigned integer.
 *
 * @param {Uint8Array} b
 * @param {number} o
 * @returns {number}
 */
export function readU16(b, o) {
  return (b[o] << 8) | b[o + 1]
}

/**
 * Read a 32-bit big-endian unsigned integer.
 *
 * @param {Uint8Array} b
 * @param {number} o
 * @returns {number}
 */
export function readU32(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0
}

/**
 * Growable byte writer with zero `DataView` or Node `Buffer` overhead and an
 * enforced upper byte cap so oversized packets fail before allocating.
 */
export class ByteWriter {
  /** @type {Uint8Array} */
  buf
  /** @type {number} */
  pos
  /** @type {number} */
  maxBytes
  /** @type {number} */
  limit

  /**
   * @param {number} [initialCapacity]
   * @param {number} [maxBytes]
   */
  constructor(initialCapacity = 512, maxBytes = DEFAULT_MAX_BYTES) {
    this.buf = new Uint8Array(initialCapacity)
    this.pos = 0
    this.maxBytes = maxBytes
    this.limit = Math.min(this.buf.byteLength, maxBytes)
  }

  /** @param {number} extra */
  ensure(extra) {
    const needed = this.pos + extra
    if (needed > this.maxBytes) {
      throw new DnsError(
        'ERR_DNS_PACKET_TOO_LARGE',
        'Encoded DNS packet exceeds maximum byte length',
        { offset: this.pos }
      )
    }
    if (needed <= this.buf.byteLength) {
      return
    }
    let nextCap = this.buf.byteLength * 2
    while (nextCap < needed) {
      nextCap *= 2
    }
    nextCap = Math.min(nextCap, this.maxBytes)
    const next = new Uint8Array(nextCap)
    next.set(this.buf.subarray(0, this.pos))
    this.buf = next
    this.limit = Math.min(nextCap, this.maxBytes)
  }

  /** @param {number} v */
  u8(v) {
    if (this.pos >= this.limit) {
      this.ensure(1)
    }
    this.buf[this.pos++] = v & 0xff
  }

  /** @param {number} v */
  u16(v) {
    if (this.pos + 2 > this.limit) {
      this.ensure(2)
    }
    const buf = this.buf
    const p = this.pos
    buf[p] = (v >>> 8) & 0xff
    buf[p + 1] = v & 0xff
    this.pos = p + 2
  }

  /** @param {number} v */
  u32(v) {
    if (this.pos + 4 > this.limit) {
      this.ensure(4)
    }
    const buf = this.buf
    const p = this.pos
    buf[p] = (v >>> 24) & 0xff
    buf[p + 1] = (v >>> 16) & 0xff
    buf[p + 2] = (v >>> 8) & 0xff
    buf[p + 3] = v & 0xff
    this.pos = p + 4
  }

  /**
   * @param {number} offset
   * @param {number} v
   */
  setU16(offset, v) {
    this.buf[offset] = (v >>> 8) & 0xff
    this.buf[offset + 1] = v & 0xff
  }

  /** @param {Uint8Array} bytes */
  bytes(bytes) {
    const len = bytes.byteLength
    if (len === 0) {
      return
    }
    if (this.pos + len > this.limit) {
      this.ensure(len)
    }
    this.buf.set(bytes, this.pos)
    this.pos += len
  }

  /** @param {number} [maxBytes] */
  reset(maxBytes = DEFAULT_MAX_BYTES) {
    this.pos = 0
    this.maxBytes = maxBytes
    if (this.buf.byteLength > 65536) {
      this.buf = new Uint8Array(4096)
    }
    this.limit = Math.min(this.buf.byteLength, maxBytes)
  }

  /** @returns {Uint8Array} */
  finish() {
    return this.buf.slice(0, this.pos)
  }
}

/** Shared reusable scratch writer for synchronous single-pass encoding. */
export const sharedWriter = new ByteWriter(4096)
