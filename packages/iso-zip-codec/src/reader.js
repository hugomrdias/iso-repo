/**
 * Central-directory indexed ZIP64 reader (`openZip`, `unzip`) and forward-only
 * streaming reader (`readZipStream`) with a zero-Promise synchronous fast path
 * for in-memory buffers and mandatory security limits, Zip Slip defense, header
 * & data-descriptor cross-checking, overlap detection, and CRC-32 verification.
 *
 * @module
 */

import { Crc32, crc32 } from 'iso-hash/crc32'
import {
  AbortGate,
  asPlainView,
  bytesEqual,
  checkAborted,
  concatBytes,
  copyToPlainUint8Array,
  noop,
  openPullSource,
  raceSignal,
  readU16,
  readU32,
  readU64Safe,
  setSafeProp,
} from './bytes.js'
import { defaultZipCodec, getInflateTransform } from './codec.js'
import {
  COMPRESSION_METHOD,
  DEFAULT_ZIP_LIMITS,
  EXTRA_EXTENDED_TIMESTAMP,
  EXTRA_UNICODE_PATH,
  EXTRA_ZIP64,
  FLAG_COMPRESSED_PATCHED,
  FLAG_DATA_DESCRIPTOR,
  FLAG_ENCRYPTED,
  FLAG_MASKED_LOCAL_HEADER,
  FLAG_STRONG_ENCRYPTION,
  FLAG_UTF8,
  METHOD_WINZIP_AES,
  MIN_RATIO_CHECK_BYTES,
  SIG_CENTRAL_DIR_HEADER,
  SIG_DATA_DESCRIPTOR,
  SIG_EOCD,
  SIG_EOCD64,
  SIG_EOCD64_LOCATOR,
  SIG_LOCAL_FILE_HEADER,
  UINT16_MAX,
  UINT32_MAX,
} from './constants.js'
import { decodeDosDateTime, parseExtendedTimestamp } from './dos-date.js'
import { ZipError, zipError } from './errors.js'
import {
  decodeUtf8Strict,
  decodeZipString,
  EntryNameTracker,
  normalizeEntryName,
} from './path.js'

/**
 * @import {
 *   ZipArchive,
 *   ZipCodec,
 *   ZipCompressionMethod,
 *   ZipEntry,
 *   ZipEntryReadOptions,
 *   ZipErrorCode,
 *   ZipLimits,
 *   ZipRandomAccessSource,
 *   ZipReadOptions,
 *   ZipReadSource,
 *   ZipStreamEntry,
 *   ZipStreamSource,
 * } from './types.js'
 */

const READ_CHUNK = 64 * 1024
const EOCD_MIN = 22
const EOCD64_LEN = 56
const LOC64_LEN = 20
const LFH_LEN = 30
const CDFH_LEN = 46

const E_INV = /** @type {const} */ ('ERR_ZIP_INVALID_ARCHIVE')
const E_TRUNC = /** @type {const} */ ('ERR_ZIP_TRUNCATED')
const E_LIMIT = /** @type {const} */ ('ERR_ZIP_LIMIT_EXCEEDED')
const E_MULTI = /** @type {const} */ ('ERR_ZIP_UNSUPPORTED_MULTIDISK')
const E_MISMATCH = /** @type {const} */ ('ERR_ZIP_HEADER_MISMATCH')
const E_OVERLAP = /** @type {const} */ ('ERR_ZIP_OVERLAPPING_ENTRIES')
const E_STATE = /** @type {const} */ ('ERR_ZIP_INVALID_STATE')

/**
 * @param {ZipErrorCode} code
 * @param {number} [offset]
 * @param {number} [entryIndex]
 * @param {keyof ZipLimits} [limit]
 * @returns {ZipError}
 */
const fail = (code, offset, entryIndex, limit) =>
  zipError(code, { offset, entryIndex, limit })

/**
 * @param {Partial<ZipLimits> | undefined} input
 * @returns {ZipLimits}
 */
function resolveLimits(input) {
  if (!input) return DEFAULT_ZIP_LIMITS
  /** @type {ZipLimits} */
  const limits = { ...DEFAULT_ZIP_LIMITS, ...input }
  for (const key of /** @type {(keyof ZipLimits)[]} */ (
    Object.keys(DEFAULT_ZIP_LIMITS)
  )) {
    const val = limits[key]
    if (typeof val !== 'number' || Number.isNaN(val) || val < 0) {
      throw zipError('ERR_ZIP_INVALID_OPTIONS')
    }
  }
  return limits
}

/**
 * @typedef {object} AdaptedSource
 * @property {number} size
 * @property {Uint8Array | null} memory
 * @property {(offset: number, length: number) => Promise<Uint8Array>} read
 */

/**
 * @typedef {object} ArchiveContext
 * @property {AdaptedSource} source
 * @property {ZipLimits} limits
 * @property {{ decompressedBytes: number }} budget
 * @property {ZipCodec} codec
 * @property {AbortSignal | undefined} signal
 */

/**
 * @param {ZipReadSource} source
 * @returns {AdaptedSource}
 */
function adaptReadSource(source) {
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    const memory = asPlainView(source)
    return {
      size: memory.byteLength,
      memory,
      read: (off, len) => Promise.resolve(memory.subarray(off, off + len)),
    }
  }
  const isBlob = typeof Blob !== 'undefined' && source instanceof Blob
  const isRa =
    !isBlob &&
    typeof source === 'object' &&
    source !== null &&
    'read' in source &&
    typeof source.size === 'number' &&
    Number.isInteger(source.size) &&
    source.size >= 0 &&
    typeof source.read === 'function'
  if (!isBlob && !isRa) throw zipError('ERR_ZIP_INVALID_OPTIONS')
  const size = source.size
  return {
    size,
    memory: null,
    async read(offset, length) {
      if (length === 0) return new Uint8Array(0)
      if (offset < 0 || offset + length > size) throw fail(E_TRUNC, offset)
      const chunk = isBlob
        ? new Uint8Array(
            await /** @type {Blob} */ (source)
              .slice(offset, offset + length)
              .arrayBuffer()
          )
        : copyToPlainUint8Array(
            asPlainView(
              await /** @type {ZipRandomAccessSource} */ (source).read(
                offset,
                length
              )
            ).subarray(0, length)
          )
      if (chunk.byteLength < length) throw fail(E_TRUNC, offset)
      return chunk
    },
  }
}

/**
 * @param {number} flags
 * @param {number} method
 * @param {number} offset
 * @param {number} entryIndex
 * @returns {ZipCompressionMethod}
 */
function validateFlagsAndMethod(flags, method, offset, entryIndex) {
  if (
    (flags &
      (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION | FLAG_MASKED_LOCAL_HEADER)) !==
      0 ||
    method === METHOD_WINZIP_AES
  ) {
    throw fail('ERR_ZIP_UNSUPPORTED_ENCRYPTION', offset, entryIndex)
  }
  if ((flags & FLAG_COMPRESSED_PATCHED) !== 0) {
    throw fail(E_INV, offset, entryIndex)
  }
  if (
    method !== COMPRESSION_METHOD.STORE &&
    method !== COMPRESSION_METHOD.DEFLATE
  ) {
    throw fail('ERR_ZIP_UNSUPPORTED_METHOD', offset, entryIndex)
  }
  return method
}

/**
 * Parse extra fields from a header slice.
 *
 * @param {Uint8Array} buf
 * @param {number} start
 * @param {number} length
 * @param {boolean} isLocal
 * @param {number} needMask - bit0: uncomp, bit1: comp, bit2: offset, bit3: disk
 * @param {Uint8Array} rawName
 * @param {boolean} isUtf8
 * @param {number} off
 */
function parseExtraFields(
  buf,
  start,
  length,
  isLocal,
  needMask,
  rawName,
  isUtf8,
  off
) {
  const end = start + length
  let pos = start
  let hasZip64 = false
  /** @type {number | undefined} */
  let uncompressedSize
  /** @type {number | undefined} */
  let compressedSize
  /** @type {number | undefined} */
  let localHeaderOffset
  /** @type {number | undefined} */
  let diskNumberStart
  /** @type {Date | null} */
  let mtime = null
  /** @type {string | null} */
  let unicodeName = null

  const readZ64 = (/** @type {number} */ p, /** @type {number} */ limit) => {
    if (p + 8 > limit) throw fail(E_INV, off)
    return readU64Safe(buf, p, off)
  }

  while (pos < end) {
    if (pos + 4 > end) throw fail(E_INV, off)
    const id = readU16(buf, pos)
    const size = readU16(buf, pos + 2)
    pos += 4
    if (pos + size > end) throw fail(E_INV, off)

    if (id === EXTRA_ZIP64) {
      hasZip64 = true
      let zPos = pos
      const zEnd = pos + size
      if (isLocal && (needMask & 3) !== 0) {
        if (zPos + 16 <= zEnd || (needMask & 3) === 3) {
          uncompressedSize = readZ64(zPos, zEnd)
          compressedSize = readZ64(zPos + 8, zEnd)
        } else {
          const val = readZ64(zPos, zEnd)
          if (needMask & 1) uncompressedSize = val
          else compressedSize = val
        }
      } else if (!isLocal) {
        if (needMask & 1) {
          uncompressedSize = readZ64(zPos, zEnd)
          zPos += 8
        }
        if (needMask & 2) {
          compressedSize = readZ64(zPos, zEnd)
          zPos += 8
        }
        if (needMask & 4) {
          localHeaderOffset = readZ64(zPos, zEnd)
          zPos += 8
        }
        if (needMask & 8) {
          if (zPos + 4 > zEnd) throw fail(E_INV, off)
          diskNumberStart = readU32(buf, zPos)
        }
      }
    } else if (id === EXTRA_EXTENDED_TIMESTAMP) {
      mtime = parseExtendedTimestamp(buf, pos, size) ?? mtime
    } else if (id === EXTRA_UNICODE_PATH && !isUtf8 && size > 5) {
      if (buf[pos] === 1 && crc32(rawName) === readU32(buf, pos + 1)) {
        unicodeName = decodeUtf8Strict(
          buf.subarray(pos + 5, pos + size),
          'ERR_ZIP_INVALID_NAME',
          off
        )
      }
    }
    pos += size
  }

  return {
    uncompressedSize,
    compressedSize,
    localHeaderOffset,
    diskNumberStart,
    hasZip64,
    mtime,
    unicodeName,
  }
}

/**
 * Resolve ZIP64 fields, STORE invariant, and validated entry name from the
 * common 24-byte header region starting at `flagsOff` (`pos + 8` in CDFH, `2`
 * in post-signature LFH).
 *
 * @param {boolean} isLocal
 * @param {Uint8Array} hdr
 * @param {number} flagsOff
 * @param {ZipCompressionMethod} method
 * @param {number} flags
 * @param {Uint8Array} rawName
 * @param {Uint8Array} extraBuf
 * @param {number} extraStart
 * @param {number} extraLen
 * @param {ZipLimits} limits
 * @param {boolean} strictUtf8
 * @param {EntryNameTracker} tracker
 * @param {number} offset
 * @param {number} entryIndex
 */
function resolveHeaderFields(
  isLocal,
  hdr,
  flagsOff,
  method,
  flags,
  rawName,
  extraBuf,
  extraStart,
  extraLen,
  limits,
  strictUtf8,
  tracker,
  offset,
  entryIndex
) {
  const dosTime = readU16(hdr, flagsOff + 4)
  const dosDate = readU16(hdr, flagsOff + 6)
  const rawComp = readU32(hdr, flagsOff + 12)
  const rawUncomp = readU32(hdr, flagsOff + 16)
  const rawDisk = isLocal ? 0 : readU16(hdr, flagsOff + 26)
  const rawOffset = isLocal ? 0 : readU32(hdr, flagsOff + 34)

  const isUtf8 = (flags & FLAG_UTF8) !== 0
  const needMask =
    (rawUncomp === UINT32_MAX ? 1 : 0) |
    (rawComp === UINT32_MAX ? 2 : 0) |
    (!isLocal && rawOffset === UINT32_MAX ? 4 : 0) |
    (!isLocal && rawDisk === UINT16_MAX ? 8 : 0)

  const extra =
    extraLen > 0
      ? parseExtraFields(
          extraBuf,
          extraStart,
          extraLen,
          isLocal,
          needMask,
          rawName,
          isUtf8,
          offset
        )
      : null

  /** @param {number} bit @param {number} raw @param {number | undefined} val */
  const req64 = (bit, raw, val) => {
    if ((needMask & bit) === 0) return raw
    if (val === undefined) throw fail(E_INV, offset, entryIndex)
    return val
  }

  const uncompressedSize = req64(1, rawUncomp, extra?.uncompressedSize)
  const compressedSize = req64(2, rawComp, extra?.compressedSize)
  const localHeaderOffset = req64(4, rawOffset, extra?.localHeaderOffset)
  const diskStart = req64(8, rawDisk, extra?.diskNumberStart)

  if (diskStart !== 0) throw fail(E_MULTI, offset, entryIndex)
  if (
    method === COMPRESSION_METHOD.STORE &&
    compressedSize !== uncompressedSize
  ) {
    throw fail(E_INV, offset, entryIndex)
  }

  const name = normalizeEntryName(
    extra?.unicodeName ??
      decodeZipString(
        rawName,
        isUtf8,
        strictUtf8,
        'ERR_ZIP_INVALID_NAME',
        offset
      ),
    { maxNameBytes: limits.maxNameBytes }
  )
  tracker.add(name, entryIndex, offset)

  return {
    name,
    isUtf8,
    compressedSize,
    uncompressedSize,
    localHeaderOffset,
    lastModified: extra?.mtime ?? decodeDosDateTime(dosDate, dosTime),
    isZip64: extra?.hasZip64 ?? false,
  }
}

/**
 * @param {number} method
 * @param {number} compressedSize
 * @param {number} uncompressedSize
 * @param {ZipLimits} limits
 * @param {number} currentDecompressedBytes
 * @param {number} entryIndex
 * @param {number} offset
 */
function checkEntryLimitsUpfront(
  method,
  compressedSize,
  uncompressedSize,
  limits,
  currentDecompressedBytes,
  entryIndex,
  offset
) {
  if (uncompressedSize > limits.maxEntryBytes) {
    throw fail(E_LIMIT, offset, entryIndex, 'maxEntryBytes')
  }
  if (
    currentDecompressedBytes + uncompressedSize >
    limits.maxDecompressedBytes
  ) {
    throw fail(E_LIMIT, offset, entryIndex, 'maxDecompressedBytes')
  }
  if (method === COMPRESSION_METHOD.DEFLATE) {
    if (compressedSize === 0 && uncompressedSize > 0) {
      throw fail(E_INV, offset, entryIndex)
    }
    if (
      uncompressedSize > MIN_RATIO_CHECK_BYTES &&
      uncompressedSize / Math.max(compressedSize, 1) >
        limits.maxCompressionRatio
    ) {
      throw fail(E_LIMIT, offset, entryIndex, 'maxCompressionRatio')
    }
  }
}

/**
 * @typedef {object} ParsedEocd
 * @property {boolean} isZip64
 * @property {number} totalEntries
 * @property {number} cdSize
 * @property {number} cdOffset
 * @property {string} comment
 */

/**
 * Find all EOCD signature positions in `tail` whose comment length reaches EOF,
 * using native SIMD `Uint8Array.prototype.lastIndexOf(0x50)` so scanning the
 * full 64 KiB tail is ~40x faster than a byte-by-byte JS loop.
 *
 * @param {Uint8Array} tail
 * @returns {number[]}
 */
function findEocdPositions(tail) {
  /** @type {number[]} */
  const positions = []
  let i = tail.byteLength - EOCD_MIN
  while (i >= 0) {
    i = tail.lastIndexOf(0x50, i)
    if (i === -1) break
    if (
      tail[i + 1] === 0x4b &&
      tail[i + 2] === 0x05 &&
      tail[i + 3] === 0x06 &&
      i + EOCD_MIN + readU16(tail, i + 20) === tail.byteLength
    ) {
      positions.push(i)
    }
    i--
  }
  return positions
}

/**
 * Scan the 64 KiB EOCD tail and validate classic + optional ZIP64 EOCD
 * geometry. Runs without any `await` hops when backed by in-memory bytes.
 *
 * @param {AdaptedSource} source
 * @param {ZipLimits} limits
 * @param {boolean} strictUtf8
 * @returns {Promise<ParsedEocd>}
 */
async function parseEocd(source, limits, strictUtf8) {
  const mem = source.memory
  if (source.size < EOCD_MIN) throw fail(E_INV, 0)
  const tailLen = Math.min(source.size, EOCD_MIN + UINT16_MAX)
  const tailStart = source.size - tailLen
  const tail =
    mem === null
      ? await source.read(tailStart, tailLen)
      : mem.subarray(tailStart, source.size)
  const positions = findEocdPositions(tail)
  /** @type {unknown} */
  let firstErr = null
  /** @type {unknown} */
  let policyErr = null
  /** @type {ParsedEocd | null} */
  let found = null

  for (let p = 0; p < positions.length; p++) {
    const pos = positions[p]
    const eocdOffset = tailStart + pos
    const locOffset = eocdOffset - LOC64_LEN
    /** @type {ParsedEocd | null} */
    let candidate = null
    try {
      const diskNum32 = readU16(tail, pos + 4)
      const cdDisk32 = readU16(tail, pos + 6)
      const diskEntries32 = readU16(tail, pos + 8)
      const totalEntries32 = readU16(tail, pos + 10)
      const cdSize32 = readU32(tail, pos + 12)
      const cdOffset32 = readU32(tail, pos + 16)

      /** @type {Uint8Array | null} */
      let eocd64 = null
      let eocd64Offset = 0
      const canHaveZip64 =
        eocdOffset >= LOC64_LEN &&
        (cdOffset32 + cdSize32 < eocdOffset ||
          cdSize32 === UINT32_MAX ||
          cdOffset32 === UINT32_MAX ||
          diskNum32 === UINT16_MAX ||
          cdDisk32 === UINT16_MAX ||
          diskEntries32 === UINT16_MAX ||
          totalEntries32 === UINT16_MAX)

      if (canHaveZip64) {
        const loc =
          pos >= LOC64_LEN
            ? tail.subarray(pos - LOC64_LEN, pos)
            : mem === null
              ? await source.read(locOffset, LOC64_LEN)
              : mem.subarray(locOffset, eocdOffset)
        if (readU32(loc, 0) === SIG_EOCD64_LOCATOR) {
          if (readU32(loc, 4) !== 0 || readU32(loc, 16) > 1) {
            throw fail(E_MULTI, locOffset)
          }
          eocd64Offset = readU64Safe(loc, 8, locOffset)
          if (eocd64Offset + EOCD64_LEN > locOffset) {
            throw fail(E_INV, eocd64Offset)
          }
          eocd64 =
            mem === null
              ? await source.read(eocd64Offset, EOCD64_LEN)
              : mem.subarray(eocd64Offset, eocd64Offset + EOCD64_LEN)
        }
      }

      let isZip64 = false
      let totalEntries = totalEntries32
      let cdSize = cdSize32
      let cdOffset = cdOffset32
      let cdEndLimit = eocdOffset

      if (eocd64 === null) {
        if (
          diskNum32 === UINT16_MAX ||
          cdDisk32 === UINT16_MAX ||
          cdSize32 === UINT32_MAX ||
          cdOffset32 === UINT32_MAX
        ) {
          throw fail(E_INV, eocdOffset)
        }
        if (
          diskNum32 !== 0 ||
          cdDisk32 !== 0 ||
          diskEntries32 !== totalEntries32
        ) {
          throw fail(E_MULTI, eocdOffset)
        }
      } else {
        isZip64 = true
        const recordSize = readU64Safe(eocd64, 4, eocd64Offset)
        if (
          readU32(eocd64, 0) !== SIG_EOCD64 ||
          recordSize < 44 ||
          eocd64Offset + 12 + recordSize > locOffset
        ) {
          throw fail(E_INV, eocd64Offset)
        }
        const diskEntries64 = readU64Safe(eocd64, 24, eocd64Offset)
        const totalEntries64 = readU64Safe(eocd64, 32, eocd64Offset)
        const cdSize64 = readU64Safe(eocd64, 40, eocd64Offset)
        const cdOffset64 = readU64Safe(eocd64, 48, eocd64Offset)

        if (
          readU32(eocd64, 16) !== 0 ||
          readU32(eocd64, 20) !== 0 ||
          diskEntries64 !== totalEntries64
        ) {
          throw fail(E_MULTI, eocd64Offset)
        }
        if (
          (diskNum32 !== UINT16_MAX && diskNum32 !== 0) ||
          (cdDisk32 !== UINT16_MAX && cdDisk32 !== 0) ||
          (diskEntries32 !== UINT16_MAX && diskEntries32 !== diskEntries64) ||
          (totalEntries32 !== UINT16_MAX &&
            totalEntries32 !== totalEntries64) ||
          (cdSize32 !== UINT32_MAX && cdSize32 !== cdSize64) ||
          (cdOffset32 !== UINT32_MAX && cdOffset32 !== cdOffset64)
        ) {
          throw fail(E_INV, eocdOffset)
        }
        totalEntries = totalEntries64
        cdSize = cdSize64
        cdOffset = cdOffset64
        cdEndLimit = eocd64Offset
      }

      if (cdOffset + cdSize !== cdEndLimit) throw fail(E_INV, cdOffset)
      if (totalEntries === 0) {
        if (cdSize !== 0 || cdOffset !== 0) throw fail(E_INV, cdOffset)
      } else {
        if (cdSize < CDFH_LEN) throw fail(E_INV, cdOffset)
        const sig =
          mem === null
            ? await source.read(cdOffset, 4)
            : mem.subarray(cdOffset, cdOffset + 4)
        if (readU32(sig, 0) !== SIG_CENTRAL_DIR_HEADER) {
          throw fail(E_INV, cdOffset)
        }
      }

      const commentLen = readU16(tail, pos + 20)
      if (commentLen > limits.maxCommentBytes) {
        throw fail(E_LIMIT, eocdOffset, undefined, 'maxCommentBytes')
      }
      if (totalEntries > limits.maxEntries) {
        throw fail(E_LIMIT, eocdOffset, undefined, 'maxEntries')
      }
      if (cdSize > limits.maxCentralDirectoryBytes) {
        throw fail(E_LIMIT, cdOffset, undefined, 'maxCentralDirectoryBytes')
      }
      const comment =
        commentLen === 0
          ? ''
          : decodeZipString(
              tail.subarray(pos + EOCD_MIN, pos + EOCD_MIN + commentLen),
              false,
              strictUtf8,
              E_INV,
              eocdOffset
            )
      candidate = { isZip64, totalEntries, cdSize, cdOffset, comment }
    } catch (err) {
      if (firstErr === null) firstErr = err
      if (
        policyErr === null &&
        ZipError.is(err) &&
        (err.code === E_LIMIT || err.code === E_MULTI)
      ) {
        policyErr = err
      }
    }
    if (candidate !== null) {
      if (found !== null) throw fail(E_INV, eocdOffset)
      found = candidate
    }
  }

  if (found !== null) return found
  throw policyErr ?? firstErr ?? fail(E_INV, tailStart)
}

/**
 * Validate a trailing bit-3 Data Descriptor (signed or unsigned, 32-bit or
 * 64-bit) against Central Directory values and return its byte length.
 *
 * @param {Uint8Array} dd
 * @param {boolean} isZip64
 * @param {number} expectedCrc
 * @param {number} expectedComp
 * @param {number} expectedUncomp
 * @param {number} offset
 * @param {number} entryIndex
 * @returns {number}
 */
function verifyDataDescriptor(
  dd,
  isZip64,
  expectedCrc,
  expectedComp,
  expectedUncomp,
  offset,
  entryIndex
) {
  const signedLen = isZip64 ? 24 : 16
  const unsignedLen = isZip64 ? 20 : 12

  /** @param {number} base */
  const matchesAt = (base) => {
    if (readU32(dd, base) !== expectedCrc) return false
    const ddComp = isZip64
      ? readU64Safe(dd, base + 4, offset)
      : readU32(dd, base + 4)
    const ddUncomp = isZip64
      ? readU64Safe(dd, base + 12, offset)
      : readU32(dd, base + 8)
    return ddComp === expectedComp && ddUncomp === expectedUncomp
  }

  if (
    dd.byteLength >= signedLen &&
    readU32(dd, 0) === SIG_DATA_DESCRIPTOR &&
    matchesAt(4)
  ) {
    return signedLen
  }
  if (dd.byteLength >= unsignedLen && matchesAt(0)) {
    return unsignedLen
  }
  throw fail(E_MISMATCH, offset, entryIndex)
}

/**
 * Create a verified, limit-enforced decompression `ReadableStream`.
 *
 * @param {ZipCompressionMethod} method
 * @param {number} compressedSize
 * @param {number} uncompressedSize
 * @param {number} expectedCrc32
 * @param {number} entryIndex
 * @param {number} offset
 * @param {ZipLimits} limits
 * @param {{ decompressedBytes: number }} budget
 * @param {ZipCodec} codec
 * @param {AbortSignal | undefined} signal
 * @param {() => Promise<Uint8Array | null>} nextCompressedChunk
 * @param {(reason?: unknown) => Promise<void> | void} [onCancel]
 * @returns {ReadableStream<Uint8Array<ArrayBuffer>>}
 */
function createVerifiedEntryStream(
  method,
  compressedSize,
  uncompressedSize,
  expectedCrc32,
  entryIndex,
  offset,
  limits,
  budget,
  codec,
  signal,
  nextCompressedChunk,
  onCancel
) {
  const crc = new Crc32()
  let entryBytes = 0

  /** @param {Uint8Array} chunk @returns {Uint8Array<ArrayBuffer>} */
  function acceptChunk(chunk) {
    const chunkLen = chunk.byteLength
    const nextEntry = entryBytes + chunkLen
    if (nextEntry > limits.maxEntryBytes) {
      throw fail(E_LIMIT, offset, entryIndex, 'maxEntryBytes')
    }
    if (budget.decompressedBytes + chunkLen > limits.maxDecompressedBytes) {
      throw fail(E_LIMIT, offset, entryIndex, 'maxDecompressedBytes')
    }
    if (
      method === COMPRESSION_METHOD.DEFLATE &&
      nextEntry > MIN_RATIO_CHECK_BYTES &&
      nextEntry / Math.max(compressedSize, 1) > limits.maxCompressionRatio
    ) {
      throw fail(E_LIMIT, offset, entryIndex, 'maxCompressionRatio')
    }
    if (nextEntry > uncompressedSize) {
      throw fail('ERR_ZIP_SIZE_MISMATCH', offset, entryIndex)
    }
    const plain = copyToPlainUint8Array(chunk)
    entryBytes = nextEntry
    budget.decompressedBytes += chunkLen
    crc.update(plain)
    return plain
  }

  function verifyEof() {
    if (entryBytes !== uncompressedSize) {
      throw fail('ERR_ZIP_SIZE_MISMATCH', offset, entryIndex)
    }
    if (crc.digest() !== expectedCrc32) {
      throw fail('ERR_ZIP_CRC_MISMATCH', offset, entryIndex)
    }
  }

  /** @param {unknown} err @param {ZipErrorCode} code */
  const asZipErr = (err, code) =>
    ZipError.is(err) ? err : zipError(code, { entryIndex, offset, cause: err })

  const isDeflate = method === COMPRESSION_METHOD.DEFLATE
  /** @type {WritableStreamDefaultWriter<Uint8Array> | null} */
  let inflateWriter = null
  /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
  let inflateReader = null
  /** @type {Promise<void> | null} */
  let feedPromise = null
  /** @type {unknown} */
  let feedError = null
  /** @type {unknown} */
  let sourceError = null
  let aborted = false

  /** @param {unknown} reason */
  function cleanup(reason) {
    aborted = true
    if (inflateWriter) {
      inflateWriter.abort(reason).catch(noop)
      inflateWriter.releaseLock()
      inflateWriter = null
    }
    if (inflateReader) {
      inflateReader.cancel(reason).catch(noop)
      inflateReader.releaseLock()
      inflateReader = null
    }
  }

  return new ReadableStream({
    start(controller) {
      if (!isDeflate) return
      try {
        checkAborted(signal)
        const maxIn =
          limits.maxEntryBytes +
          Math.ceil(limits.maxEntryBytes / 65535) * 5 +
          64
        const inflate = getInflateTransform(codec, maxIn)
        inflateWriter = inflate.writable.getWriter()
        inflateReader = inflate.readable.getReader()
        const writer = inflateWriter

        feedPromise = (async () => {
          try {
            while (!aborted) {
              checkAborted(signal)
              /** @type {Uint8Array | null} */
              let chunk
              try {
                chunk = await raceSignal(nextCompressedChunk(), signal)
              } catch (err) {
                sourceError = err
                throw err
              }
              checkAborted(signal)
              if (aborted || chunk === null) break
              if (chunk.byteLength > 0) {
                await writer.write(copyToPlainUint8Array(chunk))
              }
            }
            if (!aborted) await writer.close()
          } catch (err) {
            if (!aborted) {
              feedError = err
              writer.abort(err).catch(noop)
            }
          }
        })()
        feedPromise.catch(noop)
      } catch (err) {
        cleanup(err)
        controller.error(asZipErr(err, 'ERR_ZIP_CODEC_ERROR'))
      }
    },
    async pull(controller) {
      if (isDeflate && !inflateReader) return
      try {
        checkAborted(signal)
        if (!isDeflate) {
          const chunk = await raceSignal(nextCompressedChunk(), signal)
          checkAborted(signal)
          if (chunk === null) {
            verifyEof()
            controller.close()
            return
          }
          const plain = acceptChunk(chunk)
          if (plain.byteLength > 0) controller.enqueue(plain)
          return
        }
        while (true) {
          const { value, done } = await raceSignal(
            /** @type {ReadableStreamDefaultReader<Uint8Array>} */ (
              inflateReader
            ).read(),
            signal
          )
          checkAborted(signal)
          if (done) {
            if (feedPromise) await feedPromise
            if (feedError !== null) throw feedError
            verifyEof()
            inflateReader?.releaseLock()
            inflateReader = null
            inflateWriter?.releaseLock()
            inflateWriter = null
            controller.close()
            return
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(acceptChunk(value))
            return
          }
        }
      } catch (err) {
        const outErr =
          !isDeflate ||
          (sourceError !== null &&
            (err === sourceError || feedError === sourceError))
            ? (sourceError ?? err)
            : asZipErr(err, 'ERR_ZIP_CODEC_ERROR')
        cleanup(outErr)
        if (isDeflate) await onCancel?.(outErr)
        controller.error(outErr)
      }
    },
    async cancel(reason) {
      cleanup(reason)
      await onCancel?.(reason)
    },
  })
}

/**
 * @param {ReadableStream<Uint8Array>} stream
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
async function collectStream(stream) {
  const reader = stream.getReader()
  /** @type {Uint8Array[]} */
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        chunks.push(value)
        total += value.byteLength
      }
    }
    return concatBytes(chunks, total)
  } finally {
    reader.releaseLock()
  }
}

/**
 * Indexed entry in a {@link ZipArchive}.
 *
 * @implements {ZipEntry}
 */
export class ZipEntryHandle {
  /** @type {ArchiveContext} */
  #ctx
  /** @type {Uint8Array} */
  #rawName
  /** @type {number} */
  #index
  /** @type {number | null} */
  #dataOffset = null

  /**
   * @param {ArchiveContext} ctx
   * @param {number} index
   * @param {string} name
   * @param {Uint8Array} rawName
   * @param {ZipCompressionMethod} method
   * @param {number} flags
   * @param {number} entryCrc
   * @param {number} compressedSize
   * @param {number} uncompressedSize
   * @param {Date} lastModified
   * @param {string} comment
   * @param {number} externalAttributes
   * @param {number} localHeaderOffset
   * @param {boolean} isZip64
   * @param {number} boundary
   */
  constructor(
    ctx,
    index,
    name,
    rawName,
    method,
    flags,
    entryCrc,
    compressedSize,
    uncompressedSize,
    lastModified,
    comment,
    externalAttributes,
    localHeaderOffset,
    isZip64,
    boundary
  ) {
    this.#ctx = ctx
    this.#index = index
    /** @readonly */
    this.name = name
    /** @readonly */
    this.isDirectory = name.endsWith('/')
    this.#rawName = rawName
    /** @readonly */
    this.method = method
    /** @readonly */
    this.flags = flags
    /** @readonly */
    this.crc32 = entryCrc
    /** @readonly */
    this.compressedSize = compressedSize
    /** @readonly */
    this.uncompressedSize = uncompressedSize
    /** @readonly */
    this.lastModified = lastModified
    /** @readonly */
    this.comment = comment
    /** @readonly */
    this.externalAttributes = externalAttributes
    /** @readonly */
    this.localHeaderOffset = localHeaderOffset
    /** @readonly */
    this.isZip64 = isZip64
    /** @internal */
    this._boundary = boundary
  }

  /** @param {ZipEntryReadOptions | undefined} options */
  #checkUpfront(options) {
    checkAborted(options?.signal ?? this.#ctx.signal)
    checkEntryLimitsUpfront(
      this.method,
      this.compressedSize,
      this.uncompressedSize,
      this.#ctx.limits,
      this.#ctx.budget.decompressedBytes,
      this.#index,
      this.localHeaderOffset
    )
  }

  /**
   * @param {Uint8Array} hdr
   * @param {Uint8Array} varPart
   * @param {Uint8Array | null} ddBuf
   * @returns {number}
   */
  #verifyLocalBuffers(hdr, varPart, ddBuf) {
    const {
      localHeaderOffset: off,
      compressedSize: comp,
      uncompressedSize: uncomp,
      crc32: expectedCrc,
      flags,
      method,
      _boundary: boundary,
    } = this
    const idx = this.#index
    if (readU32(hdr, 0) !== SIG_LOCAL_FILE_HEADER) throw fail(E_INV, off, idx)

    const lfhFlags = readU16(hdr, 6)
    const lfhMethod = readU16(hdr, 8)
    const lfhCrc = readU32(hdr, 14)
    let lfhComp = readU32(hdr, 18)
    let lfhUncomp = readU32(hdr, 22)
    const lfhNameLen = readU16(hdr, 26)
    const lfhExtraLen = readU16(hdr, 28)

    if (
      lfhMethod !== method ||
      (lfhFlags & ~0x0006) !== (flags & ~0x0006) ||
      lfhNameLen !== this.#rawName.byteLength
    ) {
      throw fail(E_MISMATCH, off, idx)
    }

    const dataOffset = off + LFH_LEN + lfhNameLen + lfhExtraLen
    if (dataOffset + comp > boundary) throw fail(E_OVERLAP, off, idx)

    const lfhName = varPart.subarray(0, lfhNameLen)
    if (!bytesEqual(lfhName, this.#rawName)) throw fail(E_MISMATCH, off, idx)

    const extra =
      lfhExtraLen > 0
        ? parseExtraFields(
            varPart,
            lfhNameLen,
            lfhExtraLen,
            true,
            (lfhUncomp === UINT32_MAX ? 1 : 0) |
              (lfhComp === UINT32_MAX ? 2 : 0),
            lfhName,
            (lfhFlags & FLAG_UTF8) !== 0,
            off
          )
        : null

    if (extra !== null) {
      lfhUncomp = extra.uncompressedSize ?? lfhUncomp
      lfhComp = extra.compressedSize ?? lfhComp
      if (
        extra.unicodeName !== null &&
        normalizeEntryName(extra.unicodeName, {
          maxNameBytes: this.#ctx.limits.maxNameBytes,
        }) !== this.name
      ) {
        throw fail(E_MISMATCH, off, idx)
      }
    }

    const isDd = (flags & FLAG_DATA_DESCRIPTOR) !== 0
    if (
      (lfhCrc !== expectedCrc && (!isDd || lfhCrc !== 0)) ||
      (lfhComp !== comp && (!isDd || lfhComp !== 0)) ||
      (lfhUncomp !== uncomp && (!isDd || lfhUncomp !== 0))
    ) {
      throw fail(E_MISMATCH, off, idx)
    }
    if (isDd) {
      const ddIsZip64 =
        (extra?.hasZip64 ?? false) || comp >= UINT32_MAX || uncomp >= UINT32_MAX
      const ddOffset = dataOffset + comp
      if (ddBuf === null || ddBuf.byteLength < (ddIsZip64 ? 20 : 12)) {
        throw fail(E_OVERLAP, off, idx)
      }
      const ddLen = verifyDataDescriptor(
        ddBuf,
        ddIsZip64,
        expectedCrc,
        comp,
        uncomp,
        ddOffset,
        idx
      )
      if (ddOffset + ddLen > boundary) throw fail(E_OVERLAP, off, idx)
    }

    this.#dataOffset = dataOffset
    return dataOffset
  }

  /**
   * @param {Uint8Array} mem
   * @param {ZipEntryReadOptions | undefined} options
   * @returns {number}
   */
  #prepareReadSync(mem, options) {
    this.#checkUpfront(options)
    if (this.#dataOffset !== null) return this.#dataOffset
    const off = this.localHeaderOffset
    const boundary = this._boundary
    if (off + LFH_LEN > boundary) throw fail(E_OVERLAP, off, this.#index)
    const hdr = mem.subarray(off, off + LFH_LEN)
    const varEnd = off + LFH_LEN + readU16(hdr, 26) + readU16(hdr, 28)
    if (varEnd > boundary) throw fail(E_OVERLAP, off, this.#index)
    const ddStart = varEnd + this.compressedSize
    const ddBuf =
      (this.flags & FLAG_DATA_DESCRIPTOR) !== 0 && ddStart <= boundary
        ? mem.subarray(ddStart, Math.min(boundary, ddStart + 24))
        : null
    return this.#verifyLocalBuffers(
      hdr,
      mem.subarray(off + LFH_LEN, varEnd),
      ddBuf
    )
  }

  /**
   * @param {ZipEntryReadOptions | undefined} options
   * @returns {Promise<number>}
   */
  async #prepareReadAsync(options) {
    this.#checkUpfront(options)
    if (this.#dataOffset !== null) return this.#dataOffset
    const src = this.#ctx.source
    const off = this.localHeaderOffset
    const boundary = this._boundary
    if (off + LFH_LEN > boundary) throw fail(E_OVERLAP, off, this.#index)
    const hdr = await src.read(off, LFH_LEN)
    const varLen = readU16(hdr, 26) + readU16(hdr, 28)
    const varEnd = off + LFH_LEN + varLen
    if (varEnd > boundary) throw fail(E_OVERLAP, off, this.#index)
    const varPart = await src.read(off + LFH_LEN, varLen)
    /** @type {Uint8Array | null} */
    let ddBuf = null
    if ((this.flags & FLAG_DATA_DESCRIPTOR) !== 0) {
      const ddStart = varEnd + this.compressedSize
      const avail = boundary - ddStart
      if (avail < 12) throw fail(E_OVERLAP, off, this.#index)
      ddBuf = await src.read(ddStart, Math.min(avail, 24))
    }
    return this.#verifyLocalBuffers(hdr, varPart, ddBuf)
  }

  /**
   * @param {Uint8Array} slice
   * @returns {Uint8Array<ArrayBuffer>}
   */
  #verifyStoreSlice(slice) {
    const off = this.localHeaderOffset
    const idx = this.#index
    if (slice.byteLength !== this.uncompressedSize) {
      throw fail('ERR_ZIP_SIZE_MISMATCH', off, idx)
    }
    if (crc32(slice) !== this.crc32) {
      throw fail('ERR_ZIP_CRC_MISMATCH', off, idx)
    }
    const { budget, limits } = this.#ctx
    if (
      budget.decompressedBytes + slice.byteLength >
      limits.maxDecompressedBytes
    ) {
      throw fail(E_LIMIT, off, idx, 'maxDecompressedBytes')
    }
    budget.decompressedBytes += slice.byteLength
    return copyToPlainUint8Array(slice)
  }

  /**
   * @internal
   * @param {Uint8Array} mem
   * @param {ZipEntryReadOptions | undefined} options
   * @returns {Uint8Array<ArrayBuffer>}
   */
  _readStoreSync(mem, options) {
    const dataOffset = this.#prepareReadSync(mem, options)
    return this.#verifyStoreSlice(
      mem.subarray(dataOffset, dataOffset + this.compressedSize)
    )
  }

  /**
   * Read and verify the full decompressed entry as a plain `Uint8Array`.
   *
   * @param {ZipEntryReadOptions} [options]
   * @returns {Promise<Uint8Array<ArrayBuffer>>}
   */
  bytes(options) {
    if (this.method === COMPRESSION_METHOD.STORE) {
      const mem = this.#ctx.source.memory
      if (mem !== null) {
        try {
          return Promise.resolve(this._readStoreSync(mem, options))
        } catch (err) {
          return Promise.reject(err)
        }
      }
      return (async () => {
        const sig = options?.signal ?? this.#ctx.signal
        checkAborted(sig)
        const dataOffset = await raceSignal(
          this.#prepareReadAsync(options),
          sig
        )
        checkAborted(sig)
        const slice = await raceSignal(
          this.#ctx.source.read(dataOffset, this.compressedSize),
          sig
        )
        checkAborted(sig)
        return this.#verifyStoreSlice(slice)
      })()
    }
    return collectStream(this.stream(options))
  }

  /**
   * Read, verify, and strictly UTF-8 decode the entry as a string.
   *
   * @param {ZipEntryReadOptions} [options]
   * @returns {Promise<string>}
   */
  async text(options) {
    return decodeUtf8Strict(
      await this.bytes(options),
      E_INV,
      this.localHeaderOffset
    )
  }

  /**
   * Stream decompressed plain `Uint8Array` chunks with live limit checks and
   * mandatory length + CRC-32 verification at EOF.
   *
   * @param {ZipEntryReadOptions} [options]
   * @returns {ReadableStream<Uint8Array<ArrayBuffer>>}
   */
  stream(options) {
    const src = this.#ctx.source
    let remaining = this.compressedSize
    let cursor = -1

    return createVerifiedEntryStream(
      this.method,
      this.compressedSize,
      this.uncompressedSize,
      this.crc32,
      this.#index,
      this.localHeaderOffset,
      this.#ctx.limits,
      this.#ctx.budget,
      options?.codec ?? this.#ctx.codec,
      options?.signal ?? this.#ctx.signal,
      async () => {
        if (cursor === -1) {
          cursor =
            src.memory === null
              ? await this.#prepareReadAsync(options)
              : this.#prepareReadSync(src.memory, options)
        }
        if (remaining <= 0) return null
        const len = Math.min(remaining, READ_CHUNK)
        const chunk =
          src.memory === null
            ? await src.read(cursor, len)
            : src.memory.subarray(cursor, cursor + len)
        cursor += len
        remaining -= len
        return chunk
      }
    )
  }
}

/**
 * Indexed ZIP archive returned by {@link openZip}.
 *
 * @implements {ZipArchive}
 */
export class ZipArchiveHandle {
  /** @type {Map<string, ZipEntry>} */
  #byName

  /**
   * @param {ZipEntryHandle[]} entries
   * @param {Map<string, ZipEntry>} byName
   * @param {string} comment
   * @param {number} size
   * @param {boolean} isZip64
   * @param {Uint8Array | null} memory
   */
  constructor(entries, byName, comment, size, isZip64, memory) {
    /** @type {readonly ZipEntry[]} */
    this.entries = Object.freeze(entries)
    this.#byName = byName
    this.comment = comment
    this.size = size
    this.isZip64 = isZip64
    /** @internal */
    this._memory = memory
  }

  /** @param {string} name */
  get(name) {
    return this.#byName.get(name)
  }

  /** @param {string} name */
  has(name) {
    return this.#byName.has(name)
  }

  /** @returns {IterableIterator<ZipEntry>} */
  [Symbol.iterator]() {
    return this.entries[Symbol.iterator]()
  }
}

export { ZipArchiveHandle as ZipArchive, ZipEntryHandle as ZipEntry }

/**
 * @param {AdaptedSource} adapted
 * @param {ParsedEocd} eocd
 * @param {Uint8Array} cdBytes
 * @param {ZipLimits} limits
 * @param {ZipCodec} codec
 * @param {boolean} allowCaseCollisions
 * @param {boolean} strictUtf8
 * @param {AbortSignal | undefined} signal
 * @returns {ZipArchiveHandle}
 */
function buildArchiveFromCd(
  adapted,
  eocd,
  cdBytes,
  limits,
  codec,
  allowCaseCollisions,
  strictUtf8,
  signal
) {
  /** @type {ArchiveContext} */
  const ctx = {
    source: adapted,
    limits,
    budget: { decompressedBytes: 0 },
    codec,
    signal,
  }
  const tracker = new EntryNameTracker(allowCaseCollisions)
  /** @type {ZipEntryHandle[]} */
  const entries = new Array(eocd.totalEntries)
  /** @type {{ entry: ZipEntryHandle, index: number, minSpan: number }[]} */
  const spans = new Array(eocd.totalEntries)
  /** @type {Map<string, ZipEntry>} */
  const byName = new Map()
  let pos = 0

  for (let i = 0; i < eocd.totalEntries; i++) {
    const off = eocd.cdOffset + pos
    if (pos + CDFH_LEN > cdBytes.byteLength) throw fail(E_TRUNC, off, i)
    if (readU32(cdBytes, pos) !== SIG_CENTRAL_DIR_HEADER) {
      throw fail(E_INV, off, i)
    }

    const flags = readU16(cdBytes, pos + 8)
    const method = validateFlagsAndMethod(
      flags,
      readU16(cdBytes, pos + 10),
      off,
      i
    )
    const nameLen = readU16(cdBytes, pos + 28)
    const extraLen = readU16(cdBytes, pos + 30)
    const commentLen = readU16(cdBytes, pos + 32)
    if (nameLen > limits.maxNameBytes) {
      throw fail(E_LIMIT, off, i, 'maxNameBytes')
    }
    if (commentLen > limits.maxCommentBytes) {
      throw fail(E_LIMIT, off, i, 'maxCommentBytes')
    }

    const varStart = pos + CDFH_LEN
    const entryEnd = varStart + nameLen + extraLen + commentLen
    if (entryEnd > cdBytes.byteLength) throw fail(E_TRUNC, off, i)

    const rawName = cdBytes.subarray(varStart, varStart + nameLen)
    const resolved = resolveHeaderFields(
      false,
      cdBytes,
      pos + 8,
      method,
      flags,
      rawName,
      cdBytes,
      varStart + nameLen,
      extraLen,
      limits,
      strictUtf8,
      tracker,
      off,
      i
    )

    const comment =
      commentLen === 0
        ? ''
        : decodeZipString(
            cdBytes.subarray(varStart + nameLen + extraLen, entryEnd),
            resolved.isUtf8,
            strictUtf8,
            E_INV,
            off
          )

    const handle = new ZipEntryHandle(
      ctx,
      i,
      resolved.name,
      rawName,
      method,
      flags,
      readU32(cdBytes, pos + 16),
      resolved.compressedSize,
      resolved.uncompressedSize,
      resolved.lastModified,
      comment,
      readU32(cdBytes, pos + 38),
      resolved.localHeaderOffset,
      resolved.isZip64,
      eocd.cdOffset
    )
    entries[i] = handle
    byName.set(handle.name, handle)
    const minDd =
      (flags & FLAG_DATA_DESCRIPTOR) === 0
        ? 0
        : resolved.compressedSize >= UINT32_MAX ||
            resolved.uncompressedSize >= UINT32_MAX
          ? 20
          : 12
    spans[i] = {
      entry: handle,
      index: i,
      minSpan: LFH_LEN + nameLen + resolved.compressedSize + minDd,
    }
    pos = entryEnd
  }

  if (pos !== cdBytes.byteLength) throw fail(E_INV, eocd.cdOffset + pos)

  if (spans.length > 0) {
    spans.sort((a, b) => a.entry.localHeaderOffset - b.entry.localHeaderOffset)

    for (let i = 0; i < spans.length; i++) {
      const s = spans[i]
      const off = s.entry.localHeaderOffset
      const nextBoundary =
        i + 1 < spans.length
          ? spans[i + 1].entry.localHeaderOffset
          : eocd.cdOffset
      if (off < 0 || off >= nextBoundary || off + s.minSpan > nextBoundary) {
        throw fail(E_OVERLAP, off, s.index)
      }
      s.entry._boundary = nextBoundary
    }
  }

  return new ZipArchiveHandle(
    entries,
    byName,
    eocd.comment,
    adapted.size,
    eocd.isZip64,
    adapted.memory
  )
}

/**
 * Open and index a ZIP archive via its Central Directory without unpacking
 * entry payloads. Runs synchronously inside a single resolved Promise when
 * backed by an in-memory `Uint8Array` or `ArrayBuffer`.
 *
 * @param {ZipReadSource} source
 * @param {ZipReadOptions} [options]
 * @returns {Promise<ZipArchiveHandle>}
 */
export async function openZip(source, options) {
  const signal = options?.signal
  checkAborted(signal)

  const limits = resolveLimits(options?.limits)
  const codec = options?.codec ?? defaultZipCodec
  const allowCaseCollisions = options?.allowCaseCollisions ?? false
  const strictUtf8 = options?.strictUtf8 ?? false
  const adapted = adaptReadSource(source)

  const eocd = await raceSignal(parseEocd(adapted, limits, strictUtf8), signal)
  checkAborted(signal)
  const cdBytes =
    eocd.cdSize === 0
      ? new Uint8Array(0)
      : adapted.memory === null
        ? await raceSignal(adapted.read(eocd.cdOffset, eocd.cdSize), signal)
        : adapted.memory.subarray(eocd.cdOffset, eocd.cdOffset + eocd.cdSize)
  checkAborted(signal)
  return buildArchiveFromCd(
    adapted,
    eocd,
    cdBytes,
    limits,
    codec,
    allowCaseCollisions,
    strictUtf8,
    signal
  )
}

/**
 * Unpack all entries from a ZIP archive into a prototype-safe record mapping
 * entry names to plain `Uint8Array` payloads.
 *
 * @param {ZipReadSource} source
 * @param {ZipReadOptions} [options]
 * @returns {Promise<Record<string, Uint8Array<ArrayBuffer>>>}
 */
export async function unzip(source, options) {
  const limits = resolveLimits(options?.limits)
  const archive = await openZip(source, options)

  let declaredTotal = 0
  for (const entry of archive.entries) {
    declaredTotal += entry.uncompressedSize
    if (declaredTotal > limits.maxDecompressedBytes) {
      throw fail(
        E_LIMIT,
        entry.localHeaderOffset,
        undefined,
        'maxDecompressedBytes'
      )
    }
  }

  /** @type {Record<string, Uint8Array<ArrayBuffer>>} */
  const out = {}
  const mem = archive._memory
  const entryOpts = options?.signal ? { signal: options.signal } : undefined
  for (const entry of archive.entries) {
    const bytes =
      mem !== null && entry.method === COMPRESSION_METHOD.STORE
        ? /** @type {ZipEntryHandle} */ (entry)._readStoreSync(mem, entryOpts)
        : await entry.bytes(entryOpts)
    setSafeProp(out, entry.name, bytes)
  }
  return out
}

/**
 * Forward-only streaming ZIP reader operating in `O(chunk)` memory.
 *
 * Fails fast with `ZipError('ERR_ZIP_UNSUPPORTED_STREAM_DESCRIPTOR')` on bit-3
 * unknown-length entries instead of buffering an unbounded archive.
 *
 * @param {ZipStreamSource} source
 * @param {ZipReadOptions} [options]
 * @returns {AsyncGenerator<ZipStreamEntry, void, void>}
 */
export async function* readZipStream(source, options) {
  const signal = options?.signal
  checkAborted(signal)

  const limits = resolveLimits(options?.limits)
  const codec = options?.codec ?? defaultZipCodec
  const strictUtf8 = options?.strictUtf8 ?? false

  const abortGate = new AbortGate()
  /** @type {Uint8Array | null} */
  let buf = ArrayBuffer.isView(source) ? asPlainView(source) : null
  let puller = ArrayBuffer.isView(source)
    ? null
    : openPullSource(source, abortGate)
  let bufPos = 0
  let eof = buf !== null
  let bytesRead = 0

  /**
   * @param {number} maxLen
   * @returns {Promise<Uint8Array | null>}
   */
  async function readUpTo(maxLen) {
    if (abortGate.error !== null) throw abortGate.error
    if (maxLen <= 0) return new Uint8Array(0)
    while (buf === null || bufPos >= buf.byteLength) {
      if (abortGate.error !== null) throw abortGate.error
      if (eof || puller === null) return null
      const res = await puller.next()
      if (res.done) {
        eof = true
        return null
      }
      const view = asPlainView(res.value)
      if (view.byteLength > 0) {
        buf = view
        bufPos = 0
      }
    }
    const take = Math.min(buf.byteLength - bufPos, maxLen)
    const slice = buf.subarray(bufPos, bufPos + take)
    bufPos += take
    bytesRead += take
    if (bufPos >= buf.byteLength) {
      buf = null
      bufPos = 0
    }
    return slice
  }

  /**
   * @param {number} length
   * @returns {Promise<Uint8Array>}
   */
  async function readExact(length) {
    if (length === 0) return new Uint8Array(0)
    const first = await readUpTo(length)
    if (first === null) throw fail(E_TRUNC, bytesRead)
    if (first.byteLength === length) return first
    const out = new Uint8Array(length)
    out.set(first, 0)
    let filled = first.byteLength
    while (filled < length) {
      const next = await readUpTo(length - filled)
      if (next === null) throw fail(E_TRUNC, bytesRead)
      out.set(next, filled)
      filled += next.byteLength
    }
    return out
  }

  const onAbort = () => {
    if (abortGate.error !== null) return
    const err = zipError('ERR_ZIP_ABORTED', { cause: signal?.reason })
    buf = null
    eof = true
    abortGate.trigger(err)
    puller?.close(err)
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  const tracker = new EntryNameTracker(options?.allowCaseCollisions ?? false)
  const budget = { decompressedBytes: 0 }
  let entryIndex = 0

  try {
    while (true) {
      checkAborted(signal)
      const off = bytesRead
      const sig = readU32(await readExact(4), 0)

      if (
        sig === SIG_CENTRAL_DIR_HEADER ||
        sig === SIG_EOCD ||
        sig === SIG_EOCD64
      ) {
        break
      }
      if (sig !== SIG_LOCAL_FILE_HEADER) throw fail(E_INV, off, entryIndex)
      if (entryIndex + 1 > limits.maxEntries) {
        throw fail(E_LIMIT, off, entryIndex, 'maxEntries')
      }

      const hdr = copyToPlainUint8Array(await readExact(LFH_LEN - 4))
      const flags = readU16(hdr, 2)
      const method = validateFlagsAndMethod(
        flags,
        readU16(hdr, 4),
        off,
        entryIndex
      )
      if ((flags & FLAG_DATA_DESCRIPTOR) !== 0) {
        throw fail('ERR_ZIP_UNSUPPORTED_STREAM_DESCRIPTOR', off, entryIndex)
      }
      const expectedCrc = readU32(hdr, 10)
      const nameLen = readU16(hdr, 22)
      const extraLen = readU16(hdr, 24)
      if (nameLen > limits.maxNameBytes) {
        throw fail(E_LIMIT, off, entryIndex, 'maxNameBytes')
      }

      const rawName = copyToPlainUint8Array(await readExact(nameLen))
      const extraBytes =
        extraLen > 0 ? await readExact(extraLen) : new Uint8Array(0)

      const resolved = resolveHeaderFields(
        true,
        hdr,
        2,
        method,
        flags,
        rawName,
        extraBytes,
        0,
        extraLen,
        limits,
        strictUtf8,
        tracker,
        off,
        entryIndex
      )

      const idx = entryIndex++
      /** @type {'unread' | 'streaming' | 'consumed'} */
      let state = 'unread'
      const getState = () => state
      let remaining = resolved.compressedSize
      /** @type {Promise<void> | null} */
      let inFlightRead = null
      /** @type {Promise<void> | null} */
      let drainPromise = null

      const openStream = (
        /** @type {ZipEntryReadOptions | undefined} */ entryOpts
      ) => {
        if (state !== 'unread' || drainPromise !== null) {
          throw fail(E_STATE, off, idx)
        }
        checkAborted(entryOpts?.signal ?? signal)
        checkEntryLimitsUpfront(
          method,
          resolved.compressedSize,
          resolved.uncompressedSize,
          limits,
          budget.decompressedBytes,
          idx,
          off
        )
        state = 'streaming'

        return createVerifiedEntryStream(
          method,
          resolved.compressedSize,
          resolved.uncompressedSize,
          expectedCrc,
          idx,
          off,
          limits,
          budget,
          entryOpts?.codec ?? codec,
          entryOpts?.signal ?? signal,
          async () => {
            if (remaining <= 0) {
              state = 'consumed'
              return null
            }
            const readP = readUpTo(Math.min(remaining, READ_CHUNK))
            const settled = readP.then((chunk) => {
              if (chunk !== null) {
                remaining -= chunk.byteLength
                if (remaining === 0) state = 'consumed'
              }
            }, noop)
            inFlightRead = settled
            try {
              const chunk = await readP
              if (chunk === null) throw fail(E_TRUNC, bytesRead, idx)
              await settled
              return chunk
            } finally {
              if (inFlightRead === settled) inFlightRead = null
            }
          },
          async () => {
            if (inFlightRead !== null) await inFlightRead
            state = remaining === 0 ? 'consumed' : 'unread'
          }
        )
      }

      const drain = () => {
        if (drainPromise !== null) return drainPromise
        if (state === 'consumed') return Promise.resolve()
        if (state === 'streaming') {
          return Promise.reject(fail(E_STATE, off, idx))
        }
        drainPromise = (async () => {
          if (inFlightRead !== null) await inFlightRead
          const cur = getState()
          if (cur === 'consumed') return
          if (cur === 'streaming') throw fail(E_STATE, off, idx)
          while (remaining > 0) {
            const chunk = await readUpTo(remaining)
            if (chunk === null) throw fail(E_TRUNC, bytesRead)
            remaining -= chunk.byteLength
          }
          state = 'consumed'
        })()
        return drainPromise
      }

      yield {
        name: resolved.name,
        isDirectory: resolved.name.endsWith('/'),
        method,
        flags,
        crc32: expectedCrc,
        compressedSize: resolved.compressedSize,
        uncompressedSize: resolved.uncompressedSize,
        lastModified: resolved.lastModified,
        isZip64: resolved.isZip64,
        stream: openStream,
        bytes: (entryOpts) => collectStream(openStream(entryOpts)),
        async text(entryOpts) {
          return decodeUtf8Strict(
            await collectStream(openStream(entryOpts)),
            E_INV,
            off
          )
        },
        drain,
      }

      if (drainPromise === null) {
        const afterState = getState()
        if (afterState === 'streaming') throw fail(E_STATE, off, idx)
        if (afterState === 'unread') await drain()
      } else {
        await drainPromise
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    buf = null
    eof = true
    const p = puller
    puller = null
    if (p !== null) await p.close(abortGate.error ?? undefined)
  }
}

export { normalizeEntryName, ZipError }
