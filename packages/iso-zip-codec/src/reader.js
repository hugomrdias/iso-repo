/**
 * Central-directory indexed ZIP64 reader (`openZip`, `unzip`) and forward-only
 * streaming reader (`readZipStream`) with mandatory security limits, Zip Slip
 * defense, header & data-descriptor cross-checking, overlap detection, and
 * CRC-32 verification.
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
 * Compact error helper for reader bounds and format checks.
 *
 * @param {ZipErrorCode} code
 * @param {number} [offset]
 * @param {number} [entryIndex]
 * @param {keyof ZipLimits} [limit]
 * @returns {ZipError}
 */
function fail(code, offset, entryIndex, limit) {
  return zipError(code, { offset, entryIndex, limit })
}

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
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    return {
      size: source.size,
      memory: null,
      async read(offset, length) {
        if (length === 0) return new Uint8Array(0)
        const view = new Uint8Array(
          await source.slice(offset, offset + length).arrayBuffer()
        )
        if (view.byteLength < length) throw fail(E_TRUNC, offset)
        return view
      },
    }
  }
  if (
    typeof source === 'object' &&
    source !== null &&
    'read' in source &&
    typeof source.size === 'number' &&
    Number.isInteger(source.size) &&
    source.size >= 0 &&
    typeof source.read === 'function'
  ) {
    const ra = /** @type {ZipRandomAccessSource} */ (source)
    return {
      size: ra.size,
      memory: null,
      async read(offset, length) {
        if (length === 0) return new Uint8Array(0)
        if (offset < 0 || offset + length > ra.size) throw fail(E_TRUNC, offset)
        const chunk = asPlainView(await ra.read(offset, length))
        if (chunk.byteLength < length) throw fail(E_TRUNC, offset)
        return copyToPlainUint8Array(
          chunk.byteLength === length ? chunk : chunk.subarray(0, length)
        )
      },
    }
  }
  throw zipError('ERR_ZIP_INVALID_OPTIONS')
}

/**
 * @param {AdaptedSource} source
 * @param {number} offset
 * @param {number} length
 * @returns {Uint8Array | Promise<Uint8Array>}
 */
function readRange(source, offset, length) {
  return source.memory === null
    ? source.read(offset, length)
    : source.memory.subarray(offset, offset + length)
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
 * @param {boolean} needUncomp
 * @param {boolean} needComp
 * @param {boolean} needOffset
 * @param {boolean} needDisk
 * @param {Uint8Array} rawName
 * @param {boolean} isUtf8
 * @param {number} off
 */
function parseExtraFields(
  buf,
  start,
  length,
  isLocal,
  needUncomp,
  needComp,
  needOffset,
  needDisk,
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
      if (isLocal) {
        if (needUncomp && needComp) {
          uncompressedSize = readZ64(zPos, zEnd)
          compressedSize = readZ64(zPos + 8, zEnd)
        } else if (needUncomp || needComp) {
          if (zPos + 16 <= zEnd) {
            uncompressedSize = readZ64(zPos, zEnd)
            compressedSize = readZ64(zPos + 8, zEnd)
          } else {
            const val = readZ64(zPos, zEnd)
            if (needUncomp) uncompressedSize = val
            else compressedSize = val
          }
        }
      } else {
        if (needUncomp) {
          uncompressedSize = readZ64(zPos, zEnd)
          zPos += 8
        }
        if (needComp) {
          compressedSize = readZ64(zPos, zEnd)
          zPos += 8
        }
        if (needOffset) {
          localHeaderOffset = readZ64(zPos, zEnd)
          zPos += 8
        }
        if (needDisk) {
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
 * Resolve ZIP64 fields, STORE invariant, and validated entry name shared by
 * both `openZip` and `readZipStream`.
 *
 * @param {object} p
 * @param {boolean} p.isLocal
 * @param {ZipCompressionMethod} p.method
 * @param {number} p.flags
 * @param {number} p.rawComp
 * @param {number} p.rawUncomp
 * @param {number} p.rawOffset
 * @param {number} p.rawDisk
 * @param {Uint8Array} p.rawName
 * @param {Uint8Array} p.extraBuf
 * @param {number} p.extraStart
 * @param {number} p.extraLen
 * @param {number} p.dosDate
 * @param {number} p.dosTime
 * @param {boolean} p.strictUtf8
 * @param {ZipLimits} p.limits
 * @param {EntryNameTracker} p.tracker
 * @param {number} p.offset
 * @param {number} p.entryIndex
 */
function resolveHeaderFields(p) {
  const isUtf8 = (p.flags & FLAG_UTF8) !== 0
  const needUncomp = p.rawUncomp === UINT32_MAX
  const needComp = p.rawComp === UINT32_MAX
  const needOffset = !p.isLocal && p.rawOffset === UINT32_MAX
  const needDisk = !p.isLocal && p.rawDisk === UINT16_MAX

  const extra =
    p.extraLen > 0
      ? parseExtraFields(
          p.extraBuf,
          p.extraStart,
          p.extraLen,
          p.isLocal,
          needUncomp,
          needComp,
          needOffset,
          needDisk,
          p.rawName,
          isUtf8,
          p.offset
        )
      : null

  /** @param {boolean} need @param {number} raw @param {number | undefined} val */
  const req64 = (need, raw, val) => {
    if (!need) return raw
    if (val === undefined) throw fail(E_INV, p.offset, p.entryIndex)
    return val
  }

  const uncompressedSize = req64(
    needUncomp,
    p.rawUncomp,
    extra?.uncompressedSize
  )
  const compressedSize = req64(needComp, p.rawComp, extra?.compressedSize)
  const localHeaderOffset = req64(
    needOffset,
    p.rawOffset,
    extra?.localHeaderOffset
  )
  const diskStart = req64(needDisk, p.rawDisk, extra?.diskNumberStart)

  if (diskStart !== 0) throw fail(E_MULTI, p.offset, p.entryIndex)
  if (
    p.method === COMPRESSION_METHOD.STORE &&
    compressedSize !== uncompressedSize
  ) {
    throw fail(E_INV, p.offset, p.entryIndex)
  }

  const name = normalizeEntryName(
    extra?.unicodeName ??
      decodeZipString(
        p.rawName,
        isUtf8,
        p.strictUtf8,
        'ERR_ZIP_INVALID_NAME',
        p.offset
      ),
    { maxNameBytes: p.limits.maxNameBytes }
  )
  p.tracker.add(name, p.entryIndex, p.offset)

  return {
    name,
    isUtf8,
    compressedSize,
    uncompressedSize,
    localHeaderOffset,
    lastModified: extra?.mtime ?? decodeDosDateTime(p.dosDate, p.dosTime),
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
 * Validate a single candidate EOCD position, returning parsed EOCD info or
 * throwing a `ZipError` if the candidate is invalid or violates limits.
 *
 * @param {AdaptedSource} source
 * @param {Uint8Array} tail
 * @param {number} tailStart
 * @param {number} eocdPos
 * @param {ZipLimits} limits
 * @param {boolean} strictUtf8
 */
async function validateEocdCandidate(
  source,
  tail,
  tailStart,
  eocdPos,
  limits,
  strictUtf8
) {
  const eocdOffset = tailStart + eocdPos
  const diskNum32 = readU16(tail, eocdPos + 4)
  const cdDisk32 = readU16(tail, eocdPos + 6)
  const diskEntries32 = readU16(tail, eocdPos + 8)
  const totalEntries32 = readU16(tail, eocdPos + 10)
  const cdSize32 = readU32(tail, eocdPos + 12)
  const cdOffset32 = readU32(tail, eocdPos + 16)
  const commentLen = readU16(tail, eocdPos + 20)

  let isZip64 = false
  let totalEntries = totalEntries32
  let cdSize = cdSize32
  let cdOffset = cdOffset32
  let cdEndLimit = eocdOffset

  // Only probe for a ZIP64 EOCD Locator when there is room between the classic
  // CD and EOCD (or a classic field uses a ZIP64 sentinel); otherwise those 20
  // bytes belong to the last CD entry's comment.
  const hasClassicSentinel =
    diskNum32 === UINT16_MAX ||
    cdDisk32 === UINT16_MAX ||
    diskEntries32 === UINT16_MAX ||
    totalEntries32 === UINT16_MAX ||
    cdSize32 === UINT32_MAX ||
    cdOffset32 === UINT32_MAX
  const hasRoomForZip64 =
    hasClassicSentinel || cdOffset32 + cdSize32 < eocdOffset

  if (hasRoomForZip64 && eocdOffset >= LOC64_LEN) {
    const locOffset = eocdOffset - LOC64_LEN
    const loc =
      eocdPos >= LOC64_LEN
        ? tail.subarray(eocdPos - LOC64_LEN, eocdPos)
        : await readRange(source, locOffset, LOC64_LEN)

    if (readU32(loc, 0) === SIG_EOCD64_LOCATOR) {
      isZip64 = true
      const eocd64Offset = readU64Safe(loc, 8, locOffset)
      if (readU32(loc, 4) !== 0 || readU32(loc, 16) > 1) {
        throw fail(E_MULTI, locOffset)
      }
      if (eocd64Offset + EOCD64_LEN > locOffset) throw fail(E_INV, eocd64Offset)

      const eocd64 = await readRange(source, eocd64Offset, EOCD64_LEN)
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
      // Cross-check every non-sentinel classic EOCD field against ZIP64 EOCD
      if (
        (diskNum32 !== UINT16_MAX && diskNum32 !== 0) ||
        (cdDisk32 !== UINT16_MAX && cdDisk32 !== 0) ||
        (diskEntries32 !== UINT16_MAX && diskEntries32 !== diskEntries64) ||
        (totalEntries32 !== UINT16_MAX && totalEntries32 !== totalEntries64) ||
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
  }

  if (!isZip64) {
    // Allow valid classic ZIPs with exactly 65,535 entries (0xffff) when no
    // ZIP64 locator is present; still reject disk/size/offset sentinels.
    if (
      diskNum32 === UINT16_MAX ||
      cdDisk32 === UINT16_MAX ||
      cdSize32 === UINT32_MAX ||
      cdOffset32 === UINT32_MAX
    ) {
      throw fail(E_INV, eocdOffset)
    }
    if (diskNum32 !== 0 || cdDisk32 !== 0 || diskEntries32 !== totalEntries32) {
      throw fail(E_MULTI, eocdOffset)
    }
  }

  // Strict geometry verification prevents fake EOCD signatures in comments
  // from hiding real entries.
  if (cdOffset + cdSize !== cdEndLimit) {
    throw fail(E_INV, cdOffset)
  }
  if (totalEntries === 0) {
    if (cdSize !== 0 || cdOffset !== 0) throw fail(E_INV, cdOffset)
  } else {
    if (cdSize < CDFH_LEN) throw fail(E_INV, cdOffset)
    const firstCdSig = await readRange(source, cdOffset, 4)
    if (readU32(firstCdSig, 0) !== SIG_CENTRAL_DIR_HEADER) {
      throw fail(E_INV, cdOffset)
    }
  }

  // Geometry is structurally valid — now enforce limits and decode comment
  if (commentLen > limits.maxCommentBytes) {
    throw fail(E_LIMIT, eocdOffset, undefined, 'maxCommentBytes')
  }
  if (totalEntries > limits.maxEntries) {
    throw fail(E_LIMIT, eocdOffset, undefined, 'maxEntries')
  }
  if (cdSize > limits.maxCentralDirectoryBytes) {
    throw fail(E_LIMIT, cdOffset, undefined, 'maxCentralDirectoryBytes')
  }

  const comment = decodeZipString(
    tail.subarray(eocdPos + EOCD_MIN, eocdPos + EOCD_MIN + commentLen),
    false,
    strictUtf8,
    E_INV,
    eocdOffset
  )

  return { isZip64, totalEntries, cdSize, cdOffset, comment }
}

/**
 * Locate and validate End of Central Directory (and ZIP64 EOCD + Locator).
 * Scans all matching candidates in the 64 KiB tail and rejects archives with
 * more than one valid EOCD candidate to block comment-embedded CD+EOCD
 * spoofing.
 *
 * @param {AdaptedSource} source
 * @param {ZipLimits} limits
 * @param {boolean} strictUtf8
 */
async function parseEocd(source, limits, strictUtf8) {
  if (source.size < EOCD_MIN) throw fail(E_INV, 0)

  const tailLen = Math.min(source.size, EOCD_MIN + UINT16_MAX)
  const tailStart = source.size - tailLen
  const tail = await readRange(source, tailStart, tailLen)

  /** @type {unknown} */
  let firstError = null
  /** @type {unknown} */
  let policyError = null
  /**
   * @type {Array<{
   *   isZip64: boolean,
   *   totalEntries: number,
   *   cdSize: number,
   *   cdOffset: number,
   *   comment: string,
   * }>}
   */
  const validCandidates = []

  for (let i = tail.byteLength - EOCD_MIN; i >= 0; i--) {
    if (
      readU32(tail, i) !== SIG_EOCD ||
      i + EOCD_MIN + readU16(tail, i + 20) !== tail.byteLength
    ) {
      continue
    }

    try {
      const candidate = await validateEocdCandidate(
        source,
        tail,
        tailStart,
        i,
        limits,
        strictUtf8
      )
      validCandidates.push(candidate)
      if (validCandidates.length > 1) {
        throw fail(E_INV, tailStart + i)
      }
    } catch (err) {
      if (validCandidates.length > 1) throw err
      if (firstError === null) firstError = err
      if (
        policyError === null &&
        ZipError.is(err) &&
        (err.code === E_LIMIT || err.code === E_MULTI)
      ) {
        policyError = err
      }
    }
  }

  if (validCandidates.length === 1) return validCandidates[0]
  if (policyError !== null) throw policyError
  if (firstError !== null) throw firstError
  throw fail(E_INV, tailStart)
}

/**
 * Validate a trailing bit-3 Data Descriptor (signed `PK\x07\x08` or unsigned,
 * 32-bit or 64-bit) against the Central Directory values and return its byte
 * length.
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
    const ddCrc = readU32(dd, base)
    if (ddCrc !== expectedCrc) return false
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
 * Compute maximum valid compressed deflate input length for `maxEntryBytes`
 * (stored-block deflate adds at most 5 bytes per 65,535-byte block).
 *
 * @param {number} maxEntryBytes
 * @returns {number}
 */
function maxDeflateInputFor(maxEntryBytes) {
  return maxEntryBytes + Math.ceil(maxEntryBytes / 65535) * 5 + 64
}

/**
 * Create a verified, limit-enforced decompression `ReadableStream`.
 *
 * @param {object} p
 * @param {ZipCompressionMethod} p.method
 * @param {number} p.compressedSize
 * @param {number} p.uncompressedSize
 * @param {number} p.expectedCrc32
 * @param {number} p.entryIndex
 * @param {number} p.offset
 * @param {ZipLimits} p.limits
 * @param {{ decompressedBytes: number }} p.budget
 * @param {ZipCodec} p.codec
 * @param {AbortSignal | undefined} p.signal
 * @param {() => Promise<Uint8Array | null>} p.nextCompressedChunk
 * @param {(reason?: unknown) => Promise<void> | void} [p.onCancel]
 * @returns {ReadableStream<Uint8Array<ArrayBuffer>>}
 */
function createVerifiedEntryStream(p) {
  const {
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
    onCancel,
  } = p

  const crc = new Crc32()
  let entryBytes = 0

  /**
   * Check byte/ratio limits BEFORE copying or allocating output buffers.
   *
   * @param {number} chunkLen
   */
  function checkChunkBudget(chunkLen) {
    const nextEntry = entryBytes + chunkLen
    const nextTotal = budget.decompressedBytes + chunkLen
    if (nextEntry > limits.maxEntryBytes) {
      throw fail(E_LIMIT, offset, entryIndex, 'maxEntryBytes')
    }
    if (nextTotal > limits.maxDecompressedBytes) {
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
  }

  /** @param {Uint8Array} plain */
  function commitChunk(plain) {
    entryBytes += plain.byteLength
    budget.decompressedBytes += plain.byteLength
    crc.update(plain)
  }

  function verifyEof() {
    if (entryBytes !== uncompressedSize) {
      throw fail('ERR_ZIP_SIZE_MISMATCH', offset, entryIndex)
    }
    if (crc.digest() !== expectedCrc32) {
      throw fail('ERR_ZIP_CRC_MISMATCH', offset, entryIndex)
    }
  }

  if (method === COMPRESSION_METHOD.STORE) {
    return new ReadableStream({
      async pull(controller) {
        try {
          checkAborted(signal)
          const chunk = await raceSignal(nextCompressedChunk(), signal)
          checkAborted(signal)
          if (chunk === null) {
            verifyEof()
            controller.close()
            return
          }
          checkChunkBudget(chunk.byteLength)
          const plain = copyToPlainUint8Array(chunk)
          commitChunk(plain)
          if (plain.byteLength > 0) controller.enqueue(plain)
        } catch (err) {
          controller.error(
            ZipError.is(err)
              ? err
              : zipError(E_INV, { entryIndex, offset, cause: err })
          )
        }
      },
      async cancel(reason) {
        await onCancel?.(reason)
      },
    })
  }

  /** @type {WritableStreamDefaultWriter<Uint8Array> | null} */
  let inflateWriter = null
  /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
  let inflateReader = null
  /** @type {Promise<void> | null} */
  let feedPromise = null
  /** @type {unknown} */
  let feedError = null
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
      try {
        checkAborted(signal)
        const inflate = getInflateTransform(
          codec,
          maxDeflateInputFor(limits.maxEntryBytes)
        )
        inflateWriter = inflate.writable.getWriter()
        inflateReader = inflate.readable.getReader()
        const writer = inflateWriter

        feedPromise = (async () => {
          try {
            while (!aborted) {
              checkAborted(signal)
              const chunk = await raceSignal(nextCompressedChunk(), signal)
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
        controller.error(
          ZipError.is(err)
            ? err
            : zipError('ERR_ZIP_CODEC_ERROR', {
                entryIndex,
                offset,
                cause: err,
              })
        )
      }
    },
    async pull(controller) {
      if (!inflateReader) return
      try {
        checkAborted(signal)
        while (true) {
          const { value, done } = await raceSignal(inflateReader.read(), signal)
          checkAborted(signal)
          if (done) {
            if (feedPromise) await feedPromise
            if (feedError !== null) throw feedError
            verifyEof()
            inflateReader.releaseLock()
            inflateReader = null
            if (inflateWriter) {
              inflateWriter.releaseLock()
              inflateWriter = null
            }
            controller.close()
            return
          }
          if (value && value.byteLength > 0) {
            checkChunkBudget(value.byteLength)
            const plain = copyToPlainUint8Array(value)
            commitChunk(plain)
            controller.enqueue(plain)
            return
          }
        }
      } catch (err) {
        const zipErr = ZipError.is(err)
          ? err
          : zipError('ERR_ZIP_CODEC_ERROR', { entryIndex, offset, cause: err })
        cleanup(zipErr)
        await onCancel?.(zipErr)
        controller.error(zipErr)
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
  /** @readonly @type {string} */
  name
  /** @readonly @type {boolean} */
  isDirectory
  /** @readonly @type {ZipCompressionMethod} */
  method
  /** @readonly @type {number} */
  flags
  /** @readonly @type {number} */
  crc32
  /** @readonly @type {number} */
  compressedSize
  /** @readonly @type {number} */
  uncompressedSize
  /** @readonly @type {Date} */
  lastModified
  /** @readonly @type {string} */
  comment
  /** @readonly @type {number} */
  externalAttributes
  /** @readonly @type {number} */
  localHeaderOffset
  /** @readonly @type {boolean} */
  isZip64

  /** @type {AdaptedSource} */
  #source
  /** @type {Uint8Array} */
  #rawName
  /** @type {number} */
  #index
  /** @type {number} */
  #nextBoundary
  /** @type {ZipLimits} */
  #limits
  /** @type {{ decompressedBytes: number }} */
  #budget
  /** @type {ZipCodec} */
  #codec
  /** @type {AbortSignal | undefined} */
  #signal
  /** @type {number | null} */
  #dataOffset = null

  /**
   * @param {AdaptedSource} source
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
   * @param {number} nextBoundary
   * @param {ZipLimits} limits
   * @param {{ decompressedBytes: number }} budget
   * @param {ZipCodec} codec
   * @param {AbortSignal | undefined} signal
   */
  constructor(
    source,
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
    nextBoundary,
    limits,
    budget,
    codec,
    signal
  ) {
    this.name = name
    this.isDirectory = name.endsWith('/')
    this.method = method
    this.flags = flags
    this.crc32 = entryCrc
    this.compressedSize = compressedSize
    this.uncompressedSize = uncompressedSize
    this.lastModified = lastModified
    this.comment = comment
    this.externalAttributes = externalAttributes
    this.localHeaderOffset = localHeaderOffset
    this.isZip64 = isZip64
    this.#source = source
    this.#rawName = rawName
    this.#index = index
    this.#nextBoundary = nextBoundary
    this.#limits = limits
    this.#budget = budget
    this.#codec = codec
    this.#signal = signal
  }

  /** @param {number} boundary */
  _setBoundary(boundary) {
    this.#nextBoundary = boundary
  }

  /** @returns {number} */
  _rawNameLen() {
    return this.#rawName.byteLength
  }

  /** @returns {number} */
  _index() {
    return this.#index
  }

  /**
   * @param {ZipEntryReadOptions | undefined} options
   * @returns {Promise<number>}
   */
  async #prepareRead(options) {
    checkAborted(options?.signal ?? this.#signal)
    checkEntryLimitsUpfront(
      this.method,
      this.compressedSize,
      this.uncompressedSize,
      this.#limits,
      this.#budget.decompressedBytes,
      this.#index,
      this.localHeaderOffset
    )
    if (this.#dataOffset !== null) return this.#dataOffset

    const off = this.localHeaderOffset
    const idx = this.#index
    if (off + LFH_LEN > this.#nextBoundary) throw fail(E_OVERLAP, off, idx)

    const hdr = await readRange(this.#source, off, LFH_LEN)
    if (readU32(hdr, 0) !== SIG_LOCAL_FILE_HEADER) throw fail(E_INV, off, idx)

    const lfhFlags = readU16(hdr, 6)
    const lfhMethod = readU16(hdr, 8)
    const lfhCrc = readU32(hdr, 14)
    let lfhComp = readU32(hdr, 18)
    let lfhUncomp = readU32(hdr, 22)
    const lfhNameLen = readU16(hdr, 26)
    const lfhExtraLen = readU16(hdr, 28)

    if (
      lfhMethod !== this.method ||
      (lfhFlags & ~0x0006) !== (this.flags & ~0x0006) ||
      lfhNameLen !== this.#rawName.byteLength
    ) {
      throw fail(E_MISMATCH, off, idx)
    }

    const dataOffset = off + LFH_LEN + lfhNameLen + lfhExtraLen
    if (dataOffset + this.compressedSize > this.#nextBoundary) {
      throw fail(E_OVERLAP, off, idx)
    }

    const varPart = await readRange(
      this.#source,
      off + LFH_LEN,
      lfhNameLen + lfhExtraLen
    )
    const lfhName = varPart.subarray(0, lfhNameLen)
    if (!bytesEqual(lfhName, this.#rawName)) throw fail(E_MISMATCH, off, idx)

    const extra =
      lfhExtraLen > 0
        ? parseExtraFields(
            varPart,
            lfhNameLen,
            lfhExtraLen,
            true,
            lfhUncomp === UINT32_MAX,
            lfhComp === UINT32_MAX,
            false,
            false,
            lfhName,
            (lfhFlags & FLAG_UTF8) !== 0,
            off
          )
        : null

    if (extra !== null) {
      if (extra.uncompressedSize !== undefined) {
        lfhUncomp = extra.uncompressedSize
      }
      if (extra.compressedSize !== undefined) lfhComp = extra.compressedSize
      // Cross-check local 0x7075 Unicode Path override against central entry name
      if (extra.unicodeName !== null) {
        const localUnicode = normalizeEntryName(extra.unicodeName, {
          maxNameBytes: this.#limits.maxNameBytes,
        })
        if (localUnicode !== this.name) throw fail(E_MISMATCH, off, idx)
      }
    }

    if ((this.flags & FLAG_DATA_DESCRIPTOR) === 0) {
      if (
        lfhCrc !== this.crc32 ||
        lfhComp !== this.compressedSize ||
        lfhUncomp !== this.uncompressedSize
      ) {
        throw fail(E_MISMATCH, off, idx)
      }
    } else {
      if (
        (lfhCrc !== 0 && lfhCrc !== this.crc32) ||
        (lfhComp !== 0 && lfhComp !== this.compressedSize) ||
        (lfhUncomp !== 0 && lfhUncomp !== this.uncompressedSize)
      ) {
        throw fail(E_MISMATCH, off, idx)
      }
      // Verify trailing bit-3 data descriptor and include it in overlap check
      const ddIsZip64 =
        (extra?.hasZip64 ?? false) ||
        this.compressedSize >= UINT32_MAX ||
        this.uncompressedSize >= UINT32_MAX
      const ddOffset = dataOffset + this.compressedSize
      const avail = this.#nextBoundary - ddOffset
      const minDdLen = ddIsZip64 ? 20 : 12
      const maxDdLen = ddIsZip64 ? 24 : 16
      if (avail < minDdLen) throw fail(E_OVERLAP, off, idx)

      const ddBuf = await readRange(
        this.#source,
        ddOffset,
        Math.min(avail, maxDdLen)
      )
      const ddLen = verifyDataDescriptor(
        ddBuf,
        ddIsZip64,
        this.crc32,
        this.compressedSize,
        this.uncompressedSize,
        ddOffset,
        idx
      )
      if (ddOffset + ddLen > this.#nextBoundary) throw fail(E_OVERLAP, off, idx)
    }

    this.#dataOffset = dataOffset
    return dataOffset
  }

  /**
   * Read and verify the full decompressed entry as a plain `Uint8Array`.
   *
   * @param {ZipEntryReadOptions} [options]
   * @returns {Promise<Uint8Array<ArrayBuffer>>}
   */
  async bytes(options) {
    const dataOffset = await this.#prepareRead(options)
    if (this.method === COMPRESSION_METHOD.STORE) {
      const slice = await readRange(
        this.#source,
        dataOffset,
        this.compressedSize
      )
      if (slice.byteLength !== this.uncompressedSize) {
        throw fail('ERR_ZIP_SIZE_MISMATCH', this.localHeaderOffset, this.#index)
      }
      if (crc32(slice) !== this.crc32) {
        throw fail('ERR_ZIP_CRC_MISMATCH', this.localHeaderOffset, this.#index)
      }
      if (
        this.#budget.decompressedBytes + slice.byteLength >
        this.#limits.maxDecompressedBytes
      ) {
        throw fail(
          E_LIMIT,
          this.localHeaderOffset,
          this.#index,
          'maxDecompressedBytes'
        )
      }
      this.#budget.decompressedBytes += slice.byteLength
      return copyToPlainUint8Array(slice)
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
    let remaining = this.compressedSize
    let cursor = -1

    return createVerifiedEntryStream({
      method: this.method,
      compressedSize: this.compressedSize,
      uncompressedSize: this.uncompressedSize,
      expectedCrc32: this.crc32,
      entryIndex: this.#index,
      offset: this.localHeaderOffset,
      limits: this.#limits,
      budget: this.#budget,
      codec: options?.codec ?? this.#codec,
      signal: options?.signal ?? this.#signal,
      nextCompressedChunk: async () => {
        if (cursor === -1) cursor = await this.#prepareRead(options)
        if (remaining <= 0) return null
        const len = Math.min(remaining, READ_CHUNK)
        const chunk = await readRange(this.#source, cursor, len)
        cursor += len
        remaining -= len
        return chunk
      },
    })
  }
}

/**
 * Indexed ZIP archive returned by {@link openZip}.
 *
 * @implements {ZipArchive}
 */
export class ZipArchiveHandle {
  /** @type {readonly ZipEntry[]} */
  entries
  /** @type {string} */
  comment
  /** @type {number} */
  size
  /** @type {boolean} */
  isZip64
  /** @type {Map<string, ZipEntry>} */
  #byName

  /**
   * @param {ZipEntry[]} entries
   * @param {Map<string, ZipEntry>} byName
   * @param {string} comment
   * @param {number} size
   * @param {boolean} isZip64
   */
  constructor(entries, byName, comment, size, isZip64) {
    this.entries = Object.freeze(entries)
    this.#byName = byName
    this.comment = comment
    this.size = size
    this.isZip64 = isZip64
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
 * Open and index a ZIP archive via its Central Directory without unpacking
 * entry payloads.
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
  const strictUtf8 = options?.strictUtf8 ?? false

  const adapted = adaptReadSource(source)
  const eocd = await parseEocd(adapted, limits, strictUtf8)
  checkAborted(signal)

  const cdBytes =
    eocd.cdSize === 0
      ? new Uint8Array(0)
      : await readRange(adapted, eocd.cdOffset, eocd.cdSize)

  const tracker = new EntryNameTracker(options?.allowCaseCollisions ?? false)
  const budget = { decompressedBytes: 0 }
  /** @type {ZipEntryHandle[]} */
  const entries = new Array(eocd.totalEntries)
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
    const resolved = resolveHeaderFields({
      isLocal: false,
      method,
      flags,
      rawComp: readU32(cdBytes, pos + 20),
      rawUncomp: readU32(cdBytes, pos + 24),
      rawOffset: readU32(cdBytes, pos + 42),
      rawDisk: readU16(cdBytes, pos + 34),
      rawName,
      extraBuf: cdBytes,
      extraStart: varStart + nameLen,
      extraLen,
      dosDate: readU16(cdBytes, pos + 14),
      dosTime: readU16(cdBytes, pos + 12),
      strictUtf8,
      limits,
      tracker,
      offset: off,
      entryIndex: i,
    })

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
      adapted,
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
      eocd.cdOffset,
      limits,
      budget,
      codec,
      signal
    )
    entries[i] = handle
    byName.set(handle.name, handle)
    pos = entryEnd
  }

  if (pos !== cdBytes.byteLength) throw fail(E_INV, eocd.cdOffset + pos)

  if (entries.length > 0) {
    const sorted = entries
      .slice()
      .sort((a, b) => a.localHeaderOffset - b.localHeaderOffset)

    for (let i = 0; i < sorted.length; i++) {
      const e = sorted[i]
      const nextBoundary =
        i + 1 < sorted.length ? sorted[i + 1].localHeaderOffset : eocd.cdOffset
      const minDd =
        (e.flags & FLAG_DATA_DESCRIPTOR) === 0
          ? 0
          : e.compressedSize >= UINT32_MAX || e.uncompressedSize >= UINT32_MAX
            ? 20
            : 12
      if (
        e.localHeaderOffset < 0 ||
        e.localHeaderOffset >= nextBoundary ||
        e.localHeaderOffset +
          LFH_LEN +
          e._rawNameLen() +
          e.compressedSize +
          minDd >
          nextBoundary
      ) {
        throw fail(E_OVERLAP, e.localHeaderOffset, e._index())
      }
      e._setBoundary(nextBoundary)
    }
  }

  return new ZipArchiveHandle(
    entries,
    byName,
    eocd.comment,
    adapted.size,
    eocd.isZip64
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
  for (const entry of archive.entries) {
    setSafeProp(out, entry.name, await entry.bytes({ signal: options?.signal }))
  }
  return out
}

/**
 * Pull-based O(chunk) byte reader over any `ZipStreamSource` with O(1)-memory
 * `AbortSignal` interruption and guaranteed stream lock release.
 */
class StreamByteReader {
  /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
  #reader = null
  /** @type {AsyncIterator<Uint8Array> | Iterator<Uint8Array> | null} */
  #iter = null
  /** @type {Uint8Array | null} */
  #buf = null
  #pos = 0
  #eof = false
  #abortGate = new AbortGate()
  /** @type {Promise<void> | null} */
  #cancelPromise = null
  bytesRead = 0

  /** @param {ZipStreamSource} source */
  constructor(source) {
    if (ArrayBuffer.isView(source)) {
      this.#buf = asPlainView(source)
      this.#eof = true
    } else if (
      typeof ReadableStream !== 'undefined' &&
      source instanceof ReadableStream
    ) {
      this.#reader = source.getReader()
    } else if (typeof source === 'object' && source !== null) {
      if (Symbol.asyncIterator in source) {
        this.#iter = source[Symbol.asyncIterator]()
      } else if (Symbol.iterator in source) {
        this.#iter = source[Symbol.iterator]()
      } else {
        throw zipError('ERR_ZIP_INVALID_OPTIONS')
      }
    } else {
      throw zipError('ERR_ZIP_INVALID_OPTIONS')
    }
  }

  #releaseReader() {
    if (this.#reader) {
      this.#reader.releaseLock()
      this.#reader = null
    }
  }

  /** @param {unknown} err */
  abort(err) {
    if (this.#abortGate.error !== null) return
    this.#buf = null
    this.#eof = true
    this.#abortGate.trigger(err)
    if (this.#reader) {
      const r = this.#reader
      this.#reader = null
      this.#cancelPromise = r
        .cancel(err)
        .catch(noop)
        .finally(() => r.releaseLock())
    }
  }

  /**
   * @param {number} maxLen
   * @returns {Promise<Uint8Array | null>}
   */
  async readUpTo(maxLen) {
    if (this.#abortGate.error !== null) throw this.#abortGate.error
    if (maxLen <= 0) return new Uint8Array(0)
    while (this.#buf === null || this.#pos >= this.#buf.byteLength) {
      if (this.#abortGate.error !== null) throw this.#abortGate.error
      if (this.#eof) return null
      const pending = this.#reader
        ? this.#reader.read()
        : this.#iter
          ? Promise.resolve(this.#iter.next())
          : null
      if (pending === null) {
        this.#eof = true
        return null
      }
      const res = await this.#abortGate.race(pending)
      if (res.done) {
        this.#eof = true
        this.#releaseReader()
        return null
      }
      const view = asPlainView(res.value)
      if (view.byteLength > 0) {
        this.#buf = view
        this.#pos = 0
      }
    }
    const take = Math.min(this.#buf.byteLength - this.#pos, maxLen)
    const slice = this.#buf.subarray(this.#pos, this.#pos + take)
    this.#pos += take
    this.bytesRead += take
    if (this.#pos >= this.#buf.byteLength) {
      this.#buf = null
      this.#pos = 0
    }
    return slice
  }

  /**
   * @param {number} length
   * @returns {Promise<Uint8Array>}
   */
  async readExact(length) {
    if (length === 0) return new Uint8Array(0)
    const first = await this.readUpTo(length)
    if (first === null) throw fail(E_TRUNC, this.bytesRead)
    if (first.byteLength === length) return first
    const out = new Uint8Array(length)
    out.set(first, 0)
    let filled = first.byteLength
    while (filled < length) {
      const next = await this.readUpTo(length - filled)
      if (next === null) throw fail(E_TRUNC, this.bytesRead)
      out.set(next, filled)
      filled += next.byteLength
    }
    return out
  }

  /** @param {number} length */
  async skipExact(length) {
    let rem = length
    while (rem > 0) {
      const chunk = await this.readUpTo(rem)
      if (chunk === null) throw fail(E_TRUNC, this.bytesRead)
      rem -= chunk.byteLength
    }
  }

  async close() {
    this.#buf = null
    this.#eof = true
    if (this.#cancelPromise !== null) {
      const cp = this.#cancelPromise
      this.#cancelPromise = null
      await cp
    }
    if (this.#reader) {
      const r = this.#reader
      this.#reader = null
      try {
        await r.cancel().catch(noop)
      } finally {
        r.releaseLock()
      }
    } else if (this.#iter && typeof this.#iter.return === 'function') {
      const ret = this.#iter.return.bind(this.#iter)
      this.#iter = null
      if (this.#abortGate.error === null) {
        try {
          await ret()
        } catch {
          // Ignore cleanup errors on iterator return
        }
      } else {
        // Do not hang behind a stalled async-generator next() on abort.
        Promise.resolve()
          .then(() => ret())
          .catch(noop)
      }
    }
  }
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

  const byteReader = new StreamByteReader(source)
  const onAbort = () => {
    byteReader.abort(zipError('ERR_ZIP_ABORTED', { cause: signal?.reason }))
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  const tracker = new EntryNameTracker(options?.allowCaseCollisions ?? false)
  const budget = { decompressedBytes: 0 }
  let entryIndex = 0

  try {
    while (true) {
      checkAborted(signal)
      const off = byteReader.bytesRead
      const sig = readU32(await byteReader.readExact(4), 0)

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

      // Extract all scalar fields before any subsequent readExact so a caller
      // that reuses a single scratch Uint8Array across stream yields cannot
      // overwrite `hdr`.
      const hdr = await byteReader.readExact(LFH_LEN - 4)
      const flags = readU16(hdr, 2)
      const rawMethod = readU16(hdr, 4)
      const dosTime = readU16(hdr, 6)
      const dosDate = readU16(hdr, 8)
      const expectedCrc = readU32(hdr, 10)
      const rawComp = readU32(hdr, 14)
      const rawUncomp = readU32(hdr, 18)
      const nameLen = readU16(hdr, 22)
      const extraLen = readU16(hdr, 24)

      const method = validateFlagsAndMethod(flags, rawMethod, off, entryIndex)
      if ((flags & FLAG_DATA_DESCRIPTOR) !== 0) {
        throw fail('ERR_ZIP_UNSUPPORTED_STREAM_DESCRIPTOR', off, entryIndex)
      }
      if (nameLen > limits.maxNameBytes) {
        throw fail(E_LIMIT, off, entryIndex, 'maxNameBytes')
      }

      const rawName = copyToPlainUint8Array(await byteReader.readExact(nameLen))
      const extraBytes =
        extraLen > 0 ? await byteReader.readExact(extraLen) : new Uint8Array(0)

      const resolved = resolveHeaderFields({
        isLocal: true,
        method,
        flags,
        rawComp,
        rawUncomp,
        rawOffset: 0,
        rawDisk: 0,
        rawName,
        extraBuf: extraBytes,
        extraStart: 0,
        extraLen,
        dosDate,
        dosTime,
        strictUtf8,
        limits,
        tracker,
        offset: off,
        entryIndex,
      })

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

        return createVerifiedEntryStream({
          method,
          compressedSize: resolved.compressedSize,
          uncompressedSize: resolved.uncompressedSize,
          expectedCrc32: expectedCrc,
          entryIndex: idx,
          offset: off,
          limits,
          budget,
          codec: entryOpts?.codec ?? codec,
          signal: entryOpts?.signal ?? signal,
          async nextCompressedChunk() {
            if (remaining <= 0) {
              state = 'consumed'
              return null
            }
            const readP = byteReader.readUpTo(Math.min(remaining, READ_CHUNK))
            const settled = readP.then(
              (chunk) => {
                if (chunk !== null) {
                  remaining -= chunk.byteLength
                  if (remaining === 0) state = 'consumed'
                }
              },
              () => {
                // Error surfaced by `await readP` below
              }
            )
            inFlightRead = settled
            try {
              const chunk = await readP
              if (chunk === null) throw fail(E_TRUNC, byteReader.bytesRead, idx)
              await settled
              return chunk
            } finally {
              if (inFlightRead === settled) inFlightRead = null
            }
          },
          async onCancel() {
            if (inFlightRead !== null) await inFlightRead
            state = remaining === 0 ? 'consumed' : 'unread'
          },
        })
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
          if (remaining > 0) {
            await byteReader.skipExact(remaining)
            remaining = 0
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
    await byteReader.close()
  }
}

export { normalizeEntryName, ZipError }
