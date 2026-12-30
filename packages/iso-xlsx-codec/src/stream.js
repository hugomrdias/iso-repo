/**
 * Shared abort-aware Web Streams helpers (zero external codec dependencies).
 *
 * @module
 */

import { checkAborted, wrapCodecError, XlsxError, xlsxError } from './errors.js'

/** Intentional no-op for secondary stream cleanup rejections. */
export function noop() {
  // Intentionally empty
}

/**
 * Race a single promise against an optional `AbortSignal` with O(1) listener
 * cleanup in `finally`.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<T>}
 */
export async function raceAbort(promise, signal) {
  if (signal?.aborted) {
    promise.catch(noop)
    checkAborted(signal)
  }
  if (signal === undefined) return promise
  /** @type {(() => void) | undefined} */
  let onAbort
  const abortP = new Promise((_, reject) => {
    onAbort = () =>
      reject(
        new XlsxError('ERR_XLSX_ABORTED', undefined, { cause: signal.reason })
      )
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, abortP])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Create a local `AbortController` optionally linked to a parent `AbortSignal`.
 *
 * @param {AbortSignal | undefined} parentSignal
 */
export function createCancelController(parentSignal) {
  const ac = new AbortController()
  /** @param {unknown} [reason] */
  const abort = (reason) => {
    if (!ac.signal.aborted) ac.abort(reason)
  }
  if (parentSignal === undefined) {
    return { signal: ac.signal, abort, dispose: noop }
  }
  if (parentSignal.aborted) {
    ac.abort(parentSignal.reason)
    return { signal: ac.signal, abort, dispose: noop }
  }
  const onParent = () => abort(parentSignal.reason)
  parentSignal.addEventListener('abort', onParent, { once: true })
  return {
    signal: ac.signal,
    abort,
    dispose() {
      parentSignal.removeEventListener('abort', onParent)
    },
  }
}

/**
 * Concatenate `Uint8Array` chunks into a single plain `Uint8Array<ArrayBuffer>`.
 *
 * @param {Uint8Array[]} chunks
 * @param {number} totalBytes
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function concatChunks(chunks, totalBytes) {
  const out = new Uint8Array(new ArrayBuffer(totalBytes))
  let offset = 0
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset)
    offset += chunks[i].byteLength
  }
  return out
}

/**
 * Wrap a `ReadableStream<T>` so errors are normalized through `wrapCodecError`
 * and downstream `cancel()` invokes `onCancel` before cancelling the source.
 *
 * @template T
 * @param {ReadableStream<T>} inner
 * @param {{ onDone?: () => void, onCancel?: (reason?: unknown) => Promise<void> | void }} [hooks]
 * @returns {ReadableStream<T>}
 */
export function wrapReadable(inner, hooks) {
  const reader = inner.getReader()
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            hooks?.onDone?.()
            reader.releaseLock()
            controller.close()
            return
          }
          controller.enqueue(value)
        } catch (err) {
          hooks?.onDone?.()
          reader.releaseLock()
          controller.error(wrapCodecError(err))
        }
      },
      async cancel(reason) {
        try {
          await hooks?.onCancel?.(reason)
        } finally {
          await reader.cancel(reason).catch(noop)
          reader.releaseLock()
        }
      },
    },
    { highWaterMark: 1 }
  )
}

/**
 * Create a 1-slot backpressured push channel into a `ReadableStream<Uint8Array>`.
 * Supports `markCompletedCleanly()` so trailing writes after early target
 * completion resolve cleanly instead of throwing `ERR_XLSX_ABORTED`.
 */
export function createPushChannel() {
  /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
  let controller = null
  /** @type {((err?: unknown) => void) | null} */
  let pullWaiter = null
  let closed = false
  let canceled = false
  let completedCleanly = false
  /** @type {unknown} */
  let errorReason = null

  /** @param {unknown} [err] */
  const settle = (err) => {
    const w = pullWaiter
    pullWaiter = null
    if (w) w(err)
  }

  const readable = new ReadableStream(
    {
      start(c) {
        controller = c
      },
      pull() {
        settle(undefined)
      },
      cancel(reason) {
        canceled = true
        if (completedCleanly) {
          settle(undefined)
          return
        }
        errorReason = reason ?? xlsxError('ERR_XLSX_ABORTED')
        settle(errorReason)
      },
    },
    { highWaterMark: 1 }
  )

  return {
    readable,
    markCompletedCleanly() {
      completedCleanly = true
      settle(undefined)
    },
    /** @param {Uint8Array} chunk */
    async push(chunk) {
      if (completedCleanly) return
      if (errorReason !== null) throw wrapCodecError(errorReason)
      if (closed || canceled || !controller) {
        throw xlsxError('ERR_XLSX_INVALID_STATE')
      }
      controller.enqueue(chunk)
      if (controller.desiredSize !== null && controller.desiredSize <= 0) {
        await new Promise((resolve, reject) => {
          if (completedCleanly) {
            resolve(undefined)
            return
          }
          if (errorReason !== null) {
            reject(wrapCodecError(errorReason))
            return
          }
          pullWaiter = (err) =>
            err === undefined ? resolve(undefined) : reject(wrapCodecError(err))
        })
      }
    },
    close() {
      if (closed || canceled || completedCleanly) return
      closed = true
      settle(undefined)
      try {
        controller?.close()
      } catch {
        // Already closed
      }
    },
    /** @param {unknown} err */
    abort(err) {
      if (errorReason === null) errorReason = err
      closed = true
      settle(err)
      if (!canceled) {
        try {
          controller?.error(err)
        } catch {
          // Already errored/closed
        }
      }
    },
  }
}

/**
 * Abort-aware async iterator over `ReadableStream<T>`, `AsyncIterable<T>`, or
 * `Iterable<T>` that always cancels/unlocks readers or returns iterators.
 *
 * @template T
 * @param {ReadableStream<T> | AsyncIterable<T> | Iterable<T>} source
 * @param {AbortSignal | undefined} signal
 * @returns {AsyncGenerator<T, void, void>}
 */
export async function* iterateSource(source, signal) {
  if (typeof source !== 'object' || source === null) {
    throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
  }
  if ('getReader' in source && typeof source.getReader === 'function') {
    const reader = /** @type {ReadableStream<T>} */ (source).getReader()
    let completed = false
    try {
      while (true) {
        checkAborted(signal)
        const { done, value } = await raceAbort(reader.read(), signal)
        if (done) {
          completed = true
          break
        }
        yield value
      }
    } finally {
      if (!completed) await reader.cancel().catch(noop)
      reader.releaseLock()
    }
    return
  }
  if (Symbol.asyncIterator in source) {
    const iter = /** @type {AsyncIterable<T>} */ (source)[
      Symbol.asyncIterator
    ]()
    let completed = false
    try {
      while (true) {
        checkAborted(signal)
        const { done, value } = await raceAbort(iter.next(), signal)
        if (done) {
          completed = true
          break
        }
        yield value
      }
    } finally {
      if (!completed && typeof iter.return === 'function') {
        await iter.return().catch(noop)
      }
    }
    return
  }
  if (Symbol.iterator in source) {
    for (const item of /** @type {Iterable<T>} */ (source)) {
      checkAborted(signal)
      yield item
    }
    return
  }
  throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
}

/**
 * Read a `ReadableStream<Uint8Array>` in bounded slices (`<= maxChunk` bytes),
 * racing reads against `signal` and always cancelling/unlocking on error.
 *
 * @param {ReadableStream<Uint8Array>} stream
 * @param {number} maxChunk
 * @param {AbortSignal | undefined} signal
 * @param {(slice: Uint8Array) => void} onSlice
 */
export async function readBoundedBytes(stream, maxChunk, signal, onSlice) {
  const reader = stream.getReader()
  let completed = false
  try {
    while (true) {
      const { done, value } = await raceAbort(reader.read(), signal)
      if (done) {
        completed = true
        break
      }
      if (!value || value.byteLength === 0) continue
      for (let off = 0; off < value.byteLength; off += maxChunk) {
        checkAborted(signal)
        onSlice(
          off === 0 && value.byteLength <= maxChunk
            ? value
            : value.subarray(off, Math.min(off + maxChunk, value.byteLength))
        )
      }
    }
  } catch (err) {
    throw wrapCodecError(err)
  } finally {
    if (!completed) await reader.cancel().catch(noop)
    reader.releaseLock()
  }
}

/**
 * Drain a `ReadableStream<Uint8Array>` into a plain `Uint8Array<ArrayBuffer>`.
 *
 * @param {ReadableStream<Uint8Array>} stream
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function drainBytes(stream, signal) {
  const reader = stream.getReader()
  /** @type {Uint8Array[]} */
  const chunks = []
  let total = 0
  let completed = false
  try {
    while (true) {
      const { done, value } = await raceAbort(reader.read(), signal)
      if (done) {
        completed = true
        break
      }
      if (value && value.byteLength > 0) {
        chunks.push(value)
        total += value.byteLength
      }
    }
  } catch (err) {
    throw wrapCodecError(err)
  } finally {
    if (!completed) await reader.cancel().catch(noop)
    reader.releaseLock()
  }
  return concatChunks(chunks, total)
}
