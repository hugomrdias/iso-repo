/**
 * Pluggable raw DEFLATE (`deflate-raw`) codec backed by Web standard
 * `CompressionStream('deflate-raw')` and `DecompressionStream('deflate-raw')`.
 *
 * @module
 */

import {
  asPlainView,
  concatBytes,
  copyToPlainUint8Array,
  noop,
} from './bytes.js'
import { DEFAULT_ZIP_LIMITS } from './constants.js'
import { ZipError, zipError } from './errors.js'

/**
 * @import { ZipCodec } from './types.js'
 */

const FORMAT = 'deflate-raw'

/** @type {boolean | null} */
let webDeflateSupported = null

/**
 * Feature-detect whether the current runtime supports Web standard
 * `CompressionStream('deflate-raw')` and `DecompressionStream('deflate-raw')`.
 *
 * @returns {boolean}
 */
export function isWebDeflateSupported() {
  if (webDeflateSupported !== null) return webDeflateSupported
  try {
    void new CompressionStream(FORMAT)
    void new DecompressionStream(FORMAT)
    webDeflateSupported = true
  } catch {
    webDeflateSupported = false
  }
  return webDeflateSupported
}

/**
 * @param {boolean} compress
 * @returns {TransformStream<Uint8Array, Uint8Array>}
 */
function createNativeStream(compress) {
  if (!isWebDeflateSupported()) {
    throw zipError('ERR_ZIP_CODEC_UNAVAILABLE')
  }
  return /** @type {TransformStream<Uint8Array, Uint8Array>} */ (
    /** @type {unknown} */ (
      compress ? new CompressionStream(FORMAT) : new DecompressionStream(FORMAT)
    )
  )
}

/**
 * Pipe a single `Uint8Array` through a `TransformStream` cleanly, reading and
 * writing concurrently so large payloads never deadlock on backpressure.
 *
 * @param {TransformStream<Uint8Array, Uint8Array>} stream
 * @param {Uint8Array} data
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
async function runTransformOneShot(stream, data) {
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  /** @type {Uint8Array[]} */
  const chunks = []
  let total = 0

  const writePromise = (async () => {
    if (data.byteLength > 0) await writer.write(data)
    await writer.close()
  })()
  writePromise.catch(noop)

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        const plain = copyToPlainUint8Array(value)
        chunks.push(plain)
        total += plain.byteLength
      }
    }
    await writePromise
    return concatBytes(chunks, total)
  } catch (err) {
    writer.abort(err).catch(noop)
    reader.cancel(err).catch(noop)
    throw zipError('ERR_ZIP_CODEC_ERROR', { cause: err })
  } finally {
    reader.releaseLock()
    writer.releaseLock()
  }
}

/**
 * Wrap a one-shot compress/decompress function in a `TransformStream`.
 * Copies retained chunks so caller-reused scratch buffers cannot corrupt prior
 * chunks, and enforces a buffered input byte cap.
 *
 * @param {(data: Uint8Array) => Promise<Uint8Array> | Uint8Array} fn
 * @param {number} maxInputBytes
 * @returns {TransformStream<Uint8Array, Uint8Array>}
 */
function wrapOneShotTransform(fn, maxInputBytes) {
  /** @type {Uint8Array[]} */
  const chunks = []
  let total = 0
  return new TransformStream({
    transform(chunk) {
      const view = asPlainView(chunk)
      if (view.byteLength === 0) return
      if (total + view.byteLength > maxInputBytes) {
        throw zipError('ERR_ZIP_LIMIT_EXCEEDED', { limit: 'maxEntryBytes' })
      }
      chunks.push(copyToPlainUint8Array(view))
      total += view.byteLength
    },
    async flush(controller) {
      try {
        const out = asPlainView(await fn(concatBytes(chunks, total)))
        if (out.byteLength > 0) controller.enqueue(out)
      } catch (err) {
        throw ZipError.is(err)
          ? err
          : zipError('ERR_ZIP_CODEC_ERROR', { cause: err })
      }
    },
  })
}

/**
 * Create a {@link ZipCodec} backed by Web standard
 * `CompressionStream('deflate-raw')` and `DecompressionStream('deflate-raw')`.
 *
 * @returns {ZipCodec}
 */
export function createWebDeflateCodec() {
  return {
    createDeflateStream: () => createNativeStream(true),
    createInflateStream: () => createNativeStream(false),
    compress: (data) =>
      runTransformOneShot(createNativeStream(true), asPlainView(data)),
    decompress: (data) =>
      runTransformOneShot(createNativeStream(false), asPlainView(data)),
  }
}

/**
 * Default {@link ZipCodec} using Web standard `deflate-raw` streams.
 *
 * @type {ZipCodec}
 */
export const defaultZipCodec = /* @__PURE__ */ createWebDeflateCodec()

/**
 * @param {ZipCodec} codec
 * @param {boolean} isDeflate
 * @param {number} maxInputBytes
 * @returns {TransformStream<Uint8Array, Uint8Array>}
 */
function resolveTransform(codec, isDeflate, maxInputBytes) {
  const createStream = isDeflate
    ? codec.createDeflateStream
    : codec.createInflateStream
  if (typeof createStream === 'function') return createStream.call(codec)
  const oneShot = isDeflate ? codec.compress : codec.decompress
  if (typeof oneShot === 'function') {
    return wrapOneShotTransform(oneShot.bind(codec), maxInputBytes)
  }
  throw zipError('ERR_ZIP_INVALID_OPTIONS')
}

/**
 * Resolve a streaming deflate `TransformStream` from any valid {@link ZipCodec}.
 *
 * @param {ZipCodec} codec
 * @param {number} [maxInputBytes]
 * @returns {TransformStream<Uint8Array, Uint8Array>}
 */
export function getDeflateTransform(
  codec,
  maxInputBytes = DEFAULT_ZIP_LIMITS.maxEntryBytes
) {
  return resolveTransform(codec, true, maxInputBytes)
}

/**
 * Resolve a streaming inflate `TransformStream` from any valid {@link ZipCodec}.
 *
 * @param {ZipCodec} codec
 * @param {number} [maxInputBytes]
 * @returns {TransformStream<Uint8Array, Uint8Array>}
 */
export function getInflateTransform(
  codec,
  maxInputBytes = DEFAULT_ZIP_LIMITS.maxEntryBytes
) {
  return resolveTransform(codec, false, maxInputBytes)
}

/**
 * Compress a buffer one-shot via `codec`.
 *
 * @param {ZipCodec} codec
 * @param {Uint8Array} data
 * @returns {Promise<Uint8Array>}
 */
export async function compressOneShot(codec, data) {
  if (typeof codec.compress === 'function') {
    try {
      return asPlainView(await codec.compress(data))
    } catch (err) {
      if (ZipError.is(err)) throw err
      throw zipError('ERR_ZIP_CODEC_ERROR', { cause: err })
    }
  }
  return runTransformOneShot(getDeflateTransform(codec), data)
}
