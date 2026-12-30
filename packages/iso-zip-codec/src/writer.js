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
  concatBytes,
  copyToPlainUint8Array,
  noop,
  openPullSource,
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

const E_OPT = /** @type {const} */ ('ERR_ZIP_INVALID_OPTIONS')
const E_STATE = /** @type {const} */ ('ERR_ZIP_INVALID_STATE')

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
  throw zipError(E_OPT)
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
  throw zipError(E_OPT)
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
 * Write the 24-byte header region shared by LFH (offset 6) and CDFH (offset 8).
 *
 * @param {Uint8Array} out
 * @param {number} off
 * @param {number} flags
 * @param {ZipCompressionMethod} method
 * @param {number} dosTime
 * @param {number} dosDate
 * @param {number} crc
 * @param {number} comp
 * @param {number} uncomp
 * @param {number} nameLen
 * @param {number} extraLen
 */
function writeCommonHeader(
  out,
  off,
  flags,
  method,
  dosTime,
  dosDate,
  crc,
  comp,
  uncomp,
  nameLen,
  extraLen
) {
  writeU16(out, off, flags)
  writeU16(out, off + 2, method)
  writeU16(out, off + 4, dosTime)
  writeU16(out, off + 6, dosDate)
  writeU32(out, off + 8, crc)
  writeU32(out, off + 12, comp)
  writeU32(out, off + 16, uncomp)
  writeU16(out, off + 20, nameLen)
  writeU16(out, off + 22, extraLen)
}

/**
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
  writeCommonHeader(
    out,
    6,
    flags,
    method,
    dosTime,
    dosDate,
    isDataDescriptor ? 0 : crc,
    isDataDescriptor ? 0 : useZip64 ? UINT32_MAX : compressedSize,
    isDataDescriptor ? 0 : useZip64 ? UINT32_MAX : uncompressedSize,
    nameBytes.byteLength,
    zip64Len + tsLen
  )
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
 * @param {CentralDirEntry} e
 * @returns {Uint8Array<ArrayBuffer>}
 */
function buildCentralDirHeader(e) {
  const {
    flags,
    method,
    dosTime,
    dosDate,
    crc,
    compressedSize,
    uncompressedSize,
    localHeaderOffset,
    nameBytes,
    commentBytes,
    extTimestamp,
    externalAttributes,
    forceZip64,
  } = e
  const needUncomp = forceZip64 || uncompressedSize >= UINT32_MAX
  const needComp = forceZip64 || compressedSize >= UINT32_MAX
  const needOffset = forceZip64 || localHeaderOffset >= UINT32_MAX
  const needZip64 = needUncomp || needComp || needOffset

  const zip64BodyLen =
    (needUncomp ? 8 : 0) + (needComp ? 8 : 0) + (needOffset ? 8 : 0)
  const extraLen =
    (needZip64 ? 4 + zip64BodyLen : 0) +
    (extTimestamp ? extTimestamp.byteLength : 0)

  const out = new Uint8Array(
    46 + nameBytes.byteLength + extraLen + commentBytes.byteLength
  )
  writeU32(out, 0, SIG_CENTRAL_DIR_HEADER)
  writeU16(out, 4, VERSION_MADE_BY_UNIX)
  writeU16(out, 6, versionNeededFor(needZip64, method))
  writeCommonHeader(
    out,
    8,
    flags,
    method,
    dosTime,
    dosDate,
    crc,
    needComp ? UINT32_MAX : compressedSize,
    needUncomp ? UINT32_MAX : uncompressedSize,
    nameBytes.byteLength,
    extraLen
  )
  writeU16(out, 32, commentBytes.byteLength)
  writeU32(out, 38, externalAttributes)
  writeU32(out, 42, needOffset ? UINT32_MAX : localHeaderOffset)

  let pos = 46
  out.set(nameBytes, pos)
  pos += nameBytes.byteLength

  if (needZip64) {
    writeU16(out, pos, EXTRA_ZIP64)
    writeU16(out, pos + 2, zip64BodyLen)
    pos += 4
    if (needUncomp) {
      writeU64(out, pos, uncompressedSize)
      pos += 8
    }
    if (needComp) {
      writeU64(out, pos, compressedSize)
      pos += 8
    }
    if (needOffset) {
      writeU64(out, pos, localHeaderOffset)
      pos += 8
    }
  }
  if (extTimestamp) {
    out.set(extTimestamp, pos)
    pos += extTimestamp.byteLength
  }
  if (commentBytes.byteLength > 0) out.set(commentBytes, pos)
  return out
}

/**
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
 * Normalize a streaming `ZipInputData` into an async chunk source that
 * validates every chunk is a byte buffer and always releases `ReadableStream`
 * locks cleanly.
 *
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array> | Blob} data
 * @param {AbortGate} gate
 * @returns {{ next: () => Promise<Uint8Array | null>, cancel: (reason?: unknown) => Promise<void> }}
 */
function openInputChunkSource(data, gate) {
  const puller = openPullSource(
    /** @type {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array>} */ (
      typeof Blob !== 'undefined' && data instanceof Blob ? data.stream() : data
    ),
    gate
  )
  return {
    async next() {
      while (true) {
        const res = await puller.next()
        if (res.done) return null
        const view = asPlainView(res.value)
        if (view.byteLength > 0) return view
      }
    },
    cancel: (reason) => puller.close(reason),
  }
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
  #abortGate = new AbortGate()
  /** @type {((reason?: unknown) => void) | null} */
  #activeCancel = null
  /** @type {(() => void) | null} */
  #onSignalAbort = null
  /** @type {((err: unknown) => void) | undefined} */
  #onAbort
  /** @type {(chunk: Uint8Array<ArrayBuffer>) => Promise<void> | void} */
  #emit

  /**
   * @param {ZipWriteOptions | undefined} options
   * @param {(chunk: Uint8Array<ArrayBuffer>) => Promise<void> | void} emit
   * @param {(err: unknown) => void} [onAbort]
   */
  constructor(options, emit, onAbort) {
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
    this.#onAbort = onAbort

    const archiveComment = options?.comment ?? ''
    if (typeof archiveComment !== 'string') {
      throw zipError(E_OPT)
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

  get abortGate() {
    return this.#abortGate
  }

  /** @param {Uint8Array<ArrayBuffer>} chunk */
  #writeChunk(chunk) {
    if (this.#abortGate.error !== null) throw this.#abortGate.error
    if (chunk.byteLength === 0) return undefined
    this.#offset += chunk.byteLength
    return this.#emit(chunk)
  }

  /** @param {ZipInputEntry} entry */
  async writeEntry(entry) {
    if (this.#abortGate.error !== null) throw this.#abortGate.error
    if (this.#finalized) throw zipError(E_STATE)
    if (typeof entry !== 'object' || entry === null) {
      throw zipError(E_OPT)
    }

    const name = normalizeEntryName(entry.name, {
      isDirectory: entry.isDirectory,
      maxNameBytes: this.#maxNameBytes,
    })
    const isDirectory = name.endsWith('/')
    this.#tracker.add(name, this.#entries.length, this.#offset)

    const commentStr = entry.comment ?? ''
    if (typeof commentStr !== 'string') {
      throw zipError(E_OPT)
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
      throw zipError(E_OPT)
    }

    let flags = FLAG_UTF8
    /** @type {ZipCompressionMethod} */
    let method
    let entryCrc = 0
    let uncompressedSize = 0
    let compressedSize = 0
    let useZip64 = false

    // Known-size entry or directory (no bit 3 unless explicitly requested)
    if (knownBytes !== null && (isDirectory || entry.dataDescriptor !== true)) {
      const raw = knownBytes
      method = isDirectory
        ? COMPRESSION_METHOD.STORE
        : raw.byteLength === 0 && entry.method === undefined
          ? COMPRESSION_METHOD.STORE
          : resolveMethod(entry.method, this.#defaultMethod)

      entryCrc = raw.byteLength === 0 ? 0 : crc32(raw)
      const payload =
        method === COMPRESSION_METHOD.DEFLATE
          ? copyToPlainUint8Array(
              await this.#abortGate.race(compressOneShot(this.#codec, raw))
            )
          : copyToPlainUint8Array(raw)

      uncompressedSize = raw.byteLength
      compressedSize = payload.byteLength
      useZip64 =
        entryForceZip64 ||
        uncompressedSize >= UINT32_MAX ||
        compressedSize >= UINT32_MAX

      const r1 = this.#writeChunk(
        buildLocalFileHeader(
          flags,
          method,
          dosTime,
          dosDate,
          entryCrc,
          compressedSize,
          uncompressedSize,
          nameBytes,
          extTimestamp,
          useZip64,
          false
        )
      )
      if (r1 !== undefined) await r1
      if (compressedSize > 0) {
        const r2 = this.#writeChunk(payload)
        if (r2 !== undefined) await r2
      }
    } else {
      // Streaming entry with bit-3 data descriptor and O(chunk) memory.
      method = resolveMethod(entry.method, this.#defaultMethod)
      useZip64 = entryForceZip64 || localHeaderOffset >= UINT32_MAX
      flags = FLAG_UTF8 | FLAG_DATA_DESCRIPTOR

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

      const chunkSource = openInputChunkSource(
        knownBytes === null
          ? /** @type {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array> | Blob} */ (
              data
            )
          : knownBytes.byteLength > 0
            ? [knownBytes]
            : [],
        this.#abortGate
      )
      const crc = new Crc32()

      try {
        if (method === COMPRESSION_METHOD.STORE) {
          this.#activeCancel = (reason) => {
            chunkSource.cancel(reason).catch(noop)
          }
          while (true) {
            const chunk = await chunkSource.next()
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
                const chunk = await chunkSource.next()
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
        throw zipError(E_STATE, {
          offset: this.#offset,
          entryIndex: this.#entries.length,
        })
      }

      entryCrc = crc.digest()
      await this.#writeChunk(
        buildDataDescriptor(
          entryCrc,
          compressedSize,
          uncompressedSize,
          useZip64
        )
      )
    }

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
    if (this.#abortGate.error !== null) throw this.#abortGate.error
    if (this.#finalized) throw zipError(E_STATE)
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

  /**
   * @param {unknown} [reason]
   * @param {boolean} [wrapAbort=true]
   */
  markAborted(reason, wrapAbort = true) {
    if (this.#abortGate.error !== null) return
    this.dispose()
    const err =
      !wrapAbort || ZipError.is(reason)
        ? reason
        : zipError('ERR_ZIP_ABORTED', { cause: reason })
    this.#abortGate.trigger(err)
    if (this.#activeCancel) {
      const cancel = this.#activeCancel
      this.#activeCancel = null
      cancel(err)
    }
    this.#onAbort?.(err)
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
  /** @type {((err?: unknown) => void) | null} */
  #pullWaiter = null
  #canceled = false
  #closed = false
  #busy = false

  /** @param {ZipWriteOptions} [options] */
  constructor(options) {
    const settlePull = (/** @type {unknown} */ err) => {
      const waiter = this.#pullWaiter
      this.#pullWaiter = null
      waiter?.(err)
    }

    this.readable = new ReadableStream(
      {
        start: (controller) => {
          this.#controller = controller
        },
        pull: () => settlePull(undefined),
        cancel: (reason) => {
          this.#canceled = true
          this.#engine.markAborted(reason)
        },
      },
      { highWaterMark: 1 }
    )

    this.#engine = new ZipWriterEngine(
      options,
      async (chunk) => {
        if (this.#engine.abortGate.error !== null) {
          throw this.#engine.abortGate.error
        }
        if (!this.#controller) return
        this.#controller.enqueue(chunk)
        if (
          this.#controller.desiredSize !== null &&
          this.#controller.desiredSize <= 0
        ) {
          await new Promise((resolve, reject) => {
            if (this.#engine.abortGate.error !== null) {
              reject(this.#engine.abortGate.error)
              return
            }
            this.#pullWaiter = (err) =>
              err === undefined ? resolve(undefined) : reject(err)
          })
        }
      },
      (err) => {
        this.#closed = true
        settlePull(err)
        if (!this.#canceled && this.#controller) {
          try {
            this.#controller.error(err)
          } catch {
            // Controller already closed or errored
          }
        }
      }
    )
  }

  /** @param {() => Promise<void>} fn */
  async #runExclusive(fn) {
    if (this.#engine.abortGate.error !== null) {
      throw this.#engine.abortGate.error
    }
    if (this.#closed || this.#busy) throw zipError(E_STATE)
    this.#busy = true
    try {
      await fn()
    } catch (err) {
      this.#engine.markAborted(err, false)
      throw err
    } finally {
      this.#busy = false
    }
  }

  /**
   * Append a single entry to the archive, awaiting downstream backpressure.
   *
   * @param {ZipInputEntry} entry
   * @returns {Promise<void>}
   */
  add(entry) {
    return this.#runExclusive(() => this.#engine.writeEntry(entry))
  }

  /**
   * Write the Central Directory and EOCD (+ ZIP64 EOCD if needed) and close
   * `this.readable`.
   *
   * @returns {Promise<void>}
   */
  close() {
    return this.#runExclusive(async () => {
      await this.#engine.finalize()
      this.#closed = true
      if (!this.#canceled && this.#controller) this.#controller.close()
    })
  }

  /** @internal */
  _getAbortGate() {
    return this.#engine.abortGate
  }

  /** @internal @param {unknown} err */
  _fail(err) {
    this.#engine.markAborted(err, false)
  }

  /** @param {unknown} [reason] */
  abort(reason) {
    this.#engine.markAborted(reason)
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
          if (sinkSignal.aborted) onSinkAbort()
          else sinkSignal.addEventListener('abort', onSinkAbort, { once: true })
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
    throw zipError(E_OPT)
  }
  const isPullable =
    (typeof ReadableStream !== 'undefined' &&
      entries instanceof ReadableStream) ||
    Symbol.asyncIterator in entries ||
    Symbol.iterator in entries
  if (!isPullable) {
    for (const [name, data] of Object.entries(
      /** @type {Record<string, ZipInputData>} */ (entries)
    )) {
      if (gate.error !== null) throw gate.error
      yield { name, data }
    }
    return
  }

  const puller = openPullSource(
    /** @type {ReadableStream<ZipInputEntry> | AsyncIterable<ZipInputEntry> | Iterable<ZipInputEntry>} */ (
      entries
    ),
    gate
  )
  try {
    while (true) {
      const res = await puller.next()
      if (res.done) break
      yield res.value
    }
  } finally {
    await puller.close(gate.error ?? undefined)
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
      writer._fail(err)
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
