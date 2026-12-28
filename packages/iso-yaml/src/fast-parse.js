/**
 * High-speed TurboFan-optimized YAML 1.2.2 Core Schema fast path.
 *
 * Uses small focused recursive functions (bounded at depth 64), module-level
 * cursor variables, SIMD `indexOf` string scanning, repeated-record key
 * prediction (`lastRecordKeys` with provably-unique key fast insertion), and
 * inline YAML 1.2 §5.1 control-character validation.
 *
 * Any complex or non-default construct (directives, anchors/aliases, tags,
 * explicit `?` keys, depth >= 64, custom schemas, or syntax errors) returns
 * `FALLBACK` so the full iterative parser in `parse.js` handles it with exact
 * conformance and structured error reporting.
 *
 * @module
 */

import { resolvePlainScalar } from './scalars.js'

/** Sentinel indicating the caller should fall back to the full iterative parser. */
export const FALLBACK = Symbol('yaml-fast-fallback')

const MAX_FAST_DEPTH = 64

// Module-level cursor & config registers (avoids `this.` heap loads in hot loops)
let src = ''
let len = 0
let pos = 0
let lineStart = 0
let depth = 0
let maxDepth = 128
let rejectDup = true
let nullProto = false
let nextBackslash = -1
let nextNewline = -1
let nextCr = -1
/** @type {(string[] | null)[]} */
const keysByDepth = new Array(MAX_FAST_DEPTH + 2).fill(null)
let maxUsedDepth = 0
/** @type {Map<string, string> | null} */
let keyCache = null
let busy = false

/**
 * Intern a mapping key string when `keyCache` is active (for docs >= 1 KB)
 * so V8/JSC reuses already-internalized property keys across map shapes.
 *
 * @param {string} s
 * @returns {string}
 */
function internKey(s) {
  if (keyCache === null) return s
  const hit = keyCache.get(s)
  if (hit !== undefined) return hit
  if (keyCache.size < 2048) keyCache.set(s, s)
  return s
}

/**
 * Validate a non-ASCII or control code unit at `i`.
 * Returns `false` (triggering fallback) on any disallowed YAML 1.2 §5.1 char
 * or lone surrogate so `parse.js` throws the exact `YamlError('invalid-character')`.
 *
 * @param {number} c
 * @param {number} i
 * @returns {boolean}
 */
function isValidNonAscii(c, i) {
  if (c <= 0x9f) return c === 0x85
  if (c >= 0xd800 && c <= 0xdbff) {
    if (i + 1 >= len) return false
    const lo = src.charCodeAt(i + 1)
    return lo >= 0xdc00 && lo <= 0xdfff
  }
  if (c >= 0xdc00 && c <= 0xdfff) return false
  return c !== 0xfffe && c !== 0xffff
}

/**
 * Validate characters in `[start..end)` for disallowed YAML 1.2 control chars
 * or lone surrogates (used after SIMD `indexOf` skips).
 *
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function validateSlice(start, end) {
  let i = start
  // 4x unrolled printable-ASCII check: ((c - 0x20) >>> 0) < 0x5f covers 0x20..0x7e
  while (i + 3 < end) {
    const c0 = src.charCodeAt(i)
    const c1 = src.charCodeAt(i + 1)
    const c2 = src.charCodeAt(i + 2)
    const c3 = src.charCodeAt(i + 3)
    if (
      ((c0 - 0x20) | (c1 - 0x20) | (c2 - 0x20) | (c3 - 0x20)) >>> 0 < 0x5f &&
      c0 < 0x7f &&
      c1 < 0x7f &&
      c2 < 0x7f &&
      c3 < 0x7f
    ) {
      i += 4
      continue
    }
    break
  }
  while (i < end) {
    const c = src.charCodeAt(i)
    if (c < 0x20) {
      if (c !== 0x09) return false
    } else if (c >= 0x7f) {
      if (!isValidNonAscii(c, i)) return false
      if (c >= 0xd800 && c <= 0xdbff) i++
    }
    i++
  }
  return true
}

/**
 * Check if `p` is at horizontal whitespace, line break, or EOF.
 *
 * @param {number} p
 * @returns {boolean}
 */
function isWsBreakEof(p) {
  if (p >= len) return true
  const c = src.charCodeAt(p)
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d
}

/**
 * Check if `p` is at line break or EOF.
 *
 * @param {number} p
 * @returns {boolean}
 */
function isBreakEof(p) {
  if (p >= len) return true
  const c = src.charCodeAt(p)
  return c === 0x0a || c === 0x0d
}

/**
 * Check if `p` is a column-0 document marker (`---` or `...`).
 *
 * @param {number} p
 * @returns {1 | 2 | 0}
 */
function docMarkerAt(p) {
  if (p !== lineStart || p + 3 > len) return 0
  const c0 = src.charCodeAt(p)
  if (
    c0 === 0x2d &&
    src.charCodeAt(p + 1) === 0x2d &&
    src.charCodeAt(p + 2) === 0x2d &&
    isWsBreakEof(p + 3)
  ) {
    return 1
  }
  if (
    c0 === 0x2e &&
    src.charCodeAt(p + 1) === 0x2e &&
    src.charCodeAt(p + 2) === 0x2e &&
    isWsBreakEof(p + 3)
  ) {
    return 2
  }
  return 0
}

/**
 * Consume `\r\n`, `\n`, or `\r` at `pos`, updating `lineStart`.
 *
 * @returns {boolean}
 */
function consumeBreak() {
  if (pos >= len) return false
  const c = src.charCodeAt(pos)
  if (c === 0x0a) {
    pos++
    lineStart = pos
    return true
  }
  if (c === 0x0d) {
    pos++
    if (pos < len && src.charCodeAt(pos) === 0x0a) pos++
    lineStart = pos
    return true
  }
  return false
}

/**
 * Skip a `# ...` comment to end of line while validating comment chars.
 *
 * @returns {boolean} `false` on disallowed control char.
 */
function skipCommentChecked() {
  let p = pos + 1
  while (p < len) {
    const c = src.charCodeAt(p)
    if (c === 0x0a || c === 0x0d) break
    if (c < 0x20) {
      if (c !== 0x09) return false
    } else if (c >= 0x7f) {
      if (!isValidNonAscii(c, p)) return false
      if (c >= 0xd800 && c <= 0xdbff) p++
    }
    p++
  }
  pos = p
  return true
}

/**
 * Skip blank lines, comments, and leading spaces on the landing line.
 * Returns `false` if an invalid char or tab-indentation edge case is hit.
 *
 * @returns {boolean}
 */
function skipBlankLines() {
  while (pos < len) {
    let hadWs = false
    if (pos > lineStart) {
      const start = pos
      while (pos < len) {
        const ch = src.charCodeAt(pos)
        if (ch === 0x20 || ch === 0x09) pos++
        else break
      }
      hadWs = pos > start
    } else {
      const start = pos
      while (pos < len && src.charCodeAt(pos) === 0x20) pos++
      hadWs = pos > start
    }
    if (pos >= len) return true
    const c = src.charCodeAt(pos)
    if (c === 0x23 /* # */) {
      if (hadWs || pos === lineStart) {
        if (!skipCommentChecked()) return false
      } else {
        return true
      }
    }
    if (consumeBreak()) continue
    if (c === 0x09) return false // let full parser handle leading tabs
    return true
  }
  return true
}

/**
 * Safely store `(key, value)` on plain object `obj` with duplicate-key
 * rejection and `__proto__` safety. Returns `false` to trigger fallback on
 * duplicate key (so `YamlParser` throws exact line/column `YamlError`).
 *
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {unknown} value
 * @returns {boolean}
 */
function storeKeyChecked(obj, key, value) {
  if (rejectDup && Object.hasOwn(obj, key)) return false
  if (key.charCodeAt(0) === 0x5f && key === '__proto__') {
    Object.defineProperty(obj, '__proto__', {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  } else {
    obj[key] = value
  }
  return true
}

/**
 * Check if `c` is a flow indicator `, [ ] { }`.
 *
 * @param {number} c
 * @returns {boolean}
 */
function isFlowInd(c) {
  return c === 0x2c || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d
}

/**
 * Fast skip of flow whitespace/comments. Returns `false` on any edge case
 * (doc marker, bad indent, invalid char) to delegate to `YamlParser`.
 *
 * @param {number} minIndent
 * @returns {boolean}
 */
function skipFlowWs(minIndent) {
  if (pos >= len) return true
  const c0 = src.charCodeAt(pos)
  if (c0 > 0x23) return true
  while (pos < len) {
    let hadWs = false
    while (pos < len) {
      const ch = src.charCodeAt(pos)
      if (ch === 0x20 || ch === 0x09) {
        pos++
        hadWs = true
      } else {
        break
      }
    }
    if (pos >= len) return true
    const c = src.charCodeAt(pos)
    if (c === 0x23 /* # */) {
      if (hadWs || pos === lineStart) {
        if (!skipCommentChecked()) return false
      } else {
        return false
      }
    }
    if (consumeBreak()) {
      if (docMarkerAt(pos) !== 0) return false
      let spaces = 0
      while (pos < len && src.charCodeAt(pos) === 0x20) {
        pos++
        spaces++
      }
      while (
        pos < len &&
        (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
      ) {
        pos++
      }
      if (pos >= len) return true
      const ch = src.charCodeAt(pos)
      if (ch === 0x0a || ch === 0x0d || ch === 0x23) continue
      if (spaces <= minIndent && minIndent >= 0) return false
      continue
    }
    return true
  }
  return true
}

/**
 * Fast double-quoted string reader using V8 SIMD `indexOf('"', start)` with
 * cached `nextBackslash` / `nextNewline` / `nextCr` positions.
 * Falls back on escapes or multiline strings.
 *
 * @returns {string | typeof FALLBACK}
 */
function fastDoubleQuoted() {
  const start = pos + 1
  const e = src.indexOf('"', start)
  if (e === -1) return FALLBACK

  if (nextBackslash < start) {
    const b = src.indexOf('\\', start)
    nextBackslash = b === -1 ? len : b
  }
  if (nextBackslash <= e) return FALLBACK

  if (nextNewline < start) {
    const n = src.indexOf('\n', start)
    nextNewline = n === -1 ? len : n
  }
  if (nextNewline <= e) return FALLBACK

  if (nextCr < start) {
    const r = src.indexOf('\r', start)
    nextCr = r === -1 ? len : r
  }
  if (nextCr <= e) return FALLBACK

  if (!validateSlice(start, e)) return FALLBACK
  pos = e + 1
  return src.slice(start, e)
}

/**
 * Fast single-quoted string reader using SIMD `indexOf("'", start)`.
 * Falls back on `''` escapes or multiline strings.
 *
 * @returns {string | typeof FALLBACK}
 */
function fastSingleQuoted() {
  const start = pos + 1
  const e = src.indexOf("'", start)
  if (e === -1) return FALLBACK
  if (e + 1 < len && src.charCodeAt(e + 1) === 0x27) return FALLBACK

  if (nextNewline < start) {
    const n = src.indexOf('\n', start)
    nextNewline = n === -1 ? len : n
  }
  if (nextNewline <= e) return FALLBACK

  if (nextCr < start) {
    const r = src.indexOf('\r', start)
    nextCr = r === -1 ? len : r
  }
  if (nextCr <= e) return FALLBACK

  if (!validateSlice(start, e)) return FALLBACK
  pos = e + 1
  return src.slice(start, e)
}

/**
 * Fast match of an expected double-quoted flow key `ek` at `pos`.
 *
 * @param {string} ek
 * @returns {boolean}
 */
function fastMatchFlowKey(ek) {
  const n = ek.length
  const q = pos + 1
  if (q + n >= len) return false
  for (let i = 0; i < n; i++) {
    if (src.charCodeAt(q + i) !== ek.charCodeAt(i)) return false
  }
  if (src.charCodeAt(q + n) !== 0x22 /* " */) return false
  pos = q + n + 1
  return true
}

/**
 * Fast match of an expected plain block mapping key `ek` at `pos` followed
 * immediately by `:` + ws/break/EOF.
 *
 * @param {string} ek
 * @returns {boolean}
 */
function fastMatchBlockKey(ek) {
  const n = ek.length
  if (n === 0 || pos + n >= len) return false
  for (let i = 0; i < n; i++) {
    if (src.charCodeAt(pos + i) !== ek.charCodeAt(i)) return false
  }
  if (src.charCodeAt(pos + n) !== 0x3a /* : */) return false
  if (!isWsBreakEof(pos + n + 1)) return false
  pos += n
  return true
}

/**
 * Fast flow scalar reader (plain scalar inside `[...]` or `{...}`).
 *
 * @returns {unknown}
 */
function fastFlowPlain() {
  const start = pos
  let p = start
  let lastNonWs = start
  while (p < len) {
    const c = src.charCodeAt(p)
    if (c <= 0x20) {
      if (c === 0x20 || c === 0x09) {
        p++
        continue
      }
      if (c === 0x0a || c === 0x0d) {
        // Might be multiline plain scalar in flow -> delegate to full parser
        return FALLBACK
      }
      return FALLBACK
    }
    if (c >= 0x7f) {
      if (!isValidNonAscii(c, p)) return FALLBACK
      if (c >= 0xd800 && c <= 0xdbff) p++
      p++
      lastNonWs = p
      continue
    }
    if (isFlowInd(c)) break
    if (c === 0x23 /* # */ && p > start) {
      const prev = src.charCodeAt(p - 1)
      if (prev === 0x20 || prev === 0x09) break
    }
    if (c === 0x3a /* : */) {
      const next = p + 1 < len ? src.charCodeAt(p + 1) : -1
      if (
        next === -1 ||
        next === 0x20 ||
        next === 0x09 ||
        next === 0x0a ||
        next === 0x0d ||
        isFlowInd(next)
      ) {
        break
      }
    }
    p++
    lastNonWs = p
  }
  if (lastNonWs === start) return FALLBACK
  pos = lastNonWs
  return resolvePlainScalar(src, start, lastNonWs, 'core', false, start)
}

/**
 * Fast flow value parser.
 *
 * @param {number} minIndent
 * @returns {unknown}
 */
function fastFlowValue(minIndent) {
  if (pos >= len) return FALLBACK
  const c = src.charCodeAt(pos)
  if (c === 0x22 /* " */) return fastDoubleQuoted()
  if (c === 0x27 /* ' */) return fastSingleQuoted()
  if (c === 0x7b /* { */) return fastFlowMap(minIndent)
  if (c === 0x5b /* [ */) return fastFlowSeq(minIndent)
  if (
    c === 0x26 || // &
    c === 0x21 || // !
    c === 0x2a || // *
    c === 0x40 || // @
    c === 0x60 || // `
    c === 0x25 || // %
    c === 0x23 || // #
    c === 0x5d || // ]
    c === 0x7d || // }
    c === 0x2c // ,
  ) {
    return FALLBACK
  }
  if (
    (c === 0x2d || c === 0x3f || c === 0x3a) &&
    (isWsBreakEof(pos + 1) ||
      (pos + 1 < len && isFlowInd(src.charCodeAt(pos + 1))))
  ) {
    return FALLBACK
  }
  return fastFlowPlain()
}

/**
 * Fast flow sequence parser `[ a, b, ... ]`.
 *
 * @param {number} minIndent
 * @returns {unknown[] | typeof FALLBACK}
 */
function fastFlowSeq(minIndent) {
  if (++depth > maxDepth || depth > MAX_FAST_DEPTH) return FALLBACK
  pos++ // skip '['
  /** @type {unknown[]} */
  const arr = []
  while (true) {
    if (pos < len && src.charCodeAt(pos) <= 0x23) {
      if (!skipFlowWs(minIndent)) return FALLBACK
    }
    if (pos >= len) return FALLBACK
    let c = src.charCodeAt(pos)
    if (c === 0x5d /* ] */) {
      pos++
      depth--
      return arr
    }
    if (c === 0x3f || c === 0x3a || c === 0x2c || c === 0x7d) return FALLBACK
    const item = fastFlowValue(minIndent)
    if (item === FALLBACK) return FALLBACK
    if (pos < len && src.charCodeAt(pos) <= 0x23) {
      if (!skipFlowWs(minIndent)) return FALLBACK
    }
    if (pos >= len) return FALLBACK
    c = src.charCodeAt(pos)
    if (c === 0x3a /* : -> single-pair implicit map inside flow seq */) {
      return FALLBACK
    }
    arr.push(item)
    if (c === 0x2c /* , */) {
      pos++
      continue
    }
    if (c === 0x5d /* ] */) {
      pos++
      depth--
      return arr
    }
    return FALLBACK
  }
}

/**
 * Fast flow mapping parser `{ "a": 1, "b": 2 }` with `lastRecordKeys`
 * prediction and provably-unique key fast insertion.
 *
 * @param {number} minIndent
 * @returns {Record<string, unknown> | typeof FALLBACK}
 */
function fastFlowMap(minIndent) {
  if (++depth > maxDepth || depth > MAX_FAST_DEPTH) return FALLBACK
  if (depth > maxUsedDepth) maxUsedDepth = depth
  pos++ // skip '{'
  /** @type {Record<string, unknown>} */
  const obj = nullProto ? Object.create(null) : {}

  const expected = keysByDepth[depth]
  let produced = expected
  let matched = expected !== null
  let kc = 0
  let cacheable = rejectDup

  while (true) {
    if (pos < len && src.charCodeAt(pos) <= 0x23) {
      if (!skipFlowWs(minIndent)) return FALLBACK
    }
    if (pos >= len) return FALLBACK
    let c = src.charCodeAt(pos)
    if (c === 0x7d /* } */) {
      pos++
      break
    }
    if (c === 0x3f || c === 0x3a || c === 0x2c || c === 0x5d) return FALLBACK

    /** @type {string} */
    let key
    let keyMatched = false
    if (
      matched &&
      expected !== null &&
      kc < expected.length &&
      c === 0x22 /* " */ &&
      fastMatchFlowKey(expected[kc])
    ) {
      key = expected[kc]
      keyMatched = true
    } else {
      const rawKey = c === 0x22 ? fastDoubleQuoted() : fastFlowValue(minIndent)
      if (rawKey === FALLBACK) return FALLBACK
      if (rawKey !== null && typeof rawKey === 'object') return FALLBACK
      key = internKey(
        typeof rawKey === 'string'
          ? rawKey
          : rawKey === null
            ? ''
            : typeof rawKey === 'number' && Object.is(rawKey, -0)
              ? '0'
              : String(rawKey)
      )
      if (
        matched &&
        expected !== null &&
        kc < expected.length &&
        expected[kc] === key
      ) {
        keyMatched = true
      } else {
        if (matched) {
          produced = expected === null ? [] : expected.slice(0, kc)
          matched = false
        }
        if (produced === null) produced = []
        if (key === '__proto__') cacheable = false
        produced.push(key)
      }
    }
    kc++

    if (pos < len && src.charCodeAt(pos) <= 0x23) {
      if (!skipFlowWs(minIndent)) return FALLBACK
    }
    if (pos >= len) return FALLBACK
    c = src.charCodeAt(pos)
    if (c !== 0x3a /* : */) return FALLBACK
    pos++ // skip ':'

    if (pos < len && src.charCodeAt(pos) <= 0x23) {
      if (!skipFlowWs(minIndent)) return FALLBACK
    }
    if (pos >= len) return FALLBACK
    const vc = src.charCodeAt(pos)
    if (vc === 0x2c || vc === 0x7d) return FALLBACK
    const val = fastFlowValue(minIndent)
    if (val === FALLBACK) return FALLBACK

    // Provably unique & non-__proto__ when key matched `expected[kc - 1]`!
    if (keyMatched) {
      obj[key] = val
    } else if (!storeKeyChecked(obj, key, val)) {
      return FALLBACK
    }

    if (pos < len && src.charCodeAt(pos) <= 0x23) {
      if (!skipFlowWs(minIndent)) return FALLBACK
    }
    if (pos >= len) return FALLBACK
    c = src.charCodeAt(pos)
    if (c === 0x2c /* , */) {
      pos++
      continue
    }
    if (c === 0x7d /* } */) {
      pos++
      break
    }
    return FALLBACK
  }

  if (cacheable && kc > 0) {
    if (!matched && produced !== null) {
      keysByDepth[depth] = produced
    } else if (matched && expected !== null) {
      keysByDepth[depth] =
        kc === expected.length ? expected : expected.slice(0, kc)
    }
  }
  depth--
  return obj
}

/**
 * Fast literal block scalar `|` (default clip, no explicit indent, no tabs)
 * for common CI/config multiline strings. Falls back for `>`, `|+`, `|-`,
 * explicit indent digits, leading blank lines, or whitespace-only trailing lines.
 *
 * @param {number} parentIndent
 * @returns {string | typeof FALLBACK}
 */
function fastLiteralBlockScalar(parentIndent) {
  if (src.charCodeAt(pos) !== 0x7c /* | */) return FALLBACK
  let p = pos + 1
  let chomp = 0
  if (p < len) {
    const h = src.charCodeAt(p)
    if (h === 0x2d /* - */) {
      chomp = -1
      p++
    } else if (h === 0x2b /* + */) {
      return FALLBACK
    } else if (h >= 0x30 && h <= 0x39) {
      return FALLBACK
    }
  }
  while (
    p < len &&
    (src.charCodeAt(p) === 0x20 || src.charCodeAt(p) === 0x09)
  ) {
    p++
  }
  if (p < len && src.charCodeAt(p) !== 0x0a && src.charCodeAt(p) !== 0x0d) {
    return FALLBACK
  }
  pos = p
  if (!consumeBreak()) return ''

  let contentIndent = -1
  /** @type {string[]} */
  const lines = []
  let trailingEmpty = 0

  while (pos < len) {
    const lStart = pos
    if (docMarkerAt(lStart) !== 0) break
    let spaces = 0
    while (pos < len && src.charCodeAt(pos) === 0x20) {
      pos++
      spaces++
    }
    if (isBreakEof(pos)) {
      if (contentIndent < 0) return FALLBACK // leading blank line -> full parser
      if (spaces > contentIndent) return FALLBACK // whitespace-only content line
      lines.push('')
      trailingEmpty++
      if (!consumeBreak()) break
      continue
    }
    if (contentIndent < 0) {
      if (spaces <= parentIndent) {
        if (src.charCodeAt(pos) === 0x09) return FALLBACK
        pos = lStart
        break
      }
      contentIndent = spaces
    } else if (spaces < contentIndent) {
      pos = lStart
      break
    }
    trailingEmpty = 0
    const cStart = lStart + contentIndent
    let nlIdx = src.indexOf('\n', cStart)
    if (nlIdx === -1) nlIdx = len
    let cEnd = nlIdx
    if (cEnd > cStart && src.charCodeAt(cEnd - 1) === 0x0d) cEnd--
    if (nextCr < cStart) {
      const r = src.indexOf('\r', cStart)
      nextCr = r === -1 ? len : r
    }
    if (nextCr < cEnd) {
      cEnd = nextCr
      nlIdx = nextCr
    }
    if (!validateSlice(cStart, cEnd)) return FALLBACK
    lines.push(src.slice(cStart, cEnd))
    pos = nlIdx
    if (!consumeBreak()) break
  }

  const endIdx = lines.length - trailingEmpty
  if (endIdx <= 0) return ''
  const body =
    endIdx === lines.length
      ? lines.join('\n')
      : lines.slice(0, endIdx).join('\n')
  return chomp === -1 ? body : `${body}\n`
}

/**
 * Scan a single-line plain scalar value starting at `pos` in block context,
 * verifying there is no nested `: `, no disallowed control chars, and no
 * more-indented plain scalar continuation on the next line.
 *
 * @param {number} minIndent
 * @returns {unknown}
 */
function fastBlockPlainScalar(minIndent) {
  const start = pos
  let p = start
  let lastNonWs = start
  while (p < len) {
    const c = src.charCodeAt(p)
    if (c <= 0x20) {
      if (c === 0x20 || c === 0x09) {
        p++
        continue
      }
      if (c === 0x0a || c === 0x0d) break
      return FALLBACK
    }
    if (c >= 0x7f) {
      if (!isValidNonAscii(c, p)) return FALLBACK
      if (c >= 0xd800 && c <= 0xdbff) p++
      p++
      lastNonWs = p
      continue
    }
    if (c === 0x23 /* # */ && p > start) {
      const prev = src.charCodeAt(p - 1)
      if (prev === 0x20 || prev === 0x09) break
    }
    if (c === 0x3a /* : */ && isWsBreakEof(p + 1)) {
      return FALLBACK // nested mapping or syntax error -> full parser
    }
    p++
    lastNonWs = p
  }

  // Skip trailing comment if stopped on ` #`
  let afterVal = p
  if (afterVal < len && src.charCodeAt(afterVal) === 0x23) {
    pos = afterVal
    if (!skipCommentChecked()) return FALLBACK
    afterVal = pos
  }

  // Check if next line is a more-indented continuation (multiline plain scalar)
  let nextPos = afterVal
  let crossedBreak = false
  if (nextPos < len) {
    const nc = src.charCodeAt(nextPos)
    if (nc === 0x0a) {
      nextPos++
      crossedBreak = true
    } else if (nc === 0x0d) {
      nextPos++
      if (nextPos < len && src.charCodeAt(nextPos) === 0x0a) nextPos++
      crossedBreak = true
    }
  }
  if (crossedBreak && nextPos < len) {
    let sp = nextPos
    let spaces = 0
    while (sp < len && src.charCodeAt(sp) === 0x20) {
      sp++
      spaces++
    }
    if (sp < len) {
      const fch = src.charCodeAt(sp)
      if (
        fch === 0x0a ||
        fch === 0x0d ||
        fch === 0x09 ||
        (spaces > minIndent && fch !== 0x23)
      ) {
        return FALLBACK
      }
    }
  }

  const val = resolvePlainScalar(src, start, lastNonWs, 'core', false, start)
  if (crossedBreak) {
    pos = nextPos
    lineStart = nextPos
  } else {
    pos = afterVal
  }
  return val
}

/**
 * Parse a block mapping value starting right after `:`.
 *
 * @param {number} mapIndent
 * @returns {unknown}
 */
function fastBlockMapValue(mapIndent) {
  // Skip horizontal spaces after `:`
  while (pos < len && src.charCodeAt(pos) === 0x20) pos++
  if (pos < len && src.charCodeAt(pos) === 0x09) return FALLBACK

  if (pos < len) {
    const c = src.charCodeAt(pos)
    // Same-line value (not newline, not comment)
    if (c !== 0x0a && c !== 0x0d && c !== 0x23) {
      if (c === 0x22 /* " */) {
        const s = fastDoubleQuoted()
        if (s === FALLBACK) return FALLBACK
        // Must end line cleanly (no `: ` after quoted value)
        while (
          pos < len &&
          (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
        )
          pos++
        if (pos < len && src.charCodeAt(pos) === 0x23) {
          if (!skipCommentChecked()) return FALLBACK
        }
        if (!isBreakEof(pos)) return FALLBACK
        consumeBreak()
        return s
      }
      if (c === 0x27 /* ' */) {
        const s = fastSingleQuoted()
        if (s === FALLBACK) return FALLBACK
        while (
          pos < len &&
          (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
        )
          pos++
        if (pos < len && src.charCodeAt(pos) === 0x23) {
          if (!skipCommentChecked()) return FALLBACK
        }
        if (!isBreakEof(pos)) return FALLBACK
        consumeBreak()
        return s
      }
      if (c === 0x5b /* [ */) {
        const seq = fastFlowSeq(mapIndent)
        if (seq === FALLBACK) return FALLBACK
        while (
          pos < len &&
          (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
        )
          pos++
        if (pos < len && src.charCodeAt(pos) === 0x23) {
          if (!skipCommentChecked()) return FALLBACK
        }
        if (!isBreakEof(pos)) return FALLBACK
        consumeBreak()
        return seq
      }
      if (c === 0x7b /* { */) {
        const mp = fastFlowMap(mapIndent)
        if (mp === FALLBACK) return FALLBACK
        while (
          pos < len &&
          (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
        )
          pos++
        if (pos < len && src.charCodeAt(pos) === 0x23) {
          if (!skipCommentChecked()) return FALLBACK
        }
        if (!isBreakEof(pos)) return FALLBACK
        consumeBreak()
        return mp
      }
      if (c === 0x7c /* | */) {
        return fastLiteralBlockScalar(mapIndent)
      }
      if (
        c === 0x26 || // &
        c === 0x21 || // !
        c === 0x2a || // *
        c === 0x3e || // >
        c === 0x25 || // %
        c === 0x40 || // @
        c === 0x60 || // `
        ((c === 0x2d || c === 0x3f || c === 0x3a) && isWsBreakEof(pos + 1))
      ) {
        return FALLBACK
      }
      return fastBlockPlainScalar(mapIndent)
    }
  }

  // Value is on subsequent line(s) (or empty -> null)
  if (!skipBlankLines()) return FALLBACK
  if (pos >= len || docMarkerAt(pos) !== 0) return null
  const col = pos - lineStart
  const nc = src.charCodeAt(pos)
  if (nc === 0x2d /* - */ && isWsBreakEof(pos + 1)) {
    if (col < mapIndent) return null
    return fastBlockSeq(col)
  }
  if (col <= mapIndent) return null
  return fastBlockNode(col)
}

/**
 * Parse a block sequence starting at `seqIndent` (`src[pos] === '-'`).
 *
 * @param {number} seqIndent
 * @returns {unknown[] | typeof FALLBACK}
 */
function fastBlockSeq(seqIndent) {
  if (++depth > maxDepth || depth > MAX_FAST_DEPTH) return FALLBACK
  /** @type {unknown[]} */
  const arr = []
  while (true) {
    pos++ // skip '-'
    if (pos < len && src.charCodeAt(pos) === 0x09) return FALLBACK
    while (pos < len && src.charCodeAt(pos) === 0x20) pos++
    if (pos < len && src.charCodeAt(pos) === 0x09) return FALLBACK

    if (pos >= len || isBreakEof(pos) || src.charCodeAt(pos) === 0x23) {
      if (!skipBlankLines()) return FALLBACK
      if (
        pos >= len ||
        docMarkerAt(pos) !== 0 ||
        pos - lineStart <= seqIndent
      ) {
        arr.push(null)
      } else {
        const item = fastBlockNode(pos - lineStart)
        if (item === FALLBACK) return FALLBACK
        arr.push(item)
      }
    } else {
      const itemCol = pos - lineStart
      const item = fastBlockNode(itemCol)
      if (item === FALLBACK) return FALLBACK
      arr.push(item)
    }

    if (!skipBlankLines()) return FALLBACK
    if (pos >= len || docMarkerAt(pos) !== 0) break
    const col = pos - lineStart
    if (col < seqIndent) break
    if (col > seqIndent) return FALLBACK
    if (src.charCodeAt(pos) !== 0x2d || !isWsBreakEof(pos + 1)) break
  }
  depth--
  return arr
}

/**
 * Read a single-line plain or quoted block mapping key at `pos`, leaving `pos`
 * at the `:` character. Returns `FALLBACK` if not a valid simple key.
 *
 * @returns {string | typeof FALLBACK}
 */
function fastReadBlockKey() {
  const c0 = src.charCodeAt(pos)
  if (c0 === 0x22 /* " */) {
    const s = fastDoubleQuoted()
    if (s === FALLBACK) return FALLBACK
    while (pos < len && src.charCodeAt(pos) === 0x20) pos++
    if (pos >= len || src.charCodeAt(pos) !== 0x3a || !isWsBreakEof(pos + 1)) {
      return FALLBACK
    }
    return s
  }
  if (c0 === 0x27 /* ' */) {
    const s = fastSingleQuoted()
    if (s === FALLBACK) return FALLBACK
    while (pos < len && src.charCodeAt(pos) === 0x20) pos++
    if (pos >= len || src.charCodeAt(pos) !== 0x3a || !isWsBreakEof(pos + 1)) {
      return FALLBACK
    }
    return s
  }
  if (
    c0 === 0x26 || // &
    c0 === 0x21 || // !
    c0 === 0x2a || // *
    c0 === 0x3f || // ?
    c0 === 0x3a || // :
    c0 === 0x5b || // [
    c0 === 0x7b || // {
    c0 === 0x7c || // |
    c0 === 0x3e || // >
    c0 === 0x23 || // #
    c0 === 0x25 || // %
    c0 === 0x40 || // @
    c0 === 0x60 || // `
    (c0 === 0x2d && isWsBreakEof(pos + 1))
  ) {
    return FALLBACK
  }

  const start = pos
  let p = start
  let lastNonWs = start
  while (p < len) {
    const c = src.charCodeAt(p)
    if (c === 0x3a /* : */ && isWsBreakEof(p + 1)) {
      if (lastNonWs === start) return FALLBACK
      pos = p
      const resolved = resolvePlainScalar(
        src,
        start,
        lastNonWs,
        'core',
        false,
        start
      )
      return internKey(
        typeof resolved === 'string'
          ? resolved
          : resolved === null
            ? ''
            : typeof resolved === 'number' && Object.is(resolved, -0)
              ? '0'
              : String(resolved)
      )
    }
    if (c <= 0x20) {
      if (c === 0x20 || c === 0x09) {
        p++
        continue
      }
      return FALLBACK
    }
    if (c >= 0x7f) {
      if (!isValidNonAscii(c, p)) return FALLBACK
      if (c >= 0xd800 && c <= 0xdbff) p++
    }
    if (c === 0x23 /* # */ && p > start) {
      const prev = src.charCodeAt(p - 1)
      if (prev === 0x20 || prev === 0x09) return FALLBACK
    }
    p++
    lastNonWs = p
  }
  return FALLBACK
}

/**
 * Parse a block mapping at `mapIndent`, given its already-parsed first key
 * (with `pos` pointing at `:`). Uses `lastRecordKeys` prediction so repeated
 * record shapes allocate zero key strings and skip redundant duplicate checks.
 *
 * @param {number} mapIndent
 * @param {string} firstKey
 * @param {boolean} firstMatched
 * @returns {Record<string, unknown> | typeof FALLBACK}
 */
function fastBlockMap(mapIndent, firstKey, firstMatched) {
  if (++depth > maxDepth || depth > MAX_FAST_DEPTH) return FALLBACK
  if (depth > maxUsedDepth) maxUsedDepth = depth
  /** @type {Record<string, unknown>} */
  const obj = nullProto ? Object.create(null) : {}

  const expected = keysByDepth[depth]
  let produced = firstMatched ? expected : null
  let matched = firstMatched
  let cacheable = rejectDup
  let kc = 0
  let key = firstKey
  let keyMatched = firstMatched

  while (true) {
    if (!keyMatched) {
      if (
        matched &&
        expected !== null &&
        kc < expected.length &&
        expected[kc] === key
      ) {
        keyMatched = true
      } else {
        if (matched) {
          produced = expected === null ? [] : expected.slice(0, kc)
          matched = false
        }
        if (produced === null) produced = []
        if (key === '__proto__') cacheable = false
        produced.push(key)
      }
    }
    kc++

    pos++ // skip ':'
    const val = fastBlockMapValue(mapIndent)
    if (val === FALLBACK) return FALLBACK

    if (keyMatched) {
      obj[key] = val
    } else if (!storeKeyChecked(obj, key, val)) {
      return FALLBACK
    }

    if (!skipBlankLines()) return FALLBACK
    if (pos >= len || docMarkerAt(pos) !== 0) break
    const col = pos - lineStart
    if (col < mapIndent) break
    if (col > mapIndent) return FALLBACK

    // Predict next key via `keysByDepth[depth]`
    if (
      matched &&
      expected !== null &&
      kc < expected.length &&
      fastMatchBlockKey(expected[kc])
    ) {
      key = expected[kc]
      keyMatched = true
    } else {
      const nextKey = fastReadBlockKey()
      if (nextKey === FALLBACK) return FALLBACK
      key = nextKey
      keyMatched = false
    }
  }

  if (cacheable && kc > 0) {
    if (!matched && produced !== null) {
      keysByDepth[depth] = produced
    } else if (matched && expected !== null) {
      keysByDepth[depth] =
        kc === expected.length ? expected : expected.slice(0, kc)
    }
  }
  depth--
  return obj
}

/**
 * Parse any block node starting at `nodeIndent`.
 * Uses a single-pass line scan for plain text to avoid scanning block sequence
 * scalars twice (once for key lookahead and once for scalar resolution).
 *
 * @param {number} nodeIndent
 * @returns {unknown}
 */
function fastBlockNode(nodeIndent) {
  const c = src.charCodeAt(pos)
  if (c === 0x2d /* - */ && isWsBreakEof(pos + 1)) {
    return fastBlockSeq(nodeIndent)
  }
  if (c === 0x7b /* { */) {
    const mp = fastFlowMap(nodeIndent - 1)
    if (mp === FALLBACK) return FALLBACK
    while (
      pos < len &&
      (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
    )
      pos++
    if (pos < len && src.charCodeAt(pos) === 0x23) {
      if (!skipCommentChecked()) return FALLBACK
    }
    if (!isBreakEof(pos)) return FALLBACK
    consumeBreak()
    return mp
  }
  if (c === 0x5b /* [ */) {
    const seq = fastFlowSeq(nodeIndent - 1)
    if (seq === FALLBACK) return FALLBACK
    while (
      pos < len &&
      (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
    )
      pos++
    if (pos < len && src.charCodeAt(pos) === 0x23) {
      if (!skipCommentChecked()) return FALLBACK
    }
    if (!isBreakEof(pos)) return FALLBACK
    consumeBreak()
    return seq
  }
  if (c === 0x7c /* | */) {
    return fastLiteralBlockScalar(nodeIndent - 1)
  }
  if (
    c === 0x26 || // &
    c === 0x21 || // !
    c === 0x2a || // *
    c === 0x3f || // ?
    c === 0x3a || // :
    c === 0x3e || // >
    c === 0x25 || // %
    c === 0x40 || // @
    c === 0x60 || // `
    c === 0x23 // #
  ) {
    return FALLBACK
  }

  // Try matching expected first key at the child map depth (`depth + 1`)
  const expectedChild = keysByDepth[depth + 1]
  if (
    expectedChild !== null &&
    expectedChild.length > 0 &&
    fastMatchBlockKey(expectedChild[0])
  ) {
    return fastBlockMap(nodeIndent, expectedChild[0], true)
  }

  // Quoted node: could be a quoted mapping key (`"200": ...`) or quoted scalar
  if (c === 0x22 /* " */ || c === 0x27 /* ' */) {
    const s = c === 0x22 ? fastDoubleQuoted() : fastSingleQuoted()
    if (s === FALLBACK) return FALLBACK
    while (pos < len && src.charCodeAt(pos) === 0x20) pos++
    if (pos < len && src.charCodeAt(pos) === 0x3a && isWsBreakEof(pos + 1)) {
      return fastBlockMap(nodeIndent, internKey(s), false)
    }
    while (
      pos < len &&
      (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
    )
      pos++
    if (pos < len && src.charCodeAt(pos) === 0x23) {
      if (!skipCommentChecked()) return FALLBACK
    }
    if (!isBreakEof(pos)) return FALLBACK
    consumeBreak()
    return s
  }

  // Single-pass scan for plain text: either block map key (`key: ...`) or plain scalar!
  const start = pos
  let p = start
  let lastNonWs = start
  while (p < len) {
    const ch = src.charCodeAt(p)
    if (ch === 0x3a /* : */ && isWsBreakEof(p + 1)) {
      if (lastNonWs === start) return FALLBACK
      pos = p
      const resolved = resolvePlainScalar(
        src,
        start,
        lastNonWs,
        'core',
        false,
        start
      )
      const key = internKey(
        typeof resolved === 'string'
          ? resolved
          : resolved === null
            ? ''
            : typeof resolved === 'number' && Object.is(resolved, -0)
              ? '0'
              : String(resolved)
      )
      return fastBlockMap(nodeIndent, key, false)
    }
    if (ch <= 0x20) {
      if (ch === 0x20 || ch === 0x09) {
        p++
        continue
      }
      if (ch === 0x0a || ch === 0x0d) break
      return FALLBACK
    }
    if (ch >= 0x7f) {
      if (!isValidNonAscii(ch, p)) return FALLBACK
      if (ch >= 0xd800 && ch <= 0xdbff) p++
    }
    if (ch === 0x23 /* # */ && p > start) {
      const prev = src.charCodeAt(p - 1)
      if (prev === 0x20 || prev === 0x09) break
    }
    p++
    lastNonWs = p
  }

  // Not a mapping key -> finish plain scalar directly without rescanning!
  let afterVal = p
  if (afterVal < len && src.charCodeAt(afterVal) === 0x23) {
    pos = afterVal
    if (!skipCommentChecked()) return FALLBACK
    afterVal = pos
  }
  let nextPos = afterVal
  let crossedBreak = false
  if (nextPos < len) {
    const nc = src.charCodeAt(nextPos)
    if (nc === 0x0a) {
      nextPos++
      crossedBreak = true
    } else if (nc === 0x0d) {
      nextPos++
      if (nextPos < len && src.charCodeAt(nextPos) === 0x0a) nextPos++
      crossedBreak = true
    }
  }
  if (crossedBreak && nextPos < len) {
    let sp = nextPos
    let spaces = 0
    while (sp < len && src.charCodeAt(sp) === 0x20) {
      sp++
      spaces++
    }
    if (sp < len) {
      const fch = src.charCodeAt(sp)
      if (
        fch === 0x0a ||
        fch === 0x0d ||
        fch === 0x09 ||
        (spaces > nodeIndent - 1 && fch !== 0x23)
      ) {
        return FALLBACK
      }
    }
  }

  const val = resolvePlainScalar(src, start, lastNonWs, 'core', false, start)
  if (crossedBreak) {
    pos = nextPos
    lineStart = nextPos
  } else {
    pos = afterVal
  }
  return val
}

/**
 * Attempt to parse an entire YAML 1.2 Core Schema stream via the TurboFan fast
 * path. Returns `FALLBACK` if any complex feature, deep nesting (`>= 64`), or
 * syntax/security error requires the full iterative parser.
 *
 * @param {string} input
 * @param {number} maxDepthOpt
 * @param {boolean} rejectDuplicateKeys
 * @param {boolean} nullPrototype
 * @param {number} maxDocuments
 * @param {boolean} singleOnly
 * @returns {unknown[] | typeof FALLBACK}
 */
export function fastParseStream(
  input,
  maxDepthOpt,
  rejectDuplicateKeys,
  nullPrototype,
  maxDocuments,
  singleOnly
) {
  if (busy) return FALLBACK
  busy = true
  src = input
  len = input.length
  pos = 0
  lineStart = 0
  depth = 0
  maxDepth = maxDepthOpt
  rejectDup = rejectDuplicateKeys
  nullProto = nullPrototype
  nextBackslash = -1
  nextNewline = -1
  nextCr = -1
  maxUsedDepth = 0
  keyCache = len >= 1024 ? new Map() : null

  try {
    if (len > 0 && src.charCodeAt(0) === 0xfeff) {
      pos = 1
      lineStart = 1
    }

    /** @type {unknown[]} */
    const docs = []

    while (pos < len) {
      if (!skipBlankLines()) return FALLBACK
      if (pos >= len) break
      if (src.charCodeAt(pos) === 0x25 /* % directive */) return FALLBACK
      if (src.charCodeAt(pos) === 0xfeff) return FALLBACK

      const marker = docMarkerAt(pos)
      if (marker === 2 /* ... */) {
        pos += 3
        while (
          pos < len &&
          (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
        )
          pos++
        if (pos < len && src.charCodeAt(pos) === 0x23) {
          if (!skipCommentChecked()) return FALLBACK
        }
        if (!isBreakEof(pos)) return FALLBACK
        consumeBreak()
        continue
      }

      if (marker === 1 /* --- */) {
        pos += 3
        while (
          pos < len &&
          (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
        )
          pos++
        if (pos < len && src.charCodeAt(pos) === 0x23) {
          if (!skipCommentChecked()) return FALLBACK
        }
        if (!isBreakEof(pos)) return FALLBACK // same-line content after --- -> full parser
        consumeBreak()
        if (!skipBlankLines()) return FALLBACK
      }

      if (singleOnly && docs.length >= 1) return FALLBACK
      if (docs.length >= maxDocuments) return FALLBACK

      if (pos >= len || docMarkerAt(pos) !== 0) {
        docs.push(null)
        continue
      }

      const val = fastBlockNode(pos - lineStart)
      if (val === FALLBACK) return FALLBACK
      docs.push(val)

      if (!skipBlankLines()) return FALLBACK
      if (pos < len) {
        const endM = docMarkerAt(pos)
        if (endM === 2 /* ... */) {
          pos += 3
          while (
            pos < len &&
            (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09)
          )
            pos++
          if (pos < len && src.charCodeAt(pos) === 0x23) {
            if (!skipCommentChecked()) return FALLBACK
          }
          if (!isBreakEof(pos)) return FALLBACK
          consumeBreak()
        } else if (endM !== 1) {
          return FALLBACK
        }
      }
    }

    return docs
  } finally {
    src = ''
    keyCache = null
    for (let i = 0; i <= maxUsedDepth; i++) keysByDepth[i] = null
    busy = false
  }
}
