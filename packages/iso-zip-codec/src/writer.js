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
 * Core ZIP serializer engine shared by `ZipWriter`, `streamZip`,
 * `createZipStream`, and `zip`.
 *
 * @param {ZipWriteOptions | undefined} options
 * @param {(chunk: Uint8Array<ArrayBuffer>) => Promise<void> | void} emit
 * @param {(err: unknown) => void} [onAbort]
 */
function createWriterEngine(options, emit, onAbort) {
  const defaultMethod = resolveMethod(
    options?.method,
    COMPRESSION_METHOD.DEFLATE
  )
  const codec = options?.codec ?? defaultZipCodec
  const defaultLastModified = options?.defaultLastModified
  const forceZip64 = options?.forceZip64 ?? false
  const maxNameBytes = options?.maxNameBytes ?? DEFAULT_ZIP_LIMITS.maxNameBytes
  const maxCommentBytes = Math.min(
    UINT16_MAX,
    options?.maxCommentBytes ?? DEFAULT_ZIP_LIMITS.maxCommentBytes
  )
  const signal = options?.signal
  const tracker = new EntryNameTracker(options?.allowCaseCollisions ?? false)
  /** @type {CentralDirEntry[]} */
  const entries = []
  const abortGate = new AbortGate()
  let offset = 0
  let finalized = false
  /** @type {((reason?: unknown) => void) | null} */
  let activeCancel = null
  /** @type {(() => void) | null} */
  let onSignalAbort = null

  const archiveComment = options?.comment ?? ''
  if (typeof archiveComment !== 'string') throw zipError(E_OPT)
  const archiveCommentBytes = encodeUtf8(archiveComment)
  if (archiveCommentBytes.byteLength > maxCommentBytes) {
    throw zipError('ERR_ZIP_LIMIT_EXCEEDED', { limit: 'maxCommentBytes' })
  }

  function dispose() {
    if (signal && onSignalAbort) {
      signal.removeEventListener('abort', onSignalAbort)
      onSignalAbort = null
    }
  }

  /**
   * @param {unknown} [reason]
   * @param {boolean} [wrapAbort=true]
   */
  function markAborted(reason, wrapAbort = true) {
    if (abortGate.error !== null) return
    dispose()
    const err =
      !wrapAbort || ZipError.is(reason)
        ? reason
        : zipError('ERR_ZIP_ABORTED', { cause: reason })
    abortGate.trigger(err)
    if (activeCancel) {
      const cancel = activeCancel
      activeCancel = null
      cancel(err)
    }
    onAbort?.(err)
  }

  if (signal) {
    if (signal.aborted) {
      markAborted(signal.reason)
    } else {
      onSignalAbort = () => markAborted(signal.reason)
      signal.addEventListener('abort', onSignalAbort, { once: true })
    }
  }

  /** @param {Uint8Array<ArrayBuffer>} chunk */
  function writeChunk(chunk) {
    if (abortGate.error !== null) throw abortGate.error
    if (chunk.byteLength === 0) return undefined
    offset += chunk.byteLength
    return emit(chunk)
  }

  /** @param {ZipInputEntry} entry */
  async function writeEntry(entry) {
    if (abortGate.error !== null) throw abortGate.error
    if (finalized) throw zipError(E_STATE)
    if (typeof entry !== 'object' || entry === null) throw zipError(E_OPT)

    const name = normalizeEntryName(entry.name, {
      isDirectory: entry.isDirectory,
      maxNameBytes,
    })
    const isDirectory = name.endsWith('/')
    tracker.add(name, entries.length, offset)

    const commentStr = entry.comment ?? ''
    if (typeof commentStr !== 'string') throw zipError(E_OPT)
    const commentBytes =
      commentStr.length === 0 ? new Uint8Array(0) : encodeUtf8(commentStr)
    if (commentBytes.byteLength > maxCommentBytes) {
      throw zipError('ERR_ZIP_LIMIT_EXCEEDED', {
        limit: 'maxCommentBytes',
        entryIndex: entries.length,
      })
    }

    const nameBytes = encodeUtf8(name)
    const lastModified = resolveDate(entry.lastModified, defaultLastModified)
    const { dosTime, dosDate } = encodeDosDateTime(lastModified)
    const extTimestamp = encodeExtendedTimestamp(lastModified)
    const externalAttributes =
      entry.externalAttributes ?? (isDirectory ? EXT_ATTR_DIR : EXT_ATTR_FILE)
    const localHeaderOffset = offset
    const entryForceZip64 = Boolean(forceZip64 || entry.zip64)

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
      method = isDirectory
        ? COMPRESSION_METHOD.STORE
        : knownBytes.byteLength === 0 && entry.method === undefined
          ? COMPRESSION_METHOD.STORE
          : resolveMethod(entry.method, defaultMethod)

      entryCrc = knownBytes.byteLength === 0 ? 0 : crc32(knownBytes)
      const payload =
        method === COMPRESSION_METHOD.DEFLATE
          ? copyToPlainUint8Array(
              await abortGate.race(compressOneShot(codec, knownBytes))
            )
          : copyToPlainUint8Array(knownBytes)

      uncompressedSize = knownBytes.byteLength
      compressedSize = payload.byteLength
      useZip64 =
        entryForceZip64 ||
        uncompressedSize >= UINT32_MAX ||
        compressedSize >= UINT32_MAX

      const r1 = writeChunk(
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
        const r2 = writeChunk(payload)
        if (r2 !== undefined) await r2
      }
    } else {
      // Streaming entry with bit-3 data descriptor and O(chunk) memory.
      method = resolveMethod(entry.method, defaultMethod)
      useZip64 = entryForceZip64 || localHeaderOffset >= UINT32_MAX
      flags = FLAG_UTF8 | FLAG_DATA_DESCRIPTOR

      await writeChunk(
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

      const rawStream =
        knownBytes === null
          ? typeof Blob !== 'undefined' && data instanceof Blob
            ? data.stream()
            : data
          : knownBytes.byteLength > 0
            ? [knownBytes]
            : []
      const puller = openPullSource(
        /** @type {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array>} */ (
          rawStream
        ),
        abortGate
      )
      const crc = new Crc32()

      const nextPlainChunk = async () => {
        while (true) {
          const res = await puller.next()
          if (res.done) return null
          const view = asPlainView(res.value)
          if (view.byteLength > 0) {
            const plain = copyToPlainUint8Array(view)
            crc.update(plain)
            uncompressedSize += plain.byteLength
            return plain
          }
        }
      }

      try {
        if (method === COMPRESSION_METHOD.STORE) {
          activeCancel = (reason) => {
            puller.close(reason).catch(noop)
          }
          while (true) {
            const plain = await nextPlainChunk()
            if (plain === null) break
            compressedSize += plain.byteLength
            await writeChunk(plain)
          }
        } else {
          const deflate = getDeflateTransform(codec)
          const dWriter = deflate.writable.getWriter()
          const dReader = deflate.readable.getReader()
          let pipeAborted = false

          const abortPipe = (/** @type {unknown} */ reason) => {
            pipeAborted = true
            dWriter.abort(reason).catch(noop)
            dReader.cancel(reason).catch(noop)
            puller.close(reason).catch(noop)
          }
          activeCancel = abortPipe

          const feedPromise = (async () => {
            try {
              while (!pipeAborted) {
                const plain = await nextPlainChunk()
                if (pipeAborted || plain === null) break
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
              const { value, done } = await abortGate.race(dReader.read())
              if (done) break
              if (value && value.byteLength > 0) {
                const plain = copyToPlainUint8Array(value)
                compressedSize += plain.byteLength
                await writeChunk(plain)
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
        await puller.close(err)
        throw err
      } finally {
        activeCancel = null
      }

      if (
        !useZip64 &&
        (uncompressedSize >= UINT32_MAX || compressedSize >= UINT32_MAX)
      ) {
        throw zipError(E_STATE, {
          offset,
          entryIndex: entries.length,
        })
      }

      entryCrc = crc.digest()
      await writeChunk(
        buildDataDescriptor(
          entryCrc,
          compressedSize,
          uncompressedSize,
          useZip64
        )
      )
    }

    entries.push({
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

  async function finalize() {
    if (abortGate.error !== null) throw abortGate.error
    if (finalized) throw zipError(E_STATE)
    finalized = true
    try {
      const cdOffset = offset
      for (let i = 0; i < entries.length; i++) {
        const r = writeChunk(buildCentralDirHeader(entries[i]))
        if (r !== undefined) await r
      }
      const r = writeChunk(
        buildEocdRecords(
          entries.length,
          offset - cdOffset,
          cdOffset,
          archiveCommentBytes,
          forceZip64
        )
      )
      if (r !== undefined) await r
    } finally {
      dispose()
    }
  }

  return { abortGate, writeEntry, finalize, markAborted }
}

/**
 * Incremental streaming ZIP64 archive writer with pull-driven Web Streams
 * backpressure and cancellation.
 */
export class ZipWriter {
  /** @type {ReturnType<typeof createWriterEngine>} */
  #engine
  /** @type {(fn: () => Promise<void>, closeAfter?: boolean) => Promise<void>} */
  #run

  /** @param {ZipWriteOptions} [options] */
  constructor(options) {
    /** @type {ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | null} */
    let controller = null
    /** @type {((err?: unknown) => void) | null} */
    let pullWaiter = null
    let canceled = false
    let closed = false
    let busy = false

    const settlePull = (/** @type {unknown} */ err) => {
      const waiter = pullWaiter
      pullWaiter = null
      waiter?.(err)
    }

    /** @type {ReadableStream<Uint8Array<ArrayBuffer>>} */
    this.readable = new ReadableStream(
      {
        start(ctrl) {
          controller = ctrl
        },
        pull: () => settlePull(undefined),
        cancel(reason) {
          canceled = true
          engine.markAborted(reason)
        },
      },
      { highWaterMark: 1 }
    )

    const engine = createWriterEngine(
      options,
      async (chunk) => {
        if (engine.abortGate.error !== null) throw engine.abortGate.error
        if (!controller) return
        controller.enqueue(chunk)
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          await new Promise((resolve, reject) => {
            if (engine.abortGate.error !== null) {
              reject(engine.abortGate.error)
              return
            }
            pullWaiter = (err) =>
              err === undefined ? resolve(undefined) : reject(err)
          })
        }
      },
      (err) => {
        closed = true
        settlePull(err)
        if (!canceled && controller) {
          try {
            controller.error(err)
          } catch {
            // Controller already closed or errored
          }
        }
      }
    )

    this.#engine = engine
    this.#run = async (fn, closeAfter) => {
      if (engine.abortGate.error !== null) throw engine.abortGate.error
      if (closed || busy) throw zipError(E_STATE)
      busy = true
      try {
        await fn()
        if (closeAfter) {
          closed = true
          if (!canceled && controller) controller.close()
        }
      } catch (err) {
        engine.markAborted(err, false)
        throw err
      } finally {
        busy = false
      }
    }
  }

  /**
   * Append a single entry to the archive, awaiting downstream backpressure.
   *
   * @param {ZipInputEntry} entry
   * @returns {Promise<void>}
   */
  add(entry) {
    return this.#run(() => this.#engine.writeEntry(entry))
  }

  /**
   * Write the Central Directory and EOCD (+ ZIP64 EOCD if needed) and close
   * `this.readable`.
   *
   * @returns {Promise<void>}
   */
  close() {
    return this.#run(() => this.#engine.finalize(), true)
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
 * Drive `onEntry` across any `ZipInputEntries | ReadableStream<ZipInputEntry>`,
 * keeping arrays / sync iterables / plain records free of async-generator and
 * pull-adapter overhead while preserving `AbortGate` racing and stream cleanup.
 *
 * @param {ZipInputEntries | ReadableStream<ZipInputEntry>} entries
 * @param {AbortGate} gate
 * @param {(entry: ZipInputEntry) => Promise<void>} onEntry
 */
async function forEachEntry(entries, gate, onEntry) {
  if (typeof entries !== 'object' || entries === null) {
    throw zipError(E_OPT)
  }
  const isAsyncSource =
    (typeof ReadableStream !== 'undefined' &&
      entries instanceof ReadableStream) ||
    Symbol.asyncIterator in entries
  if (isAsyncSource) {
    const puller = openPullSource(
      /** @type {ReadableStream<ZipInputEntry> | AsyncIterable<ZipInputEntry>} */ (
        entries
      ),
      gate
    )
    try {
      while (true) {
        const res = await puller.next()
        if (res.done) break
        await onEntry(res.value)
      }
    } finally {
      await puller.close(gate.error ?? undefined)
    }
    return
  }
  if (Symbol.iterator in entries) {
    for (const entry of /** @type {Iterable<ZipInputEntry>} */ (entries)) {
      if (gate.error !== null) throw gate.error
      await onEntry(entry)
    }
    return
  }
  for (const [name, data] of Object.entries(
    /** @type {Record<string, ZipInputData>} */ (entries)
  )) {
    if (gate.error !== null) throw gate.error
    await onEntry({ name, data })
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
  ;(async () => {
    try {
      await forEachEntry(entries, writer._getAbortGate(), (entry) =>
        writer.add(entry)
      )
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
  const engine = createWriterEngine(options, (chunk) => {
    chunks.push(chunk)
    total += chunk.byteLength
  })

  try {
    await forEachEntry(entries, engine.abortGate, (entry) =>
      engine.writeEntry(entry)
    )
    await engine.finalize()
    return concatBytes(chunks, total)
  } catch (err) {
    engine.markAborted(err)
    throw err
  }
}

export { normalizeEntryName, ZipError }
