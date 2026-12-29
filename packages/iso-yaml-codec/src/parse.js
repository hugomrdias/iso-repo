/**
 * Iterative, strict-by-default YAML 1.2.2 parser (full spec engine + fast-path
 * dispatch).
 *
 * Delegates standard Core Schema documents (depth <= 64) to `fast-parse.js`,
 * and falls back to the explicit heap-stack `parseFullStream` engine for
 * directives, anchors/aliases, tags, explicit `?` keys, `useMaps`,
 * JSON/Failsafe schemas, `intAsBigInt`, `mergeKeys`, deep nesting
 * (`depth > 64`), event streaming, and structured error reporting.
 *
 * @module
 */

import { YamlError, yamlErrorAt } from './errors.js'
import { FALLBACK, fastParseStream } from './fast-parse.js'
import {
  NOT_MATCHED,
  resolveBuiltinScalarTag,
  resolvePlainScalar,
  TAG_MAP,
  TAG_MERGE,
  TAG_SEQ,
  TAG_STR,
} from './scalars.js'
import { decodeDoubleEscape, hexDigit } from './strings.js'
import { normalizeInput } from './utf8.js'
import { YamlTag } from './values.js'

/**
 * @import {
 *   IntAsBigIntMode,
 *   ParseOptions,
 *   TagResolver,
 *   UnknownTagMode,
 *   YamlErrorCode,
 *   YamlSchema,
 * } from './types.js'
 */

const F_FLOW = 4
const F_ANCHOR_STOP = 8

const CHAR_FLAGS = new Uint8Array(128)
CHAR_FLAGS[0x09] = F_ANCHOR_STOP
CHAR_FLAGS[0x20] = F_ANCHOR_STOP
CHAR_FLAGS[0x0a] = F_ANCHOR_STOP
CHAR_FLAGS[0x0d] = F_ANCHOR_STOP
CHAR_FLAGS[0x2c] = F_FLOW | F_ANCHOR_STOP
CHAR_FLAGS[0x5b] = F_FLOW | F_ANCHOR_STOP
CHAR_FLAGS[0x5d] = F_FLOW | F_ANCHOR_STOP
CHAR_FLAGS[0x7b] = F_FLOW | F_ANCHOR_STOP
CHAR_FLAGS[0x7d] = F_FLOW | F_ANCHOR_STOP

const FRAME_DOC = 0
const FRAME_BLOCK_MAP = 1
const FRAME_BLOCK_SEQ = 2
const FRAME_FLOW_MAP = 3
const FRAME_FLOW_SEQ = 4
const FRAME_FLOW_PAIR = 5
const FRAME_MAYBE_BLOCK_KEY = 6

const PHASE_EXPECT_KEY = 0
const PHASE_EXPLICIT_KEY = 1
const PHASE_EXPECT_VAL = 2

const ST_VALUE = 0
const ST_DELIVER = 1
const ST_BLOCK_SEQ_NEXT = 2
const ST_BLOCK_MAP_NEXT = 3
const ST_BLOCK_MAP_AFTER_KEY = 4
const ST_FLOW_SEQ_NEXT = 5
const ST_FLOW_MAP_NEXT = 6
const ST_FLOW_MAP_AFTER_KEY = 7
const ST_DONE = 8

const MERGE_KEY_SENTINEL = Symbol('yaml-merge-key')

const RE_BAD_CHAR =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: YAML 1.2 §5.1 explicitly rejects raw control characters
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x84\x86-\x9f\ud800-\udfff\ufffe\uffff]/

/**
 * @typedef {object} ResolvedParseConfig
 * @property {YamlSchema} schema
 * @property {boolean} useMaps
 * @property {boolean} nullPrototype
 * @property {boolean} rejectDuplicateKeys
 * @property {number} maxDepth
 * @property {number} maxBytes
 * @property {number} maxAliasCount
 * @property {number} maxAliasDepth
 * @property {number} maxDocuments
 * @property {IntAsBigIntMode} intAsBigInt
 * @property {boolean} mergeKeys
 * @property {UnknownTagMode} unknownTags
 * @property {Record<string, TagResolver> | undefined} tags
 * @property {boolean} rejectInvalidUtf8
 */

/** @type {ResolvedParseConfig} */
const DEFAULT_CONFIG = {
  schema: 'core',
  useMaps: false,
  nullPrototype: false,
  rejectDuplicateKeys: true,
  maxDepth: 128,
  maxBytes: Number.POSITIVE_INFINITY,
  maxAliasCount: 100,
  maxAliasDepth: 16,
  maxDocuments: 1024,
  intAsBigInt: false,
  mergeKeys: false,
  unknownTags: 'reject',
  tags: undefined,
  rejectInvalidUtf8: true,
}

/** @type {WeakMap<ParseOptions, ResolvedParseConfig>} */
const configCache = new WeakMap()

/**
 * @param {ParseOptions | undefined} options
 * @returns {ResolvedParseConfig}
 */
function resolveConfig(options) {
  if (options === undefined) return DEFAULT_CONFIG
  const cached = configCache.get(options)
  if (cached !== undefined) return cached
  /** @type {ResolvedParseConfig} */
  const cfg = {
    schema: options.schema ?? 'core',
    useMaps: options.useMaps ?? false,
    nullPrototype: options.nullPrototype ?? false,
    rejectDuplicateKeys: options.rejectDuplicateKeys ?? true,
    maxDepth: options.maxDepth ?? 128,
    maxBytes: options.maxBytes ?? Number.POSITIVE_INFINITY,
    maxAliasCount: options.maxAliasCount ?? 100,
    maxAliasDepth: options.maxAliasDepth ?? 16,
    maxDocuments: options.maxDocuments ?? 1024,
    intAsBigInt: options.intAsBigInt ?? false,
    mergeKeys: options.mergeKeys ?? false,
    unknownTags: options.unknownTags ?? 'reject',
    tags: options.tags,
    rejectInvalidUtf8: options.rejectInvalidUtf8 ?? true,
  }
  if (Object.isFrozen(options)) configCache.set(options, cfg)
  return cfg
}

/**
 * @typedef {object} AnchorEntry
 * @property {unknown} v
 * @property {number} w
 * @property {number} d
 * @property {boolean} b
 */

/**
 * Compact iterative stack frame (short keys reduce unmangled property overhead).
 *
 * @typedef {object} Frame
 * @property {number} k - kind
 * @property {number} ind - indent
 * @property {number} pInd - parentIndent
 * @property {number} ph - phase
 * @property {unknown} tgt - target container
 * @property {unknown} key - pending key
 * @property {number} kOff - keyOffset
 * @property {boolean} kMrg - keyIsMerge
 * @property {boolean} kQ - keyWasQuotedOrFlow
 * @property {boolean} exp - explicitKey
 * @property {string | null} anc - anchor
 * @property {string | null} tag - tag
 * @property {number} tOff - tagOffset
 * @property {number} aw - aliasWeight
 * @property {number} ad - maxChildAliasDepth
 * @property {number} sLn - startLine
 * @property {number} sCol - startCol
 * @property {string | null} oAnc - outerAnchor
 * @property {string | null} oTag - outerTag
 * @property {number} oTOff - outerTagOffset
 * @property {unknown[] | null} mrg - deferredMerges
 * @property {boolean} comma - needComma
 */

/**
 * @typedef {object} NodeProps
 * @property {string | null} anc
 * @property {string | null} tag
 * @property {number} tOff
 * @property {number} ln
 * @property {number} col
 */

/** @typedef {(event: string) => void} EventSink */

/** @param {string} str */
function escapeTreeVal(str) {
  let out = ''
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c === 0x5c) out += '\\\\'
    else if (c === 0x0a) out += '\\n'
    else if (c === 0x0d) out += '\\r'
    else if (c === 0x09) out += '\\t'
    else if (c === 0x00) out += '\\0'
    else if (c === 0x08) out += '\\b'
    else out += str[i]
  }
  return out
}

/** @param {string | null} anchor @param {string | null} tag */
function formatTreeProps(anchor, tag) {
  return `${anchor === null ? '' : ` &${anchor}`}${tag !== null && tag !== '!' ? ` <${tag}>` : ''}`
}

/** @param {string} src */
function validateCharacters(src) {
  if (!RE_BAD_CHAR.test(src)) return
  const len = src.length
  for (let i = 0; i < len; i++) {
    const c = src.charCodeAt(i)
    if ((c >= 0x20 && c <= 0x7e) || c === 0x0a || c === 0x0d || c === 0x09) {
      continue
    }
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f && c !== 0x85)) {
      throw yamlErrorAt(
        'ERR_YAML_INVALID_CHARACTER',
        'Disallowed control character',
        src,
        i
      )
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < len ? src.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) {
        throw yamlErrorAt(
          'ERR_YAML_INVALID_CHARACTER',
          'Lone high surrogate',
          src,
          i
        )
      }
      i++
    } else if ((c >= 0xdc00 && c <= 0xdfff) || c === 0xfffe || c === 0xffff) {
      throw yamlErrorAt(
        'ERR_YAML_INVALID_CHARACTER',
        'Disallowed Unicode character',
        src,
        i
      )
    }
  }
}

/**
 * Assign `(key, value)` on a plain object safely (`__proto__`-immune).
 *
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {unknown} value
 */
function setOwnProp(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, '__proto__', {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  } else {
    obj[key] = value
  }
}

/**
 * @param {unknown} target
 * @param {unknown} key
 * @param {unknown} value
 * @param {ResolvedParseConfig} cfg
 * @param {string} src
 * @param {number} keyOffset
 */
function setMapEntry(target, key, value, cfg, src, keyOffset) {
  if (cfg.useMaps) {
    const map = /** @type {Map<unknown, unknown>} */ (target)
    if (cfg.rejectDuplicateKeys && map.has(key)) {
      throw yamlErrorAt(
        'ERR_YAML_DUPLICATE_KEY',
        'Duplicate mapping key',
        src,
        keyOffset
      )
    }
    map.set(key, value)
    return
  }
  if (key !== null && typeof key === 'object') {
    throw yamlErrorAt(
      'ERR_YAML_COMPLEX_KEY',
      'Complex key requires useMaps: true',
      src,
      keyOffset
    )
  }
  const strKey =
    typeof key === 'string'
      ? key
      : key === null
        ? ''
        : typeof key === 'number' && Object.is(key, -0)
          ? '0'
          : String(key)
  const obj = /** @type {Record<string, unknown>} */ (target)
  if (cfg.rejectDuplicateKeys && Object.hasOwn(obj, strKey)) {
    throw yamlErrorAt(
      'ERR_YAML_DUPLICATE_KEY',
      'Duplicate mapping key',
      src,
      keyOffset
    )
  }
  setOwnProp(obj, strKey, value)
}

/** @param {ResolvedParseConfig} cfg */
function createMap(cfg) {
  if (cfg.useMaps) return new Map()
  return cfg.nullPrototype ? Object.create(null) : {}
}

/**
 * @param {unknown} target
 * @param {unknown[]} sources
 * @param {ResolvedParseConfig} cfg
 * @param {string} src
 * @param {number} offset
 */
function applyMergeSources(target, sources, cfg, src, offset) {
  /** @param {unknown} source */
  const mergeOne = (source) => {
    if (
      source === null ||
      typeof source !== 'object' ||
      Array.isArray(source)
    ) {
      throw yamlErrorAt(
        'ERR_YAML_SYNTAX',
        'Invalid merge key value',
        src,
        offset
      )
    }
    if (cfg.useMaps) {
      const dst = /** @type {Map<unknown, unknown>} */ (target)
      for (const [k, v] of /** @type {Map<unknown, unknown>} */ (source)) {
        if (!dst.has(k)) dst.set(k, v)
      }
      return
    }
    const dst = /** @type {Record<string, unknown>} */ (target)
    const sObj = /** @type {Record<string, unknown>} */ (source)
    for (const k of Object.keys(sObj)) {
      if (!Object.hasOwn(dst, k)) setOwnProp(dst, k, sObj[k])
    }
  }
  for (const val of sources) {
    if (Array.isArray(val)) {
      for (const item of val) mergeOne(item)
    } else {
      mergeOne(val)
    }
  }
}

/** @param {number} c */
function isTagHandleChar(c) {
  return (
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    c === 0x2d
  )
}

/**
 * Full iterative YAML 1.2.2 stream parser. Uses closure-scoped cursor state
 * and local functions so bundlers can mangle all internal identifiers cleanly.
 *
 * @param {string} src
 * @param {ResolvedParseConfig} cfg
 * @param {EventSink | null} emit
 * @param {boolean} singleOnly
 * @returns {unknown[]}
 */
function parseFullStream(src, cfg, emit, singleOnly) {
  const len = src.length
  let pos = 0
  let lineStart = 0
  let lineNum = 0
  /** @type {Map<string, string> | null} */
  let tagHandles = null
  /** @type {Map<string, AnchorEntry> | null} */
  let anchors = null
  let totalAliasWeight = 0
  let hasYamlDirective = false
  let plainStart = 0
  let plainEnd = 0
  /** @type {string | null} */
  let plainText = null
  let plainMultiline = false

  /**
   * @param {YamlErrorCode} code
   * @param {string} message
   * @param {number} [offset]
   * @returns {never}
   */
  function fail(code, message, offset = pos) {
    throw yamlErrorAt(code, message, src, offset)
  }

  function resetDocState() {
    tagHandles = null
    if (anchors !== null) anchors.clear()
    totalAliasWeight = 0
    hasYamlDirective = false
  }

  function emptyVal() {
    return cfg.schema === 'failsafe' ? '' : null
  }

  function consumeBreak() {
    if (pos >= len) return false
    const c = src.charCodeAt(pos)
    if (c === 0x0a) {
      pos++
      lineStart = pos
      lineNum++
      return true
    }
    if (c === 0x0d) {
      pos++
      if (pos < len && src.charCodeAt(pos) === 0x0a) pos++
      lineStart = pos
      lineNum++
      return true
    }
    return false
  }

  /** @param {number} p */
  function isBreakOrEof(p) {
    if (p >= len) return true
    const c = src.charCodeAt(p)
    return c === 0x0a || c === 0x0d
  }

  /** @param {number} p */
  function isWsBreakOrEof(p) {
    if (p >= len) return true
    const c = src.charCodeAt(p)
    return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d
  }

  /** @param {number} p */
  function isFlowStop(p) {
    if (isWsBreakOrEof(p)) return true
    const c = src.charCodeAt(p)
    return c < 128 && (CHAR_FLAGS[c] & F_FLOW) !== 0
  }

  /** @param {number} p @returns {1 | 2 | 0} */
  function docMarkerAt(p) {
    if (p !== lineStart || p + 3 > len || !isWsBreakOrEof(p + 3)) return 0
    const c0 = src.charCodeAt(p)
    if (
      c0 === 0x2d &&
      src.charCodeAt(p + 1) === 0x2d &&
      src.charCodeAt(p + 2) === 0x2d
    ) {
      return 1
    }
    if (
      c0 === 0x2e &&
      src.charCodeAt(p + 1) === 0x2e &&
      src.charCodeAt(p + 2) === 0x2e
    ) {
      return 2
    }
    return 0
  }

  function skipHorizontalWs() {
    const start = pos
    while (pos < len) {
      const c = src.charCodeAt(pos)
      if (c === 0x20 || c === 0x09) pos++
      else break
    }
    return pos > start
  }

  function skipComment() {
    if (pos < len && src.charCodeAt(pos) === 0x23) {
      pos++
      while (pos < len && !isBreakOrEof(pos)) pos++
    }
  }

  function skipIndicatorSep() {
    const start = pos
    let sawTab = false
    while (pos < len) {
      const c = src.charCodeAt(pos)
      if (c === 0x20) pos++
      else if (c === 0x09) {
        sawTab = true
        pos++
      } else break
    }
    if (pos > start && pos < len && src.charCodeAt(pos) === 0x23) skipComment()
    return !isBreakOrEof(pos) && sawTab
  }

  /** @param {boolean} [allowTabs=false] */
  function skipBlankLinesAndComments(allowTabs = false) {
    while (pos < len) {
      let hadWs = false
      if (allowTabs || pos > lineStart) {
        hadWs = skipHorizontalWs()
      } else {
        const start = pos
        while (pos < len && src.charCodeAt(pos) === 0x20) pos++
        hadWs = pos > start
      }
      if (pos >= len) break
      const c = src.charCodeAt(pos)
      if (c === 0x23 && (hadWs || pos === lineStart)) skipComment()
      if (consumeBreak()) continue
      if (c === 0x09 && !allowTabs) {
        let p = pos
        while (
          p < len &&
          (src.charCodeAt(p) === 0x20 || src.charCodeAt(p) === 0x09)
        )
          p++
        if (p >= len || isBreakOrEof(p) || src.charCodeAt(p) === 0x23) {
          pos = p
          skipComment()
          if (consumeBreak()) continue
        }
      }
      break
    }
  }

  /** @param {number} minIndent */
  function skipFlowWs(minIndent) {
    let crossed = false
    while (pos < len) {
      const hadWs = skipHorizontalWs()
      if (pos >= len) break
      if (
        src.charCodeAt(pos) === 0x23 &&
        (hadWs || pos === lineStart || crossed)
      ) {
        skipComment()
      }
      if (!consumeBreak()) break
      crossed = true
      if (docMarkerAt(pos) !== 0)
        fail('ERR_YAML_SYNTAX', 'Unexpected document marker in flow collection')
      let spaces = 0
      while (pos < len && src.charCodeAt(pos) === 0x20) {
        pos++
        spaces++
      }
      const afterSpaces = pos
      skipHorizontalWs()
      if (isBreakOrEof(pos) || src.charCodeAt(pos) === 0x23) continue
      if (spaces <= minIndent && minIndent >= 0) {
        fail(
          'ERR_YAML_SYNTAX',
          'Insufficient indentation in flow collection',
          afterSpaces
        )
      }
    }
  }

  /** @param {YamlErrorCode} code */
  function expectEndOfDirectiveLine(code) {
    const hadWs = skipHorizontalWs()
    if (pos < len && src.charCodeAt(pos) === 0x23) {
      if (!hadWs) fail(code, 'Comment requires whitespace')
      skipComment()
    }
    if (!isBreakOrEof(pos)) fail(code, 'Unexpected trailing content')
    consumeBreak()
  }

  function parseDirectives() {
    while (pos < len) {
      skipBlankLinesAndComments(true)
      if (pos !== lineStart || src.charCodeAt(pos) !== 0x25) break

      const dirOff = pos
      pos++
      const nameStart = pos
      while (pos < len && !isWsBreakOrEof(pos)) pos++
      const name = src.slice(nameStart, pos)
      if (name.length === 0)
        fail('ERR_YAML_INVALID_DIRECTIVE', 'Empty directive', dirOff)

      if (name === 'YAML') {
        if (hasYamlDirective)
          fail(
            'ERR_YAML_INVALID_DIRECTIVE',
            'Duplicate %YAML directive',
            dirOff
          )
        hasYamlDirective = true
        if (!skipHorizontalWs())
          fail('ERR_YAML_INVALID_DIRECTIVE', 'Missing %YAML version')
        const verStart = pos
        while (pos < len && !isWsBreakOrEof(pos)) pos++
        const ver = src.slice(verStart, pos)
        const dot = ver.indexOf('.')
        if (
          dot <= 0 ||
          dot === ver.length - 1 ||
          !/^\d+$/.test(ver.slice(0, dot)) ||
          !/^\d+$/.test(ver.slice(dot + 1))
        ) {
          fail('ERR_YAML_INVALID_DIRECTIVE', 'Invalid %YAML version', verStart)
        }
        if (Number(ver.slice(0, dot)) !== 1) {
          fail(
            'ERR_YAML_INVALID_DIRECTIVE',
            'Unsupported YAML major version',
            verStart
          )
        }
        expectEndOfDirectiveLine('ERR_YAML_INVALID_DIRECTIVE')
      } else if (name === 'TAG') {
        if (!skipHorizontalWs())
          fail('ERR_YAML_INVALID_DIRECTIVE', 'Missing %TAG handle')
        const hStart = pos
        if (src.charCodeAt(pos) !== 0x21)
          fail(
            'ERR_YAML_INVALID_DIRECTIVE',
            'Tag handle must start with !',
            hStart
          )
        pos++
        if (pos < len && !isWsBreakOrEof(pos)) {
          if (src.charCodeAt(pos) === 0x21) {
            pos++
          } else {
            while (pos < len && src.charCodeAt(pos) !== 0x21) {
              if (!isTagHandleChar(src.charCodeAt(pos)))
                fail('ERR_YAML_INVALID_DIRECTIVE', 'Invalid %TAG handle')
              pos++
            }
            if (pos >= len || src.charCodeAt(pos) !== 0x21) {
              fail(
                'ERR_YAML_INVALID_DIRECTIVE',
                'Named %TAG handle must end with !',
                hStart
              )
            }
            pos++
          }
        }
        const handle = src.slice(hStart, pos)
        if (!isWsBreakOrEof(pos) || !skipHorizontalWs())
          fail('ERR_YAML_INVALID_DIRECTIVE', 'Missing %TAG prefix')
        const pStart = pos
        while (pos < len && !isWsBreakOrEof(pos)) pos++
        const prefix = src.slice(pStart, pos)
        if (prefix.length === 0)
          fail('ERR_YAML_INVALID_DIRECTIVE', 'Missing %TAG prefix', pStart)
        if (tagHandles === null) {
          tagHandles = new Map([
            ['!', '!'],
            ['!!', 'tag:yaml.org,2002:'],
          ])
        }
        if (
          (handle !== '!' && handle !== '!!' && tagHandles.has(handle)) ||
          (handle === '!' && tagHandles.get('!') !== '!') ||
          (handle === '!!' && tagHandles.get('!!') !== 'tag:yaml.org,2002:')
        ) {
          fail('ERR_YAML_INVALID_DIRECTIVE', 'Duplicate %TAG handle', hStart)
        }
        tagHandles.set(handle, prefix)
        expectEndOfDirectiveLine('ERR_YAML_INVALID_DIRECTIVE')
      } else {
        while (pos < len && !isBreakOrEof(pos)) pos++
        consumeBreak()
      }
    }
  }

  /** @param {number} startOffset */
  function readAnchorName(startOffset) {
    const start = pos
    while (pos < len) {
      const c = src.charCodeAt(pos)
      if (c < 128 && (CHAR_FLAGS[c] & F_ANCHOR_STOP) !== 0) break
      pos++
    }
    if (pos === start)
      fail('ERR_YAML_SYNTAX', 'Empty anchor or alias name', startOffset)
    return src.slice(start, pos)
  }

  /** @param {string} raw @param {number} offset */
  function decodeTagSuffix(raw, offset) {
    if (!raw.includes('%')) return raw
    const bytes = []
    for (let i = 0; i < raw.length; i++) {
      const c = raw.charCodeAt(i)
      if (c === 0x25) {
        const hi = i + 2 < raw.length ? hexDigit(raw.charCodeAt(i + 1)) : -1
        const lo = i + 2 < raw.length ? hexDigit(raw.charCodeAt(i + 2)) : -1
        if (hi < 0 || lo < 0)
          fail(
            'ERR_YAML_INVALID_TAG',
            'Invalid percent-escape in tag',
            offset + i
          )
        bytes.push((hi << 4) | lo)
        i += 2
      } else if (c < 0x80) {
        bytes.push(c)
      } else {
        for (const b of new TextEncoder().encode(raw[i])) bytes.push(b)
      }
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(
      new Uint8Array(bytes)
    )
  }

  function readTag() {
    const start = pos
    pos++
    if (pos >= len || isWsBreakOrEof(pos)) return '!'

    const next = src.charCodeAt(pos)
    if (next === 0x3c) {
      pos++
      const uriStart = pos
      while (pos < len) {
        const c = src.charCodeAt(pos)
        if (c === 0x3e) {
          const uri = src.slice(uriStart, pos)
          pos++
          if (uri.length === 0)
            fail('ERR_YAML_INVALID_TAG', 'Empty verbatim tag', start)
          return uri
        }
        if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
          fail('ERR_YAML_INVALID_TAG', 'Whitespace in verbatim tag')
        }
        pos++
      }
      fail('ERR_YAML_INVALID_TAG', 'Unterminated verbatim tag', start)
    }

    if (next < 128 && (CHAR_FLAGS[next] & F_FLOW) !== 0) return '!'

    let handle = '!'
    let suffixStart = pos
    if (next === 0x21) {
      handle = '!!'
      pos++
      suffixStart = pos
    } else {
      let scan = pos
      let validNamed = true
      while (scan < len) {
        const c = src.charCodeAt(scan)
        if (c === 0x21) {
          if (validNamed) {
            handle = src.slice(start, scan + 1)
            pos = scan + 1
            suffixStart = pos
          }
          break
        }
        if (c < 128 && (CHAR_FLAGS[c] & F_ANCHOR_STOP) !== 0) break
        if (!isTagHandleChar(c)) validNamed = false
        scan++
      }
    }

    while (pos < len) {
      const c = src.charCodeAt(pos)
      if (c < 128 && (CHAR_FLAGS[c] & F_ANCHOR_STOP) !== 0) break
      if (c === 0x21) fail('ERR_YAML_INVALID_TAG', 'Unexpected ! in tag suffix')
      pos++
    }

    const rawSuffix = src.slice(suffixStart, pos)
    if (handle !== '!' && rawSuffix.length === 0)
      fail('ERR_YAML_INVALID_TAG', 'Missing tag suffix', start)
    const prefix =
      tagHandles === null
        ? handle === '!'
          ? '!'
          : handle === '!!'
            ? 'tag:yaml.org,2002:'
            : undefined
        : tagHandles.get(handle)
    if (prefix === undefined)
      fail('ERR_YAML_INVALID_TAG', 'Undeclared tag handle', start)
    return prefix + decodeTagSuffix(rawSuffix, suffixStart)
  }

  /** @param {number} start */
  function lineHasBlockColon(start) {
    let inSingle = false
    let inDouble = false
    let flow = 0
    for (let p = start; p < len; p++) {
      const c = src.charCodeAt(p)
      if (c === 0x0a || c === 0x0d) return false
      if (inSingle) {
        if (c === 0x27) {
          if (p + 1 < len && src.charCodeAt(p + 1) === 0x27) p++
          else inSingle = false
        }
      } else if (inDouble) {
        if (c === 0x5c) p++
        else if (c === 0x22) inDouble = false
      } else if (c === 0x27) inSingle = true
      else if (c === 0x22) inDouble = true
      else if (c === 0x5b || c === 0x7b) flow++
      else if (c === 0x5d || c === 0x7d) {
        if (flow > 0) flow--
      } else if (
        c === 0x23 &&
        p > start &&
        (src.charCodeAt(p - 1) === 0x20 || src.charCodeAt(p - 1) === 0x09)
      ) {
        return false
      } else if (c === 0x3a && flow === 0 && isWsBreakOrEof(p + 1)) {
        return true
      }
    }
    return false
  }

  /**
   * @param {number} minIndent
   * @param {boolean} inFlow
   * @param {boolean} [allowIndentlessSeq=false]
   * @returns {NodeProps | null}
   */
  function readProperties(minIndent, inFlow, allowIndentlessSeq = false) {
    if (pos >= len) return null
    const c0 = src.charCodeAt(pos)
    if (c0 !== 0x26 && c0 !== 0x21) return null

    /** @type {NodeProps} */
    const props = {
      anc: null,
      tag: null,
      tOff: -1,
      ln: lineNum,
      col: pos - lineStart,
    }

    while (pos < len) {
      const c = src.charCodeAt(pos)
      if (c === 0x26) {
        if (props.anc !== null)
          fail('ERR_YAML_SYNTAX', 'Duplicate anchor on node')
        const off = pos
        pos++
        props.anc = readAnchorName(off)
      } else if (c === 0x21) {
        if (props.tag !== null) fail('ERR_YAML_SYNTAX', 'Duplicate tag on node')
        props.tOff = pos
        props.tag = readTag()
      } else {
        break
      }

      const beforeWs = pos
      const savedLine = lineNum
      const savedLS = lineStart
      if (inFlow) {
        skipFlowWs(minIndent)
      } else {
        const hadWs = skipHorizontalWs()
        if (pos < len && src.charCodeAt(pos) === 0x23 && hadWs) skipComment()
        if (isBreakOrEof(pos)) skipBlankLinesAndComments(false)
      }

      if (pos >= len) break
      const next = src.charCodeAt(pos)
      const isIndentless =
        allowIndentlessSeq &&
        next === 0x2d &&
        isWsBreakOrEof(pos + 1) &&
        pos - lineStart === minIndent

      if (next === 0x26 || next === 0x21) {
        if (!inFlow && lineNum > savedLine) {
          if (pos - lineStart <= minIndent) {
            pos = beforeWs
            lineNum = savedLine
            lineStart = savedLS
            break
          }
          if (
            (next === 0x26 && props.anc !== null) ||
            (next === 0x21 && props.tag !== null) ||
            lineHasBlockColon(pos)
          ) {
            break
          }
        }
        if (pos === beforeWs)
          fail('ERR_YAML_SYNTAX', 'Missing whitespace between properties')
        continue
      }

      if (
        !inFlow &&
        lineNum > savedLine &&
        pos - lineStart <= minIndent &&
        !isIndentless
      ) {
        pos = beforeWs
        lineNum = savedLine
        lineStart = savedLS
        break
      }
      if (
        !inFlow &&
        lineNum === savedLine &&
        pos === beforeWs &&
        !isWsBreakOrEof(pos)
      ) {
        fail('ERR_YAML_SYNTAX', 'Expected whitespace after property')
      }
      break
    }

    return props
  }

  /** @param {number} minIndent */
  function foldQuotedBreaks(minIndent) {
    let breaks = 0
    while (consumeBreak()) {
      breaks++
      if (docMarkerAt(pos) !== 0)
        fail('ERR_YAML_SYNTAX', 'Document marker inside quoted string')
      let spaces = 0
      while (pos < len && src.charCodeAt(pos) === 0x20) {
        pos++
        spaces++
      }
      const afterSpaces = pos
      skipHorizontalWs()
      if (isBreakOrEof(pos)) continue
      if (spaces <= minIndent && minIndent >= 0) {
        fail(
          'ERR_YAML_SYNTAX',
          'Insufficient indentation in quoted string',
          afterSpaces
        )
      }
      break
    }
    return breaks === 1 ? ' ' : '\n'.repeat(breaks - 1)
  }

  /** @param {number} minIndent */
  function readDoubleQuoted(minIndent) {
    const openOffset = pos
    pos++
    let out = ''
    let lastEscapedEnd = 0

    while (pos < len) {
      const c = src.charCodeAt(pos)
      if (c === 0x22) {
        pos++
        return out
      }
      if (c === 0x5c) {
        const nextPos = pos + 1
        if (nextPos < len && isBreakOrEof(nextPos)) {
          pos = nextPos
          consumeBreak()
          if (docMarkerAt(pos) !== 0)
            fail(
              'ERR_YAML_SYNTAX',
              'Document marker inside double-quoted string'
            )
          let spaces = 0
          while (pos < len && src.charCodeAt(pos) === 0x20) {
            pos++
            spaces++
          }
          const afterSpaces = pos
          skipHorizontalWs()
          if (!isBreakOrEof(pos) && spaces <= minIndent && minIndent >= 0) {
            fail(
              'ERR_YAML_SYNTAX',
              'Insufficient indentation in double-quoted string',
              afterSpaces
            )
          }
          lastEscapedEnd = out.length
          continue
        }
        const esc = decodeDoubleEscape(src, nextPos)
        out += esc.char
        lastEscapedEnd = out.length
        pos = esc.nextPos
        continue
      }
      if (c === 0x0a || c === 0x0d) {
        if (out.length > lastEscapedEnd) {
          let trimEnd = out.length
          while (trimEnd > lastEscapedEnd) {
            const tc = out.charCodeAt(trimEnd - 1)
            if (tc === 0x20 || tc === 0x09) trimEnd--
            else break
          }
          if (trimEnd < out.length) out = out.slice(0, trimEnd)
        }
        out += foldQuotedBreaks(minIndent)
        continue
      }
      const segStart = pos
      while (pos < len) {
        const ch = src.charCodeAt(pos)
        if (ch === 0x22 || ch === 0x5c || ch === 0x0a || ch === 0x0d) break
        pos++
      }
      out += src.slice(segStart, pos)
    }

    fail('ERR_YAML_SYNTAX', 'Unterminated double-quoted string', openOffset)
  }

  /** @param {number} minIndent */
  function readSingleQuoted(minIndent) {
    const openOffset = pos
    pos++
    let out = ''

    while (pos < len) {
      const c = src.charCodeAt(pos)
      if (c === 0x27) {
        if (pos + 1 < len && src.charCodeAt(pos + 1) === 0x27) {
          out += "'"
          pos += 2
          continue
        }
        pos++
        return out
      }
      if (c === 0x0a || c === 0x0d) {
        let trimEnd = out.length
        while (trimEnd > 0) {
          const tc = out.charCodeAt(trimEnd - 1)
          if (tc === 0x20 || tc === 0x09) trimEnd--
          else break
        }
        if (trimEnd < out.length) out = out.slice(0, trimEnd)
        out += foldQuotedBreaks(minIndent)
        continue
      }
      const segStart = pos
      while (pos < len) {
        const ch = src.charCodeAt(pos)
        if (ch === 0x27 || ch === 0x0a || ch === 0x0d) break
        pos++
      }
      out += src.slice(segStart, pos)
    }

    fail('ERR_YAML_SYNTAX', 'Unterminated single-quoted string', openOffset)
  }

  /** @param {number} parentIndent */
  function readBlockScalar(parentIndent) {
    const headerOffset = pos
    const folded = src.charCodeAt(pos) === 0x3e
    const style = folded ? '>' : '|'
    pos++

    let chomp = 0
    let explicitIndent = 0
    for (let k = 0; k < 2 && pos < len; k++) {
      const c = src.charCodeAt(pos)
      if (c === 0x2d || c === 0x2b) {
        if (chomp !== 0) fail('ERR_YAML_SYNTAX', 'Duplicate chomp indicator')
        chomp = c === 0x2d ? -1 : 1
        pos++
      } else if (c >= 0x31 && c <= 0x39) {
        if (explicitIndent !== 0)
          fail('ERR_YAML_SYNTAX', 'Duplicate indent indicator')
        explicitIndent = c - 0x30
        pos++
      } else if (c === 0x30) {
        fail('ERR_YAML_SYNTAX', 'Block indent cannot be 0')
      } else {
        break
      }
    }

    const hadWs = skipHorizontalWs()
    if (pos < len && src.charCodeAt(pos) === 0x23) {
      if (!hadWs) fail('ERR_YAML_SYNTAX', 'Comment requires whitespace')
      skipComment()
    }
    if (!isBreakOrEof(pos))
      fail('ERR_YAML_SYNTAX', 'Invalid block scalar header', headerOffset)
    if (!consumeBreak()) return { text: '', style }

    let contentIndent =
      explicitIndent > 0 ? Math.max(parentIndent, 0) + explicitIndent : -1
    /** @type {string[]} */
    const lines = []
    /** @type {boolean[]} */
    const isEmpty = []
    let maxBlankSpaces = 0
    let maxBlankOff = pos
    let foundContent = false

    while (pos < len) {
      const lStart = pos
      if (docMarkerAt(lStart) !== 0) break
      let spaces = 0
      while (pos < len && src.charCodeAt(pos) === 0x20) {
        pos++
        spaces++
      }
      if (isBreakOrEof(pos)) {
        if (!foundContent && spaces > maxBlankSpaces) {
          maxBlankSpaces = spaces
          maxBlankOff = lStart
        }
        if (contentIndent >= 0 && spaces > contentIndent) {
          lines.push(' '.repeat(spaces - contentIndent))
          isEmpty.push(false)
        } else {
          lines.push('')
          isEmpty.push(true)
        }
        if (!consumeBreak()) break
        continue
      }
      if (contentIndent < 0) {
        if (spaces <= parentIndent) {
          if (src.charCodeAt(pos) === 0x09)
            fail('ERR_YAML_SYNTAX', 'Tab cannot indent block scalar')
          pos = lStart
          break
        }
        if (maxBlankSpaces > spaces) {
          fail(
            'ERR_YAML_SYNTAX',
            'Leading blank line exceeds block scalar indent',
            maxBlankOff
          )
        }
        contentIndent = spaces
      } else if (spaces < contentIndent) {
        pos = lStart
        break
      }
      foundContent = true
      const cStart = lStart + contentIndent
      pos = cStart
      while (pos < len && !isBreakOrEof(pos)) pos++
      lines.push(src.slice(cStart, pos))
      isEmpty.push(false)
      if (!consumeBreak()) break
    }

    let lastIdx = lines.length - 1
    while (lastIdx >= 0 && isEmpty[lastIdx]) lastIdx--
    const trailingEmpty = lines.length - 1 - lastIdx
    if (lastIdx < 0)
      return { text: chomp === 1 ? '\n'.repeat(lines.length) : '', style }

    let body = ''
    if (folded) {
      let prevMore = false
      let pendingEmpty = 0
      let started = false
      for (let i = 0; i <= lastIdx; i++) {
        if (isEmpty[i]) {
          if (started) pendingEmpty++
          else body += '\n'
          continue
        }
        const line = lines[i]
        const firstCh = line.length > 0 ? line.charCodeAt(0) : 0
        const more = firstCh === 0x20 || firstCh === 0x09
        if (!started) {
          body += line
          started = true
        } else if (pendingEmpty > 0) {
          body +=
            '\n'.repeat(more || prevMore ? pendingEmpty + 1 : pendingEmpty) +
            line
          pendingEmpty = 0
        } else {
          body += (more || prevMore ? '\n' : ' ') + line
        }
        prevMore = more
      }
    } else {
      body =
        lastIdx === lines.length - 1
          ? lines.join('\n')
          : lines.slice(0, lastIdx + 1).join('\n')
    }

    return {
      text:
        chomp === -1
          ? body
          : `${body}${'\n'.repeat(chomp === 1 ? 1 + trailingEmpty : 1)}`,
      style,
    }
  }

  /** @param {number} start @param {boolean} inFlow @param {boolean} allowColon @returns {[number, number]} */
  function scanPlainLine(start, inFlow, allowColon) {
    let p = start
    let lastNonWs = start
    while (p < len) {
      const c = src.charCodeAt(p)
      if (c === 0x0a || c === 0x0d) break
      if (c === 0x20 || c === 0x09) {
        p++
        continue
      }
      if (
        c === 0x23 &&
        p > start &&
        (src.charCodeAt(p - 1) === 0x20 || src.charCodeAt(p - 1) === 0x09)
      ) {
        break
      }
      if (inFlow && c < 128 && (CHAR_FLAGS[c] & F_FLOW) !== 0) break
      if (
        c === 0x3a &&
        allowColon &&
        (inFlow ? isFlowStop(p + 1) : isWsBreakOrEof(p + 1))
      )
        break
      p++
      lastNonWs = p
    }
    return [p, lastNonWs]
  }

  /** @param {number} minIndent @param {boolean} inFlow @param {boolean} allowColon */
  function readPlainScalar(minIndent, inFlow, allowColon) {
    const start = pos
    const [p0, lastNonWs] = scanPlainLine(start, inFlow, allowColon)
    pos = lastNonWs

    if (p0 >= len || !isBreakOrEof(p0)) {
      plainStart = start
      plainEnd = lastNonWs
      plainText = null
      plainMultiline = false
      return
    }

    const savedPos = pos
    const savedLS = lineStart
    const savedLN = lineNum
    pos = p0
    let out = ''
    let multiline = false

    while (pos < len) {
      const beforePos = pos
      const beforeLS = lineStart
      const beforeLN = lineNum
      let breaks = 0
      let cont = false

      while (consumeBreak()) {
        breaks++
        if (docMarkerAt(pos) !== 0) break
        let spaces = 0
        while (pos < len && src.charCodeAt(pos) === 0x20) {
          pos++
          spaces++
        }
        skipHorizontalWs()
        if (isBreakOrEof(pos)) continue
        const ch = src.charCodeAt(pos)
        if (ch === 0x23) break
        if (spaces > minIndent) {
          if (inFlow && ch < 128 && (CHAR_FLAGS[ch] & F_FLOW) !== 0) break
          if (ch === 0x3a && allowColon && isWsBreakOrEof(pos + 1)) break
          cont = true
        }
        break
      }

      if (!cont) {
        if (!multiline) {
          pos = savedPos
          lineStart = savedLS
          lineNum = savedLN
          plainStart = start
          plainEnd = lastNonWs
          plainText = null
          plainMultiline = false
          return
        }
        pos = beforePos
        lineStart = beforeLS
        lineNum = beforeLN
        plainStart = start
        plainEnd = lastNonWs
        plainText = out
        plainMultiline = true
        return
      }

      if (!multiline) {
        out = src.slice(start, lastNonWs)
        multiline = true
      }
      out += breaks === 1 ? ' ' : '\n'.repeat(breaks - 1)
      const segStart = pos
      const [segP, segEnd] = scanPlainLine(segStart, inFlow, allowColon)
      out += src.slice(segStart, segEnd)
      pos = segEnd
      if (segP >= len || !isBreakOrEof(segP)) {
        plainStart = start
        plainEnd = segEnd
        plainText = out
        plainMultiline = true
        return
      }
      pos = segP
    }

    plainStart = start
    plainEnd = lastNonWs
    plainText = multiline ? out : null
    plainMultiline = multiline
    if (!multiline) {
      pos = savedPos
      lineStart = savedLS
      lineNum = savedLN
    }
  }

  /**
   * @param {string | null} tag
   * @param {number} tagOff
   * @param {unknown} value
   * @param {string | null} rawText
   * @param {number} sStart
   * @param {number} sEnd
   * @param {boolean} quoted
   */
  function applyScalarTag(tag, tagOff, value, rawText, sStart, sEnd, quoted) {
    if (tag === null) return value
    const text = rawText === null ? src.slice(sStart, sEnd) : rawText
    if (tag === '!') return text
    if (cfg.tags !== undefined && Object.hasOwn(cfg.tags, tag)) {
      return cfg.tags[tag](quoted ? text : value, tag)
    }
    const builtin = resolveBuiltinScalarTag(
      tag,
      text,
      cfg.schema,
      cfg.intAsBigInt,
      src,
      tagOff
    )
    if (builtin !== NOT_MATCHED) return builtin
    if (cfg.unknownTags === 'ignore') return quoted ? text : value
    if (cfg.unknownTags === 'preserve')
      return new YamlTag(tag, quoted ? text : value)
    fail('ERR_YAML_INVALID_TAG', 'Unknown YAML tag', tagOff)
  }

  /** @param {string | null} tag @param {number} tagOff @param {number} errOff */
  function resolvePlainWithTag(tag, tagOff, errOff) {
    if (tag === null) {
      return plainText === null
        ? resolvePlainScalar(
            src,
            plainStart,
            plainEnd,
            cfg.schema,
            cfg.intAsBigInt,
            errOff
          )
        : resolvePlainScalar(
            plainText,
            0,
            plainText.length,
            cfg.schema,
            cfg.intAsBigInt,
            errOff
          )
    }
    const raw = plainText === null ? src.slice(plainStart, plainEnd) : plainText
    const base =
      tag === '!'
        ? raw
        : resolvePlainScalar(
            raw,
            0,
            raw.length,
            cfg.schema,
            cfg.intAsBigInt,
            errOff
          )
    return applyScalarTag(tag, tagOff, base, raw, plainStart, plainEnd, false)
  }

  /** @param {string | null} tag @param {number} tagOff @param {unknown} container @param {boolean} isSeq */
  function applyCollectionTag(tag, tagOff, container, isSeq) {
    if (tag === null || tag === '!') return container
    if (cfg.tags !== undefined && Object.hasOwn(cfg.tags, tag)) {
      return cfg.tags[tag](container, tag)
    }
    if ((isSeq && tag === TAG_SEQ) || (!isSeq && tag === TAG_MAP))
      return container
    if (tag === TAG_SEQ || tag === TAG_MAP || tag === TAG_STR) {
      fail('ERR_YAML_INVALID_TAG', 'Tag does not match node kind', tagOff)
    }
    if (cfg.unknownTags === 'ignore') return container
    if (cfg.unknownTags === 'preserve') return new YamlTag(tag, container)
    fail('ERR_YAML_INVALID_TAG', 'Unknown YAML tag', tagOff)
  }

  /** @param {string | null} anchor @param {unknown} value */
  function registerScalarAnchor(anchor, value) {
    if (anchor !== null) {
      if (anchors === null) anchors = new Map()
      anchors.set(anchor, { v: value, w: 1, d: 0, b: false })
    }
  }

  /** @param {string} name @param {number} offset */
  function resolveAlias(name, offset) {
    const entry = anchors === null ? undefined : anchors.get(name)
    if (entry === undefined)
      fail('ERR_YAML_UNDEFINED_ALIAS', 'Undefined alias', offset)
    if (entry.b) fail('ERR_YAML_CIRCULAR_ALIAS', 'Circular alias', offset)
    const nextDepth = entry.d + 1
    if (nextDepth > cfg.maxAliasDepth) {
      fail(
        'ERR_YAML_MAX_ALIASES',
        `Alias depth exceeds maxAliasDepth (${cfg.maxAliasDepth})`,
        offset
      )
    }
    totalAliasWeight += entry.w
    if (totalAliasWeight > cfg.maxAliasCount) {
      fail(
        'ERR_YAML_MAX_ALIASES',
        `Alias count exceeds maxAliasCount (${cfg.maxAliasCount})`,
        offset
      )
    }
    return { v: entry.v, w: entry.w, d: nextDepth }
  }

  function hasBlockColonAhead() {
    let p = pos
    while (
      p < len &&
      (src.charCodeAt(p) === 0x20 || src.charCodeAt(p) === 0x09)
    )
      p++
    return p < len && src.charCodeAt(p) === 0x3a && isWsBreakOrEof(p + 1)
  }

  /** @param {boolean} allowAdjacent */
  function hasFlowColonAhead(allowAdjacent) {
    let p = pos
    while (
      p < len &&
      (src.charCodeAt(p) === 0x20 || src.charCodeAt(p) === 0x09)
    )
      p++
    if (p >= len || src.charCodeAt(p) !== 0x3a) return false
    return allowAdjacent || isFlowStop(p + 1)
  }

  /** @param {boolean} [sameLineDocStart=false] */
  function parseDocument(sameLineDocStart = false) {
    /**
     * @param {number} k
     * @param {number} ind
     * @param {number} pInd
     * @param {unknown} tgt
     * @param {string | null} anc
     * @param {string | null} tag
     * @param {number} tOff
     * @returns {Frame}
     */
    const makeFrame = (k, ind, pInd, tgt, anc, tag, tOff) => ({
      k,
      ind,
      pInd,
      ph: PHASE_EXPECT_KEY,
      tgt,
      key: null,
      kOff: 0,
      kMrg: false,
      kQ: false,
      exp: false,
      anc,
      tag,
      tOff,
      aw: 0,
      ad: 0,
      sLn: lineNum,
      sCol: pos - lineStart,
      oAnc: null,
      oTag: null,
      oTOff: -1,
      mrg: null,
      comma: false,
    })

    /** @type {Frame[]} */
    const stack = [makeFrame(FRAME_DOC, -1, -1, null, null, null, -1)]
    let depth = 1
    let state = ST_VALUE

    let ctxIndent = -1
    let ctxInFlow = false
    let ctxAllowBlockMap = true
    let ctxAllowIndentlessSeq = false
    let ctxSameLineNoBlock = sameLineDocStart
    let ctxTabInSep = false

    /** @type {unknown} */
    let resVal = null
    let resWeight = 0
    let resAliasDepth = 0
    let resKeyOffset = 0
    let resKeyIsMerge = false
    let resWasQuotedOrFlow = false

    /** @param {Frame} frame @param {number} off */
    const pushFrame = (frame, off) => {
      if (depth > cfg.maxDepth) {
        fail(
          'ERR_YAML_MAX_DEPTH',
          `YAML nesting exceeds maxDepth (${cfg.maxDepth})`,
          off
        )
      }
      stack[depth++] = frame
    }

    /** @param {string | null} anc @param {unknown} tgt */
    const beginAnchor = (anc, tgt) => {
      if (anc !== null) {
        if (anchors === null) anchors = new Map()
        anchors.set(anc, { v: tgt, w: 0, d: 0, b: true })
      }
    }

    /** @param {Frame} f @param {number} w @param {number} d */
    const addChildAlias = (f, w, d) => {
      if (w > 0) f.aw = Math.min(cfg.maxAliasCount + 1, f.aw + w)
      if (d > f.ad) f.ad = d
    }

    /** @param {unknown} val @param {number} off @param {boolean} quoted @param {boolean} [isMerge=false] */
    const deliver = (val, off, quoted, isMerge = false) => {
      resVal = val
      resWeight = 0
      resAliasDepth = 0
      resKeyOffset = off
      resKeyIsMerge = isMerge
      resWasQuotedOrFlow = quoted
      state = ST_DELIVER
    }

    /** @param {string | null} anc @param {string | null} tag @param {number} tOff */
    const deliverEmpty = (anc, tag, tOff) => {
      const val = applyScalarTag(tag, tOff, emptyVal(), '', pos, pos, false)
      registerScalarAnchor(anc, val)
      if (emit !== null) emit(`=VAL${formatTreeProps(anc, tag)} :`)
      deliver(val, pos, false)
    }

    /** @param {number} ind */
    const enterFlow = (ind) => {
      ctxIndent = ind
      ctxInFlow = true
      ctxAllowBlockMap = false
      ctxAllowIndentlessSeq = false
      state = ST_VALUE
    }

    /** @param {number} ind @param {boolean} allowIndentless @param {boolean} sameLine @param {boolean} tabSep */
    const enterBlock = (ind, allowIndentless, sameLine, tabSep) => {
      ctxIndent = ind
      ctxInFlow = false
      ctxAllowBlockMap = true
      ctxAllowIndentlessSeq = allowIndentless
      ctxSameLineNoBlock = sameLine
      ctxTabInSep = tabSep
      state = ST_VALUE
    }

    /** @param {Frame} f @param {boolean} isSeq */
    const finishContainer = (f, isSeq) => {
      if (!isSeq && f.mrg !== null)
        applyMergeSources(f.tgt, f.mrg, cfg, src, f.kOff)
      const val = applyCollectionTag(f.tag, f.tOff, f.tgt, isSeq)
      if (f.anc !== null) {
        if (anchors === null) anchors = new Map()
        anchors.set(f.anc, {
          v: val,
          w: f.aw > 0 ? f.aw + 1 : 1,
          d: f.ad,
          b: false,
        })
      }
      if (emit !== null) emit(isSeq ? '-SEQ' : '-MAP')
      resVal = val
      resWeight = f.aw
      resAliasDepth = f.ad
      resWasQuotedOrFlow = f.k === FRAME_FLOW_MAP || f.k === FRAME_FLOW_SEQ
      resKeyIsMerge = false
      depth--
      state = ST_DELIVER
    }

    /** @param {boolean} isSeq @param {number} ind @param {string | null} anc @param {string | null} tag @param {number} tOff @param {number} errOff */
    const pushFlow = (isSeq, ind, anc, tag, tOff, errOff) => {
      const tgt = isSeq ? [] : createMap(cfg)
      const f = makeFrame(
        isSeq ? FRAME_FLOW_SEQ : FRAME_FLOW_MAP,
        ind,
        ind,
        tgt,
        anc,
        tag,
        tOff
      )
      beginAnchor(anc, tgt)
      if (emit !== null)
        emit(`${isSeq ? '+SEQ []' : '+MAP {}'}${formatTreeProps(anc, tag)}`)
      pushFrame(f, errOff)
      state = isSeq ? ST_FLOW_SEQ_NEXT : ST_FLOW_MAP_NEXT
    }

    /**
     * Push a newly discovered implicit-key block mapping frame and advance to
     * `ST_BLOCK_MAP_AFTER_KEY`.
     *
     * @param {number} ind
     * @param {number} pInd
     * @param {string | null} anc
     * @param {string | null} tag
     * @param {number} tOff
     * @param {unknown} keyVal
     * @param {number} kOff
     * @param {number} errOff
     * @param {boolean} [kMrg=false]
     * @returns {Frame}
     */
    const startBlockMap = (
      ind,
      pInd,
      anc,
      tag,
      tOff,
      keyVal,
      kOff,
      errOff,
      kMrg = false
    ) => {
      const tgt = createMap(cfg)
      const f = makeFrame(FRAME_BLOCK_MAP, ind, pInd, tgt, anc, tag, tOff)
      beginAnchor(anc, tgt)
      f.key = keyVal
      f.kOff = kOff
      f.kMrg = kMrg
      pushFrame(f, errOff)
      state = ST_BLOCK_MAP_AFTER_KEY
      return f
    }

    /** @param {string | null} tag */
    const isPlainMerge = (tag) =>
      cfg.mergeKeys &&
      (tag === TAG_MERGE ||
        (tag === null &&
          plainText === null &&
          plainEnd - plainStart === 2 &&
          src.charCodeAt(plainStart) === 0x3c &&
          src.charCodeAt(plainStart + 1) === 0x3c))

    while (state !== ST_DONE) {
      if (state === ST_VALUE) {
        const valueStartLine = lineNum
        if (ctxInFlow) skipFlowWs(ctxIndent)
        else skipBlankLinesAndComments(false)

        if (pos >= len || (!ctxInFlow && docMarkerAt(pos) !== 0)) {
          deliverEmpty(null, null, -1)
          continue
        }

        const startCol = pos - lineStart
        const startLine = lineNum
        const startOffset = pos

        if (!ctxInFlow && startLine > valueStartLine) {
          ctxSameLineNoBlock = false
          ctxTabInSep = false
          const isSeqDash =
            src.charCodeAt(pos) === 0x2d && isWsBreakOrEof(pos + 1)
          if (
            startCol <
            (ctxAllowIndentlessSeq && isSeqDash ? ctxIndent : ctxIndent + 1)
          ) {
            deliverEmpty(null, null, -1)
            continue
          }
        }

        let hadLeadingTab = false
        if (
          !ctxInFlow &&
          startLine > valueStartLine &&
          src.charCodeAt(pos) === 0x09
        ) {
          hadLeadingTab = true
          let peek = pos
          while (
            peek < len &&
            (src.charCodeAt(peek) === 0x09 || src.charCodeAt(peek) === 0x20)
          )
            peek++
          if (peek < len) {
            const pc = src.charCodeAt(peek)
            if (
              (pc === 0x2d || pc === 0x3f || pc === 0x3a) &&
              isWsBreakOrEof(peek + 1)
            ) {
              fail(
                'ERR_YAML_SYNTAX',
                'Tab cannot be used for block indentation'
              )
            }
          }
          pos = peek
        }

        const c = src.charCodeAt(pos)
        if (ctxInFlow && (c === 0x5d || c === 0x7d || c === 0x2c)) {
          deliverEmpty(null, null, -1)
          continue
        }

        const props = readProperties(
          ctxIndent,
          ctxInFlow,
          ctxAllowIndentlessSeq
        )
        let anchor = props === null ? null : props.anc
        let tag = props === null ? null : props.tag
        let tagOffset = props === null ? -1 : props.tOff
        const propCol = props === null ? startCol : props.col
        const propsOnOwnLine = props !== null && lineNum > props.ln
        if (propsOnOwnLine) {
          ctxSameLineNoBlock = false
          ctxTabInSep = false
        }

        const atEnd =
          pos >= len ||
          (!ctxInFlow && docMarkerAt(pos) !== 0) ||
          (ctxInFlow &&
            (src.charCodeAt(pos) === 0x5d ||
              src.charCodeAt(pos) === 0x7d ||
              src.charCodeAt(pos) === 0x2c ||
              (src.charCodeAt(pos) === 0x3a && isWsBreakOrEof(pos + 1)))) ||
          (!ctxInFlow &&
            props !== null &&
            !propsOnOwnLine &&
            src.charCodeAt(pos) === 0x3a &&
            isWsBreakOrEof(pos + 1))

        if (atEnd) {
          if (
            !ctxInFlow &&
            ctxAllowBlockMap &&
            pos < len &&
            src.charCodeAt(pos) === 0x3a &&
            isWsBreakOrEof(pos + 1)
          ) {
            const keyVal = applyScalarTag(
              tag,
              tagOffset,
              emptyVal(),
              '',
              pos,
              pos,
              false
            )
            registerScalarAnchor(anchor, keyVal)
            if (emit !== null) {
              emit('+MAP')
              emit(`=VAL${formatTreeProps(anchor, tag)} :`)
            }
            startBlockMap(
              propCol,
              ctxIndent,
              null,
              null,
              -1,
              keyVal,
              propCol,
              startOffset
            )
            continue
          }
          deliverEmpty(anchor, tag, tagOffset)
          continue
        }

        if (!ctxInFlow && propsOnOwnLine) {
          const isSeqDash =
            src.charCodeAt(pos) === 0x2d && isWsBreakOrEof(pos + 1)
          if (
            pos - lineStart <
            (ctxAllowIndentlessSeq && isSeqDash ? ctxIndent : ctxIndent + 1)
          ) {
            deliverEmpty(anchor, tag, tagOffset)
            continue
          }
        }

        const nodeOffset = pos
        const nodeCol = pos - lineStart
        const nodeLine = lineNum
        const ch = src.charCodeAt(pos)

        if (
          !ctxInFlow &&
          propsOnOwnLine &&
          ctxAllowBlockMap &&
          (ch === 0x26 || ch === 0x21)
        ) {
          const tgt = createMap(cfg)
          const mapFrame = makeFrame(
            FRAME_BLOCK_MAP,
            nodeCol,
            ctxIndent,
            tgt,
            anchor,
            tag,
            tagOffset
          )
          beginAnchor(anchor, tgt)
          if (emit !== null) emit(`+MAP${formatTreeProps(anchor, tag)}`)
          pushFrame(mapFrame, nodeOffset)
          state = ST_BLOCK_MAP_NEXT
          continue
        }

        if (ch === 0x2a) {
          if (props !== null && !propsOnOwnLine)
            fail('ERR_YAML_SYNTAX', 'Alias cannot have properties', nodeOffset)
          pos++
          const name = readAnchorName(nodeOffset)
          const alias = resolveAlias(name, nodeOffset)
          if (!ctxInFlow && ctxAllowBlockMap && hasBlockColonAhead()) {
            const mAnc = propsOnOwnLine ? anchor : null
            const mTag = propsOnOwnLine ? tag : null
            const mapFrame = startBlockMap(
              nodeCol,
              ctxIndent,
              mAnc,
              mTag,
              propsOnOwnLine ? tagOffset : -1,
              alias.v,
              nodeOffset,
              nodeOffset
            )
            if (emit !== null) {
              emit(`+MAP${formatTreeProps(mAnc, mTag)}`)
              emit(`=ALI *${name}`)
            }
            addChildAlias(mapFrame, alias.w, alias.d)
            continue
          }
          if (emit !== null) emit(`=ALI *${name}`)
          resVal = alias.v
          resWeight = alias.w
          resAliasDepth = alias.d
          resKeyOffset = nodeOffset
          resKeyIsMerge = false
          resWasQuotedOrFlow = false
          state = ST_DELIVER
          continue
        }

        if (ch === 0x5b || ch === 0x7b) {
          const isSeq = ch === 0x5b
          pos++
          if (!ctxInFlow && ctxAllowBlockMap) {
            const wrap = makeFrame(
              FRAME_MAYBE_BLOCK_KEY,
              propsOnOwnLine ? nodeCol : propCol,
              ctxIndent,
              null,
              null,
              null,
              -1
            )
            wrap.sLn = nodeLine
            wrap.sCol = propsOnOwnLine ? nodeCol : propCol
            if (propsOnOwnLine) {
              wrap.oAnc = anchor
              wrap.oTag = tag
              wrap.oTOff = tagOffset
              anchor = null
              tag = null
              tagOffset = -1
            }
            pushFrame(wrap, nodeOffset)
          }
          pushFlow(isSeq, ctxIndent, anchor, tag, tagOffset, nodeOffset)
          continue
        }

        if (
          !ctxInFlow &&
          (ch === 0x2d || (ctxAllowBlockMap && (ch === 0x3f || ch === 0x3a))) &&
          isWsBreakOrEof(pos + 1)
        ) {
          if (ctxSameLineNoBlock)
            fail(
              'ERR_YAML_SYNTAX',
              'Block collection cannot start on this line',
              nodeOffset
            )
          if (ctxTabInSep || hadLeadingTab)
            fail(
              'ERR_YAML_SYNTAX',
              'Tab cannot indent block collection',
              nodeOffset
            )
          if (props !== null && !propsOnOwnLine)
            fail(
              'ERR_YAML_SYNTAX',
              'Block collection cannot share line with properties',
              nodeOffset
            )
          const isSeq = ch === 0x2d
          /** @type {unknown} */
          const tgt = isSeq ? [] : createMap(cfg)
          const f = makeFrame(
            isSeq ? FRAME_BLOCK_SEQ : FRAME_BLOCK_MAP,
            nodeCol,
            ctxIndent,
            tgt,
            anchor,
            tag,
            tagOffset
          )
          beginAnchor(anchor, tgt)
          if (emit !== null)
            emit(`${isSeq ? '+SEQ' : '+MAP'}${formatTreeProps(anchor, tag)}`)
          pushFrame(f, nodeOffset)
          state = isSeq ? ST_BLOCK_SEQ_NEXT : ST_BLOCK_MAP_NEXT
          continue
        }

        if (!ctxInFlow && (ch === 0x7c || ch === 0x3e)) {
          const { text, style } = readBlockScalar(ctxIndent)
          const val = applyScalarTag(
            tag,
            tagOffset,
            text,
            text,
            nodeOffset,
            pos,
            true
          )
          registerScalarAnchor(anchor, val)
          if (emit !== null)
            emit(
              `=VAL${formatTreeProps(anchor, tag)} ${style}${escapeTreeVal(text)}`
            )
          deliver(val, nodeOffset, true)
          continue
        }

        if (ch === 0x22 || ch === 0x27) {
          const isDouble = ch === 0x22
          const text = isDouble
            ? readDoubleQuoted(ctxIndent)
            : readSingleQuoted(ctxIndent)
          if (
            !ctxInFlow &&
            ctxAllowBlockMap &&
            lineNum === nodeLine &&
            hasBlockColonAhead()
          ) {
            if (ctxSameLineNoBlock)
              fail(
                'ERR_YAML_SYNTAX',
                'Nested block mapping cannot start on this line',
                nodeOffset
              )
            if (ctxTabInSep || hadLeadingTab)
              fail(
                'ERR_YAML_SYNTAX',
                'Tab cannot indent block mapping',
                nodeOffset
              )
            const mAnc = propsOnOwnLine ? anchor : null
            const mTag = propsOnOwnLine ? tag : null
            const kAnchor = propsOnOwnLine ? null : anchor
            const kTag = propsOnOwnLine ? null : tag
            const keyVal = applyScalarTag(
              kTag,
              propsOnOwnLine ? -1 : tagOffset,
              text,
              text,
              nodeOffset,
              pos,
              true
            )
            registerScalarAnchor(kAnchor, keyVal)
            if (emit !== null) {
              emit(`+MAP${formatTreeProps(mAnc, mTag)}`)
              emit(
                `=VAL${formatTreeProps(kAnchor, kTag)} ${isDouble ? '"' : "'"}${escapeTreeVal(text)}`
              )
            }
            startBlockMap(
              propsOnOwnLine ? nodeCol : propCol,
              ctxIndent,
              mAnc,
              mTag,
              propsOnOwnLine ? tagOffset : -1,
              keyVal,
              nodeOffset,
              nodeOffset
            )
            continue
          }
          const val = applyScalarTag(
            tag,
            tagOffset,
            text,
            text,
            nodeOffset,
            pos,
            true
          )
          registerScalarAnchor(anchor, val)
          if (emit !== null)
            emit(
              `=VAL${formatTreeProps(anchor, tag)} ${isDouble ? '"' : "'"}${escapeTreeVal(text)}`
            )
          deliver(val, nodeOffset, true)
          continue
        }

        if (
          ch === 0x40 ||
          ch === 0x60 ||
          ch === 0x25 ||
          ch === 0x23 ||
          ((ch === 0x2d || ch === 0x3f || ch === 0x3a) &&
            (ctxInFlow ? isFlowStop(pos + 1) : isWsBreakOrEof(pos + 1)))
        ) {
          fail(
            'ERR_YAML_SYNTAX',
            'Disallowed indicator at start of scalar',
            nodeOffset
          )
        }

        readPlainScalar(ctxIndent, ctxInFlow, true)
        if (
          !ctxInFlow &&
          ctxAllowBlockMap &&
          !plainMultiline &&
          hasBlockColonAhead()
        ) {
          if (ctxSameLineNoBlock)
            fail(
              'ERR_YAML_SYNTAX',
              'Nested block mapping cannot start on this line',
              nodeOffset
            )
          if (ctxTabInSep || hadLeadingTab)
            fail(
              'ERR_YAML_SYNTAX',
              'Tab cannot indent block mapping',
              nodeOffset
            )
          const mAnc = propsOnOwnLine ? anchor : null
          const mTag = propsOnOwnLine ? tag : null
          const kAnchor = propsOnOwnLine ? null : anchor
          const kTag = propsOnOwnLine ? null : tag
          const kTagOff = propsOnOwnLine ? -1 : tagOffset
          const merge = isPlainMerge(kTag)
          const keyVal = merge
            ? MERGE_KEY_SENTINEL
            : resolvePlainWithTag(kTag, kTagOff, nodeOffset)
          registerScalarAnchor(kAnchor, keyVal)
          if (emit !== null) {
            const raw =
              plainText === null ? src.slice(plainStart, plainEnd) : plainText
            emit(`+MAP${formatTreeProps(mAnc, mTag)}`)
            emit(`=VAL${formatTreeProps(kAnchor, kTag)} :${escapeTreeVal(raw)}`)
          }
          startBlockMap(
            propsOnOwnLine ? nodeCol : propCol,
            ctxIndent,
            mAnc,
            mTag,
            propsOnOwnLine ? tagOffset : -1,
            keyVal,
            nodeOffset,
            nodeOffset,
            merge
          )
          continue
        }

        const mergeScalar = ctxInFlow && isPlainMerge(tag)
        const scalarVal = resolvePlainWithTag(tag, tagOffset, nodeOffset)
        registerScalarAnchor(anchor, scalarVal)
        if (emit !== null) {
          const raw =
            plainText === null ? src.slice(plainStart, plainEnd) : plainText
          emit(`=VAL${formatTreeProps(anchor, tag)} :${escapeTreeVal(raw)}`)
        }
        deliver(scalarVal, nodeOffset, false, mergeScalar)
        continue
      }

      if (state === ST_DELIVER) {
        const f = stack[depth - 1]
        const kind = f.k

        if (kind === FRAME_DOC) {
          f.tgt = resVal
          state = ST_DONE
          continue
        }
        if (kind === FRAME_MAYBE_BLOCK_KEY) {
          depth--
          if (lineNum === f.sLn && hasBlockColonAhead()) {
            const mapFrame = startBlockMap(
              f.sCol,
              f.pInd,
              f.oAnc,
              f.oTag,
              f.oTOff,
              resVal,
              resKeyOffset,
              resKeyOffset
            )
            addChildAlias(mapFrame, resWeight, resAliasDepth)
          }
          continue
        }
        if (kind === FRAME_BLOCK_SEQ) {
          const arr = /** @type {unknown[]} */ (f.tgt)
          arr.push(resVal)
          addChildAlias(f, resWeight, resAliasDepth)
          state = ST_BLOCK_SEQ_NEXT
          continue
        }
        if (kind === FRAME_BLOCK_MAP) {
          addChildAlias(f, resWeight, resAliasDepth)
          if (f.ph === PHASE_EXPLICIT_KEY) {
            f.key = resVal
            f.kMrg = resKeyIsMerge
            state = ST_BLOCK_MAP_AFTER_KEY
            continue
          }
          if (f.kMrg) {
            if (f.mrg === null) f.mrg = []
            f.mrg.push(resVal)
          } else {
            setMapEntry(f.tgt, f.key, resVal, cfg, src, f.kOff)
          }
          f.key = null
          f.kMrg = false
          f.exp = false
          state = ST_BLOCK_MAP_NEXT
          continue
        }
        if (kind === FRAME_FLOW_SEQ) {
          if (!f.exp && hasFlowColonAhead(resWasQuotedOrFlow)) {
            const pair = makeFrame(
              FRAME_FLOW_PAIR,
              f.ind,
              f.ind,
              createMap(cfg),
              null,
              null,
              -1
            )
            pair.key = resVal
            pair.kOff = resKeyOffset
            pair.kMrg = resKeyIsMerge
            addChildAlias(pair, resWeight, resAliasDepth)
            skipHorizontalWs()
            pos++
            if (emit !== null) emit('+MAP {}')
            pushFrame(pair, resKeyOffset)
            enterFlow(f.ind)
            continue
          }
          const arr = /** @type {unknown[]} */ (f.tgt)
          arr.push(resVal)
          addChildAlias(f, resWeight, resAliasDepth)
          f.exp = false
          f.comma = true
          state = ST_FLOW_SEQ_NEXT
          continue
        }
        if (kind === FRAME_FLOW_PAIR) {
          if (f.ph === PHASE_EXPLICIT_KEY) {
            f.key = resVal
            f.kOff = resKeyOffset
            f.kMrg = resKeyIsMerge
            f.kQ = resWasQuotedOrFlow
            f.ph = PHASE_EXPECT_VAL
            skipFlowWs(f.ind)
            if (
              pos < len &&
              src.charCodeAt(pos) === 0x3a &&
              (f.kQ || isFlowStop(pos + 1))
            ) {
              pos++
              enterFlow(f.ind)
              continue
            }
            if (emit !== null) emit('=VAL :')
            deliver(emptyVal(), pos, false)
            continue
          }
          addChildAlias(f, resWeight, resAliasDepth)
          if (f.kMrg) applyMergeSources(f.tgt, [resVal], cfg, src, f.kOff)
          else setMapEntry(f.tgt, f.key, resVal, cfg, src, f.kOff)
          if (emit !== null) emit('-MAP')
          resVal = f.tgt
          resWeight = f.aw
          resAliasDepth = f.ad
          resWasQuotedOrFlow = true
          depth--
          stack[depth - 1].exp = true
          continue
        }
        addChildAlias(f, resWeight, resAliasDepth)
        if (f.ph !== PHASE_EXPECT_VAL) {
          f.key = resVal
          f.kOff = resKeyOffset
          f.kMrg = resKeyIsMerge
          f.kQ = resWasQuotedOrFlow
          state = ST_FLOW_MAP_AFTER_KEY
          continue
        }
        if (f.kMrg) {
          if (f.mrg === null) f.mrg = []
          f.mrg.push(resVal)
        } else {
          setMapEntry(f.tgt, f.key, resVal, cfg, src, f.kOff)
        }
        f.key = null
        f.kMrg = false
        f.exp = false
        f.comma = true
        state = ST_FLOW_MAP_NEXT
        continue
      }

      if (state === ST_BLOCK_SEQ_NEXT) {
        const f = stack[depth - 1]
        skipBlankLinesAndComments(false)
        if (
          pos >= len ||
          docMarkerAt(pos) !== 0 ||
          pos - lineStart !== f.ind ||
          src.charCodeAt(pos) !== 0x2d ||
          !isWsBreakOrEof(pos + 1)
        ) {
          if (pos < len && docMarkerAt(pos) === 0 && pos - lineStart > f.ind) {
            fail('ERR_YAML_SYNTAX', 'Unexpected indentation in block sequence')
          }
          finishContainer(f, true)
          continue
        }
        pos++
        enterBlock(f.ind, false, false, skipIndicatorSep())
        continue
      }

      if (state === ST_BLOCK_MAP_NEXT) {
        const f = stack[depth - 1]
        skipBlankLinesAndComments(false)
        if (pos >= len || docMarkerAt(pos) !== 0 || pos - lineStart < f.ind) {
          finishContainer(f, false)
          continue
        }
        if (pos - lineStart > f.ind)
          fail('ERR_YAML_SYNTAX', 'Unexpected indentation in block mapping')

        const c = src.charCodeAt(pos)
        if (c === 0x09)
          fail('ERR_YAML_SYNTAX', 'Tab cannot indent block mapping')

        if (c === 0x3f && isWsBreakOrEof(pos + 1)) {
          f.kOff = pos
          pos++
          f.ph = PHASE_EXPLICIT_KEY
          f.exp = true
          enterBlock(f.ind, true, false, skipIndicatorSep())
          continue
        }
        if (c === 0x3a && isWsBreakOrEof(pos + 1)) {
          f.key = emptyVal()
          f.kOff = pos
          f.kMrg = false
          if (emit !== null) emit('=VAL :')
          state = ST_BLOCK_MAP_AFTER_KEY
          continue
        }

        const keyLine = lineNum
        const keyStart = pos
        const props = readProperties(f.ind, false)
        const kAnchor = props === null ? null : props.anc
        const kTag = props === null ? null : props.tag
        const kTagOff = props === null ? -1 : props.tOff
        if (props !== null && lineNum > keyLine)
          fail('ERR_YAML_SYNTAX', 'Implicit key cannot span lines', keyStart)
        if (
          pos < len &&
          src.charCodeAt(pos) === 0x3a &&
          isWsBreakOrEof(pos + 1)
        ) {
          const keyVal = applyScalarTag(
            kTag,
            kTagOff,
            emptyVal(),
            '',
            pos,
            pos,
            false
          )
          registerScalarAnchor(kAnchor, keyVal)
          if (emit !== null) emit(`=VAL${formatTreeProps(kAnchor, kTag)} :`)
          f.key = keyVal
          f.kOff = keyStart
          f.kMrg = false
          state = ST_BLOCK_MAP_AFTER_KEY
          continue
        }
        if (pos >= len)
          fail('ERR_YAML_SYNTAX', 'Expected mapping key', keyStart)

        const kc = src.charCodeAt(pos)
        if (kc === 0x2a) {
          if (props !== null)
            fail('ERR_YAML_SYNTAX', 'Alias cannot have properties')
          const off = pos
          pos++
          const name = readAnchorName(off)
          const alias = resolveAlias(name, off)
          if (emit !== null) emit(`=ALI *${name}`)
          f.key = alias.v
          f.kOff = off
          f.kMrg = false
          addChildAlias(f, alias.w, alias.d)
          state = ST_BLOCK_MAP_AFTER_KEY
          continue
        }
        if (kc === 0x5b || kc === 0x7b) {
          pos++
          f.ph = PHASE_EXPLICIT_KEY
          f.kOff = keyStart
          pushFlow(kc === 0x5b, f.ind, kAnchor, kTag, kTagOff, keyStart)
          continue
        }
        if (kc === 0x22 || kc === 0x27) {
          const isDouble = kc === 0x22
          const text = isDouble
            ? readDoubleQuoted(f.ind)
            : readSingleQuoted(f.ind)
          if (lineNum !== keyLine)
            fail('ERR_YAML_SYNTAX', 'Implicit key cannot span lines', keyStart)
          const keyVal = applyScalarTag(
            kTag,
            kTagOff,
            text,
            text,
            keyStart,
            pos,
            true
          )
          registerScalarAnchor(kAnchor, keyVal)
          if (emit !== null)
            emit(
              `=VAL${formatTreeProps(kAnchor, kTag)} ${isDouble ? '"' : "'"}${escapeTreeVal(text)}`
            )
          f.key = keyVal
          f.kOff = keyStart
          f.kMrg = false
          state = ST_BLOCK_MAP_AFTER_KEY
          continue
        }

        readPlainScalar(f.ind, false, true)
        if (plainMultiline || lineNum !== keyLine)
          fail('ERR_YAML_SYNTAX', 'Implicit key cannot span lines', keyStart)
        const merge = isPlainMerge(kTag)
        const keyVal = merge
          ? MERGE_KEY_SENTINEL
          : resolvePlainWithTag(kTag, kTagOff, keyStart)
        f.kMrg = merge
        registerScalarAnchor(kAnchor, keyVal)
        if (emit !== null) {
          emit(
            `=VAL${formatTreeProps(kAnchor, kTag)} :${escapeTreeVal(src.slice(plainStart, plainEnd))}`
          )
        }
        f.key = keyVal
        f.kOff = keyStart
        state = ST_BLOCK_MAP_AFTER_KEY
        continue
      }

      if (state === ST_BLOCK_MAP_AFTER_KEY) {
        const f = stack[depth - 1]
        if (f.exp) {
          skipBlankLinesAndComments(false)
          if (
            pos < len &&
            docMarkerAt(pos) === 0 &&
            pos - lineStart === f.ind &&
            src.charCodeAt(pos) === 0x3a &&
            isWsBreakOrEof(pos + 1)
          ) {
            pos++
            f.ph = PHASE_EXPECT_VAL
            enterBlock(f.ind, true, false, skipIndicatorSep())
            continue
          }
          if (emit !== null) emit('=VAL :')
          if (!f.kMrg) setMapEntry(f.tgt, f.key, emptyVal(), cfg, src, f.kOff)
          f.key = null
          f.kMrg = false
          f.exp = false
          state = ST_BLOCK_MAP_NEXT
          continue
        }
        skipHorizontalWs()
        if (
          pos >= len ||
          src.charCodeAt(pos) !== 0x3a ||
          !isWsBreakOrEof(pos + 1)
        ) {
          fail('ERR_YAML_SYNTAX', 'Expected : after block mapping key')
        }
        pos++
        f.ph = PHASE_EXPECT_VAL
        enterBlock(f.ind, true, true, false)
        continue
      }

      if (state === ST_FLOW_SEQ_NEXT || state === ST_FLOW_MAP_NEXT) {
        const isSeq = state === ST_FLOW_SEQ_NEXT
        const closeCh = isSeq ? 0x5d : 0x7d
        const wrongCh = isSeq ? 0x7d : 0x5d
        const f = stack[depth - 1]
        skipFlowWs(f.ind)
        if (pos >= len) fail('ERR_YAML_SYNTAX', 'Unterminated flow collection')

        let c = src.charCodeAt(pos)
        if (c === closeCh) {
          pos++
          finishContainer(f, isSeq)
          continue
        }
        if (f.comma) {
          if (c !== 0x2c)
            fail(
              'ERR_YAML_SYNTAX',
              'Expected comma or closing delimiter in flow collection'
            )
          pos++
          f.comma = false
          skipFlowWs(f.ind)
          if (pos >= len)
            fail('ERR_YAML_SYNTAX', 'Unterminated flow collection')
          c = src.charCodeAt(pos)
          if (c === closeCh) {
            pos++
            finishContainer(f, isSeq)
            continue
          }
        }
        if (c === wrongCh || (isSeq && c === 0x2c)) {
          fail('ERR_YAML_SYNTAX', 'Unexpected delimiter in flow collection')
        }

        if (isSeq) {
          if (c === 0x3f && isWsBreakOrEof(pos + 1)) {
            const off = pos
            pos++
            const pair = makeFrame(
              FRAME_FLOW_PAIR,
              f.ind,
              f.ind,
              createMap(cfg),
              null,
              null,
              -1
            )
            pair.ph = PHASE_EXPLICIT_KEY
            if (emit !== null) emit('+MAP {}')
            pushFrame(pair, off)
          } else if (c === 0x3a && isFlowStop(pos + 1)) {
            const off = pos
            pos++
            const pair = makeFrame(
              FRAME_FLOW_PAIR,
              f.ind,
              f.ind,
              createMap(cfg),
              null,
              null,
              -1
            )
            pair.key = emptyVal()
            pair.kOff = off
            pair.ph = PHASE_EXPECT_VAL
            if (emit !== null) {
              emit('+MAP {}')
              emit('=VAL :')
            }
            pushFrame(pair, off)
          }
          enterFlow(f.ind)
          continue
        }

        if (c === 0x3f && isFlowStop(pos + 1)) {
          f.kOff = pos
          pos++
          f.ph = PHASE_EXPLICIT_KEY
          f.exp = true
          enterFlow(f.ind)
          continue
        }
        if (c === 0x3a && isFlowStop(pos + 1)) {
          f.key = emptyVal()
          f.kOff = pos
          f.kMrg = false
          f.kQ = false
          if (emit !== null) emit('=VAL :')
          state = ST_FLOW_MAP_AFTER_KEY
          continue
        }
        f.ph = PHASE_EXPECT_KEY
        enterFlow(f.ind)
        continue
      }

      const f = stack[depth - 1]
      skipFlowWs(f.ind)
      if (
        pos < len &&
        src.charCodeAt(pos) === 0x3a &&
        (f.kQ || isFlowStop(pos + 1))
      ) {
        pos++
        f.ph = PHASE_EXPECT_VAL
        enterFlow(f.ind)
        continue
      }
      if (emit !== null) emit('=VAL :')
      if (!f.kMrg) setMapEntry(f.tgt, f.key, emptyVal(), cfg, src, f.kOff)
      f.key = null
      f.kMrg = false
      f.exp = false
      f.comma = true
      state = ST_FLOW_MAP_NEXT
    }

    return stack[0].tgt
  }

  /** @type {unknown[]} */
  const docs = []
  if (emit !== null) emit('+STR')

  if (pos < len && src.charCodeAt(pos) === 0xfeff) {
    pos++
    lineStart = pos
  }

  let expectExplicitStart = false
  while (pos < len) {
    skipBlankLinesAndComments(true)
    if (pos >= len) break
    if (src.charCodeAt(pos) === 0xfeff && pos === lineStart) {
      pos++
      lineStart = pos
      continue
    }
    if (docMarkerAt(pos) === 2) {
      pos += 3
      expectEndOfDirectiveLine('ERR_YAML_SYNTAX')
      resetDocState()
      expectExplicitStart = false
      continue
    }

    resetDocState()
    if (pos === lineStart && src.charCodeAt(pos) === 0x25) {
      parseDirectives()
      skipBlankLinesAndComments(true)
      if (pos >= len || docMarkerAt(pos) !== 1)
        fail('ERR_YAML_SYNTAX', 'Expected --- after directives')
    }

    let explicitStart = false
    let sameLineStart = false
    if (docMarkerAt(pos) === 1) {
      explicitStart = true
      pos += 3
      const hadWs = skipHorizontalWs()
      if (pos < len && src.charCodeAt(pos) === 0x23 && hadWs) skipComment()
      if (isBreakOrEof(pos)) consumeBreak()
      else sameLineStart = true
    } else if (expectExplicitStart) {
      fail('ERR_YAML_SYNTAX', 'Expected --- or ... document marker')
    }

    if (singleOnly && docs.length >= 1) {
      fail(
        'ERR_YAML_MULTIPLE_DOCUMENTS',
        'Multiple documents found; use parseAll()'
      )
    }
    if (docs.length >= cfg.maxDocuments) {
      fail(
        'ERR_YAML_MAX_DOCUMENTS',
        `Stream exceeds maxDocuments (${cfg.maxDocuments})`
      )
    }

    if (emit !== null) emit(explicitStart ? '+DOC ---' : '+DOC')
    docs.push(parseDocument(sameLineStart))

    skipBlankLinesAndComments(true)
    let explicitEnd = false
    if (pos < len && docMarkerAt(pos) === 2) {
      explicitEnd = true
      pos += 3
      expectEndOfDirectiveLine('ERR_YAML_SYNTAX')
      expectExplicitStart = false
    } else if (pos < len) {
      if (docMarkerAt(pos) !== 1)
        fail('ERR_YAML_SYNTAX', 'Unexpected trailing content')
      expectExplicitStart = true
    }
    if (emit !== null) emit(explicitEnd ? '-DOC ...' : '-DOC')
  }

  if (emit !== null) emit('-STR')
  return docs
}

/**
 * Parse a single YAML 1.2 document into a JavaScript value.
 *
 * Empty or comment-only input returns `null` (or `""` under `'failsafe'` schema).
 * Throws {@link YamlError} with code `'ERR_YAML_MULTIPLE_DOCUMENTS'` if the input
 * contains more than one document; use {@link parseAll} for multi-document
 * streams.
 *
 * @template [T=unknown]
 * @param {string | Uint8Array} input
 * @param {ParseOptions} [options]
 * @returns {T}
 */
export function parse(input, options) {
  const cfg = resolveConfig(options)
  const src = normalizeInput(input, cfg.maxBytes, cfg.rejectInvalidUtf8)
  if (
    cfg.schema === 'core' &&
    !cfg.useMaps &&
    !cfg.mergeKeys &&
    cfg.intAsBigInt === false
  ) {
    const fast = fastParseStream(
      src,
      cfg.maxDepth,
      cfg.rejectDuplicateKeys,
      cfg.nullPrototype,
      cfg.maxDocuments,
      true
    )
    if (fast !== FALLBACK) {
      return /** @type {T} */ (fast.length === 0 ? null : fast[0])
    }
  }
  validateCharacters(src)
  const docs = parseFullStream(src, cfg, null, true)
  return /** @type {T} */ (
    docs.length === 0 ? (cfg.schema === 'failsafe' ? '' : null) : docs[0]
  )
}

/**
 * Parse every YAML 1.2 document in a stream into an array of JavaScript values.
 *
 * Empty or comment-only input returns `[]`.
 *
 * @template [T=unknown]
 * @param {string | Uint8Array} input
 * @param {ParseOptions} [options]
 * @returns {T[]}
 */
export function parseAll(input, options) {
  const cfg = resolveConfig(options)
  const src = normalizeInput(input, cfg.maxBytes, cfg.rejectInvalidUtf8)
  if (
    cfg.schema === 'core' &&
    !cfg.useMaps &&
    !cfg.mergeKeys &&
    cfg.intAsBigInt === false
  ) {
    const fast = fastParseStream(
      src,
      cfg.maxDepth,
      cfg.rejectDuplicateKeys,
      cfg.nullPrototype,
      cfg.maxDocuments,
      false
    )
    if (fast !== FALLBACK) return /** @type {T[]} */ (fast)
  }
  validateCharacters(src)
  return /** @type {T[]} */ (parseFullStream(src, cfg, null, false))
}

/**
 * Internal helper used by the conformance test suite to collect YAML 1.2
 * event-stream lines (`+STR`, `+DOC`, `+MAP`, `+SEQ`, `=VAL`, `=ALI`, etc.).
 *
 * @internal
 * @param {string | Uint8Array} input
 * @param {ParseOptions} [options]
 * @returns {{ docs: unknown[], events: string[] }}
 */
export function _parseWithEvents(input, options) {
  const cfg = resolveConfig(options)
  const src = normalizeInput(input, cfg.maxBytes, cfg.rejectInvalidUtf8)
  validateCharacters(src)
  /** @type {string[]} */
  const events = []
  const docs = parseFullStream(src, cfg, (ev) => events.push(ev), false)
  return { docs, events }
}

export { YamlError } from './errors.js'
export { YamlTag } from './values.js'
