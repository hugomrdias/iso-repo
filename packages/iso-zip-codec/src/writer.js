/**
 * Streaming and one-shot ZIP64 archive writer (`zip`, `streamZip`,
 * `createZipStream`, `ZipWriter`) with STORE/DEFLATE, bit-3 data descriptors
 * for streaming inputs, upfront sizes when known, and Web Streams backpressure.
 *
 * @module
 */

import { Crc32, crc32 } from 'iso-hash/crc32'
import {
  AbortGate,
  asPlainView,
  checkAborted,
  concatBytes,
  copyToPlainUint8Array,
  noop,
  writeU16,
  writeU32,
  writeU64,
} from './bytes.js'
import {
  compressOneShot,
  defaultZipCodec,
  getDeflateTransform,
} from './codec.js'
import {
  COMPRESSION_METHOD,
  DEFAULT_ZIP_LIMITS,
  EXT_ATTR_DIR,
  EXT_ATTR_FILE,
  EXTRA_ZIP64,
  FLAG_DATA_DESCRIPTOR,
  FLAG_UTF8,
  SIG_CENTRAL_DIR_HEADER,
  SIG_DATA_DESCRIPTOR,
  SIG_EOCD,
  SIG_EOCD64,
  SIG_EOCD64_LOCATOR,
  SIG_LOCAL_FILE_HEADER,
  UINT16_MAX,
  UINT32_MAX,
  VERSION_DEFLATE,
  VERSION_MADE_BY_UNIX,
  VERSION_STORE,
  VERSION_ZIP64,
} from './constants.js'
import { encodeDosDateTime, encodeExtendedTimestamp } from './dos-date.js'
import { ZipError, zipError } from './errors.js'
import { EntryNameTracker, encodeUtf8, normalizeEntryName } from './path.js'

/**
 * @import {
 *   ZipCodec,
 *   ZipCompressionMethod,
 *   ZipCompressionMethodInput,
 *   ZipInputData,
 *   ZipInputEntries,
 *   ZipInputEntry,
 *   ZipWriteOptions,
 * } from './types.js'
 */

/**
 * @param {ZipCompressionMethodInput | undefined} method
 * @param {ZipCompressionMethod} fallback
 * @returns {ZipCompressionMethod}
 */
function resolveMethod(method, fallback) {
  if (method === undefined) return fallback
  if (method === 'store' || method === COMPRESSION_METHOD.STORE) {
    return COMPRESSION_METHOD.STORE
  }
  if (method === 'deflate' || method === COMPRESSION_METHOD.DEFLATE) {
    return COMPRESSION_METHOD.DEFLATE
  }
  throw zipError('ERR_ZIP_INVALID_OPTIONS')
}

/**
 * @param {Date | number | undefined} value
 * @param {Date | number | undefined} fallback
 * @returns {Date}
 */
function resolveDate(value, fallback) {
  const src = value ?? fallback
  if (src === undefined) return new Date()
  if (src instanceof Date) return src
  if (typeof src === 'number') return new Date(src)
  throw zipError('ERR_ZIP_INVALID_OPTIONS')
}

/**
 * @param {boolean} useZip64
 * @param {ZipCompressionMethod} method
 * @returns {number}
 */
function versionNeededFor(useZip64, method) {
  return useZip64
    ? VERSION_ZIP64
    : method === COMPRESSION_METHOD.DEFLATE
      ? VERSION_DEFLATE
      : VERSION_STORE
}

/**
 * Build Local File Header bytes.
 *
 * @param {number} flags
 * @param {ZipCompressionMethod} method
 * @param {number} dosTime
 * @param {number} dosDate
 * @param {number} crc
 * @param {number} compressedSize
 * @param {number} uncompressedSize
 * @param {Uint8Array} nameBytes
 * @param {Uint8Array | null} extTimestamp
 * @param {boolean} useZip64
 * @param {boolean} isDataDescriptor
 * @returns {Uint8Array<ArrayBuffer>}
 */
function buildLocalFileHeader(
  flags,
  method,
  dosTime,
  dosDate,
  crc,
  compressedSize,
  uncompressedSize,
  nameBytes,
  extTimestamp,
  useZip64,
  isDataDescriptor
) {
  const zip64Len = useZip64 ? 20 : 0
  const tsLen = extTimestamp ? extTimestamp.byteLength : 0
  const out = new Uint8Array(30 + nameBytes.byteLength + zip64Len + tsLen)
  writeU32(out, 0, SIG_LOCAL_FILE_HEADER)
  writeU16(out, 4, versionNeededFor(useZip64, method))
  writeU16(out, 6, flags)
  writeU16(out, 8, method)
  writeU16(out, 10, dosTime)
  writeU16(out, 12, dosDate)
  writeU32(out, 14, isDataDescriptor ? 0 : crc)
  writeU32(
    out,
    18,
    isDataDescriptor ? 0 : useZip64 ? UINT32_MAX : compressedSize
  )
  writeU32(
    out,
    22,
    isDataDescriptor ? 0 : useZip64 ? UINT32_MAX : uncompressedSize
  )
  writeU16(out, 26, nameBytes.byteLength)
  writeU16(out, 28, zip64Len + tsLen)
  out.set(nameBytes, 30)

  let pos = 30 + nameBytes.byteLength
  if (useZip64) {
    writeU16(out, pos, EXTRA_ZIP64)
    writeU16(out, pos + 2, 16)
    writeU64(out, pos + 4, isDataDescriptor ? 0 : uncompressedSize)
    writeU64(out, pos + 12, isDataDescriptor ? 0 : compressedSize)
    pos += 20
  }
  if (extTimestamp) out.set(extTimestamp, pos)
  return out
}

/**
 * Build Data Descriptor bytes (16 bytes for ZIP32, 24 bytes for ZIP64).
 *
 * @param {number} crc
 * @param {number} compressedSize
 * @param {number} uncompressedSize
 * @param {boolean} useZip64
 * @returns {Uint8Array<ArrayBuffer>}
 */
function buildDataDescriptor(crc, compressedSize, uncompressedSize, useZip64) {
  const out = new Uint8Array(useZip64 ? 24 : 16)
  writeU32(out, 0, SIG_DATA_DESCRIPTOR)
  writeU32(out, 4, crc)
  if (useZip64) {
    writeU64(out, 8, compressedSize)
    writeU64(out, 16, uncompressedSize)
  } else {
    writeU32(out, 8, compressedSize)
    writeU32(out, 12, uncompressedSize)
  }
  return out
}

/**
 * @typedef {object} CentralDirEntry
 * @property {number} flags
 * @property {ZipCompressionMethod} method
 * @property {number} dosTime
 * @property {number} dosDate
 * @property {number} crc
 * @property {number} compressedSize
 * @property {number} uncompressedSize
 * @property {number} localHeaderOffset
 * @property {Uint8Array} nameBytes
 * @property {Uint8Array} commentBytes
 * @property {Uint8Array | null} extTimestamp
 * @property {number} externalAttributes
 * @property {boolean} forceZip64
 */

/**
 * Build a Central Directory File Header for one entry.
 *
 * @param {CentralDirEntry} e
 * @returns {Uint8Array<ArrayBuffer>}
 */
function buildCentralDirHeader(e) {
  const needUncomp = e.forceZip64 || e.uncompressedSize >= UINT32_MAX
  const needComp = e.forceZip64 || e.compressedSize >= UINT32_MAX
  const needOffset = e.forceZip64 || e.localHeaderOffset >= UINT32_MAX
  const needZip64 = needUncomp || needComp || needOffset

  const zip64BodyLen =
    (needUncomp ? 8 : 0) + (needComp ? 8 : 0) + (needOffset ? 8 : 0)
  const extraLen =
    (needZip64 ? 4 + zip64BodyLen : 0) +
    (e.extTimestamp ? e.extTimestamp.byteLength : 0)

  const out = new Uint8Array(
    46 + e.nameBytes.byteLength + extraLen + e.commentBytes.byteLength
  )
  writeU32(out, 0, SIG_CENTRAL_DIR_HEADER)
  writeU16(out, 4, VERSION_MADE_BY_UNIX)
  writeU16(out, 6, versionNeededFor(needZip64, e.method))
  writeU16(out, 8, e.flags)
  writeU16(out, 10, e.method)
  writeU16(out, 12, e.dosTime)
  writeU16(out, 14, e.dosDate)
  writeU32(out, 16, e.crc)
  writeU32(out, 20, needComp ? UINT32_MAX : e.compressedSize)
  writeU32(out, 24, needUncomp ? UINT32_MAX : e.uncompressedSize)
  writeU16(out, 28, e.nameBytes.byteLength)
  writeU16(out, 30, extraLen)
  writeU16(out, 32, e.commentBytes.byteLength)
  writeU32(out, 38, e.externalAttributes)
  writeU32(out, 42, needOffset ? UINT32_MAX : e.localHeaderOffset)

  let pos = 46
  out.set(e.nameBytes, pos)
  pos += e.nameBytes.byteLength

  if (needZip64) {
    writeU16(out, pos, EXTRA_ZIP64)
    writeU16(out, pos + 2, zip64BodyLen)
    pos += 4
    if (needUncomp) {
      writeU64(out, pos, e.uncompressedSize)
      pos += 8
    }
    if (needComp) {
      writeU64(out, pos, e.compressedSize)
      pos += 8
    }
    if (needOffset) {
      writeU64(out, pos, e.localHeaderOffset)
      pos += 8
    }
  }
  if (e.extTimestamp) {
    out.set(e.extTimestamp, pos)
    pos += e.extTimestamp.byteLength
  }
  if (e.commentBytes.byteLength > 0) out.set(e.commentBytes, pos)
  return out
}

/**
 * Build EOCD (+ EOCD64 and EOCD64 Locator when required).
 *
 * @param {number} entryCount
 * @param {number} cdSize
 * @param {number} cdOffset
 * @param {Uint8Array} commentBytes
 * @param {boolean} forceZip64
 * @returns {Uint8Array<ArrayBuffer>}
 */
function buildEocdRecords(
  entryCount,
  cdSize,
  cdOffset,
  commentBytes,
  forceZip64
) {
  const needCount64 = forceZip64 || entryCount >= UINT16_MAX
  const needSize64 = forceZip64 || cdSize >= UINT32_MAX
  const needOffset64 = forceZip64 || cdOffset >= UINT32_MAX
  const needZip64 = needCount64 || needSize64 || needOffset64

  const out = new Uint8Array(
    (needZip64 ? 76 : 0) + 22 + commentBytes.byteLength
  )
  let pos = 0

  if (needZip64) {
    writeU32(out, pos, SIG_EOCD64)
    writeU64(out, pos + 4, 44)
    writeU16(out, pos + 12, VERSION_MADE_BY_UNIX)
    writeU16(out, pos + 14, VERSION_ZIP64)
    writeU64(out, pos + 24, entryCount)
    writeU64(out, pos + 32, entryCount)
    writeU64(out, pos + 40, cdSize)
    writeU64(out, pos + 48, cdOffset)
    pos += 56

    writeU32(out, pos, SIG_EOCD64_LOCATOR)
    writeU64(out, pos + 8, cdOffset + cdSize)
    writeU32(out, pos + 16, 1)
    pos += 20
  }

  writeU32(out, pos, SIG_EOCD)
  writeU16(out, pos + 8, needCount64 ? UINT16_MAX : entryCount)
  writeU16(out, pos + 10, needCount64 ? UINT16_MAX : entryCount)
  writeU32(out, pos + 12, needSize64 ? UINT32_MAX : cdSize)
  writeU32(out, pos + 16, needOffset64 ? UINT32_MAX : cdOffset)
  writeU16(out, pos + 20, commentBytes.byteLength)
  if (commentBytes.byteLength > 0) out.set(commentBytes, pos + 22)
  return out
}

/**
 * Normalize a streaming `ZipInputData` into an async chunk source that always
 * releases any `ReadableStream` lock on EOF, error, or cancellation.
 *
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array> | Blob} data
 * @returns {{ next: () => Promise<Uint8Array | null>, cancel: (reason?: unknown) => Promise<void> }}
 */
function openInputChunkSource(data) {
  const stream =
    typeof Blob !== 'undefined' && data instanceof Blob ? data.stream() : data

  if (
    typeof ReadableStream !== 'undefined' &&
    stream instanceof ReadableStream
  ) {
    const reader = stream.getReader()
    let released = false
    const release = () => {
      if (!released) {
        released = true
        reader.releaseLock()
      }
    }
    return {
      async next() {
        while (true) {
          /** @type {ReadableStreamReadResult<Uint8Array>} */
          let result
          try {
            result = await reader.read()
          } catch (err) {
            release()
            throw err
          }
          if (result.done) {
            release()
            return null
          }
          const view = asPlainView(result.value)
          if (view.byteLength > 0) return view
        }
      },
      async cancel(reason) {
        if (released) return
        try {
          await reader.cancel(reason).catch(noop)
        } finally {
          release()
        }
      },
    }
  }
  if (typeof stream === 'object' && stream !== null) {
    if (Symbol.asyncIterator in stream) {
      const it = stream[Symbol.asyncIterator]()
      let closed = false
      return {
        async next() {
          while (true) {
            const { value, done } = await it.next()
            if (done) {
              closed = true
              return null
            }
            const view = asPlainView(value)
            if (view.byteLength > 0) return view
          }
        },
        async cancel() {
          if (closed) return
          closed = true
          if (typeof it.return === 'function') await it.return().catch(noop)
        },
      }
    }
    if (Symbol.iterator in stream) {
      const it = stream[Symbol.iterator]()
      let closed = false
      return {
        next() {
          while (true) {
            const { value, done } = it.next()
            if (done) {
              closed = true
              return Promise.resolve(null)
            }
            const view = asPlainView(value)
            if (view.byteLength > 0) {
              return Promise.resolve(view)
            }
          }
        },
        cancel() {
          if (closed) return Promise.resolve()
          closed = true
          if (typeof it.return === 'function') it.return()
          return Promise.resolve()
        },
      }
    }
  }
  throw zipError('ERR_ZIP_INVALID_OPTIONS')
}

/**
 * Core ZIP serializer engine shared by `ZipWriter`, `streamZip`,
 * `createZipStream`, and `zip`.
 */
class ZipWriterEngine {
  /** @type {ZipCompressionMethod} */
  #defaultMethod
  /** @type {ZipCodec} */
  #codec
  /** @type {Uint8Array} */
  #archiveCommentBytes
  /** @type {Date | number | undefined} */
  #defaultLastModified
  /** @type {boolean} */
  #forceZip64
  /** @type {number} */
  #maxNameBytes
  /** @type {number} */
  #maxCommentBytes
  /** @type {AbortSignal | undefined} */
  #signal
  /** @type {EntryNameTracker} */
  #tracker
  /** @type {CentralDirEntry[]} */
  #entries = []
  #offset = 0
  #finalized = false
  #aborted = false
  /** @type {unknown} */
  #abortReason = undefined
  #abortGate = new AbortGate()
  /** @type {((reason?: unknown) => void) | null} */
  #activeCancel = null
  /** @type {(() => void) | null} */
  #onSignalAbort = null
  /** @type {(chunk: Uint8Array<ArrayBuffer>) => Promise<void> | void} */
  #emit

  /**
   * @param {ZipWriteOptions | undefined} options
   * @param {(chunk: Uint8Array<ArrayBuffer>) => Promise<void> | void} emit
   */
  constructor(options, emit) {
    this.#defaultMethod = resolveMethod(
      options?.method,
      COMPRESSION_METHOD.DEFLATE
    )
    this.#codec = options?.codec ?? defaultZipCodec
    this.#defaultLastModified = options?.defaultLastModified
    this.#forceZip64 = options?.forceZip64 ?? false
    this.#maxNameBytes =
      options?.maxNameBytes ?? DEFAULT_ZIP_LIMITS.maxNameBytes
    this.#maxCommentBytes = Math.min(
      UINT16_MAX,
      options?.maxCommentBytes ?? DEFAULT_ZIP_LIMITS.maxCommentBytes
    )
    this.#signal = options?.signal
    this.#tracker = new EntryNameTracker(options?.allowCaseCollisions ?? false)
    this.#emit = emit

    const archiveComment = options?.comment ?? ''
    if (typeof archiveComment !== 'string') {
      throw zipError('ERR_ZIP_INVALID_OPTIONS')
    }
    this.#archiveCommentBytes = encodeUtf8(archiveComment)
    if (this.#archiveCommentBytes.byteLength > this.#maxCommentBytes) {
      throw zipError('ERR_ZIP_LIMIT_EXCEEDED', { limit: 'maxCommentBytes' })
    }

    if (this.#signal) {
      if (this.#signal.aborted) {
        this.markAborted(this.#signal.reason)
      } else {
        this.#onSignalAbort = () => this.markAborted(this.#signal?.reason)
        this.#signal.addEventListener('abort', this.#onSignalAbort, {
          once: true,
        })
      }
    }
  }

  /** @param {Uint8Array<ArrayBuffer>} chunk */
  #writeChunk(chunk) {
    if (this.#aborted) {
      throw zipError('ERR_ZIP_ABORTED', { cause: this.#abortReason })
    }
    checkAborted(this.#signal)
    if (chunk.byteLength === 0) return undefined
    this.#offset += chunk.byteLength
    return this.#emit(chunk)
  }

  /** @param {ZipInputEntry} entry */
  async writeEntry(entry) {
    if (this.#aborted) {
      throw zipError('ERR_ZIP_ABORTED', { cause: this.#abortReason })
    }
    if (this.#finalized) {
      throw zipError('ERR_ZIP_INVALID_STATE')
    }
    checkAborted(this.#signal)
    if (typeof entry !== 'object' || entry === null) {
      throw zipError('ERR_ZIP_INVALID_OPTIONS')
    }

    const name = normalizeEntryName(entry.name, {
      isDirectory: entry.isDirectory,
      maxNameBytes: this.#maxNameBytes,
    })
    const isDirectory = name.endsWith('/')
    this.#tracker.add(name, this.#entries.length, this.#offset)

    const commentStr = entry.comment ?? ''
    if (typeof commentStr !== 'string') {
      throw zipError('ERR_ZIP_INVALID_OPTIONS')
    }
    const commentBytes =
      commentStr.length === 0 ? new Uint8Array(0) : encodeUtf8(commentStr)
    if (commentBytes.byteLength > this.#maxCommentBytes) {
      throw zipError('ERR_ZIP_LIMIT_EXCEEDED', {
        limit: 'maxCommentBytes',
        entryIndex: this.#entries.length,
      })
    }

    const nameBytes = encodeUtf8(name)
    const lastModified = resolveDate(
      entry.lastModified,
      this.#defaultLastModified
    )
    const { dosTime, dosDate } = encodeDosDateTime(lastModified)
    const extTimestamp = encodeExtendedTimestamp(lastModified)
    const externalAttributes =
      entry.externalAttributes ?? (isDirectory ? EXT_ATTR_DIR : EXT_ATTR_FILE)
    const localHeaderOffset = this.#offset
    const entryForceZip64 = Boolean(this.#forceZip64 || entry.zip64)

    /** @type {Uint8Array | null} */
    let knownBytes = null
    const data = entry.data
    if (data === undefined || data === null) {
      knownBytes = new Uint8Array(0)
    } else if (typeof data === 'string') {
      knownBytes = encodeUtf8(data)
    } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      knownBytes = asPlainView(data)
    }

    if (isDirectory && (knownBytes === null || knownBytes.byteLength > 0)) {
      throw zipError('ERR_ZIP_INVALID_OPTIONS')
    }

    // Known-size entry or directory (no bit 3 unless explicitly requested)
    if (isDirectory || (knownBytes !== null && entry.dataDescriptor !== true)) {
      const raw = knownBytes ?? new Uint8Array(0)
      const method = isDirectory
        ? COMPRESSION_METHOD.STORE
        : raw.byteLength === 0 && entry.method === undefined
          ? COMPRESSION_METHOD.STORE
          : resolveMethod(entry.method, this.#defaultMethod)

      const entryCrc = raw.byteLength === 0 ? 0 : crc32(raw)
      const payload =
        method === COMPRESSION_METHOD.DEFLATE
          ? copyToPlainUint8Array(
              await this.#abortGate.race(compressOneShot(this.#codec, raw))
            )
          : copyToPlainUint8Array(raw)

      const useZip64 =
        entryForceZip64 ||
        raw.byteLength >= UINT32_MAX ||
        payload.byteLength >= UINT32_MAX

      const r1 = this.#writeChunk(
        buildLocalFileHeader(
          FLAG_UTF8,
          method,
          dosTime,
          dosDate,
          entryCrc,
          payload.byteLength,
          raw.byteLength,
          nameBytes,
          extTimestamp,
          useZip64,
          false
        )
      )
      if (r1 !== undefined) await r1
      if (payload.byteLength > 0) {
        const r2 = this.#writeChunk(payload)
        if (r2 !== undefined) await r2
      }

      this.#entries.push({
        flags: FLAG_UTF8,
        method,
        dosTime,
        dosDate,
        crc: entryCrc,
        compressedSize: payload.byteLength,
        uncompressedSize: raw.byteLength,
        localHeaderOffset,
        nameBytes,
        commentBytes,
        extTimestamp,
        externalAttributes,
        forceZip64: useZip64,
      })
      return
    }

    // Streaming entry with bit-3 data descriptor and O(chunk) memory.
    // Auto-enable ZIP64 when `localHeaderOffset >= 4 GiB` (already known upfront).
    const method = resolveMethod(entry.method, this.#defaultMethod)
    const useZip64 = entryForceZip64 || localHeaderOffset >= UINT32_MAX
    const flags = FLAG_UTF8 | FLAG_DATA_DESCRIPTOR

    await this.#writeChunk(
      buildLocalFileHeader(
        flags,
        method,
        dosTime,
        dosDate,
        0,
        0,
        0,
        nameBytes,
        extTimestamp,
        useZip64,
        true
      )
    )

    const chunkSource =
      knownBytes === null
        ? openInputChunkSource(
            /** @type {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array> | Blob} */ (
              data
            )
          )
        : (() => {
            let yielded = false
            return {
              next() {
                if (yielded || knownBytes.byteLength === 0) {
                  return Promise.resolve(null)
                }
                yielded = true
                return Promise.resolve(knownBytes)
              },
              cancel: () => Promise.resolve(),
            }
          })()

    const crc = new Crc32()
    let uncompressedSize = 0
    let compressedSize = 0

    try {
      if (method === COMPRESSION_METHOD.STORE) {
        this.#activeCancel = (reason) => {
          chunkSource.cancel(reason).catch(noop)
        }
        while (true) {
          checkAborted(this.#signal)
          const chunk = await this.#abortGate.race(chunkSource.next())
          if (chunk === null) break
          const plain = copyToPlainUint8Array(chunk)
          crc.update(plain)
          uncompressedSize += plain.byteLength
          compressedSize += plain.byteLength
          await this.#writeChunk(plain)
        }
      } else {
        const deflate = getDeflateTransform(this.#codec)
        const dWriter = deflate.writable.getWriter()
        const dReader = deflate.readable.getReader()
        let pipeAborted = false

        const abortPipe = (/** @type {unknown} */ reason) => {
          pipeAborted = true
          dWriter.abort(reason).catch(noop)
          dReader.cancel(reason).catch(noop)
          chunkSource.cancel(reason).catch(noop)
        }
        this.#activeCancel = abortPipe

        const feedPromise = (async () => {
          try {
            while (!pipeAborted) {
              checkAborted(this.#signal)
              const chunk = await this.#abortGate.race(chunkSource.next())
              if (pipeAborted || chunk === null) break
              const plain = copyToPlainUint8Array(chunk)
              crc.update(plain)
              uncompressedSize += plain.byteLength
              await dWriter.write(plain)
            }
            if (!pipeAborted) await dWriter.close()
          } catch (err) {
            if (!pipeAborted) dWriter.abort(err).catch(noop)
            throw err
          }
        })()
        feedPromise.catch(noop)

        try {
          while (true) {
            const { value, done } = await this.#abortGate.race(dReader.read())
            if (done) break
            if (value && value.byteLength > 0) {
              const plain = copyToPlainUint8Array(value)
              compressedSize += plain.byteLength
              await this.#writeChunk(plain)
            }
          }
          await feedPromise
        } catch (err) {
          abortPipe(err)
          throw ZipError.is(err)
            ? err
            : zipError('ERR_ZIP_CODEC_ERROR', { cause: err })
        } finally {
          dReader.releaseLock()
          dWriter.releaseLock()
        }
      }
    } catch (err) {
      await chunkSource.cancel(err)
      throw err
    } finally {
      this.#activeCancel = null
    }

    if (
      !useZip64 &&
      (uncompressedSize >= UINT32_MAX || compressedSize >= UINT32_MAX)
    ) {
      throw zipError('ERR_ZIP_INVALID_STATE', {
        offset: this.#offset,
        entryIndex: this.#entries.length,
      })
    }

    const entryCrc = crc.digest()
    await this.#writeChunk(
      buildDataDescriptor(entryCrc, compressedSize, uncompressedSize, useZip64)
    )

    this.#entries.push({
      flags,
      method,
      dosTime,
      dosDate,
      crc: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      nameBytes,
      commentBytes,
      extTimestamp,
      externalAttributes,
      forceZip64: useZip64,
    })
  }

  async finalize() {
    if (this.#aborted) {
      throw zipError('ERR_ZIP_ABORTED', { cause: this.#abortReason })
    }
    if (this.#finalized) {
      throw zipError('ERR_ZIP_INVALID_STATE')
    }
    this.#finalized = true
    try {
      const cdOffset = this.#offset
      for (let i = 0; i < this.#entries.length; i++) {
        const r = this.#writeChunk(buildCentralDirHeader(this.#entries[i]))
        if (r !== undefined) await r
      }
      const cdSize = this.#offset - cdOffset
      const r = this.#writeChunk(
        buildEocdRecords(
          this.#entries.length,
          cdSize,
          cdOffset,
          this.#archiveCommentBytes,
          this.#forceZip64
        )
      )
      if (r !== undefined) await r
    } finally {
      this.dispose()
    }
  }

  get abortGate() {
    return this.#abortGate
  }

  /** @param {unknown} [reason] */
  markAborted(reason) {
    if (this.#aborted) return
    this.#aborted = true
    this.#abortReason = reason
    this.dispose()
    const err = ZipError.is(reason)
      ? reason
      : zipError('ERR_ZIP_ABORTED', { cause: reason })
    this.#abortGate.trigger(err)
    if (this.#activeCancel) {
      const cancel = this.#activeCancel
      this.#activeCancel = null
      cancel(err)
    }
  }

  dispose() {
    if (this.#signal && this.#onSignalAbort) {
      this.#signal.removeEventListener('abort', this.#onSignalAbort)
      this.#onSignalAbort = null
    }
  }
}

/**
 * Incremental streaming ZIP64 archive writer with pull-driven Web Streams
 * backpressure and cancellation.
 */
export class ZipWriter {
  /** @type {ReadableStream<Uint8Array<ArrayBuffer>>} */
  readable
  /** @type {ZipWriterEngine} */
  #engine
  /** @type {ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | null} */
  #controller = null
  /** @type {(() => void) | null} */
  #resolvePull = null
  /** @type {((err: unknown) => void) | null} */
  #rejectPull = null
  /** @type {AbortSignal | undefined} */
  #signal
  /** @type {(() => void) | null} */
  #onSignalAbort = null
  #canceled = false
  #closed = false
  #busy = false
  /** @type {unknown} */
  #cancelReason

  /** @param {ZipWriteOptions} [options] */
  constructor(options) {
    this.#signal = options?.signal

    this.readable = new ReadableStream(
      {
        start: (controller) => {
          this.#controller = controller
        },
        pull: () => {
          if (this.#resolvePull) {
            const resolve = this.#resolvePull
            this.#resolvePull = null
            this.#rejectPull = null
            resolve()
          }
        },
        cancel: (reason) => {
          this.#canceled = true
          this.#cancelReason = reason
          this.#disposeSignal()
          this.#engine.markAborted(reason)
          if (this.#rejectPull) {
            const reject = this.#rejectPull
            this.#resolvePull = null
            this.#rejectPull = null
            reject(zipError('ERR_ZIP_ABORTED', { cause: reason }))
          }
        },
      },
      { highWaterMark: 1 }
    )

    this.#engine = new ZipWriterEngine(options, async (chunk) => {
      if (this.#canceled) {
        throw zipError('ERR_ZIP_ABORTED', { cause: this.#cancelReason })
      }
      if (!this.#controller) return
      this.#controller.enqueue(chunk)
      if (
        this.#controller.desiredSize !== null &&
        this.#controller.desiredSize <= 0
      ) {
        await new Promise((resolve, reject) => {
          if (this.#canceled) {
            reject(zipError('ERR_ZIP_ABORTED', { cause: this.#cancelReason }))
            return
          }
          this.#resolvePull = () => resolve(undefined)
          this.#rejectPull = reject
        })
      }
    })

    if (this.#signal) {
      if (this.#signal.aborted) {
        this.abort(this.#signal.reason)
      } else {
        this.#onSignalAbort = () => this.abort(this.#signal?.reason)
        this.#signal.addEventListener('abort', this.#onSignalAbort, {
          once: true,
        })
      }
    }
  }

  #disposeSignal() {
    if (this.#signal && this.#onSignalAbort) {
      this.#signal.removeEventListener('abort', this.#onSignalAbort)
      this.#onSignalAbort = null
    }
  }

  /**
   * Append a single entry to the archive, awaiting downstream backpressure.
   *
   * @param {ZipInputEntry} entry
   * @returns {Promise<void>}
   */
  async add(entry) {
    if (this.#canceled) {
      throw zipError('ERR_ZIP_ABORTED', { cause: this.#cancelReason })
    }
    if (this.#closed || this.#busy) {
      throw zipError('ERR_ZIP_INVALID_STATE')
    }
    this.#busy = true
    try {
      await this.#engine.writeEntry(entry)
    } catch (err) {
      if (!this.#canceled && this.#controller) {
        this.#closed = true
        this.#disposeSignal()
        this.#engine.markAborted(err)
        this.#controller.error(err)
      }
      throw err
    } finally {
      this.#busy = false
    }
  }

  /**
   * Write the Central Directory and EOCD (+ ZIP64 EOCD if needed) and close
   * `this.readable`.
   *
   * @returns {Promise<void>}
   */
  async close() {
    if (this.#canceled) {
      throw zipError('ERR_ZIP_ABORTED', { cause: this.#cancelReason })
    }
    if (this.#closed || this.#busy) {
      throw zipError('ERR_ZIP_INVALID_STATE')
    }
    this.#busy = true
    try {
      await this.#engine.finalize()
      this.#closed = true
      this.#disposeSignal()
      if (!this.#canceled && this.#controller) this.#controller.close()
    } catch (err) {
      this.#closed = true
      this.#disposeSignal()
      if (!this.#canceled && this.#controller) this.#controller.error(err)
      throw err
    } finally {
      this.#busy = false
    }
  }

  /** @internal */
  _getAbortGate() {
    return this.#engine.abortGate
  }

  /** @param {unknown} [reason] */
  abort(reason) {
    if (this.#closed) return
    this.#closed = true
    this.#canceled = true
    this.#cancelReason = reason
    this.#disposeSignal()
    const err = ZipError.is(reason)
      ? reason
      : zipError('ERR_ZIP_ABORTED', { cause: reason })
    this.#engine.markAborted(err)
    if (this.#rejectPull) {
      const reject = this.#rejectPull
      this.#resolvePull = null
      this.#rejectPull = null
      reject(err)
    }
    if (this.#controller) {
      try {
        this.#controller.error(err)
      } catch {
        // Controller already closed or errored
      }
    }
  }
}

/**
 * Create a backpressured Web `ReadableWritablePair<Uint8Array, ZipInputEntry>`
 * (compatible with `ReadableStream.prototype.pipeThrough`) that streams ZIP
 * archive bytes as entries are piped in.
 *
 * @param {ZipWriteOptions} [options]
 * @returns {ReadableWritablePair<Uint8Array<ArrayBuffer>, ZipInputEntry>}
 */
export function createZipStream(options) {
  const writer = new ZipWriter(options)
  /** @type {AbortSignal | null} */
  let sinkSignal = null
  /** @type {(() => void) | null} */
  let onSinkAbort = null

  const cleanupSink = () => {
    if (sinkSignal && onSinkAbort) {
      sinkSignal.removeEventListener('abort', onSinkAbort)
      onSinkAbort = null
      sinkSignal = null
    }
  }

  return {
    readable: writer.readable,
    writable: new WritableStream({
      start(controller) {
        if (controller.signal) {
          sinkSignal = controller.signal
          onSinkAbort = () => writer.abort(sinkSignal?.reason)
          if (sinkSignal.aborted) {
            onSinkAbort()
          } else {
            sinkSignal.addEventListener('abort', onSinkAbort, { once: true })
          }
        }
      },
      write: (entry) => writer.add(entry),
      async close() {
        try {
          await writer.close()
        } finally {
          cleanupSink()
        }
      },
      abort(reason) {
        cleanupSink()
        writer.abort(reason)
      },
    }),
  }
}

/**
 * @param {ZipInputEntries | ReadableStream<ZipInputEntry>} entries
 * @param {AbortGate} gate
 * @returns {AsyncGenerator<ZipInputEntry, void, void>}
 */
async function* iterateInputEntries(entries, gate) {
  if (typeof entries !== 'object' || entries === null) {
    throw zipError('ERR_ZIP_INVALID_OPTIONS')
  }
  if (
    typeof ReadableStream !== 'undefined' &&
    entries instanceof ReadableStream
  ) {
    const reader = entries.getReader()
    let finished = false
    try {
      while (true) {
        const { value, done } = await gate.race(reader.read())
        if (done) {
          finished = true
          break
        }
        yield value
      }
    } finally {
      if (finished) {
        reader.releaseLock()
      } else {
        await reader
          .cancel(gate.error ?? undefined)
          .catch(noop)
          .finally(() => reader.releaseLock())
      }
    }
    return
  }
  if (Symbol.asyncIterator in entries) {
    const it = /** @type {AsyncIterable<ZipInputEntry>} */ (entries)[
      Symbol.asyncIterator
    ]()
    let finished = false
    try {
      while (true) {
        const { value, done } = await gate.race(Promise.resolve(it.next()))
        if (done) {
          finished = true
          break
        }
        yield value
      }
    } finally {
      if (!finished && typeof it.return === 'function') {
        const ret = it.return.bind(it)
        if (gate.error === null) {
          try {
            await ret()
          } catch {
            // Ignore cleanup errors on iterator return
          }
        } else {
          Promise.resolve()
            .then(() => ret())
            .catch(noop)
        }
      }
    }
    return
  }
  if (Symbol.iterator in entries) {
    for (const entry of /** @type {Iterable<ZipInputEntry>} */ (entries)) {
      if (gate.error !== null) throw gate.error
      yield entry
    }
    return
  }
  for (const [name, data] of Object.entries(
    /** @type {Record<string, ZipInputData>} */ (entries)
  )) {
    if (gate.error !== null) throw gate.error
    yield { name, data }
  }
}

/**
 * Stream a ZIP archive as a Web `ReadableStream<Uint8Array>` from an iterable,
 * async iterable, `ReadableStream`, or `{ [name]: data }` record of entries.
 *
 * @param {ZipInputEntries | ReadableStream<ZipInputEntry>} entries
 * @param {ZipWriteOptions} [options]
 * @returns {ReadableStream<Uint8Array<ArrayBuffer>>}
 */
export function streamZip(entries, options) {
  const writer = new ZipWriter(options)
  const gate = writer._getAbortGate()
  ;(async () => {
    try {
      for await (const entry of iterateInputEntries(entries, gate)) {
        await writer.add(entry)
      }
      await writer.close()
    } catch (err) {
      writer.abort(err)
    }
  })()
  return writer.readable
}

/**
 * Build a complete ZIP archive in memory and return it as a plain `Uint8Array`.
 *
 * @param {ZipInputEntries | ReadableStream<ZipInputEntry>} entries
 * @param {ZipWriteOptions} [options]
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function zip(entries, options) {
  /** @type {Uint8Array[]} */
  const chunks = []
  let total = 0
  const engine = new ZipWriterEngine(options, (chunk) => {
    chunks.push(chunk)
    total += chunk.byteLength
  })

  try {
    for await (const entry of iterateInputEntries(entries, engine.abortGate)) {
      await engine.writeEntry(entry)
    }
    await engine.finalize()
    return concatBytes(chunks, total)
  } catch (err) {
    engine.markAborted(err)
    throw err
  }
}

export { normalizeEntryName, ZipError }
