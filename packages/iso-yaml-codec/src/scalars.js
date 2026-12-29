/**
 * Fast, zero-regex YAML 1.2.2 §10 scalar resolvers (Core, JSON, Failsafe).
 *
 * Dispatches directly on string index ranges and character codes so common
 * scalars (`true`, `false`, `null`, `~`, integers, floats) resolve without
 * regex backtracking or intermediate substring allocations.
 *
 * @module
 */

import { yamlErrorAt } from './errors.js'

/**
 * @import { IntAsBigIntMode, YamlSchema } from './types.js'
 */

export const TAG_NULL = 'tag:yaml.org,2002:null'
export const TAG_BOOL = 'tag:yaml.org,2002:bool'
export const TAG_INT = 'tag:yaml.org,2002:int'
export const TAG_FLOAT = 'tag:yaml.org,2002:float'
export const TAG_STR = 'tag:yaml.org,2002:str'
export const TAG_SEQ = 'tag:yaml.org,2002:seq'
export const TAG_MAP = 'tag:yaml.org,2002:map'
export const TAG_MERGE = 'tag:yaml.org,2002:merge'

const MAX_SAFE_BIGINT = 9007199254740991n
const MIN_SAFE_BIGINT = -9007199254740991n

/**
 * Sentinel returned by number parsers when text does not match the grammar.
 */
/**
 * Convert a scanned integer slice into JS `number` or `bigint` per `intAsBigInt`.
 *
 * @param {string} src
 * @param {number} start - Start of digits (after optional sign or `0x`/`0o`)
 * @param {number} end
 * @param {number} val - Accumulated JS number value
 * @param {boolean} neg
 * @param {number} maxSafeDigits - Max digit count guaranteed <= MAX_SAFE_INTEGER
 * @param {string} prefix - `''`, `'0x'`, or `'0o'`
 * @param {IntAsBigIntMode} intAsBigInt
 * @returns {number | bigint}
 */
function finalizeInt(
  src,
  start,
  end,
  val,
  neg,
  maxSafeDigits,
  prefix,
  intAsBigInt
) {
  if (intAsBigInt === true) {
    const bi = BigInt(`${prefix}${src.slice(start, end)}`)
    return neg ? -bi : bi
  }
  if (end - start <= maxSafeDigits) {
    if (val === 0) return 0
    return neg ? -val : val
  }
  if (intAsBigInt === 'overflow') {
    const bi = BigInt(`${prefix}${src.slice(start, end)}`)
    const signed = neg ? -bi : bi
    return signed >= MIN_SAFE_BIGINT && signed <= MAX_SAFE_BIGINT
      ? Number(signed)
      : signed
  }
  if (prefix !== '') return val
  const num = Number(src.slice(neg ? start - 1 : start, end))
  return num === 0 ? 0 : num
}

const NOT_MATCHED = Symbol('not-matched')

/**
 * Parse a YAML 1.2 Core Schema integer or float directly from `src[start..end)`.
 * Returns `NOT_MATCHED` if the slice is not a valid Core Schema number.
 *
 * Grammar (YAML 1.2.2 §10.3.2):
 * - Int (dec):  `[-+]? [0-9]+`
 * - Int (oct):  `0o [0-7]+`
 * - Int (hex):  `0x [0-9a-fA-F]+`
 * - Float:      `[-+]? ( \. [0-9]+ | [0-9]+ ( \. [0-9]* )? ) ( [eE] [-+]? [0-9]+ )?`
 * - Infinity:   `[-+]? ( \.inf | \.Inf | \.INF )`
 * - NaN:        `\.nan | \.NaN | \.NAN`
 *
 * @param {string} src
 * @param {number} start
 * @param {number} end
 * @param {IntAsBigIntMode} intAsBigInt
 * @returns {number | bigint | typeof NOT_MATCHED}
 */
function parseCoreNumber(src, start, end, intAsBigInt) {
  let i = start
  const c0 = src.charCodeAt(i)

  // Fast check for .nan / .NaN / .NAN / .inf / .Inf / .INF / .123
  if (c0 === 0x2e /* . */) {
    if (end - start === 4) {
      const w = src.slice(start, end)
      if (w === '.nan' || w === '.NaN' || w === '.NAN') return Number.NaN
      if (w === '.inf' || w === '.Inf' || w === '.INF') {
        return Number.POSITIVE_INFINITY
      }
    }
    return parseFloatFraction(src, start, end, i + 1, true)
  }

  let neg = false
  let signed = false
  if (c0 === 0x2d /* - */) {
    neg = true
    signed = true
    i++
    if (i >= end) return NOT_MATCHED
  } else if (c0 === 0x2b /* + */) {
    signed = true
    i++
    if (i >= end) return NOT_MATCHED
  }

  const first = src.charCodeAt(i)

  // Signed .inf / .Inf / .INF or signed .123
  if (first === 0x2e /* . */) {
    if (end - i === 4) {
      const w = src.slice(i, end)
      if (w === '.inf' || w === '.Inf' || w === '.INF') {
        return neg ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY
      }
    }
    return parseFloatFraction(src, start, end, i + 1, true)
  }

  if (first < 0x30 || first > 0x39) return NOT_MATCHED

  // Unsigned 0o... or 0x... (YAML 1.2 Core Schema does NOT allow signs on 0o/0x)
  if (!signed && first === 0x30 && i + 1 < end) {
    const next = src.charCodeAt(i + 1)
    if (next === 0x78 /* x */) {
      return parseHexInt(src, i + 2, end, intAsBigInt)
    }
    if (next === 0x6f /* o */) {
      return parseOctInt(src, i + 2, end, intAsBigInt)
    }
  }

  // Fast decimal integer scan
  let intVal = first - 0x30
  const digitStart = i
  i++
  while (i < end) {
    const c = src.charCodeAt(i)
    if (c >= 0x30 && c <= 0x39) {
      intVal = intVal * 10 + (c - 0x30)
      i++
    } else if (c === 0x2e /* . */) {
      return parseFloatFraction(src, start, end, i + 1, false)
    } else if (c === 0x65 /* e */ || c === 0x45 /* E */) {
      return parseCoreFloatExp(src, start, end, i + 1)
    } else {
      return NOT_MATCHED
    }
  }

  return finalizeInt(src, digitStart, end, intVal, neg, 15, '', intAsBigInt)
}

/**
 * @param {string} src
 * @param {number} start - Index after `0x`
 * @param {number} end
 * @param {IntAsBigIntMode} intAsBigInt
 * @returns {number | bigint | typeof NOT_MATCHED}
 */
function parseHexInt(src, start, end, intAsBigInt) {
  if (start >= end) return NOT_MATCHED
  let val = 0
  for (let i = start; i < end; i++) {
    const c = src.charCodeAt(i)
    let d
    if (c >= 0x30 && c <= 0x39) d = c - 0x30
    else if (c >= 0x61 && c <= 0x66) d = c - 0x57
    else if (c >= 0x41 && c <= 0x46) d = c - 0x37
    else return NOT_MATCHED
    val = val * 16 + d
  }
  return finalizeInt(src, start, end, val, false, 13, '0x', intAsBigInt)
}

/**
 * @param {string} src
 * @param {number} start - Index after `0o`
 * @param {number} end
 * @param {IntAsBigIntMode} intAsBigInt
 * @returns {number | bigint | typeof NOT_MATCHED}
 */
function parseOctInt(src, start, end, intAsBigInt) {
  if (start >= end) return NOT_MATCHED
  let val = 0
  for (let i = start; i < end; i++) {
    const c = src.charCodeAt(i)
    if (c < 0x30 || c > 0x37) return NOT_MATCHED
    val = val * 8 + (c - 0x30)
  }
  return finalizeInt(src, start, end, val, false, 17, '0o', intAsBigInt)
}

/**
 * Validate float fractional digits after `.`.
 *
 * @param {string} src
 * @param {number} start
 * @param {number} end
 * @param {number} i - Index immediately after `.`
 * @param {boolean} requireDigit - `true` for leading `.123`, `false` for `1.`
 * @returns {number | typeof NOT_MATCHED}
 */
function parseFloatFraction(src, start, end, i, requireDigit) {
  if (requireDigit) {
    if (i >= end) return NOT_MATCHED
    const d0 = src.charCodeAt(i)
    if (d0 < 0x30 || d0 > 0x39) return NOT_MATCHED
    i++
  }
  while (i < end) {
    const c = src.charCodeAt(i)
    if (c >= 0x30 && c <= 0x39) {
      i++
    } else if (c === 0x65 || c === 0x45) {
      return parseCoreFloatExp(src, start, end, i + 1)
    } else {
      return NOT_MATCHED
    }
  }
  return Number(src.slice(start, end))
}

/**
 * Validate float exponent after `[eE]`.
 *
 * @param {string} src
 * @param {number} start
 * @param {number} end
 * @param {number} i - Index immediately after `e`/`E`
 * @returns {number | typeof NOT_MATCHED}
 */
function parseCoreFloatExp(src, start, end, i) {
  if (i >= end) return NOT_MATCHED
  const c = src.charCodeAt(i)
  if (c === 0x2b || c === 0x2d) {
    i++
    if (i >= end) return NOT_MATCHED
  }
  const d0 = src.charCodeAt(i)
  if (d0 < 0x30 || d0 > 0x39) return NOT_MATCHED
  i++
  while (i < end) {
    const d = src.charCodeAt(i)
    if (d < 0x30 || d > 0x39) return NOT_MATCHED
    i++
  }
  return Number(src.slice(start, end))
}

/**
 * Parse a YAML 1.2 JSON Schema number (`-?(0|[1-9][0-9]*)(\.[0-9]*)?([eE][-+]?[0-9]+)?`).
 *
 * @param {string} src
 * @param {number} start
 * @param {number} end
 * @param {IntAsBigIntMode} intAsBigInt
 * @returns {number | bigint | typeof NOT_MATCHED}
 */
function parseJsonNumber(src, start, end, intAsBigInt) {
  let i = start
  let neg = false
  if (src.charCodeAt(i) === 0x2d) {
    neg = true
    i++
    if (i >= end) return NOT_MATCHED
  }
  const first = src.charCodeAt(i)
  if (first < 0x30 || first > 0x39) return NOT_MATCHED
  const digitStart = i
  let intVal = first - 0x30
  i++
  if (first === 0x30) {
    // Leading zero must NOT be followed by another digit
    if (i < end) {
      const next = src.charCodeAt(i)
      if (next >= 0x30 && next <= 0x39) return NOT_MATCHED
      if (next === 0x2e)
        return parseFloatFraction(src, start, end, i + 1, false)
      if (next === 0x65 || next === 0x45) {
        return parseCoreFloatExp(src, start, end, i + 1)
      }
      return NOT_MATCHED
    }
  } else {
    while (i < end) {
      const c = src.charCodeAt(i)
      if (c >= 0x30 && c <= 0x39) {
        intVal = intVal * 10 + (c - 0x30)
        i++
      } else if (c === 0x2e) {
        return parseFloatFraction(src, start, end, i + 1, false)
      } else if (c === 0x65 || c === 0x45) {
        return parseCoreFloatExp(src, start, end, i + 1)
      } else {
        return NOT_MATCHED
      }
    }
  }

  return finalizeInt(src, digitStart, end, intVal, neg, 15, '', intAsBigInt)
}

/**
 * Resolve a plain (unquoted) scalar slice `src[start..end)` under the active
 * YAML 1.2 schema. Avoids slicing `src` when resolving primitives (`null`,
 * `boolean`, `number`).
 *
 * @param {string} src
 * @param {number} start
 * @param {number} end
 * @param {YamlSchema} schema
 * @param {IntAsBigIntMode} intAsBigInt
 * @param {number} errorOffset
 * @returns {unknown}
 */
export function resolvePlainScalar(
  src,
  start,
  end,
  schema,
  intAsBigInt,
  errorOffset
) {
  const len = end - start
  if (schema === 'failsafe') {
    return len === 0 ? '' : src.slice(start, end)
  }

  if (len === 0) return null

  const c0 = src.charCodeAt(start)

  if (schema === 'json') {
    if (len === 4 && c0 === 0x6e /* n */) {
      if (
        src.charCodeAt(start + 1) === 0x75 &&
        src.charCodeAt(start + 2) === 0x6c &&
        src.charCodeAt(start + 3) === 0x6c
      ) {
        return null
      }
    } else if (len === 4 && c0 === 0x74 /* t */) {
      if (
        src.charCodeAt(start + 1) === 0x72 &&
        src.charCodeAt(start + 2) === 0x75 &&
        src.charCodeAt(start + 3) === 0x65
      ) {
        return true
      }
    } else if (len === 5 && c0 === 0x66 /* f */) {
      if (
        src.charCodeAt(start + 1) === 0x61 &&
        src.charCodeAt(start + 2) === 0x6c &&
        src.charCodeAt(start + 3) === 0x73 &&
        src.charCodeAt(start + 4) === 0x65
      ) {
        return false
      }
    } else if ((c0 >= 0x30 && c0 <= 0x39) || c0 === 0x2d) {
      const num = parseJsonNumber(src, start, end, intAsBigInt)
      if (num !== NOT_MATCHED) return num
    }
    throw yamlErrorAt(
      'ERR_YAML_INVALID_SCALAR',
      'Unquoted scalar is not valid in JSON schema',
      src,
      errorOffset
    )
  }

  // YAML 1.2.2 §10.3 Core Schema
  if (len === 1) {
    if (c0 === 0x7e /* ~ */) return null
    if (c0 >= 0x30 && c0 <= 0x39) {
      const d = c0 - 0x30
      return intAsBigInt === true ? BigInt(d) : d
    }
    return src.slice(start, end)
  }

  if (len === 4) {
    if (
      c0 === 0x6e &&
      src.charCodeAt(start + 1) === 0x75 &&
      src.charCodeAt(start + 2) === 0x6c &&
      src.charCodeAt(start + 3) === 0x6c
    ) {
      return null
    }
    if (
      c0 === 0x74 &&
      src.charCodeAt(start + 1) === 0x72 &&
      src.charCodeAt(start + 2) === 0x75 &&
      src.charCodeAt(start + 3) === 0x65
    ) {
      return true
    }
    if (c0 === 0x4e || c0 === 0x54) {
      const w = src.slice(start, end)
      if (w === 'Null' || w === 'NULL') return null
      if (w === 'True' || w === 'TRUE') return true
    }
  } else if (len === 5) {
    if (
      c0 === 0x66 &&
      src.charCodeAt(start + 1) === 0x61 &&
      src.charCodeAt(start + 2) === 0x6c &&
      src.charCodeAt(start + 3) === 0x73 &&
      src.charCodeAt(start + 4) === 0x65
    ) {
      return false
    }
    if (c0 === 0x46) {
      const w = src.slice(start, end)
      if (w === 'False' || w === 'FALSE') return false
    }
  }

  if (
    (c0 >= 0x30 && c0 <= 0x39) ||
    c0 === 0x2d /* - */ ||
    c0 === 0x2b /* + */ ||
    c0 === 0x2e /* . */
  ) {
    const num = parseCoreNumber(src, start, end, intAsBigInt)
    if (num !== NOT_MATCHED) return num
  }

  return src.slice(start, end)
}

/**
 * Resolve an explicitly tagged scalar (`!!null`, `!!bool`, `!!int`, `!!float`,
 * `!!str`). Returns `NOT_MATCHED` if `tag` is not a built-in scalar tag.
 *
 * @param {string} tag
 * @param {string} text
 * @param {YamlSchema} schema
 * @param {IntAsBigIntMode} intAsBigInt
 * @param {string} src
 * @param {number} offset
 * @returns {unknown}
 */
export function resolveBuiltinScalarTag(
  tag,
  text,
  schema,
  intAsBigInt,
  src,
  offset
) {
  if (tag === TAG_STR) return text

  if (schema === 'failsafe') return NOT_MATCHED

  if (tag === TAG_NULL) {
    if (
      text === '' ||
      text === 'null' ||
      (schema === 'core' &&
        (text === '~' || text === 'Null' || text === 'NULL'))
    ) {
      return null
    }
    throw yamlErrorAt(
      'ERR_YAML_INVALID_SCALAR',
      'Invalid !!null scalar',
      src,
      offset
    )
  }

  if (tag === TAG_BOOL) {
    if (
      text === 'true' ||
      (schema === 'core' && (text === 'True' || text === 'TRUE'))
    ) {
      return true
    }
    if (
      text === 'false' ||
      (schema === 'core' && (text === 'False' || text === 'FALSE'))
    ) {
      return false
    }
    throw yamlErrorAt(
      'ERR_YAML_INVALID_SCALAR',
      'Invalid !!bool scalar',
      src,
      offset
    )
  }

  if (tag === TAG_INT) {
    const res =
      schema === 'json'
        ? parseJsonNumber(text, 0, text.length, intAsBigInt)
        : parseCoreNumber(text, 0, text.length, intAsBigInt)
    if (
      res !== NOT_MATCHED &&
      (typeof res === 'bigint' ||
        (Number.isInteger(res) && !text.includes('.') && !/[eE]/.test(text)))
    ) {
      return res
    }
    throw yamlErrorAt(
      'ERR_YAML_INVALID_SCALAR',
      'Invalid !!int scalar',
      src,
      offset
    )
  }

  if (tag === TAG_FLOAT) {
    if (text.length === 0) {
      throw yamlErrorAt(
        'ERR_YAML_INVALID_SCALAR',
        'Invalid !!float scalar',
        src,
        offset
      )
    }
    const res =
      schema === 'json'
        ? parseJsonNumber(text, 0, text.length, false)
        : parseCoreNumber(text, 0, text.length, false)
    if (res !== NOT_MATCHED) return Number(res)
    throw yamlErrorAt(
      'ERR_YAML_INVALID_SCALAR',
      'Invalid !!float scalar',
      src,
      offset
    )
  }

  return NOT_MATCHED
}

export { NOT_MATCHED }

/**
 * Return `true` if emitting `str` as an unquoted plain scalar under `schema`
 * would parse back as a non-string value (null, boolean, number, or invalid
 * JSON-schema plain scalar).
 *
 * @param {string} str
 * @param {YamlSchema} schema
 * @returns {boolean}
 */
export function isAmbiguousPlainScalar(str, schema) {
  if (schema === 'failsafe') return false
  if (schema === 'json') return true
  if (str.length === 0) return true
  const resolved = resolvePlainScalar(str, 0, str.length, 'core', false, 0)
  return typeof resolved !== 'string'
}
