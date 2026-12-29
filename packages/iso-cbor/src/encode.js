/**
 * Fast, deterministic, zero-dependency CBOR encoder (RFC 8949).
 *
 * @module
 */

import { CborError } from './errors.js'
import {
  compareByteRanges,
  compareByteRangesLengthFirst,
  encodeBigIntBytes,
  headLength,
  numberToFloat16,
  numberToFloat32,
  writeHead,
} from './primitives.js'
import {
  encodeUtf8,
  isAscii,
  sortObjectKeys,
  utf8Length,
  writeUtf8,
} from './utf8.js'
import { Simple, Tag } from './values.js'

/**
 * @import { EncodeOptions, FloatEncodingMode, MajorType, SortKeysMode, TagEncoder } from './types.js'
 */

const SCRATCH_SIZE = 8192
const MAX_CHUNK_SIZE = 32768
const MAX_UINT32 = 0x1_0000_0000
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn
const MIN_NEGINT64 = -0x1_0000_0000_0000_0000n // -2^64

/**
 * @typedef {object} ResolvedEncodeConfig
 * @property {SortKeysMode} sortKeys
 * @property {FloatEncodingMode} floatEncoding
 * @property {boolean} preserveNegativeZero
 * @property {boolean} allowNaN
 * @property {boolean} allowInfinity
 * @property {boolean} allowUndefined
 * @property {boolean} rejectFloats
 * @property {boolean} allowBigInt
 * @property {boolean} allowBignumTags
 * @property {boolean} allowMaps
 * @property {boolean} allowTags
 * @property {boolean} allowSimpleValues
 * @property {number} maxDepth
 * @property {TagEncoder | undefined} encodeTag
 * @property {((value: unknown) => Uint8Array | undefined) | undefined} [encodeCid]
 */

/** @type {ResolvedEncodeConfig} */
const DEFAULT_CONFIG = {
  sortKeys: 'bytewise',
  floatEncoding: 'preferred',
  preserveNegativeZero: true,
  allowNaN: true,
  allowInfinity: true,
  allowUndefined: false,
  rejectFloats: false,
  allowBigInt: true,
  allowBignumTags: true,
  allowMaps: true,
  allowTags: true,
  allowSimpleValues: true,
  maxDepth: 128,
  encodeTag: undefined,
  encodeCid: undefined,
}

/** @type {WeakMap<EncodeOptions, ResolvedEncodeConfig>} */
const configCache = new WeakMap()

/**
 * @param {EncodeOptions | undefined} options
 * @returns {ResolvedEncodeConfig}
 */
function resolveConfig(options) {
  if (options === undefined) return DEFAULT_CONFIG
  const cached = configCache.get(options)
  if (cached !== undefined) return cached
  /** @type {ResolvedEncodeConfig} */
  const cfg = {
    sortKeys: options.sortKeys ?? 'bytewise',
    floatEncoding: options.floatEncoding ?? 'preferred',
    preserveNegativeZero: options.preserveNegativeZero ?? true,
    allowNaN: options.allowNaN ?? true,
    allowInfinity: options.allowInfinity ?? true,
    allowUndefined: options.allowUndefined ?? false,
    rejectFloats: options.rejectFloats ?? false,
    allowBigInt: options.allowBigInt ?? true,
    allowBignumTags: options.allowBignumTags ?? true,
    allowMaps: options.allowMaps ?? true,
    allowTags: options.allowTags ?? true,
    allowSimpleValues: options.allowSimpleValues ?? true,
    maxDepth: options.maxDepth ?? 128,
    encodeTag: options.encodeTag,
    encodeCid: undefined,
  }
  if (Object.isFrozen(options)) {
    configCache.set(options, cfg)
  }
  return cfg
}

/**
 * @typedef {object} WriterState
 * @property {Uint8Array} buf
 * @property {DataView | null} view
 * @property {number} pos
 * @property {Uint8Array[] | null} chunks
 * @property {number} totalLen
 * @property {number} chunkSize
 * @property {boolean} usesScratch
 * @property {ResolvedEncodeConfig} cfg
 */

const sharedScratch = new Uint8Array(SCRATCH_SIZE)
const sharedView = new DataView(sharedScratch.buffer)
/** @type {WriterState} */
const sharedState = {
  buf: sharedScratch,
  view: sharedView,
  pos: 0,
  chunks: null,
  totalLen: 0,
  chunkSize: 1024,
  usesScratch: true,
  cfg: DEFAULT_CONFIG,
}
let scratchInUse = false

/**
 * Ensure at least `needed` bytes are free in `state.buf`.
 *
 * @param {WriterState} state
 * @param {number} needed
 */
function ensure(state, needed) {
  if (state.pos + needed <= state.buf.length) return
  if (state.pos > 0) {
    const piece = state.usesScratch
      ? state.buf.slice(0, state.pos)
      : state.buf.subarray(0, state.pos)
    if (state.chunks === null) {
      state.chunks = [piece]
    } else {
      state.chunks.push(piece)
    }
    state.totalLen += state.pos
  }
  const nextChunk = Math.min(state.chunkSize * 2, MAX_CHUNK_SIZE)
  const alloc = Math.max(needed, nextChunk)
  state.chunkSize = nextChunk
  state.buf = new Uint8Array(alloc)
  state.view = null
  state.pos = 0
  state.usesScratch = false
}

/**
 * Inline fast-path head writer for non-negative JS `number` arguments.
 *
 * @param {WriterState} state
 * @param {MajorType} major
 * @param {number} arg
 */
function putHeadNum(state, major, arg) {
  if (state.pos + 9 > state.buf.length) ensure(state, 9)
  const buf = state.buf
  const high = major << 5
  let p = state.pos
  if (arg < 24) {
    buf[p++] = high | arg
  } else if (arg < 0x100) {
    buf[p++] = high | 24
    buf[p++] = arg
  } else if (arg < 0x10000) {
    buf[p++] = high | 25
    buf[p++] = arg >>> 8
    buf[p++] = arg & 0xff
  } else if (arg < MAX_UINT32) {
    buf[p++] = high | 26
    buf[p++] = (arg >>> 24) & 0xff
    buf[p++] = (arg >>> 16) & 0xff
    buf[p++] = (arg >>> 8) & 0xff
    buf[p++] = arg & 0xff
  } else {
    buf[p++] = high | 27
    const hi = Math.floor(arg / MAX_UINT32)
    const lo = arg >>> 0
    buf[p++] = (hi >>> 24) & 0xff
    buf[p++] = (hi >>> 16) & 0xff
    buf[p++] = (hi >>> 8) & 0xff
    buf[p++] = hi & 0xff
    buf[p++] = (lo >>> 24) & 0xff
    buf[p++] = (lo >>> 16) & 0xff
    buf[p++] = (lo >>> 8) & 0xff
    buf[p++] = lo & 0xff
  }
  state.pos = p
}

/**
 * Write a DAG-CBOR Tag 42 CID link (`0xd8 0x2a` + bstr(`0x00 || cidBytes`))
 * directly into `state` without allocating an intermediate `0x00 || cidBytes`
 * copy.
 *
 * @param {WriterState} state
 * @param {Uint8Array} cidBytes
 */
function putCidTag(state, cidBytes) {
  const len = cidBytes.length
  const totalLen = len + 1
  if (totalLen >= 4096) {
    if (state.pos + 12 > state.buf.length) ensure(state, 12)
    state.buf[state.pos++] = 0xd8
    state.buf[state.pos++] = 42
    putHeadNum(state, 2, totalLen)
    state.buf[state.pos++] = 0x00
    if (state.pos > 0) {
      let piece
      if (state.usesScratch) {
        piece = state.buf.slice(0, state.pos)
      } else {
        piece = state.buf.subarray(0, state.pos)
        state.buf = state.buf.subarray(state.pos)
        state.view = null
      }
      if (state.chunks === null) {
        state.chunks = [piece]
      } else {
        state.chunks.push(piece)
      }
      state.totalLen += state.pos
      state.pos = 0
    }
    if (state.chunks === null) {
      state.chunks = [cidBytes]
    } else {
      state.chunks.push(cidBytes)
    }
    state.totalLen += len
    return
  }
  if (state.pos + 12 + len > state.buf.length) ensure(state, 12 + len)
  const buf = state.buf
  let p = state.pos
  buf[p++] = 0xd8
  buf[p++] = 42
  if (totalLen < 24) {
    buf[p++] = 0x40 | totalLen
  } else if (totalLen < 0x100) {
    buf[p++] = 0x58
    buf[p++] = totalLen
  } else {
    buf[p++] = 0x59
    buf[p++] = totalLen >>> 8
    buf[p++] = totalLen & 0xff
  }
  buf[p++] = 0x00
  buf.set(cidBytes, p)
  state.pos = p + len
}

/**
 * Write a raw byte string (Major Type 2).
 *
 * @param {WriterState} state
 * @param {Uint8Array} bytes
 */
function putBytes(state, bytes) {
  const len = bytes.length
  if (len >= 4096) {
    putHeadNum(state, 2, len)
    if (state.pos > 0) {
      let piece
      if (state.usesScratch) {
        piece = state.buf.slice(0, state.pos)
      } else {
        piece = state.buf.subarray(0, state.pos)
        state.buf = state.buf.subarray(state.pos)
        state.view = null
      }
      if (state.chunks === null) {
        state.chunks = [piece]
      } else {
        state.chunks.push(piece)
      }
      state.totalLen += state.pos
      state.pos = 0
    }
    if (state.chunks === null) {
      state.chunks = [bytes]
    } else {
      state.chunks.push(bytes)
    }
    state.totalLen += len
    return
  }
  if (state.pos + 9 + len > state.buf.length) ensure(state, 9 + len)
  putHeadNum(state, 2, len)
  state.buf.set(bytes, state.pos)
  state.pos += len
}

/**
 * Write a string already verified to be pure 7-bit ASCII (used for sorted ASCII
 * object keys to avoid repeating high-bit checks).
 *
 * @param {WriterState} state
 * @param {string} str
 */
function putAsciiString(state, str) {
  const len = str.length
  if (state.pos + len + 5 > state.buf.length) ensure(state, len + 5)
  const buf = state.buf
  let p = state.pos
  if (len < 24) {
    buf[p++] = 0x60 | len
  } else if (len < 256) {
    buf[p++] = 0x78
    buf[p++] = len
  } else if (len < 65536) {
    buf[p++] = 0x79
    buf[p++] = len >>> 8
    buf[p++] = len & 0xff
  } else {
    p = writeHead(buf, p, 3, len)
  }
  let i = 0
  for (; i + 3 < len; i += 4) {
    buf[p + i] = str.charCodeAt(i)
    buf[p + i + 1] = str.charCodeAt(i + 1)
    buf[p + i + 2] = str.charCodeAt(i + 2)
    buf[p + i + 3] = str.charCodeAt(i + 3)
  }
  for (; i < len; i++) {
    buf[p + i] = str.charCodeAt(i)
  }
  state.pos = p + len
}

/**
 * Write a UTF-8 text string (Major Type 3) with inline unrolled ASCII fast-path.
 *
 * @param {WriterState} state
 * @param {string} str
 */
function putString(state, str) {
  const strLen = str.length
  if (strLen === 0) {
    if (state.pos + 1 > state.buf.length) ensure(state, 1)
    state.buf[state.pos++] = 0x60
    return
  }

  if (strLen < 2048) {
    const hLen = strLen < 24 ? 1 : strLen < 256 ? 2 : 3
    if (state.pos + strLen * 3 + 5 > state.buf.length) {
      ensure(state, strLen * 3 + 5)
    }
    const buf = state.buf
    const p = state.pos
    const dataStart = p + hLen

    let i = 0
    let ascii = true
    for (; i + 3 < strLen; i += 4) {
      const a = str.charCodeAt(i)
      const b = str.charCodeAt(i + 1)
      const c = str.charCodeAt(i + 2)
      const d = str.charCodeAt(i + 3)
      if ((a | b | c | d) & 0xff80) {
        ascii = false
        break
      }
      buf[dataStart + i] = a
      buf[dataStart + i + 1] = b
      buf[dataStart + i + 2] = c
      buf[dataStart + i + 3] = d
    }
    if (ascii) {
      for (; i < strLen; i++) {
        const c = str.charCodeAt(i)
        if (c > 0x7f) {
          ascii = false
          break
        }
        buf[dataStart + i] = c
      }
    }
    if (ascii) {
      if (strLen < 24) {
        buf[p] = 0x60 | strLen
      } else if (strLen < 256) {
        buf[p] = 0x78
        buf[p + 1] = strLen
      } else {
        buf[p] = 0x79
        buf[p + 1] = strLen >>> 8
        buf[p + 2] = strLen & 0xff
      }
      state.pos = dataStart + strLen
      return
    }

    const byteLen = utf8Length(str)
    state.pos = writeHead(buf, p, 3, byteLen)
    state.pos += writeUtf8(buf, state.pos, str)
    return
  }

  const byteLen = utf8Length(str)
  ensure(state, headLength(byteLen) + byteLen)
  state.pos = writeHead(state.buf, state.pos, 3, byteLen)
  state.pos += writeUtf8(state.buf, state.pos, str)
}

/**
 * Write a JS number as integer or float according to config.
 *
 * @param {WriterState} state
 * @param {number} val
 */
function putNumber(state, val) {
  const cfg = state.cfg

  // Single-instruction int32 fast path (covers >99% of numbers).
  if ((val | 0) === val) {
    if (val > 0) {
      putHeadNum(state, 0, val)
      return
    }
    if (val < 0) {
      putHeadNum(state, 1, -val - 1)
      return
    }
    if (!cfg.preserveNegativeZero || !Object.is(val, -0)) {
      if (state.pos + 1 > state.buf.length) ensure(state, 1)
      state.buf[state.pos++] = 0x00
      return
    }
  } else if (Number.isSafeInteger(val)) {
    if (val >= 0) {
      putHeadNum(state, 0, val)
    } else {
      putHeadNum(state, 1, -val - 1)
    }
    return
  }

  if (cfg.rejectFloats) {
    throw new CborError(
      'ERR_CBOR_UNSUPPORTED_TYPE',
      'Floating-point numbers are not permitted by this CBOR profile'
    )
  }
  if (Number.isNaN(val)) {
    if (!cfg.allowNaN) {
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        'NaN is not permitted by this CBOR profile'
      )
    }
    if (cfg.floatEncoding === 'preferred') {
      ensure(state, 3)
      state.buf[state.pos++] = 0xf9
      state.buf[state.pos++] = 0x7e
      state.buf[state.pos++] = 0x00
      return
    }
  } else if (!Number.isFinite(val)) {
    if (!cfg.allowInfinity) {
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        'Infinity is not permitted by this CBOR profile'
      )
    }
    if (cfg.floatEncoding === 'preferred') {
      ensure(state, 3)
      state.buf[state.pos++] = 0xf9
      state.buf[state.pos++] = val > 0 ? 0x7c : 0xfc
      state.buf[state.pos++] = 0x00
      return
    }
  } else if (cfg.floatEncoding === 'preferred') {
    const f16 = numberToFloat16(val)
    if (f16 !== -1) {
      ensure(state, 3)
      state.buf[state.pos++] = 0xf9
      state.buf[state.pos++] = f16 >>> 8
      state.buf[state.pos++] = f16 & 0xff
      return
    }
    const f32 = numberToFloat32(val)
    if (f32 !== -1) {
      ensure(state, 5)
      state.buf[state.pos++] = 0xfa
      state.buf[state.pos++] = (f32 >>> 24) & 0xff
      state.buf[state.pos++] = (f32 >>> 16) & 0xff
      state.buf[state.pos++] = (f32 >>> 8) & 0xff
      state.buf[state.pos++] = f32 & 0xff
      return
    }
  }

  ensure(state, 9)
  state.buf[state.pos++] = 0xfb
  const view =
    state.view ??
    new DataView(state.buf.buffer, state.buf.byteOffset, state.buf.byteLength)
  state.view = view
  view.setFloat64(state.pos, val, false)
  state.pos += 8
}

/**
 * Write a JS `bigint` as Major Type 0/1 (when in 64-bit range) or Tag 2/3 bignum.
 *
 * @param {WriterState} state
 * @param {bigint} val
 */
function putBigInt(state, val) {
  const cfg = state.cfg
  if (!cfg.allowBigInt) {
    throw new CborError(
      'ERR_CBOR_UNSUPPORTED_TYPE',
      'BigInt values are not permitted by this CBOR profile'
    )
  }
  if (val >= 0n) {
    if (val <= MAX_UINT64) {
      ensure(state, 9)
      state.pos = writeHead(state.buf, state.pos, 0, val)
      return
    }
    if (!cfg.allowBignumTags) {
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        'BigInt exceeds uint64 range and bignum tags are disabled'
      )
    }
    ensure(state, 1)
    state.buf[state.pos++] = 0xc2
    putBytes(state, encodeBigIntBytes(val))
    return
  }

  if (val >= MIN_NEGINT64) {
    ensure(state, 9)
    state.pos = writeHead(state.buf, state.pos, 1, -1n - val)
    return
  }
  if (!cfg.allowBignumTags) {
    throw new CborError(
      'ERR_CBOR_UNSUPPORTED_TYPE',
      'BigInt exceeds negint64 range and bignum tags are disabled'
    )
  }
  ensure(state, 1)
  state.buf[state.pos++] = 0xc3
  putBytes(state, encodeBigIntBytes(-1n - val))
}

/**
 * Encode a JS `Map` with optional deterministic key sorting.
 *
 * @param {WriterState} state
 * @param {Map<unknown, unknown>} map
 * @param {number} depth
 */
function putMap(state, map, depth) {
  const size = map.size
  putHeadNum(state, 5, size)
  if (size === 0) return

  const sortMode = state.cfg.sortKeys
  if (sortMode === false || size === 1) {
    for (const [k, v] of map) {
      writeValue(state, k, depth)
      writeValue(state, v, depth)
    }
    return
  }

  /** @type {{ keyBytes: Uint8Array, value: unknown }[]} */
  const entries = new Array(size)
  let idx = 0
  for (const [k, v] of map) {
    entries[idx++] = {
      keyBytes: encodeInternal(k, state.cfg, depth),
      value: v,
    }
  }

  if (sortMode === 'bytewise') {
    entries.sort((a, b) =>
      compareByteRanges(
        a.keyBytes,
        0,
        a.keyBytes.length,
        b.keyBytes,
        0,
        b.keyBytes.length
      )
    )
  } else {
    entries.sort((a, b) =>
      compareByteRangesLengthFirst(
        a.keyBytes,
        0,
        a.keyBytes.length,
        b.keyBytes,
        0,
        b.keyBytes.length
      )
    )
  }

  for (let i = 0; i < size; i++) {
    const entry = entries[i]
    const kb = entry.keyBytes
    if (
      i > 0 &&
      compareByteRanges(
        entries[i - 1].keyBytes,
        0,
        entries[i - 1].keyBytes.length,
        kb,
        0,
        kb.length
      ) === 0
    ) {
      throw new CborError(
        'ERR_CBOR_DUPLICATE_KEY',
        'Map contains keys with identical CBOR encodings'
      )
    }
    ensure(state, kb.length)
    state.buf.set(kb, state.pos)
    state.pos += kb.length
    writeValue(state, entry.value, depth)
  }
}

/**
 * Recursively write a JS value into `state`.
 *
 * @param {WriterState} state
 * @param {unknown} val
 * @param {number} depth
 */
function writeValue(state, val, depth) {
  const cfg = state.cfg

  switch (typeof val) {
    case 'string':
      putString(state, val)
      return
    case 'number':
      putNumber(state, val)
      return
    case 'boolean':
      if (state.pos + 1 > state.buf.length) ensure(state, 1)
      state.buf[state.pos++] = val ? 0xf5 : 0xf4
      return
    case 'object': {
      if (val === null) {
        if (state.pos + 1 > state.buf.length) ensure(state, 1)
        state.buf[state.pos++] = 0xf6
        return
      }
      if (val instanceof Uint8Array) {
        putBytes(state, val)
        return
      }
      if (Array.isArray(val)) {
        if (depth + 1 > cfg.maxDepth) {
          throw new CborError(
            'ERR_CBOR_MAX_DEPTH',
            `CBOR encoding exceeded maximum depth of ${cfg.maxDepth}`
          )
        }
        const len = val.length
        putHeadNum(state, 4, len)
        const nextDepth = depth + 1
        for (let i = 0; i < len; i++) {
          writeValue(state, val[i], nextDepth)
        }
        return
      }
      if (cfg.encodeCid !== undefined) {
        const cidBytes = cfg.encodeCid(val)
        if (cidBytes !== undefined) {
          if (cidBytes.length === 0) {
            throw new CborError(
              'ERR_CBOR_INVALID_TAG',
              'CID link bytes must be non-empty'
            )
          }
          if (depth + 1 > cfg.maxDepth) {
            throw new CborError(
              'ERR_CBOR_MAX_DEPTH',
              `CBOR encoding exceeded maximum depth of ${cfg.maxDepth}`
            )
          }
          putCidTag(state, cidBytes)
          return
        }
      }
      if (cfg.encodeTag !== undefined) {
        const tagged = cfg.encodeTag(val)
        if (tagged !== undefined) {
          if (depth + 1 > cfg.maxDepth) {
            throw new CborError(
              'ERR_CBOR_MAX_DEPTH',
              `CBOR encoding exceeded maximum depth of ${cfg.maxDepth}`
            )
          }
          if (!Number.isSafeInteger(tagged.tag) || tagged.tag < 0) {
            throw new RangeError(
              `Invalid CBOR tag number from encodeTag: ${tagged.tag}`
            )
          }
          putHeadNum(state, 6, tagged.tag)
          writeValue(state, tagged.value, depth + 1)
          return
        }
      }
      const proto = Object.getPrototypeOf(val)
      if (proto === Object.prototype || proto === null) {
        if (depth + 1 > cfg.maxDepth) {
          throw new CborError(
            'ERR_CBOR_MAX_DEPTH',
            `CBOR encoding exceeded maximum depth of ${cfg.maxDepth}`
          )
        }
        const obj = /** @type {Record<string, unknown>} */ (val)
        const keys = Object.keys(obj)
        const len = keys.length
        let asciiKeys = cfg.sortKeys !== false && sortObjectKeys(keys)
        if (cfg.sortKeys === false && len > 1) {
          /** @type {Set<string> | null} */
          let seenNonAscii = null
          for (let i = 0; i < len; i++) {
            const k = keys[i]
            if (!isAscii(k)) {
              const utf8Bytes = encodeUtf8(k)
              let sig = ''
              for (let j = 0; j < utf8Bytes.length; j++) {
                sig += String.fromCharCode(utf8Bytes[j])
              }
              if (seenNonAscii === null) {
                seenNonAscii = new Set([sig])
              } else if (seenNonAscii.has(sig)) {
                throw new CborError(
                  'ERR_CBOR_DUPLICATE_KEY',
                  'Object contains keys with identical UTF-8 encodings'
                )
              } else {
                seenNonAscii.add(sig)
              }
            }
          }
          if (seenNonAscii === null) asciiKeys = true
        }
        putHeadNum(state, 5, len)
        const nextDepth = depth + 1
        if (asciiKeys) {
          for (let i = 0; i < len; i++) {
            const k = keys[i]
            putAsciiString(state, k)
            writeValue(state, obj[k], nextDepth)
          }
        } else {
          for (let i = 0; i < len; i++) {
            const k = keys[i]
            putString(state, k)
            writeValue(state, obj[k], nextDepth)
          }
        }
        return
      }
      if (val instanceof Map) {
        if (!cfg.allowMaps) {
          throw new CborError(
            'ERR_CBOR_UNSUPPORTED_TYPE',
            'Map instances are not permitted by this CBOR profile'
          )
        }
        if (depth + 1 > cfg.maxDepth) {
          throw new CborError(
            'ERR_CBOR_MAX_DEPTH',
            `CBOR encoding exceeded maximum depth of ${cfg.maxDepth}`
          )
        }
        putMap(state, val, depth + 1)
        return
      }
      if (val instanceof Tag) {
        if (!cfg.allowTags) {
          throw new CborError(
            'ERR_CBOR_UNSUPPORTED_TYPE',
            'Raw Tag instances are not permitted by this CBOR profile'
          )
        }
        if (depth + 1 > cfg.maxDepth) {
          throw new CborError(
            'ERR_CBOR_MAX_DEPTH',
            `CBOR encoding exceeded maximum depth of ${cfg.maxDepth}`
          )
        }
        ensure(state, 9)
        state.pos = writeHead(state.buf, state.pos, 6, val.tag)
        writeValue(state, val.value, depth + 1)
        return
      }
      if (val instanceof Simple) {
        if (!cfg.allowSimpleValues) {
          throw new CborError(
            'ERR_CBOR_UNSUPPORTED_TYPE',
            'Simple values are not permitted by this CBOR profile'
          )
        }
        if (val.value < 24) {
          ensure(state, 1)
          state.buf[state.pos++] = 0xe0 | val.value
        } else {
          ensure(state, 2)
          state.buf[state.pos++] = 0xf8
          state.buf[state.pos++] = val.value
        }
        return
      }
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        `Unsupported object type for CBOR encoding: ${val.constructor?.name ?? 'Object'}`
      )
    }
    case 'bigint':
      putBigInt(state, val)
      return
    case 'undefined':
      if (!cfg.allowUndefined) {
        throw new CborError(
          'ERR_CBOR_UNSUPPORTED_TYPE',
          'undefined is not permitted by this CBOR profile'
        )
      }
      ensure(state, 1)
      state.buf[state.pos++] = 0xf7
      return
    default:
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        `Unsupported JS type for CBOR encoding: ${typeof val}`
      )
  }
}

/**
 * Internal entry point supporting nested calls (e.g. Map key encoding) without
 * clobbering the shared scratch buffer or state object.
 *
 * @param {unknown} value
 * @param {ResolvedEncodeConfig} cfg
 * @param {number} initialDepth
 * @returns {Uint8Array}
 */
function encodeInternal(value, cfg, initialDepth) {
  const acquireScratch = !scratchInUse
  /** @type {WriterState} */
  let state
  if (acquireScratch) {
    scratchInUse = true
    state = sharedState
    state.buf = sharedScratch
    state.view = sharedView
    state.pos = 0
    state.chunks = null
    state.totalLen = 0
    state.chunkSize = 1024
    state.usesScratch = true
    state.cfg = cfg
  } else {
    state = {
      buf: new Uint8Array(1024),
      view: null,
      pos: 0,
      chunks: null,
      totalLen: 0,
      chunkSize: 1024,
      usesScratch: false,
      cfg,
    }
  }

  try {
    writeValue(state, value, initialDepth)

    if (state.chunks === null) {
      return state.usesScratch
        ? state.buf.slice(0, state.pos)
        : state.buf.subarray(0, state.pos)
    }

    const total = state.totalLen + state.pos
    const out = new Uint8Array(total)
    let offset = 0
    for (let i = 0; i < state.chunks.length; i++) {
      const c = state.chunks[i]
      out.set(c, offset)
      offset += c.length
    }
    if (state.pos > 0) {
      out.set(state.buf.subarray(0, state.pos), offset)
    }
    return out
  } finally {
    if (acquireScratch) {
      sharedState.buf = sharedScratch
      sharedState.view = sharedView
      sharedState.chunks = null
      sharedState.cfg = DEFAULT_CONFIG
      scratchInUse = false
    }
  }
}

/**
 * Internal entry point for pre-resolved configs (e.g. `iso-cbor/dag`).
 *
 * @param {unknown} value
 * @param {ResolvedEncodeConfig} cfg
 * @returns {Uint8Array}
 */
export function encodeResolved(value, cfg) {
  return encodeInternal(value, cfg, 0)
}

/**
 * Encode a JavaScript value into a bare `Uint8Array` of CBOR bytes.
 *
 * Defaults to RFC 8949 §4.2.1 Core Deterministic Encoding (`sortKeys: 'bytewise'`,
 * `floatEncoding: 'preferred'`, `preserveNegativeZero: true`).
 *
 * @param {unknown} value
 * @param {EncodeOptions} [options]
 * @returns {Uint8Array}
 */
export function encode(value, options) {
  return encodeInternal(value, resolveConfig(options), 0)
}
