/**
 * Low-level plain `Uint8Array` normalization, little-endian integer helpers,
 * and prototype-pollution-safe property assignment.
 *
 * @module
 */

import { zipError } from './errors.js'

/**
 * Return a plain `Uint8Array` view (never a Node `Buffer` or subclass) over an
 * `ArrayBufferView` or `ArrayBuffer` without copying when possible.
 *
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} input
 * @returns {Uint8Array}
 */
export function asPlainView(input) {
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input)
  }
  if (ArrayBuffer.isView(input)) {
    if (Object.getPrototypeOf(input) === Uint8Array.prototype) {
      return /** @type {Uint8Array} */ (input)
    }
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  throw zipError('ERR_ZIP_INVALID_OPTIONS')
}

/**
 * Copy any `Uint8Array` / `ArrayBuffer` / `ArrayBufferView` into a fresh,
 * unaliased plain `Uint8Array<ArrayBuffer>`.
 *
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} input
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function copyToPlainUint8Array(input) {
  const view = asPlainView(input)
  const out = new Uint8Array(view.byteLength)
  out.set(view)
  return out
}

/**
 * Concatenate an array of `Uint8Array` chunks into a single plain
 * `Uint8Array<ArrayBuffer>`.
 *
 * @param {Uint8Array[]} chunks
 * @param {number} [totalLength]
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function concatBytes(chunks, totalLength) {
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) {
    return copyToPlainUint8Array(chunks[0])
  }
  let len = totalLength
  if (len === undefined) {
    len = 0
    for (let i = 0; i < chunks.length; i++) len += chunks[i].byteLength
  }
  const out = new Uint8Array(len)
  let offset = 0
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset)
    offset += chunks[i].byteLength
  }
  return out
}

/**
 * Compare two byte slices for exact equality.
 *
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
export function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Read unsigned 16-bit little-endian integer.
 *
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {number}
 */
export function readU16(buf, offset) {
  return buf[offset] | (buf[offset + 1] << 8)
}

/**
 * Read unsigned 32-bit little-endian integer.
 *
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {number}
 */
export function readU32(buf, offset) {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  )
}

/**
 * Read signed 32-bit little-endian integer.
 *
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {number}
 */
export function readI32(buf, offset) {
  return (
    buf[offset] |
    (buf[offset + 1] << 8) |
    (buf[offset + 2] << 16) |
    (buf[offset + 3] << 24)
  )
}

/**
 * Read unsigned 64-bit little-endian integer as a checked safe JS number.
 *
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {number} [archiveOffset]
 * @returns {number}
 */
export function readU64Safe(buf, offset, archiveOffset) {
  const lo = readU32(buf, offset)
  const hi = readU32(buf, offset + 4)
  if (hi > 0x1fffff) {
    throw zipError('ERR_ZIP_INVALID_ARCHIVE', {
      offset: archiveOffset ?? offset,
    })
  }
  return hi * 0x100000000 + lo
}

/**
 * Write unsigned 16-bit little-endian integer.
 *
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {number} value
 */
export function writeU16(buf, offset, value) {
  buf[offset] = value & 0xff
  buf[offset + 1] = (value >>> 8) & 0xff
}

/**
 * Write unsigned 32-bit little-endian integer.
 *
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {number} value
 */
export function writeU32(buf, offset, value) {
  buf[offset] = value & 0xff
  buf[offset + 1] = (value >>> 8) & 0xff
  buf[offset + 2] = (value >>> 16) & 0xff
  buf[offset + 3] = (value >>> 24) & 0xff
}

/**
 * Write non-negative safe integer as unsigned 64-bit little-endian integer.
 *
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {number} value
 */
export function writeU64(buf, offset, value) {
  writeU32(buf, offset, value >>> 0)
  writeU32(buf, offset + 4, Math.floor(value / 0x100000000) >>> 0)
}

/**
 * Prototype-pollution-safe property assignment for plain records.
 *
 * @template T
 * @param {Record<string, T>} target
 * @param {string} key
 * @param {T} value
 */
export function setSafeProp(target, key, value) {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  } else {
    target[key] = value
  }
}

/**
 * Throw `ERR_ZIP_ABORTED` if `signal` is already aborted.
 *
 * @param {AbortSignal | undefined} signal
 */
export function checkAborted(signal) {
  if (signal?.aborted) {
    throw zipError('ERR_ZIP_ABORTED', { cause: signal.reason })
  }
}

/**
 * Intentional no-op callback used to swallow secondary stream abort rejections.
 */
export function noop() {
  // intentionally empty
}

/**
 * Race `promise` against a one-shot abort subscription, detaching immediately
 * on settlement for O(1) memory across arbitrarily many chunks.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {(reject: (err: unknown) => void) => () => void} subscribe
 * @returns {Promise<T>}
 */
function raceWithCleanup(promise, subscribe) {
  return new Promise((resolve, reject) => {
    const detach = subscribe(reject)
    promise.then(
      (val) => {
        detach()
        resolve(val)
      },
      (err) => {
        detach()
        reject(err)
      }
    )
  })
}

/**
 * O(1)-memory abort gate that races individual async operations without
 * accumulating `.then` reactions on a shared unsettled Promise.
 */
export class AbortGate {
  /** @type {unknown} */
  error = null
  /** @type {Set<(err: unknown) => void>} */
  #waiters = new Set()

  /** @param {unknown} err */
  trigger(err) {
    if (this.error !== null) return
    this.error = err
    for (const fn of this.#waiters) fn(err)
    this.#waiters.clear()
  }

  /**
   * Race `promise` against this gate and remove the waiter immediately on
   * settlement.
   *
   * @template T
   * @param {Promise<T>} promise
   * @returns {Promise<T>}
   */
  race(promise) {
    if (this.error !== null) {
      promise.catch(noop)
      return Promise.reject(this.error)
    }
    return raceWithCleanup(promise, (reject) => {
      this.#waiters.add(reject)
      return () => this.#waiters.delete(reject)
    })
  }
}

/**
 * Race `promise` against an optional `AbortSignal` with O(1) memory, removing
 * the event listener immediately when `promise` settles.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<T>}
 */
export function raceSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(noop)
    return Promise.reject(zipError('ERR_ZIP_ABORTED', { cause: signal.reason }))
  }
  return raceWithCleanup(promise, (reject) => {
    const onAbort = () =>
      reject(zipError('ERR_ZIP_ABORTED', { cause: signal.reason }))
    signal.addEventListener('abort', onAbort, { once: true })
    return () => signal.removeEventListener('abort', onAbort)
  })
}

/**
 * Unified pull adapter for `ReadableStream<T>`, `AsyncIterable<T>`, and
 * `Iterable<T>` with guaranteed lock release, `AbortGate` racing, and
 * non-blocking cleanup on abort (never awaits `it.return()` behind a stalled
 * async generator).
 *
 * @template T
 * @param {ReadableStream<T> | AsyncIterable<T> | Iterable<T>} source
 * @param {AbortGate} [gate]
 * @returns {{ next: () => Promise<IteratorResult<T, unknown>>, close: (reason?: unknown) => Promise<void> }}
 */
export function openPullSource(source, gate) {
  if (
    typeof ReadableStream !== 'undefined' &&
    source instanceof ReadableStream
  ) {
    const reader = source.getReader()
    let released = false
    /** @type {Promise<void> | null} */
    let closePromise = null
    const release = () => {
      if (!released) {
        released = true
        reader.releaseLock()
      }
    }
    return {
      async next() {
        const readP = reader.read()
        /** @type {ReadableStreamReadResult<T>} */
        let res
        try {
          res = gate ? await gate.race(readP) : await readP
        } catch (err) {
          if (!gate || gate.error === null) release()
          throw err
        }
        if (res.done) {
          release()
          return { done: true, value: undefined }
        }
        return { done: false, value: res.value }
      },
      close(reason) {
        if (closePromise !== null) return closePromise
        if (released) return Promise.resolve()
        closePromise = reader.cancel(reason).catch(noop).finally(release)
        return closePromise
      },
    }
  }

  if (
    typeof source === 'object' &&
    source !== null &&
    (Symbol.asyncIterator in source || Symbol.iterator in source)
  ) {
    const it =
      Symbol.asyncIterator in source
        ? source[Symbol.asyncIterator]()
        : source[Symbol.iterator]()
    let closed = false
    return {
      async next() {
        const stepP = Promise.resolve(it.next())
        const res = gate ? await gate.race(stepP) : await stepP
        if (res.done) closed = true
        return res
      },
      close() {
        if (closed) return Promise.resolve()
        closed = true
        if (typeof it.return !== 'function') return Promise.resolve()
        const p = Promise.resolve().then(() => it.return?.())
        if (gate && gate.error !== null) {
          p.catch(noop)
          return Promise.resolve()
        }
        return p.then(noop, noop)
      },
    }
  }

  throw zipError('ERR_ZIP_INVALID_OPTIONS')
}
