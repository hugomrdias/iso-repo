/**
 * Fast, iterative, strict-by-default CBOR decoder (RFC 8949).
 *
 * Uses a pooled flat parallel container stack (zero per-container object
 * allocations, immune to JS call-stack overflow) and pure standard Web/JS APIs.
 *
 * @module
 */

import { CborError } from './errors.js'
import {
  compareByteRanges,
  compareByteRangesLengthFirst,
  decodeBigIntBytes,
  float16ToNumber,
  numberToFloat16,
  numberToFloat32,
} from './primitives.js'
import { decodeShortAscii, decodeUtf8Range, decodeUtf8Slow } from './utf8.js'
import { Simple, Tag } from './values.js'

/**
 * @import { DecodeOptions, SortKeysMode, TagDecoder } from './types.js'
 */

const MAX_UINT32 = 0x1_0000_0000
const MAX_INT32 = 0x7fff_ffff
const MIN_BIGNUM = 0x1_0000_0000_0000_0000n // 2^64

// Frame kinds on the iterative decode stack.
const FRAME_ARRAY = 1
const FRAME_MAP_OBJ = 2
const FRAME_MAP_JS = 3
const FRAME_TAG = 4

/**
 * @typedef {object} ResolvedDecodeConfig
 * @property {boolean} useMaps
 * @property {boolean} strictIntegers
 * @property {boolean} strictFloats
 * @property {boolean} requireFloat64
 * @property {boolean} rejectFloats
 * @property {boolean} rejectIntegralFloats
 * @property {boolean} rejectDuplicateKeys
 * @property {SortKeysMode} checkCanonicalOrder
 * @property {boolean} rejectInvalidUtf8
 * @property {boolean} allowIndefinite
 * @property {boolean} allowUndefined
 * @property {boolean} allowSimpleValues
 * @property {boolean} allowNaN
 * @property {boolean} allowInfinity
 * @property {boolean} allowBigInt
 * @property {boolean} decodeBignumTags
 * @property {number} maxDepth
 * @property {Record<number, TagDecoder> | undefined} tags
 * @property {((bytes: Uint8Array) => unknown) | undefined} [decodeCid]
 * @property {boolean} allowUnknownTags
 * @property {number} maxRetainedBufferRatio
 */

/** @type {ResolvedDecodeConfig} */
const DEFAULT_CONFIG = {
  useMaps: false,
  strictIntegers: true,
  strictFloats: false,
  requireFloat64: false,
  rejectFloats: false,
  rejectIntegralFloats: false,
  rejectDuplicateKeys: true,
  checkCanonicalOrder: false,
  rejectInvalidUtf8: true,
  allowIndefinite: false,
  allowUndefined: false,
  allowSimpleValues: true,
  allowNaN: true,
  allowInfinity: true,
  allowBigInt: true,
  decodeBignumTags: true,
  maxDepth: 128,
  tags: undefined,
  decodeCid: undefined,
  allowUnknownTags: true,
  maxRetainedBufferRatio: 8,
}

/** @type {WeakMap<DecodeOptions, ResolvedDecodeConfig>} */
const configCache = new WeakMap()

/**
 * @param {DecodeOptions | undefined} options
 * @returns {ResolvedDecodeConfig}
 */
function resolveConfig(options) {
  if (options === undefined) return DEFAULT_CONFIG
  const cached = configCache.get(options)
  if (cached !== undefined) return cached
  /** @type {ResolvedDecodeConfig} */
  const cfg = {
    useMaps: options.useMaps ?? false,
    strictIntegers: options.strictIntegers ?? true,
    strictFloats: options.strictFloats ?? false,
    requireFloat64: options.requireFloat64 ?? false,
    rejectFloats: options.rejectFloats ?? false,
    rejectIntegralFloats: options.rejectIntegralFloats ?? false,
    rejectDuplicateKeys: options.rejectDuplicateKeys ?? true,
    checkCanonicalOrder: options.checkCanonicalOrder ?? false,
    rejectInvalidUtf8: options.rejectInvalidUtf8 ?? true,
    allowIndefinite: options.allowIndefinite ?? false,
    allowUndefined: options.allowUndefined ?? false,
    allowSimpleValues: options.allowSimpleValues ?? true,
    allowNaN: options.allowNaN ?? true,
    allowInfinity: options.allowInfinity ?? true,
    allowBigInt: options.allowBigInt ?? true,
    decodeBignumTags: options.decodeBignumTags ?? true,
    maxDepth: options.maxDepth ?? 128,
    tags: options.tags,
    decodeCid: undefined,
    allowUnknownTags: options.allowUnknownTags ?? true,
    maxRetainedBufferRatio: options.maxRetainedBufferRatio ?? 8,
  }
  if (Object.isFrozen(options)) {
    configCache.set(options, cfg)
  }
  return cfg
}

/**
 * Flat parallel stack storage to eliminate per-container heap allocations.
 *
 * @typedef {object} StackPool
 * @property {Uint8Array} kind
 * @property {Int32Array} rem
 * @property {Int32Array} idx
 * @property {Int32Array} keyStart
 * @property {Int32Array} prevStart
 * @property {Int32Array} prevEnd
 * @property {Uint8Array} expectKey
 * @property {any[]} container
 * @property {unknown[]} pendingKey
 * @property {(Set<string> | null)[]} complexKeys
 */

/**
 * Allocate a parallel stack pool with `cap` slots.
 *
 * @param {number} cap
 * @returns {StackPool}
 */
function createStackPool(cap) {
  return {
    kind: new Uint8Array(cap),
    rem: new Int32Array(cap),
    idx: new Int32Array(cap),
    keyStart: new Int32Array(cap),
    prevStart: new Int32Array(cap),
    prevEnd: new Int32Array(cap),
    expectKey: new Uint8Array(cap),
    container: new Array(cap),
    pendingKey: new Array(cap),
    complexKeys: new Array(cap),
  }
}

/**
 * Grow a stack pool lazily when nesting depth exceeds current capacity.
 *
 * @param {StackPool} pool
 * @param {number} minCap
 */
function growStackPool(pool, minCap) {
  const newCap = Math.max(pool.kind.length * 2, minCap)
  const kind = new Uint8Array(newCap)
  kind.set(pool.kind)
  pool.kind = kind

  const rem = new Int32Array(newCap)
  rem.set(pool.rem)
  pool.rem = rem

  const idx = new Int32Array(newCap)
  idx.set(pool.idx)
  pool.idx = idx

  const keyStart = new Int32Array(newCap)
  keyStart.set(pool.keyStart)
  pool.keyStart = keyStart

  const prevStart = new Int32Array(newCap)
  prevStart.set(pool.prevStart)
  pool.prevStart = prevStart

  const prevEnd = new Int32Array(newCap)
  prevEnd.set(pool.prevEnd)
  pool.prevEnd = prevEnd

  const expectKey = new Uint8Array(newCap)
  expectKey.set(pool.expectKey)
  pool.expectKey = expectKey

  pool.container.length = newCap
  pool.pendingKey.length = newCap
  pool.complexKeys.length = newCap
}

const sharedPool = createStackPool(128)
let poolInUse = false

// Shared scratch box for cold helper calls (never read across tag callbacks).
const slowPos = { pos: 0, view: /** @type {DataView | null} */ (null) }

/**
 * Read an unsigned CBOR head argument (`info` >= 24) using `slowPos`.
 *
 * @param {Uint8Array} buf
 * @param {number} len
 * @param {number} info
 * @param {boolean} strict
 * @returns {number | bigint}
 */
function readArgSlow(buf, len, info, strict) {
  let pos = slowPos.pos
  if (info === 24) {
    if (pos + 1 > len) {
      throw new CborError('ERR_CBOR_TRUNCATED', 'Unexpected end of CBOR input')
    }
    const v = buf[pos++]
    if (strict && v < 24) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Non-minimal CBOR uint8 encoding'
      )
    }
    slowPos.pos = pos
    return v
  }
  if (info === 25) {
    if (pos + 2 > len) {
      throw new CborError('ERR_CBOR_TRUNCATED', 'Unexpected end of CBOR input')
    }
    const v = (buf[pos++] << 8) | buf[pos++]
    if (strict && v < 0x100) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Non-minimal CBOR uint16 encoding'
      )
    }
    slowPos.pos = pos
    return v
  }
  if (info === 26) {
    if (pos + 4 > len) {
      throw new CborError('ERR_CBOR_TRUNCATED', 'Unexpected end of CBOR input')
    }
    const v =
      ((buf[pos++] << 24) |
        (buf[pos++] << 16) |
        (buf[pos++] << 8) |
        buf[pos++]) >>>
      0
    if (strict && v < 0x10000) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Non-minimal CBOR uint32 encoding'
      )
    }
    slowPos.pos = pos
    return v
  }
  if (info === 27) {
    if (pos + 8 > len) {
      throw new CborError('ERR_CBOR_TRUNCATED', 'Unexpected end of CBOR input')
    }
    const hi =
      ((buf[pos++] << 24) |
        (buf[pos++] << 16) |
        (buf[pos++] << 8) |
        buf[pos++]) >>>
      0
    const lo =
      ((buf[pos++] << 24) |
        (buf[pos++] << 16) |
        (buf[pos++] << 8) |
        buf[pos++]) >>>
      0
    if (strict && hi === 0) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Non-minimal CBOR uint64 encoding'
      )
    }
    slowPos.pos = pos
    if (hi <= 0x1f_ffff) {
      return hi * MAX_UINT32 + lo
    }
    return (BigInt(hi) << 32n) | BigInt(lo)
  }
  throw new CborError(
    'ERR_CBOR_NON_CANONICAL',
    `Invalid CBOR additional info: ${info}`
  )
}

/**
 * Read a definite length argument guaranteed to fit in the remaining bytes.
 *
 * @param {Uint8Array} buf
 * @param {number} len
 * @param {number} info
 * @param {boolean} strict
 * @returns {number}
 */
function readLengthSlow(buf, len, info, strict) {
  const arg = info < 24 ? info : readArgSlow(buf, len, info, strict)
  if (typeof arg === 'bigint' || arg > len - slowPos.pos) {
    throw new CborError(
      'ERR_CBOR_TRUNCATED',
      'CBOR declared length exceeds input'
    )
  }
  return arg
}

/**
 * Read an indefinite-length byte string (`0x5f ... 0xff`) per RFC 8949 §3.2.3.
 *
 * @param {Uint8Array} buf
 * @param {number} len
 * @param {boolean} strict
 * @returns {Uint8Array}
 */
function readIndefiniteBytes(buf, len, strict) {
  /** @type {Uint8Array[]} */
  const chunks = []
  let total = 0
  for (;;) {
    if (slowPos.pos >= len) {
      throw new CborError(
        'ERR_CBOR_TRUNCATED',
        'Unexpected end of indefinite-length byte string'
      )
    }
    const b = buf[slowPos.pos++]
    if (b === 0xff) break
    if (b >>> 5 !== 2) {
      throw new CborError(
        'ERR_CBOR_INDEFINITE_LENGTH',
        'Indefinite byte string chunk must have major type 2'
      )
    }
    const chunkInfo = b & 0x1f
    if (chunkInfo === 31) {
      throw new CborError(
        'ERR_CBOR_INDEFINITE_LENGTH',
        'Nested indefinite byte string chunk is not well-formed'
      )
    }
    const chunkLen = readLengthSlow(buf, len, chunkInfo, strict)
    chunks.push(buf.subarray(slowPos.pos, slowPos.pos + chunkLen))
    slowPos.pos += chunkLen
    total += chunkLen
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset)
    offset += chunks[i].length
  }
  return out
}

/**
 * Read an indefinite-length text string (`0x7f ... 0xff`) per RFC 8949 §3.2.3.
 *
 * @param {Uint8Array} buf
 * @param {number} len
 * @param {boolean} strict
 * @param {boolean} rejectUtf8
 * @returns {string}
 */
function readIndefiniteString(buf, len, strict, rejectUtf8) {
  let out = ''
  for (;;) {
    if (slowPos.pos >= len) {
      throw new CborError(
        'ERR_CBOR_TRUNCATED',
        'Unexpected end of indefinite-length text string'
      )
    }
    const b = buf[slowPos.pos++]
    if (b === 0xff) break
    if (b >>> 5 !== 3) {
      throw new CborError(
        'ERR_CBOR_INDEFINITE_LENGTH',
        'Indefinite text string chunk must have major type 3'
      )
    }
    const chunkInfo = b & 0x1f
    if (chunkInfo === 31) {
      throw new CborError(
        'ERR_CBOR_INDEFINITE_LENGTH',
        'Nested indefinite text string chunk is not well-formed'
      )
    }
    const chunkLen = readLengthSlow(buf, len, chunkInfo, strict)
    out += decodeUtf8Range(buf, slowPos.pos, slowPos.pos + chunkLen, rejectUtf8)
    slowPos.pos += chunkLen
  }
  return out
}

/**
 * Read a slow-path plain-object map key (`kInfo >= 24`, i.e. >= 24 bytes or
 * indefinite-length text string).
 *
 * @param {Uint8Array} buf
 * @param {number} len
 * @param {number} kInfo
 * @param {ResolvedDecodeConfig} cfg
 * @returns {string}
 */
function readLongObjectKey(buf, len, kInfo, cfg) {
  if (kInfo === 31) {
    if (!cfg.allowIndefinite) {
      throw new CborError(
        'ERR_CBOR_INDEFINITE_LENGTH',
        'Indefinite-length text strings are not permitted'
      )
    }
    return readIndefiniteString(
      buf,
      len,
      cfg.strictIntegers,
      cfg.rejectInvalidUtf8
    )
  }
  const kLen = readLengthSlow(buf, len, kInfo, cfg.strictIntegers)
  const str = decodeUtf8Range(
    buf,
    slowPos.pos,
    slowPos.pos + kLen,
    cfg.rejectInvalidUtf8
  )
  slowPos.pos += kLen
  return str
}

/**
 * Convert a raw slice of bytes to a compact Latin-1 string key for duplicate
 * checking of non-primitive CBOR Map keys.
 *
 * @param {Uint8Array} buf
 * @param {number} start
 * @param {number} end
 * @returns {string}
 */
function rawKeySignature(buf, start, end) {
  let out = ''
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(buf[i])
  }
  return out
}

/**
 * Return a bare `Uint8Array` (never Node `Buffer`) for `buf[start..end]`.
 *
 * @param {Uint8Array} buf
 * @param {number} start
 * @param {number} end
 * @param {number} maxRatio
 * @returns {Uint8Array}
 */
function sliceBareUint8Array(buf, start, end, maxRatio) {
  const len = end - start
  if (len === 0) return new Uint8Array(0)
  if (maxRatio <= 0 || len * maxRatio <= buf.buffer.byteLength) {
    const copy = new Uint8Array(len)
    copy.set(buf.subarray(start, end))
    return copy
  }
  if (buf.constructor === Uint8Array) {
    return buf.subarray(start, end)
  }
  return new Uint8Array(buf.buffer, buf.byteOffset + start, len)
}

/**
 * Apply RFC 8949 tag semantics (Tag 2/3 bignums, custom handlers, or `Tag`).
 *
 * @param {number | bigint} tagNum
 * @param {unknown} value
 * @param {ResolvedDecodeConfig} cfg
 * @returns {unknown}
 */
function finalizeTag(tagNum, value, cfg) {
  if (tagNum === 42 && cfg.decodeCid !== undefined) {
    if (!(value instanceof Uint8Array) || value.length < 2) {
      throw new CborError(
        'ERR_CBOR_INVALID_TAG',
        'DAG-CBOR tag 42 must wrap a non-empty byte string with 0x00 prefix'
      )
    }
    if (value[0] !== 0x00) {
      throw new CborError(
        'ERR_CBOR_INVALID_TAG',
        'DAG-CBOR tag 42 byte string must begin with 0x00 identity multibase prefix'
      )
    }
    const cidBytes = new Uint8Array(value.length - 1)
    cidBytes.set(value.subarray(1))
    return cfg.decodeCid(cidBytes)
  }
  if (typeof tagNum === 'number' && cfg.tags !== undefined) {
    const handler = cfg.tags[tagNum]
    if (handler !== undefined) {
      return handler(value, tagNum)
    }
  }
  if (cfg.decodeBignumTags && (tagNum === 2 || tagNum === 3)) {
    if (!cfg.allowBigInt) {
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        'BigInt bignum tags are not permitted by this CBOR profile'
      )
    }
    if (!(value instanceof Uint8Array)) {
      throw new CborError(
        'ERR_CBOR_INVALID_TAG',
        `CBOR bignum tag ${tagNum} must wrap a byte string`
      )
    }
    if (cfg.strictIntegers && value.length > 0 && value[0] === 0) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        `CBOR bignum tag ${tagNum} has non-minimal leading zero bytes`
      )
    }
    const magnitude = decodeBigIntBytes(value)
    if (cfg.strictIntegers && magnitude < MIN_BIGNUM) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        `CBOR bignum tag ${tagNum} fits in a 64-bit integer`
      )
    }
    return tagNum === 2 ? magnitude : -1n - magnitude
  }
  if (!cfg.allowUnknownTags) {
    throw new CborError(
      'ERR_CBOR_INVALID_TAG',
      `Unsupported CBOR tag ${tagNum}`
    )
  }
  return new Tag(tagNum, value)
}

/**
 * Decode Major Type 7 non-boolean/null values (Simple, float16/32/64).
 *
 * @param {Uint8Array} buf
 * @param {number} len
 * @param {number} info
 * @param {ResolvedDecodeConfig} cfg
 * @returns {unknown}
 */
function readMajor7Slow(buf, len, info, cfg) {
  if (info === 23) {
    if (!cfg.allowUndefined) {
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        'CBOR undefined (simple 23) is not permitted'
      )
    }
    return undefined
  }
  if (info < 20) {
    if (!cfg.allowSimpleValues) {
      throw new CborError(
        'ERR_CBOR_INVALID_SIMPLE',
        `Unassigned CBOR simple value ${info} is not permitted by this profile`
      )
    }
    return new Simple(info)
  }
  if (info === 24) {
    if (slowPos.pos + 1 > len) {
      throw new CborError(
        'ERR_CBOR_TRUNCATED',
        'Unexpected end of CBOR simple value'
      )
    }
    const sv = buf[slowPos.pos++]
    if (sv < 32) {
      throw new CborError(
        'ERR_CBOR_INVALID_SIMPLE',
        `Non-well-formed 2-byte CBOR simple value: ${sv}`
      )
    }
    if (!cfg.allowSimpleValues) {
      throw new CborError(
        'ERR_CBOR_INVALID_SIMPLE',
        `Unassigned CBOR simple value ${sv} is not permitted by this profile`
      )
    }
    return new Simple(sv)
  }
  if (info === 25) {
    if (cfg.rejectFloats) {
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        'CBOR floats are not permitted by this profile'
      )
    }
    if (cfg.requireFloat64) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Float16 is not permitted; profile requires float64'
      )
    }
    if (slowPos.pos + 2 > len) {
      throw new CborError(
        'ERR_CBOR_TRUNCATED',
        'Unexpected end of CBOR float16'
      )
    }
    const u16 = (buf[slowPos.pos++] << 8) | buf[slowPos.pos++]
    const num = float16ToNumber(u16)
    if (Number.isNaN(num)) {
      if (!cfg.allowNaN) {
        throw new CborError(
          'ERR_CBOR_UNSUPPORTED_TYPE',
          'NaN is not permitted by this CBOR profile'
        )
      }
      if (cfg.strictFloats && u16 !== 0x7e00) {
        throw new CborError(
          'ERR_CBOR_NON_CANONICAL',
          'Non-canonical CBOR NaN encoding'
        )
      }
    } else if (!Number.isFinite(num) && !cfg.allowInfinity) {
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        'Infinity is not permitted by this CBOR profile'
      )
    } else if (cfg.rejectIntegralFloats && Number.isSafeInteger(num)) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Integral float16 is not permitted; expected an integer encoding'
      )
    }
    return num
  }
  if (info === 26) {
    if (cfg.rejectFloats) {
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        'CBOR floats are not permitted by this profile'
      )
    }
    if (cfg.requireFloat64) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Float32 is not permitted; profile requires float64'
      )
    }
    if (slowPos.pos + 4 > len) {
      throw new CborError(
        'ERR_CBOR_TRUNCATED',
        'Unexpected end of CBOR float32'
      )
    }
    const view =
      slowPos.view ?? new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    slowPos.view = view
    const num = view.getFloat32(slowPos.pos, false)
    slowPos.pos += 4
    if (Number.isNaN(num)) {
      if (!cfg.allowNaN) {
        throw new CborError(
          'ERR_CBOR_UNSUPPORTED_TYPE',
          'NaN is not permitted by this CBOR profile'
        )
      }
      if (cfg.strictFloats) {
        throw new CborError(
          'ERR_CBOR_NON_CANONICAL',
          'Non-canonical float32 NaN (must use float16 0xf97e00)'
        )
      }
    } else if (!Number.isFinite(num)) {
      if (!cfg.allowInfinity) {
        throw new CborError(
          'ERR_CBOR_UNSUPPORTED_TYPE',
          'Infinity is not permitted by this CBOR profile'
        )
      }
      if (cfg.strictFloats) {
        throw new CborError(
          'ERR_CBOR_NON_CANONICAL',
          'Non-canonical float32 Infinity (must use float16)'
        )
      }
    } else if (cfg.strictFloats && numberToFloat16(num) !== -1) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Non-minimal float32 (fits losslessly in float16)'
      )
    } else if (cfg.rejectIntegralFloats && Number.isSafeInteger(num)) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Integral float32 is not permitted; expected an integer encoding'
      )
    }
    return num
  }
  if (info === 27) {
    if (cfg.rejectFloats) {
      throw new CborError(
        'ERR_CBOR_UNSUPPORTED_TYPE',
        'CBOR floats are not permitted by this profile'
      )
    }
    if (slowPos.pos + 8 > len) {
      throw new CborError(
        'ERR_CBOR_TRUNCATED',
        'Unexpected end of CBOR float64'
      )
    }
    const view =
      slowPos.view ?? new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    slowPos.view = view
    const num = view.getFloat64(slowPos.pos, false)
    slowPos.pos += 8
    if (Number.isNaN(num)) {
      if (!cfg.allowNaN) {
        throw new CborError(
          'ERR_CBOR_UNSUPPORTED_TYPE',
          'NaN is not permitted by this CBOR profile'
        )
      }
      if (cfg.strictFloats) {
        throw new CborError(
          'ERR_CBOR_NON_CANONICAL',
          'Non-canonical float64 NaN (must use float16 0xf97e00)'
        )
      }
    } else if (!Number.isFinite(num)) {
      if (!cfg.allowInfinity) {
        throw new CborError(
          'ERR_CBOR_UNSUPPORTED_TYPE',
          'Infinity is not permitted by this CBOR profile'
        )
      }
      if (cfg.strictFloats) {
        throw new CborError(
          'ERR_CBOR_NON_CANONICAL',
          'Non-canonical float64 Infinity (must use float16)'
        )
      }
    } else if (
      cfg.strictFloats &&
      (numberToFloat16(num) !== -1 || numberToFloat32(num) !== -1)
    ) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Non-minimal float64 (fits losslessly in narrower float)'
      )
    } else if (cfg.rejectIntegralFloats && Number.isSafeInteger(num)) {
      throw new CborError(
        'ERR_CBOR_NON_CANONICAL',
        'Integral float64 is not permitted; expected an integer encoding'
      )
    }
    return num
  }
  throw new CborError(
    'ERR_CBOR_INVALID_SIMPLE',
    `Invalid CBOR simple/float additional info: ${info}`
  )
}

/**
 * Core iterative CBOR decoder. When `exact` is `true`, verifies no trailing
 * bytes remain and returns `value` directly (avoiding a tuple allocation).
 * When `exact` is `false`, returns `[value, bytesRead]`.
 *
 * @param {Uint8Array} input
 * @param {ResolvedDecodeConfig} cfg
 * @param {boolean} exact
 * @returns {any}
 */
function decodeCore(input, cfg, exact) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError('CBOR input must be a Uint8Array')
  }
  const len = input.length
  if (len === 0) {
    throw new CborError('ERR_CBOR_TRUNCATED', 'Empty CBOR input')
  }
  const strictInts = cfg.strictIntegers
  const rejectUtf8 = cfg.rejectInvalidUtf8
  const canonicalOrder = cfg.checkCanonicalOrder
  const strictObjKeys = strictInts && !cfg.allowIndefinite
  const rejectDup = cfg.rejectDuplicateKeys
  const maxDepth = cfg.maxDepth
  const maxRatio = cfg.maxRetainedBufferRatio

  const acquiredPool = !poolInUse
  if (acquiredPool) poolInUse = true
  const pool = acquiredPool ? sharedPool : createStackPool(32)

  let sKind = pool.kind
  let sRem = pool.rem
  let sIdx = pool.idx
  let sKeyStart = pool.keyStart
  let sPrevStart = pool.prevStart
  let sPrevEnd = pool.prevEnd
  let sExpectKey = pool.expectKey
  let sContainer = pool.container
  let sPendingKey = pool.pendingKey
  let sComplexKeys = pool.complexKeys

  let pos = 0
  let top = -1
  let maxTopUsed = -1
  /** @type {DataView | null} */
  let localView = null
  /** @type {unknown} */
  let value

  try {
    decodeLoop: for (;;) {
      if (pos >= len) {
        throw new CborError(
          'ERR_CBOR_TRUNCATED',
          'Unexpected end of CBOR input'
        )
      }

      const initial = input[pos]
      if (initial === 0xff) {
        if (
          top >= 0 &&
          sRem[top] === -1 &&
          (sKind[top] === FRAME_ARRAY ||
            (sKind[top] === FRAME_MAP_JS && sExpectKey[top] === 1))
        ) {
          pos++
          value = sContainer[top]
          sContainer[top] = undefined
          sPendingKey[top] = undefined
          sComplexKeys[top] = null
          top--
        } else {
          throw new CborError(
            'ERR_CBOR_INVALID_BREAK',
            'Unexpected CBOR break stop code (0xff)'
          )
        }
      } else {
        if (top >= 0 && sKind[top] === FRAME_MAP_JS && sExpectKey[top] === 1) {
          sKeyStart[top] = pos
        }
        pos++
        const major = initial >>> 5
        const info = initial & 0x1f

        switch (major) {
          case 0: {
            if (info < 24) {
              value = info
            } else if (info === 24) {
              if (pos >= len) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'Unexpected end of CBOR input'
                )
              }
              const v = input[pos++]
              if (strictInts && v < 24) {
                throw new CborError(
                  'ERR_CBOR_NON_CANONICAL',
                  'Non-minimal CBOR uint8 encoding'
                )
              }
              value = v
            } else if (info === 25) {
              if (pos + 2 > len) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'Unexpected end of CBOR input'
                )
              }
              const v = (input[pos++] << 8) | input[pos++]
              if (strictInts && v < 0x100) {
                throw new CborError(
                  'ERR_CBOR_NON_CANONICAL',
                  'Non-minimal CBOR uint16 encoding'
                )
              }
              value = v
            } else if (info === 26) {
              if (pos + 4 > len) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'Unexpected end of CBOR input'
                )
              }
              const v =
                ((input[pos++] << 24) |
                  (input[pos++] << 16) |
                  (input[pos++] << 8) |
                  input[pos++]) >>>
                0
              if (strictInts && v < 0x10000) {
                throw new CborError(
                  'ERR_CBOR_NON_CANONICAL',
                  'Non-minimal CBOR uint32 encoding'
                )
              }
              value = v
            } else {
              slowPos.pos = pos
              const arg = readArgSlow(input, len, info, strictInts)
              pos = slowPos.pos
              if (typeof arg === 'bigint' && !cfg.allowBigInt) {
                throw new CborError(
                  'ERR_CBOR_UNSUPPORTED_TYPE',
                  'CBOR integer exceeds JS safe integer range'
                )
              }
              value = arg
            }
            break
          }
          case 1: {
            if (info < 24) {
              value = -1 - info
            } else if (info === 24) {
              if (pos >= len) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'Unexpected end of CBOR input'
                )
              }
              const v = input[pos++]
              if (strictInts && v < 24) {
                throw new CborError(
                  'ERR_CBOR_NON_CANONICAL',
                  'Non-minimal CBOR uint8 encoding'
                )
              }
              value = -1 - v
            } else if (info === 25) {
              if (pos + 2 > len) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'Unexpected end of CBOR input'
                )
              }
              const v = (input[pos++] << 8) | input[pos++]
              if (strictInts && v < 0x100) {
                throw new CborError(
                  'ERR_CBOR_NON_CANONICAL',
                  'Non-minimal CBOR uint16 encoding'
                )
              }
              value = -1 - v
            } else if (info === 26) {
              if (pos + 4 > len) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'Unexpected end of CBOR input'
                )
              }
              const v =
                ((input[pos++] << 24) |
                  (input[pos++] << 16) |
                  (input[pos++] << 8) |
                  input[pos++]) >>>
                0
              if (strictInts && v < 0x10000) {
                throw new CborError(
                  'ERR_CBOR_NON_CANONICAL',
                  'Non-minimal CBOR uint32 encoding'
                )
              }
              value = -1 - v
            } else {
              slowPos.pos = pos
              const arg = readArgSlow(input, len, info, strictInts)
              pos = slowPos.pos
              if (typeof arg === 'bigint') {
                if (!cfg.allowBigInt) {
                  throw new CborError(
                    'ERR_CBOR_UNSUPPORTED_TYPE',
                    'CBOR negative integer exceeds JS safe integer range'
                  )
                }
                value = -1n - arg
              } else {
                const neg = -1 - arg
                if (neg < Number.MIN_SAFE_INTEGER) {
                  if (!cfg.allowBigInt) {
                    throw new CborError(
                      'ERR_CBOR_UNSUPPORTED_TYPE',
                      'CBOR negative integer exceeds JS safe integer range'
                    )
                  }
                  value = -1n - BigInt(arg)
                } else {
                  value = neg
                }
              }
            }
            break
          }
          case 2: {
            if (info === 31) {
              if (!cfg.allowIndefinite) {
                throw new CborError(
                  'ERR_CBOR_INDEFINITE_LENGTH',
                  'Indefinite-length byte strings are not permitted'
                )
              }
              slowPos.pos = pos
              value = readIndefiniteBytes(input, len, strictInts)
              pos = slowPos.pos
            } else {
              let byteLen
              if (info < 24) {
                byteLen = info
              } else if (info === 24) {
                if (pos >= len) {
                  throw new CborError(
                    'ERR_CBOR_TRUNCATED',
                    'Unexpected end of CBOR input'
                  )
                }
                byteLen = input[pos++]
                if (strictInts && byteLen < 24) {
                  throw new CborError(
                    'ERR_CBOR_NON_CANONICAL',
                    'Non-minimal CBOR uint8 encoding'
                  )
                }
              } else {
                slowPos.pos = pos
                byteLen = readLengthSlow(input, len, info, strictInts)
                pos = slowPos.pos
              }
              if (byteLen > len - pos) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'CBOR byte string exceeds input'
                )
              }
              value = sliceBareUint8Array(input, pos, pos + byteLen, maxRatio)
              pos += byteLen
            }
            break
          }
          case 3: {
            if (info === 31) {
              if (!cfg.allowIndefinite) {
                throw new CborError(
                  'ERR_CBOR_INDEFINITE_LENGTH',
                  'Indefinite-length text strings are not permitted'
                )
              }
              slowPos.pos = pos
              value = readIndefiniteString(input, len, strictInts, rejectUtf8)
              pos = slowPos.pos
            } else {
              let byteLen
              if (info < 24) {
                byteLen = info
              } else if (info === 24) {
                if (pos >= len) {
                  throw new CborError(
                    'ERR_CBOR_TRUNCATED',
                    'Unexpected end of CBOR input'
                  )
                }
                byteLen = input[pos++]
                if (strictInts && byteLen < 24) {
                  throw new CborError(
                    'ERR_CBOR_NON_CANONICAL',
                    'Non-minimal CBOR uint8 encoding'
                  )
                }
              } else {
                slowPos.pos = pos
                byteLen = readLengthSlow(input, len, info, strictInts)
                pos = slowPos.pos
              }
              if (byteLen > len - pos) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'CBOR text string exceeds input'
                )
              }
              if (byteLen === 0) {
                value = ''
              } else if (byteLen <= 24) {
                const fast = decodeShortAscii(input, pos, byteLen)
                value =
                  fast === null
                    ? decodeUtf8Slow(input, pos, pos + byteLen, rejectUtf8)
                    : fast
              } else {
                value = decodeUtf8Range(input, pos, pos + byteLen, rejectUtf8)
              }
              pos += byteLen
            }
            break
          }
          case 4: {
            if (top + 2 > maxDepth) {
              throw new CborError(
                'ERR_CBOR_MAX_DEPTH',
                `CBOR nesting exceeds maximum depth of ${maxDepth}`
              )
            }
            let arrLen
            if (info === 31) {
              if (!cfg.allowIndefinite) {
                throw new CborError(
                  'ERR_CBOR_INDEFINITE_LENGTH',
                  'Indefinite-length arrays are not permitted'
                )
              }
              arrLen = -1
            } else {
              if (info < 24) {
                arrLen = info
              } else {
                slowPos.pos = pos
                arrLen = readLengthSlow(input, len, info, strictInts)
                pos = slowPos.pos
              }
              if (arrLen > len - pos || arrLen > MAX_INT32) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'CBOR array length exceeds input'
                )
              }
              if (arrLen === 0) {
                value = []
                break
              }
            }
            top++
            if (top >= sKind.length) {
              growStackPool(pool, top + 1)
              sKind = pool.kind
              sRem = pool.rem
              sIdx = pool.idx
              sKeyStart = pool.keyStart
              sPrevStart = pool.prevStart
              sPrevEnd = pool.prevEnd
              sExpectKey = pool.expectKey
              sContainer = pool.container
              sPendingKey = pool.pendingKey
              sComplexKeys = pool.complexKeys
            }
            if (top > maxTopUsed) maxTopUsed = top
            sKind[top] = FRAME_ARRAY
            // Cap preallocation: nested arrays can each claim the full remaining input.
            sContainer[top] =
              arrLen === -1 || arrLen > 1024 ? [] : new Array(arrLen)
            sRem[top] = arrLen
            sIdx[top] = 0
            continue decodeLoop
          }
          case 5: {
            if (top + 2 > maxDepth) {
              throw new CborError(
                'ERR_CBOR_MAX_DEPTH',
                `CBOR nesting exceeds maximum depth of ${maxDepth}`
              )
            }
            let mapRem
            if (info === 31) {
              if (!cfg.allowIndefinite) {
                throw new CborError(
                  'ERR_CBOR_INDEFINITE_LENGTH',
                  'Indefinite-length maps are not permitted'
                )
              }
              mapRem = -1
            } else {
              let arg
              if (info < 24) {
                arg = info
              } else {
                slowPos.pos = pos
                arg = readArgSlow(input, len, info, strictInts)
                pos = slowPos.pos
              }
              if (
                typeof arg === 'bigint' ||
                arg > MAX_INT32 ||
                arg * 2 > len - pos
              ) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'CBOR map declared length exceeds remaining input'
                )
              }
              if (arg === 0) {
                value = cfg.useMaps ? new Map() : {}
                break
              }
              mapRem = arg
            }

            if (cfg.useMaps) {
              top++
              if (top >= sKind.length) {
                growStackPool(pool, top + 1)
                sKind = pool.kind
                sRem = pool.rem
                sIdx = pool.idx
                sKeyStart = pool.keyStart
                sPrevStart = pool.prevStart
                sPrevEnd = pool.prevEnd
                sExpectKey = pool.expectKey
                sContainer = pool.container
                sPendingKey = pool.pendingKey
                sComplexKeys = pool.complexKeys
              }
              if (top > maxTopUsed) maxTopUsed = top
              sKind[top] = FRAME_MAP_JS
              sContainer[top] = new Map()
              sRem[top] = mapRem
              sExpectKey[top] = 1
              sPrevStart[top] = -1
              sPrevEnd[top] = -1
              sComplexKeys[top] = null
              continue decodeLoop
            }

            // Plain object map (`useMaps: false`): read first key inline.
            if (mapRem === -1) {
              if (pos >= len) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'Unexpected end of CBOR map'
                )
              }
              if (input[pos] === 0xff) {
                pos++
                value = {}
                break
              }
            }
            if (pos >= len) {
              throw new CborError(
                'ERR_CBOR_TRUNCATED',
                'Unexpected end of CBOR map key'
              )
            }
            const kStart = pos
            const kHead = input[pos++]
            if (kHead === 0xff) {
              throw new CborError(
                'ERR_CBOR_INVALID_BREAK',
                'Unexpected CBOR break stop code (0xff)'
              )
            }
            if (kHead >>> 5 !== 3) {
              throw new CborError(
                'ERR_CBOR_UNSUPPORTED_TYPE',
                'CBOR map key must be a text string when useMaps is false'
              )
            }
            const kInfo = kHead & 0x1f
            /** @type {string} */
            let firstKey
            if (kInfo < 24) {
              if (kInfo > len - pos) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'CBOR text string exceeds input'
                )
              }
              if (kInfo === 0) {
                firstKey = ''
              } else {
                const fast = decodeShortAscii(input, pos, kInfo)
                firstKey =
                  fast === null
                    ? decodeUtf8Slow(input, pos, pos + kInfo, rejectUtf8)
                    : fast
              }
              pos += kInfo
            } else {
              slowPos.pos = pos
              firstKey = readLongObjectKey(input, len, kInfo, cfg)
              pos = slowPos.pos
            }

            top++
            if (top >= sKind.length) {
              growStackPool(pool, top + 1)
              sKind = pool.kind
              sRem = pool.rem
              sIdx = pool.idx
              sKeyStart = pool.keyStart
              sPrevStart = pool.prevStart
              sPrevEnd = pool.prevEnd
              sExpectKey = pool.expectKey
              sContainer = pool.container
              sPendingKey = pool.pendingKey
              sComplexKeys = pool.complexKeys
            }
            if (top > maxTopUsed) maxTopUsed = top
            sKind[top] = FRAME_MAP_OBJ
            sContainer[top] = {}
            sRem[top] = mapRem
            sPendingKey[top] = firstKey
            sPrevStart[top] = kStart
            sPrevEnd[top] = pos
            continue decodeLoop
          }
          case 6: {
            if (info === 31) {
              throw new CborError(
                'ERR_CBOR_INDEFINITE_LENGTH',
                'Indefinite-length additional info is invalid for CBOR tags'
              )
            }
            let tagNum
            if (info < 24) {
              tagNum = info
            } else if (info === 24) {
              if (pos >= len) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'Unexpected end of CBOR input'
                )
              }
              tagNum = input[pos++]
              if (strictInts && tagNum < 24) {
                throw new CborError(
                  'ERR_CBOR_NON_CANONICAL',
                  'Non-minimal CBOR uint8 encoding'
                )
              }
            } else {
              slowPos.pos = pos
              tagNum = readArgSlow(input, len, info, strictInts)
              pos = slowPos.pos
            }
            if (top + 2 > maxDepth) {
              throw new CborError(
                'ERR_CBOR_MAX_DEPTH',
                `CBOR nesting exceeds maximum depth of ${maxDepth}`
              )
            }
            if (tagNum === 42 && cfg.decodeCid !== undefined) {
              if (pos >= len) {
                throw new CborError(
                  'ERR_CBOR_TRUNCATED',
                  'Unexpected end of CBOR input'
                )
              }
              const bHead = input[pos]
              if (bHead >>> 5 === 2) {
                const bInfo = bHead & 0x1f
                if (bInfo !== 31) {
                  let bLen
                  let nextPos = pos + 1
                  if (bInfo < 24) {
                    bLen = bInfo
                  } else if (bInfo === 24) {
                    if (nextPos >= len) {
                      throw new CborError(
                        'ERR_CBOR_TRUNCATED',
                        'Unexpected end of CBOR input'
                      )
                    }
                    bLen = input[nextPos++]
                    if (strictInts && bLen < 24) {
                      throw new CborError(
                        'ERR_CBOR_NON_CANONICAL',
                        'Non-minimal CBOR uint8 encoding'
                      )
                    }
                  } else {
                    slowPos.pos = nextPos
                    bLen = readLengthSlow(input, len, bInfo, strictInts)
                    nextPos = slowPos.pos
                  }
                  if (bLen > len - nextPos) {
                    throw new CborError(
                      'ERR_CBOR_TRUNCATED',
                      'CBOR byte string exceeds input'
                    )
                  }
                  if (bLen < 2) {
                    throw new CborError(
                      'ERR_CBOR_INVALID_TAG',
                      'DAG-CBOR tag 42 must wrap a non-empty byte string with 0x00 prefix'
                    )
                  }
                  if (input[nextPos] !== 0x00) {
                    throw new CborError(
                      'ERR_CBOR_INVALID_TAG',
                      'DAG-CBOR tag 42 byte string must begin with 0x00 identity multibase prefix'
                    )
                  }
                  const cidStart = nextPos + 1
                  const cidEnd = nextPos + bLen
                  let cidBytes
                  if (input.constructor === Uint8Array) {
                    cidBytes = input.slice(cidStart, cidEnd)
                  } else {
                    cidBytes = new Uint8Array(bLen - 1)
                    cidBytes.set(input.subarray(cidStart, cidEnd))
                  }
                  pos = cidEnd
                  value = cfg.decodeCid(cidBytes)
                  break
                }
              }
            }
            top++
            if (top >= sKind.length) {
              growStackPool(pool, top + 1)
              sKind = pool.kind
              sRem = pool.rem
              sIdx = pool.idx
              sKeyStart = pool.keyStart
              sPrevStart = pool.prevStart
              sPrevEnd = pool.prevEnd
              sExpectKey = pool.expectKey
              sContainer = pool.container
              sPendingKey = pool.pendingKey
              sComplexKeys = pool.complexKeys
            }
            if (top > maxTopUsed) maxTopUsed = top
            sKind[top] = FRAME_TAG
            sContainer[top] = tagNum
            sRem[top] = 1
            continue decodeLoop
          }
          case 7: {
            if (info === 20) {
              value = false
            } else if (info === 21) {
              value = true
            } else if (info === 22) {
              value = null
            } else {
              slowPos.pos = pos
              slowPos.view = localView
              value = readMajor7Slow(input, len, info, cfg)
              pos = slowPos.pos
              localView = slowPos.view
            }
            break
          }
          default:
            throw new CborError(
              'ERR_CBOR_NON_CANONICAL',
              'Invalid CBOR major type'
            )
        }
      }

      while (top >= 0) {
        const kind = sKind[top]
        if (kind === FRAME_MAP_OBJ) {
          const obj = sContainer[top]
          const key = /** @type {string} */ (sPendingKey[top])
          if (key === '__proto__') {
            Object.defineProperty(obj, key, {
              value,
              writable: true,
              enumerable: true,
              configurable: true,
            })
          } else {
            obj[key] = value
          }

          const rem = sRem[top]
          if (rem === -1) {
            if (pos >= len) {
              throw new CborError(
                'ERR_CBOR_TRUNCATED',
                'Unexpected end of CBOR map'
              )
            }
            if (input[pos] === 0xff) {
              pos++
              value = obj
              sContainer[top] = undefined
              sPendingKey[top] = undefined
              top--
              continue
            }
          } else {
            const nextRem = rem - 1
            sRem[top] = nextRem
            if (nextRem === 0) {
              value = obj
              sContainer[top] = undefined
              sPendingKey[top] = undefined
              top--
              continue
            }
          }

          if (pos >= len) {
            throw new CborError(
              'ERR_CBOR_TRUNCATED',
              'Unexpected end of CBOR map key'
            )
          }
          const kStart = pos
          const kHead = input[pos++]
          if (kHead === 0xff) {
            throw new CborError(
              'ERR_CBOR_INVALID_BREAK',
              'Unexpected CBOR break stop code (0xff)'
            )
          }
          if (kHead >>> 5 !== 3) {
            throw new CborError(
              'ERR_CBOR_UNSUPPORTED_TYPE',
              'CBOR map key must be a text string when useMaps is false'
            )
          }
          const kInfo = kHead & 0x1f
          /** @type {string} */
          let nextKey
          if (kInfo < 24) {
            if (kInfo > len - pos) {
              throw new CborError(
                'ERR_CBOR_TRUNCATED',
                'CBOR text string exceeds input'
              )
            }
            if (kInfo === 0) {
              nextKey = ''
            } else {
              const fast = decodeShortAscii(input, pos, kInfo)
              nextKey =
                fast === null
                  ? decodeUtf8Slow(input, pos, pos + kInfo, rejectUtf8)
                  : fast
            }
            pos += kInfo
          } else {
            slowPos.pos = pos
            nextKey = readLongObjectKey(input, len, kInfo, cfg)
            pos = slowPos.pos
          }

          if (canonicalOrder !== false) {
            const pStart = sPrevStart[top]
            const pEnd = sPrevEnd[top]
            let cmp
            if (strictObjKeys || canonicalOrder === 'bytewise') {
              const pLen = pEnd - pStart
              const kLen = pos - kStart
              cmp = input[pStart] - input[kStart]
              if (cmp === 0) {
                const minLen = Math.min(pLen, kLen)
                for (let i = 1; i < minLen; i++) {
                  cmp = input[pStart + i] - input[kStart + i]
                  if (cmp !== 0) break
                }
                if (cmp === 0) cmp = pLen - kLen
              }
            } else {
              cmp = compareByteRangesLengthFirst(
                input,
                pStart,
                pEnd,
                input,
                kStart,
                pos
              )
            }
            if (cmp === 0) {
              throw new CborError(
                'ERR_CBOR_DUPLICATE_KEY',
                'Duplicate key in CBOR map'
              )
            }
            if (cmp > 0) {
              throw new CborError(
                'ERR_CBOR_NON_CANONICAL',
                'CBOR map keys are not in canonical order'
              )
            }
            // Non-minimal or indefinite key encodings can differ in raw bytes
            // while decoding to the same JS string key.
            if (!strictObjKeys && rejectDup && Object.hasOwn(obj, nextKey)) {
              throw new CborError(
                'ERR_CBOR_DUPLICATE_KEY',
                'Duplicate key in CBOR map'
              )
            }
            sPrevStart[top] = kStart
            sPrevEnd[top] = pos
          } else if (rejectDup && Object.hasOwn(obj, nextKey)) {
            throw new CborError(
              'ERR_CBOR_DUPLICATE_KEY',
              'Duplicate key in CBOR map'
            )
          }

          sPendingKey[top] = nextKey
          continue decodeLoop
        }

        if (kind === FRAME_ARRAY) {
          const arr = sContainer[top]
          const rem = sRem[top]
          if (rem === -1) {
            arr.push(value)
            continue decodeLoop
          }
          arr[sIdx[top]++] = value
          const nextRem = rem - 1
          sRem[top] = nextRem
          if (nextRem > 0) {
            continue decodeLoop
          }
          value = arr
          sContainer[top] = undefined
          top--
          continue
        }

        if (kind === FRAME_MAP_JS) {
          const map = sContainer[top]
          if (sExpectKey[top] === 1) {
            const kStart = sKeyStart[top]
            const kEnd = pos
            if (canonicalOrder !== false) {
              const pStart = sPrevStart[top]
              if (pStart !== -1) {
                const pEnd = sPrevEnd[top]
                const cmp =
                  canonicalOrder === 'bytewise'
                    ? compareByteRanges(
                        input,
                        pStart,
                        pEnd,
                        input,
                        kStart,
                        kEnd
                      )
                    : compareByteRangesLengthFirst(
                        input,
                        pStart,
                        pEnd,
                        input,
                        kStart,
                        kEnd
                      )
                if (cmp === 0) {
                  throw new CborError(
                    'ERR_CBOR_DUPLICATE_KEY',
                    'Duplicate key in CBOR map'
                  )
                }
                if (cmp > 0) {
                  throw new CborError(
                    'ERR_CBOR_NON_CANONICAL',
                    'CBOR map keys are not in canonical order'
                  )
                }
              }
              sPrevStart[top] = kStart
              sPrevEnd[top] = kEnd
              // Distinct CBOR encodings (e.g. int 1 and float 1.0) still collide in JS Map.
              if (
                rejectDup &&
                (value === null ||
                  (typeof value !== 'object' && typeof value !== 'function')) &&
                map.has(value)
              ) {
                throw new CborError(
                  'ERR_CBOR_DUPLICATE_KEY',
                  'Duplicate key in CBOR map'
                )
              }
            } else if (rejectDup) {
              const isPrimitive =
                value === null ||
                (typeof value !== 'object' && typeof value !== 'function')
              if (isPrimitive) {
                if (map.has(value)) {
                  throw new CborError(
                    'ERR_CBOR_DUPLICATE_KEY',
                    'Duplicate key in CBOR map'
                  )
                }
              } else {
                const sig = rawKeySignature(input, kStart, kEnd)
                let seen = sComplexKeys[top]
                if (seen === null) {
                  seen = new Set([sig])
                  sComplexKeys[top] = seen
                } else if (seen.has(sig)) {
                  throw new CborError(
                    'ERR_CBOR_DUPLICATE_KEY',
                    'Duplicate key in CBOR map'
                  )
                } else {
                  seen.add(sig)
                }
              }
            }
            sPendingKey[top] = value
            sExpectKey[top] = 0
            continue decodeLoop
          }
          map.set(sPendingKey[top], value)
          sPendingKey[top] = undefined
          sExpectKey[top] = 1
          const rem = sRem[top]
          if (rem === -1) {
            continue decodeLoop
          }
          const nextRem = rem - 1
          sRem[top] = nextRem
          if (nextRem > 0) {
            continue decodeLoop
          }
          value = map
          sContainer[top] = undefined
          sComplexKeys[top] = null
          top--
          continue
        }

        // FRAME_TAG
        const tagNum = sContainer[top]
        sContainer[top] = undefined
        top--
        value = finalizeTag(tagNum, value, cfg)
      }

      if (exact) {
        if (pos !== len) {
          throw new CborError(
            'ERR_CBOR_TRAILING_BYTES',
            `Unexpected trailing bytes after CBOR value (${len - pos} extra bytes)`
          )
        }
        return value
      }
      return [value, pos]
    }
  } finally {
    slowPos.view = null
    if (acquiredPool) {
      if (top >= 0) {
        for (let i = 0; i <= maxTopUsed; i++) {
          sContainer[i] = undefined
          sPendingKey[i] = undefined
          sComplexKeys[i] = null
        }
      }
      poolInUse = false
    }
  }
}

/**
 * Internal entry point for pre-resolved configs (e.g. `iso-cbor/dag`).
 *
 * @param {Uint8Array} input
 * @param {ResolvedDecodeConfig} cfg
 * @param {boolean} exact
 * @returns {any}
 */
export function decodeResolved(input, cfg, exact) {
  return decodeCore(input, cfg, exact)
}

/**
 * Decode the first CBOR data item from `input`, returning `[value, bytesRead]`.
 *
 * Unlike `decode()`, trailing bytes after the first complete CBOR item are
 * permitted and not consumed.
 *
 * @template [T=unknown]
 * @param {Uint8Array} input
 * @param {DecodeOptions} [options]
 * @returns {[T, number]}
 */
export function decodeFirst(input, options) {
  return decodeCore(input, resolveConfig(options), false)
}

/**
 * Decode a single complete CBOR data item from `input`.
 *
 * Throws `CborError('ERR_CBOR_TRAILING_BYTES')` if extra bytes remain after the decoded item.
 *
 * @template [T=unknown]
 * @param {Uint8Array} input
 * @param {DecodeOptions} [options]
 * @returns {T}
 */
export function decode(input, options) {
  return decodeCore(input, resolveConfig(options), true)
}

/**
 * Decode a CBOR Sequence (RFC 8742) — zero or more concatenated CBOR items.
 *
 * Properly rejects truncated trailing items (never returns partial values).
 *
 * @template [T=unknown]
 * @param {Uint8Array} input
 * @param {DecodeOptions} [options]
 * @returns {Generator<T, void, undefined>}
 */
export function* decodeSequence(input, options) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError('CBOR input must be a Uint8Array')
  }
  let offset = 0
  while (offset < input.length) {
    const slice = offset === 0 ? input : input.subarray(offset)
    const [value, bytesRead] = decodeFirst(slice, options)
    offset += bytesRead
    yield/** @type {T} */ (value)
  }
}
