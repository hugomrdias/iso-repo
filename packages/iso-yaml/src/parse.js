/**
 * Fast, iterative, strict-by-default YAML 1.2.2 direct-to-JS parser.
 *
 * Parses YAML 1.2 directly into JavaScript values using an explicit heap-based
 * frame stack (immune to JS call-stack overflow), zero intermediate CST/AST
 * allocations, and O(1) transitive alias-expansion defense against Billion
 * Laughs attacks.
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
 *   YamlSchema,
 * } from './types.js'
 */

// ---------------------------------------------------------------------------
// ASCII character-class lookup table (0..127)
// ---------------------------------------------------------------------------
const F_WS = 1 // space (0x20), tab (0x09)
const F_NL = 2 // \n (0x0A), \r (0x0D)
const F_FLOW = 4 // , [ ] { }
const F_ANCHOR_STOP = 8 // whitespace, newline, flow indicators

const CHAR_FLAGS = new Uint8Array(128)
CHAR_FLAGS[0x09] = F_WS | F_ANCHOR_STOP
CHAR_FLAGS[0x20] = F_WS | F_ANCHOR_STOP
CHAR_FLAGS[0x0a] = F_NL | F_ANCHOR_STOP
CHAR_FLAGS[0x0d] = F_NL | F_ANCHOR_STOP
CHAR_FLAGS[0x2c] = F_FLOW | F_ANCHOR_STOP // ,
CHAR_FLAGS[0x5b] = F_FLOW | F_ANCHOR_STOP // [
CHAR_FLAGS[0x5d] = F_FLOW | F_ANCHOR_STOP // ]
CHAR_FLAGS[0x7b] = F_FLOW | F_ANCHOR_STOP // {
CHAR_FLAGS[0x7d] = F_FLOW | F_ANCHOR_STOP // }

// ---------------------------------------------------------------------------
// Frame kinds for the iterative container stack
// ---------------------------------------------------------------------------
const FRAME_DOC = 0
const FRAME_BLOCK_MAP = 1
const FRAME_BLOCK_SEQ = 2
const FRAME_FLOW_MAP = 3
const FRAME_FLOW_SEQ = 4
const FRAME_FLOW_PAIR = 5 // single-pair implicit map inside flow sequence
const FRAME_MAYBE_BLOCK_KEY = 6 // flow collection that might be a block map key

// Phases within map frames
const PHASE_EXPECT_KEY = 0
const PHASE_EXPLICIT_KEY = 1
const PHASE_EXPECT_VAL = 2

// State machine states
const ST_VALUE = 0
const ST_DELIVER = 1
const ST_BLOCK_SEQ_NEXT = 2
const ST_BLOCK_MAP_NEXT = 3
const ST_BLOCK_MAP_AFTER_KEY = 4
const ST_FLOW_SEQ_NEXT = 5
const ST_FLOW_MAP_NEXT = 6
const ST_FLOW_MAP_AFTER_KEY = 7
const ST_DONE = 8

// Scalar style flags for event reporting
const STYLE_PLAIN = ':'
const STYLE_SINGLE = "'"
const STYLE_DOUBLE = '"'
const STYLE_LITERAL = '|'
const STYLE_FOLDED = '>'

// Internal sentinel for merge keys
const MERGE_KEY_SENTINEL = Symbol('yaml-merge-key')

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
  if (Object.isFrozen(options)) {
    configCache.set(options, cfg)
  }
  return cfg
}

/**
 * @typedef {object} AnchorEntry
 * @property {unknown} value
 * @property {number} weight
 * @property {number} aliasDepth
 * @property {boolean} building
 */

/**
 * @typedef {object} Frame
 * @property {number} kind
 * @property {number} indent - Enclosing block indent (for flow) or own indent (for block)
 * @property {number} parentIndent - Parent block indent (for compact/indent checks)
 * @property {number} phase
 * @property {unknown} target - Array, Object, or Map being populated
 * @property {unknown} key - Pending mapping key
 * @property {number} keyOffset - Source offset of pending key
 * @property {boolean} keyIsMerge - Whether pending key is `<<`
 * @property {boolean} keyWasQuotedOrFlow - Whether flow key allows adjacent `:`
 * @property {boolean} hasKey - Whether a key has been parsed in current entry
 * @property {boolean} explicitKey - Whether current entry started with `?`
 * @property {string | null} anchor
 * @property {string | null} tag
 * @property {number} tagOffset
 * @property {number} aliasWeight - Sum of transitive alias weights inside container
 * @property {number} maxChildAliasDepth
 * @property {number} startLine - Line index where node started (for MAYBE_BLOCK_KEY)
 * @property {number} startCol - Column where node started (for MAYBE_BLOCK_KEY)
 * @property {string | null} outerAnchor - Anchor of the enclosing mapping when MAYBE_BLOCK_KEY promotes
 * @property {string | null} outerTag
 * @property {number} outerTagOffset
 * @property {number} mergeSources - For merge key deferral
 * @property {unknown[] | null} deferredMerges
 * @property {boolean} needComma - For flow collections after first item
 */

/**
 * @typedef {object} NodeProps
 * @property {string | null} anchor
 * @property {number} anchorOffset
 * @property {string | null} tag
 * @property {number} tagOffset
 * @property {number} propLine
 * @property {number} propCol
 */

/**
 * @typedef {(event: string) => void} EventSink
 */

/**
 * Escape scalar text for YAML test-suite `tree` format.
 *
 * @param {string} str
 * @returns {string}
 */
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

/**
 * Format tag/anchor props for YAML test-suite `tree` events.
 *
 * @param {string | null} anchor
 * @param {string | null} tag
 * @returns {string}
 */
function formatTreeProps(anchor, tag) {
  let out = ''
  if (anchor !== null) out += ` &${anchor}`
  if (tag !== null && tag !== '!') out += ` <${tag}>`
  return out
}

const RE_BAD_CHAR =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: YAML 1.2 §5.1 explicitly rejects raw control characters
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x84\x86-\x9f\ud800-\udfff\ufffe\uffff]/

/**
 * Validate raw character stream for disallowed control characters and lone
 * surrogates (YAML 1.2 §5.1). Uses V8 SIMD-accelerated regex pre-check so
 * clean documents pay near-zero overhead.
 *
 * @param {string} src
 */
function validateCharacters(src) {
  if (!RE_BAD_CHAR.test(src)) return
  const len = src.length
  for (let i = 0; i < len; i++) {
    const c = src.charCodeAt(i)
    if (c >= 0x20 && c <= 0x7e) continue
    if (c === 0x0a || c === 0x0d || c === 0x09) continue
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f && c !== 0x85)) {
      throw yamlErrorAt(
        'invalid-character',
        'Disallowed control character in YAML input',
        src,
        i
      )
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= len) {
        throw yamlErrorAt(
          'invalid-character',
          'Lone high surrogate in YAML input',
          src,
          i
        )
      }
      const next = src.charCodeAt(i + 1)
      if (next < 0xdc00 || next > 0xdfff) {
        throw yamlErrorAt(
          'invalid-character',
          'Lone high surrogate in YAML input',
          src,
          i
        )
      }
      i++
    } else if ((c >= 0xdc00 && c <= 0xdfff) || c === 0xfffe || c === 0xffff) {
      throw yamlErrorAt(
        'invalid-character',
        'Disallowed Unicode character in YAML input',
        src,
        i
      )
    }
  }
}

/**
 * Assign a key/value pair into a plain object or JS `Map` safely, enforcing
 * duplicate-key rejection and `__proto__` safety.
 *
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
        'duplicate-key',
        'Duplicate mapping key',
        src,
        keyOffset
      )
    }
    map.set(key, value)
    return
  }

  // Plain object mode: reject complex (object/array) keys to prevent
  // silent "[object Object]" collisions.
  if (key !== null && typeof key === 'object') {
    throw yamlErrorAt(
      'complex-key',
      'Complex mapping key requires useMaps: true',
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
    throw yamlErrorAt('duplicate-key', 'Duplicate mapping key', src, keyOffset)
  }
  if (strKey === '__proto__') {
    Object.defineProperty(obj, '__proto__', {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  } else {
    obj[strKey] = value
  }
}

/**
 * Create an empty mapping container per `cfg`.
 *
 * @param {ResolvedParseConfig} cfg
 * @returns {Record<string, unknown> | Map<unknown, unknown>}
 */
function createMap(cfg) {
  if (cfg.useMaps) return new Map()
  return cfg.nullPrototype ? Object.create(null) : {}
}

/**
 * Apply deferred YAML 1.1 merge key (`<<`) entries onto `target` without
 * overwriting explicit keys already defined on `target`.
 *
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
        'syntax',
        'Merge key value must be a mapping or sequence of mappings',
        src,
        offset
      )
    }
    if (cfg.useMaps) {
      const dst = /** @type {Map<unknown, unknown>} */ (target)
      const sMap = /** @type {Map<unknown, unknown>} */ (source)
      for (const [k, v] of sMap) {
        if (!dst.has(k)) dst.set(k, v)
      }
    } else {
      const dst = /** @type {Record<string, unknown>} */ (target)
      const sObj = /** @type {Record<string, unknown>} */ (source)
      for (const k of Object.keys(sObj)) {
        if (!Object.hasOwn(dst, k)) {
          if (k === '__proto__') {
            Object.defineProperty(dst, '__proto__', {
              value: sObj[k],
              enumerable: true,
              writable: true,
              configurable: true,
            })
          } else {
            dst[k] = sObj[k]
          }
        }
      }
    }
  }

  for (let i = 0; i < sources.length; i++) {
    const val = sources[i]
    if (Array.isArray(val)) {
      for (let j = 0; j < val.length; j++) {
        mergeOne(val[j])
      }
    } else {
      mergeOne(val)
    }
  }
}

/**
 * Pooled reusable container frames to eliminate per-object frame allocations
 * on hot parse paths (capped at 256 frames to avoid retaining large spikes).
 *
 * @type {Frame[]}
 */
const FRAME_POOL = []
const MAX_FRAME_POOL = 256

/**
 * Stateful cursor & iterative YAML 1.2 document parser.
 */
class YamlParser {
  /** @type {string} */
  src = ''
  /** @type {number} */
  len = 0
  /** @type {number} */
  pos = 0
  /** @type {number} */
  lineStart = 0
  /** @type {number} */
  lineNum = 0
  /** @type {ResolvedParseConfig} */
  cfg = DEFAULT_CONFIG
  /** @type {EventSink | null} */
  emitEvent = null
  /** @type {Map<string, string> | null} */
  tagHandles = null
  /** @type {Map<string, AnchorEntry> | null} */
  anchors = null
  /** @type {number} */
  totalAliasWeight = 0
  /** @type {boolean} */
  hasYamlDirective = false
  /** @type {boolean} */
  hasDirectives = false
  // Reusable scalar-scan result registers (avoids per-scalar object allocation)
  /** @type {number} */
  plainStart = 0
  /** @type {number} */
  plainEnd = 0
  /** @type {string | null} */
  plainText = null
  /** @type {boolean} */
  plainMultiline = false

  /**
   * Initialize parser for a new stream without allocating Maps unless used.
   *
   * @param {string} src
   * @param {ResolvedParseConfig} cfg
   * @param {EventSink | null} emitEvent
   */
  init(src, cfg, emitEvent) {
    this.src = src
    this.len = src.length
    this.pos = 0
    this.lineStart = 0
    this.lineNum = 0
    this.cfg = cfg
    this.emitEvent = emitEvent
    this.resetDocState()
  }

  resetDocState() {
    if (this.tagHandles !== null) this.tagHandles = null
    if (this.anchors !== null) this.anchors.clear()
    this.totalAliasWeight = 0
    this.hasYamlDirective = false
    this.hasDirectives = false
  }

  /** Current 0-based column on the current line. */
  col() {
    return this.pos - this.lineStart
  }

  /**
   * Consume a single line break (`\r\n`, `\n`, or `\r`) if present at `pos`.
   * Updates `lineStart` and `lineNum`. Returns `true` if consumed.
   *
   * @returns {boolean}
   */
  consumeBreak() {
    if (this.pos >= this.len) return false
    const c = this.src.charCodeAt(this.pos)
    if (c === 0x0a) {
      this.pos++
      this.lineStart = this.pos
      this.lineNum++
      return true
    }
    if (c === 0x0d) {
      this.pos++
      if (this.pos < this.len && this.src.charCodeAt(this.pos) === 0x0a) {
        this.pos++
      }
      this.lineStart = this.pos
      this.lineNum++
      return true
    }
    return false
  }

  /**
   * Check whether `pos` is at a line break or EOF.
   *
   * @param {number} p
   * @returns {boolean}
   */
  isBreakOrEof(p) {
    if (p >= this.len) return true
    const c = this.src.charCodeAt(p)
    return c === 0x0a || c === 0x0d
  }

  /**
   * Check whether `pos` is at whitespace (` ` or `\t`), line break, or EOF.
   *
   * @param {number} p
   * @returns {boolean}
   */
  isWsBreakOrEof(p) {
    if (p >= this.len) return true
    const c = this.src.charCodeAt(p)
    return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d
  }

  /**
   * Check whether `p` (at column 0) is a document start (`---`) or end (`...`)
   * marker followed by whitespace, line break, or EOF.
   *
   * @param {number} p
   * @returns {1 | 2 | 0} `1` for `---`, `2` for `...`, `0` otherwise
   */
  docMarkerAt(p) {
    if (p !== this.lineStart) return 0
    if (p + 3 > this.len) return 0
    const c0 = this.src.charCodeAt(p)
    if (c0 === 0x2d) {
      if (
        this.src.charCodeAt(p + 1) === 0x2d &&
        this.src.charCodeAt(p + 2) === 0x2d &&
        this.isWsBreakOrEof(p + 3)
      ) {
        return 1
      }
    } else if (c0 === 0x2e) {
      if (
        this.src.charCodeAt(p + 1) === 0x2e &&
        this.src.charCodeAt(p + 2) === 0x2e &&
        this.isWsBreakOrEof(p + 3)
      ) {
        return 2
      }
    }
    return 0
  }

  /**
   * Skip horizontal spaces (`0x20`) and tabs (`0x09`).
   *
   * @returns {boolean} Whether any whitespace was skipped.
   */
  skipHorizontalWs() {
    const start = this.pos
    const src = this.src
    const len = this.len
    let p = start
    while (p < len) {
      const c = src.charCodeAt(p)
      if (c === 0x20 || c === 0x09) p++
      else break
    }
    this.pos = p
    return p > start
  }

  /**
   * Skip a `# ...` comment to the end of the current line (does not consume
   * the line break).
   */
  skipComment() {
    const src = this.src
    const len = this.len
    let p = this.pos
    if (p < len && src.charCodeAt(p) === 0x23 /* # */) {
      p++
      while (p < len) {
        const c = src.charCodeAt(p)
        if (c === 0x0a || c === 0x0d) break
        p++
      }
      this.pos = p
    }
  }

  /**
   * Skip blank lines, comments, and leading spaces on the landing line.
   * Stops at the first non-space/non-comment character (or EOF, or doc marker).
   * Note: tabs at start of a line are NOT consumed as block indentation; they
   * stay at `this.pos` so block indentation rules can reject/handle them.
   *
   * @param {boolean} [allowTabs=false]
   * @returns {boolean} Whether at least one line break was crossed.
   */
  skipBlankLinesAndComments(allowTabs = false) {
    let crossedBreak = false
    const src = this.src
    const len = this.len
    while (this.pos < len) {
      let hadWs = false
      if (allowTabs || this.pos > this.lineStart) {
        hadWs = this.skipHorizontalWs()
      } else {
        // At start of line with !allowTabs: skip spaces only (leave tabs for indentation checks)
        const start = this.pos
        let p = start
        while (p < len && src.charCodeAt(p) === 0x20) p++
        this.pos = p
        hadWs = p > start
      }
      if (this.pos >= len) break
      const c = src.charCodeAt(this.pos)
      if (c === 0x23 /* # */) {
        // `#` starts a comment only if preceded by whitespace or at line start
        if (hadWs || this.pos === this.lineStart) {
          this.skipComment()
        } else {
          break
        }
      }
      if (this.consumeBreak()) {
        crossedBreak = true
        continue
      }
      // If we are on a new line and there is a tab followed by only ws/comment/break,
      // treat the line as blank/comment!
      if (c === 0x09 && !allowTabs) {
        let p = this.pos
        while (p < len) {
          const ch = src.charCodeAt(p)
          if (ch === 0x20 || ch === 0x09) p++
          else break
        }
        if (
          p >= len ||
          src.charCodeAt(p) === 0x0a ||
          src.charCodeAt(p) === 0x0d ||
          src.charCodeAt(p) === 0x23
        ) {
          this.pos = p
          if (p < len && src.charCodeAt(p) === 0x23) this.skipComment()
          if (this.consumeBreak()) {
            crossedBreak = true
            continue
          }
          break
        }
      }
      break
    }
    return crossedBreak
  }

  /**
   * Skip whitespace and comments inside flow context, validating that any
   * continuation line is indented strictly more than `minIndent` and does not
   * contain a document marker (`---` or `...`) at column 0.
   *
   * @param {number} minIndent
   * @returns {boolean} Whether a line break was crossed.
   */
  skipFlowWs(minIndent) {
    let crossedBreak = false
    const src = this.src
    const len = this.len
    while (this.pos < len) {
      const hadWs = this.skipHorizontalWs()
      if (this.pos >= len) break
      const c = src.charCodeAt(this.pos)
      if (c === 0x23 /* # */) {
        if (hadWs || this.pos === this.lineStart || crossedBreak) {
          this.skipComment()
        } else {
          break
        }
      }
      if (this.consumeBreak()) {
        crossedBreak = true
        if (this.docMarkerAt(this.pos) !== 0) {
          throw yamlErrorAt(
            'syntax',
            'Unexpected document marker inside flow collection',
            src,
            this.pos
          )
        }
        // Skip leading spaces/tabs on continuation line
        let spaces = 0
        while (this.pos < len && src.charCodeAt(this.pos) === 0x20) {
          this.pos++
          spaces++
        }
        const afterSpaces = this.pos
        while (
          this.pos < len &&
          (src.charCodeAt(this.pos) === 0x20 ||
            src.charCodeAt(this.pos) === 0x09)
        ) {
          this.pos++
        }
        // Blank or comment line does not need indentation check
        if (
          this.pos >= len ||
          src.charCodeAt(this.pos) === 0x0a ||
          src.charCodeAt(this.pos) === 0x0d ||
          src.charCodeAt(this.pos) === 0x23
        ) {
          continue
        }
        if (spaces <= minIndent && minIndent >= 0) {
          throw yamlErrorAt(
            'syntax',
            'Insufficient indentation inside flow collection',
            src,
            afterSpaces
          )
        }
        continue
      }
      break
    }
    return crossedBreak
  }

  /**
   * Parse `%YAML`, `%TAG`, or reserved directives at the start of a document.
   * Expects `this.pos === this.lineStart` and `src[pos] === '%'`.
   */
  parseDirectives() {
    const src = this.src
    const len = this.len
    while (this.pos < len) {
      // Skip blank/comment lines between directives
      if (this.pos === this.lineStart) {
        let p = this.pos
        while (
          p < len &&
          (src.charCodeAt(p) === 0x20 || src.charCodeAt(p) === 0x09)
        ) {
          p++
        }
        if (p >= len) {
          this.pos = p
          break
        }
        const ch = src.charCodeAt(p)
        if (ch === 0x0a || ch === 0x0d) {
          this.pos = p
          this.consumeBreak()
          continue
        }
        if (ch === 0x23) {
          this.pos = p
          this.skipComment()
          this.consumeBreak()
          continue
        }
      }

      if (
        this.pos !== this.lineStart ||
        src.charCodeAt(this.pos) !== 0x25 /* % */
      ) {
        break
      }

      const dirOffset = this.pos
      this.pos++ // skip %
      const nameStart = this.pos
      while (this.pos < len && !this.isWsBreakOrEof(this.pos)) {
        this.pos++
      }
      const name = src.slice(nameStart, this.pos)
      if (name.length === 0) {
        throw yamlErrorAt(
          'invalid-directive',
          'Empty directive name',
          src,
          dirOffset
        )
      }
      this.hasDirectives = true

      if (name === 'YAML') {
        if (this.hasYamlDirective) {
          throw yamlErrorAt(
            'invalid-directive',
            'Duplicate %YAML directive',
            src,
            dirOffset
          )
        }
        this.hasYamlDirective = true
        if (!this.skipHorizontalWs()) {
          throw yamlErrorAt(
            'invalid-directive',
            'Missing version in %YAML directive',
            src,
            this.pos
          )
        }
        const verStart = this.pos
        while (this.pos < len && !this.isWsBreakOrEof(this.pos)) {
          this.pos++
        }
        const ver = src.slice(verStart, this.pos)
        // Must match [0-9]+\.[0-9]+
        const dot = ver.indexOf('.')
        if (dot <= 0 || dot === ver.length - 1) {
          throw yamlErrorAt(
            'invalid-directive',
            'Invalid %YAML version format',
            src,
            verStart
          )
        }
        const majorStr = ver.slice(0, dot)
        const minorStr = ver.slice(dot + 1)
        if (!/^\d+$/.test(majorStr) || !/^\d+$/.test(minorStr)) {
          throw yamlErrorAt(
            'invalid-directive',
            'Invalid %YAML version format',
            src,
            verStart
          )
        }
        if (Number(majorStr) !== 1) {
          throw yamlErrorAt(
            'invalid-directive',
            'Unsupported YAML major version',
            src,
            verStart
          )
        }
        const hadWs = this.skipHorizontalWs()
        if (this.pos < len && src.charCodeAt(this.pos) === 0x23) {
          if (!hadWs) {
            throw yamlErrorAt(
              'invalid-directive',
              'Comment requires whitespace after %YAML version',
              src,
              this.pos
            )
          }
          this.skipComment()
        }
        if (!this.isBreakOrEof(this.pos)) {
          throw yamlErrorAt(
            'invalid-directive',
            'Unexpected trailing content on %YAML directive',
            src,
            this.pos
          )
        }
        this.consumeBreak()
      } else if (name === 'TAG') {
        if (!this.skipHorizontalWs()) {
          throw yamlErrorAt(
            'invalid-directive',
            'Missing tag handle in %TAG directive',
            src,
            this.pos
          )
        }
        const handleStart = this.pos
        if (src.charCodeAt(this.pos) !== 0x21 /* ! */) {
          throw yamlErrorAt(
            'invalid-directive',
            'Tag handle must start with !',
            src,
            handleStart
          )
        }
        this.pos++
        if (this.pos < len && !this.isWsBreakOrEof(this.pos)) {
          if (src.charCodeAt(this.pos) === 0x21) {
            this.pos++
          } else {
            while (this.pos < len) {
              const c = src.charCodeAt(this.pos)
              if (c === 0x21) {
                this.pos++
                break
              }
              if (
                (c >= 0x30 && c <= 0x39) ||
                (c >= 0x41 && c <= 0x5a) ||
                (c >= 0x61 && c <= 0x7a) ||
                c === 0x2d
              ) {
                this.pos++
              } else {
                throw yamlErrorAt(
                  'invalid-directive',
                  'Invalid character in %TAG handle',
                  src,
                  this.pos
                )
              }
            }
            if (src.charCodeAt(this.pos - 1) !== 0x21) {
              throw yamlErrorAt(
                'invalid-directive',
                'Named %TAG handle must end with !',
                src,
                handleStart
              )
            }
          }
        }
        const handle = src.slice(handleStart, this.pos)
        if (!this.isWsBreakOrEof(this.pos)) {
          throw yamlErrorAt(
            'invalid-directive',
            'Expected whitespace after %TAG handle',
            src,
            this.pos
          )
        }
        if (!this.skipHorizontalWs()) {
          throw yamlErrorAt(
            'invalid-directive',
            'Missing prefix in %TAG directive',
            src,
            this.pos
          )
        }
        const prefixStart = this.pos
        while (this.pos < len && !this.isWsBreakOrEof(this.pos)) {
          this.pos++
        }
        const prefix = src.slice(prefixStart, this.pos)
        if (prefix.length === 0) {
          throw yamlErrorAt(
            'invalid-directive',
            'Missing prefix in %TAG directive',
            src,
            prefixStart
          )
        }
        // Validate tag prefix (must not be a duplicate in same doc)
        if (this.tagHandles === null) {
          this.tagHandles = new Map([
            ['!', '!'],
            ['!!', 'tag:yaml.org,2002:'],
          ])
        }
        if (
          (handle !== '!' && handle !== '!!' && this.tagHandles.has(handle)) ||
          (handle === '!' && this.tagHandles.get('!') !== '!') ||
          (handle === '!!' &&
            this.tagHandles.get('!!') !== 'tag:yaml.org,2002:')
        ) {
          throw yamlErrorAt(
            'invalid-directive',
            'Duplicate %TAG handle in document',
            src,
            handleStart
          )
        }
        this.tagHandles.set(handle, prefix)
        const hadWs = this.skipHorizontalWs()
        if (this.pos < len && src.charCodeAt(this.pos) === 0x23) {
          if (!hadWs) {
            throw yamlErrorAt(
              'invalid-directive',
              'Comment requires whitespace after %TAG prefix',
              src,
              this.pos
            )
          }
          this.skipComment()
        }
        if (!this.isBreakOrEof(this.pos)) {
          throw yamlErrorAt(
            'invalid-directive',
            'Unexpected trailing content on %TAG directive',
            src,
            this.pos
          )
        }
        this.consumeBreak()
      } else {
        // Reserved unknown directive: skip to end of line per YAML 1.2 §6.8
        while (this.pos < len && !this.isBreakOrEof(this.pos)) {
          this.pos++
        }
        this.consumeBreak()
      }
    }
  }

  /**
   * Read an anchor or alias name starting at `this.pos` (after `&` or `*`).
   * YAML 1.2 §6.9.2: any non-whitespace, non-flow-indicator char.
   *
   * @param {number} startOffset
   * @returns {string}
   */
  readAnchorName(startOffset) {
    const src = this.src
    const len = this.len
    const start = this.pos
    while (this.pos < len) {
      const c = src.charCodeAt(this.pos)
      if (c < 128 && (CHAR_FLAGS[c] & F_ANCHOR_STOP) !== 0) break
      this.pos++
    }
    if (this.pos === start) {
      throw yamlErrorAt(
        'syntax',
        'Empty anchor or alias name',
        src,
        startOffset
      )
    }
    return src.slice(start, this.pos)
  }

  /**
   * Decode `%XX` percent-escapes inside a tag suffix.
   *
   * @param {string} raw
   * @param {number} offset
   * @returns {string}
   */
  decodeTagSuffix(raw, offset) {
    if (!raw.includes('%')) return raw
    const bytes = []
    for (let i = 0; i < raw.length; i++) {
      const c = raw.charCodeAt(i)
      if (c === 0x25 /* % */) {
        if (i + 2 >= raw.length) {
          throw yamlErrorAt(
            'invalid-tag',
            'Truncated percent-escape in tag',
            this.src,
            offset + i
          )
        }
        const hi = hexDigit(raw.charCodeAt(i + 1))
        const lo = hexDigit(raw.charCodeAt(i + 2))
        if (hi < 0 || lo < 0) {
          throw yamlErrorAt(
            'invalid-tag',
            'Invalid percent-escape in tag',
            this.src,
            offset + i
          )
        }
        bytes.push((hi << 4) | lo)
        i += 2
      } else if (c < 0x80) {
        bytes.push(c)
      } else {
        const enc = new TextEncoder().encode(raw[i])
        for (let j = 0; j < enc.length; j++) bytes.push(enc[j])
      }
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(
      new Uint8Array(bytes)
    )
  }

  /**
   * Read a YAML 1.2 tag (`!`, `!!str`, `!local`, `!h!suffix`, `!<uri>`)
   * starting at `this.pos` (which points to `!`).
   *
   * @returns {string} Resolved tag URI or `'!'` for non-specific tag.
   */
  readTag() {
    const src = this.src
    const len = this.len
    const start = this.pos
    this.pos++ // skip first '!'

    if (this.pos >= len || this.isWsBreakOrEof(this.pos)) {
      return '!'
    }

    const next = src.charCodeAt(this.pos)

    // Verbatim tag: `!<uri>`
    if (next === 0x3c /* < */) {
      this.pos++
      const uriStart = this.pos
      while (this.pos < len) {
        const c = src.charCodeAt(this.pos)
        if (c === 0x3e /* > */) {
          const uri = src.slice(uriStart, this.pos)
          this.pos++
          if (uri.length === 0) {
            throw yamlErrorAt('invalid-tag', 'Empty verbatim tag', src, start)
          }
          return uri
        }
        if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
          throw yamlErrorAt(
            'invalid-tag',
            'Whitespace not allowed inside verbatim tag',
            src,
            this.pos
          )
        }
        this.pos++
      }
      throw yamlErrorAt('invalid-tag', 'Unterminated verbatim tag', src, start)
    }

    // Check if `!` is immediately followed by a flow indicator (non-specific tag in flow)
    if (next < 128 && (CHAR_FLAGS[next] & F_FLOW) !== 0) {
      return '!'
    }

    // Secondary tag `!!suffix` or named handle `!name!suffix` or primary `!suffix`
    let handle = '!'
    let suffixStart = this.pos

    if (next === 0x21 /* ! */) {
      handle = '!!'
      this.pos++
      suffixStart = this.pos
    } else {
      // Scan ahead to see if there is another `!` forming a named handle
      let scan = this.pos
      let validNamed = true
      while (scan < len) {
        const c = src.charCodeAt(scan)
        if (c === 0x21 /* ! */) {
          if (validNamed) {
            handle = src.slice(start, scan + 1)
            this.pos = scan + 1
            suffixStart = this.pos
          }
          break
        }
        if (c < 128 && (CHAR_FLAGS[c] & F_ANCHOR_STOP) !== 0) {
          break
        }
        if (
          !(
            (c >= 0x30 && c <= 0x39) ||
            (c >= 0x41 && c <= 0x5a) ||
            (c >= 0x61 && c <= 0x7a) ||
            c === 0x2d
          )
        ) {
          validNamed = false
        }
        scan++
      }
    }

    // Scan tag suffix (ns-tag-char: excludes whitespace and flow indicators `,[]{}`)
    while (this.pos < len) {
      const c = src.charCodeAt(this.pos)
      if (c < 128 && (CHAR_FLAGS[c] & F_ANCHOR_STOP) !== 0) break
      if (c === 0x21 /* ! */) {
        throw yamlErrorAt(
          'invalid-tag',
          'Unexpected ! inside tag suffix',
          src,
          this.pos
        )
      }
      this.pos++
    }

    const rawSuffix = src.slice(suffixStart, this.pos)
    if (handle !== '!' && rawSuffix.length === 0) {
      throw yamlErrorAt(
        'invalid-tag',
        'Missing suffix after tag handle',
        src,
        start
      )
    }

    const prefix =
      this.tagHandles === null
        ? handle === '!'
          ? '!'
          : handle === '!!'
            ? 'tag:yaml.org,2002:'
            : undefined
        : this.tagHandles.get(handle)
    if (prefix === undefined) {
      throw yamlErrorAt('invalid-tag', 'Undeclared tag handle', src, start)
    }

    const suffix = this.decodeTagSuffix(rawSuffix, suffixStart)
    return prefix + suffix
  }

  /**
   * Check whether the current line starting at `start` contains an unquoted
   * block mapping colon (`:` followed by ws/break/EOF).
   *
   * @param {number} start
   * @returns {boolean}
   */
  lineHasBlockColon(start) {
    const src = this.src
    const len = this.len
    let p = start
    let inSingle = false
    let inDouble = false
    let flowDepth = 0
    while (p < len) {
      const c = src.charCodeAt(p)
      if (c === 0x0a || c === 0x0d) return false
      if (inSingle) {
        if (c === 0x27) {
          if (p + 1 < len && src.charCodeAt(p + 1) === 0x27) p += 2
          else {
            inSingle = false
            p++
          }
        } else {
          p++
        }
        continue
      }
      if (inDouble) {
        if (c === 0x5c) p += 2
        else if (c === 0x22) {
          inDouble = false
          p++
        } else {
          p++
        }
        continue
      }
      if (c === 0x27) {
        inSingle = true
      } else if (c === 0x22) {
        inDouble = true
      } else if (c === 0x5b || c === 0x7b) {
        flowDepth++
      } else if (c === 0x5d || c === 0x7d) {
        if (flowDepth > 0) flowDepth--
      } else if (
        c === 0x23 &&
        p > start &&
        (src.charCodeAt(p - 1) === 0x20 || src.charCodeAt(p - 1) === 0x09)
      ) {
        return false
      } else if (c === 0x3a && flowDepth === 0 && this.isWsBreakOrEof(p + 1)) {
        return true
      }
      p++
    }
    return false
  }

  /**
   * Read optional `&anchor` and `!tag` properties (in either order) before a
   * node. Returns `null` if no properties are present at `this.pos`.
   *
   * @param {number} minIndent
   * @param {boolean} inFlow
   * @param {boolean} [allowIndentlessSeq=false]
   * @returns {NodeProps | null}
   */
  readProperties(minIndent, inFlow, allowIndentlessSeq = false) {
    const src = this.src
    const len = this.len
    if (this.pos >= len) return null
    const c0 = src.charCodeAt(this.pos)
    if (c0 !== 0x26 /* & */ && c0 !== 0x21 /* ! */) return null

    /** @type {NodeProps} */
    const props = {
      anchor: null,
      anchorOffset: -1,
      tag: null,
      tagOffset: -1,
      propLine: this.lineNum,
      propCol: this.col(),
    }

    while (this.pos < len) {
      const c = src.charCodeAt(this.pos)
      if (c === 0x26 /* & */) {
        if (props.anchor !== null) {
          throw yamlErrorAt(
            'syntax',
            'Duplicate anchor on same node',
            src,
            this.pos
          )
        }
        props.anchorOffset = this.pos
        this.pos++
        props.anchor = this.readAnchorName(props.anchorOffset)
      } else if (c === 0x21 /* ! */) {
        if (props.tag !== null) {
          throw yamlErrorAt(
            'syntax',
            'Duplicate tag on same node',
            src,
            this.pos
          )
        }
        props.tagOffset = this.pos
        this.pos++
        this.pos--
        props.tag = this.readTag()
      } else {
        break
      }

      // Check what follows the property: must be whitespace, break, EOF, or
      // flow indicator (in flow context)
      const beforeWs = this.pos
      const savedLine = this.lineNum
      const savedLineStart = this.lineStart
      if (inFlow) {
        this.skipFlowWs(minIndent)
      } else {
        const hadWs = this.skipHorizontalWs()
        if (this.pos < len && src.charCodeAt(this.pos) === 0x23 && hadWs) {
          this.skipComment()
        }
        if (this.isBreakOrEof(this.pos)) {
          this.skipBlankLinesAndComments(false)
        }
      }

      // If another property follows on a new line, ensure proper indentation
      if (this.pos < len) {
        const next = src.charCodeAt(this.pos)
        const isIndentlessSeqNext =
          allowIndentlessSeq &&
          next === 0x2d /* - */ &&
          this.isWsBreakOrEof(this.pos + 1) &&
          this.col() === minIndent

        if (next === 0x26 || next === 0x21) {
          if (!inFlow && this.lineNum > savedLine) {
            if (this.col() <= minIndent) {
              // Dedented — next property belongs to a sibling, not this node!
              this.pos = beforeWs
              this.lineNum = savedLine
              this.lineStart = savedLineStart
              break
            }
            // If this new line starts with a duplicate property kind OR is a
            // block mapping key (e.g. `&map\n&key k: v`), stop here so the
            // outer props belong to the mapping and the new line's props belong
            // to the first key!
            if (
              (next === 0x26 && props.anchor !== null) ||
              (next === 0x21 && props.tag !== null) ||
              this.lineHasBlockColon(this.pos)
            ) {
              break
            }
          }
          // Same line without whitespace between two properties is invalid
          if (this.pos === beforeWs) {
            throw yamlErrorAt(
              'syntax',
              'Missing whitespace between node properties',
              src,
              this.pos
            )
          }
          continue
        }
        // If we are in block mode and crossed a line break into a dedented token,
        // rewind so the caller sees an empty scalar with these properties!
        if (
          !inFlow &&
          this.lineNum > savedLine &&
          this.col() <= minIndent &&
          !isIndentlessSeqNext
        ) {
          this.pos = beforeWs
          this.lineNum = savedLine
          this.lineStart = savedLineStart
          break
        }
        if (
          !inFlow &&
          this.lineNum === savedLine &&
          this.pos === beforeWs &&
          !this.isWsBreakOrEof(this.pos)
        ) {
          throw yamlErrorAt(
            'syntax',
            'Expected whitespace after node property',
            src,
            this.pos
          )
        }
      }
      break
    }

    return props
  }

  /**
   * Read a double-quoted scalar starting at `this.pos` (`"`).
   * Fast-paths single-line unescaped strings with a single `src.slice()`.
   *
   * @param {number} minIndent
   * @param {boolean} inFlow
   * @returns {string}
   */
  readDoubleQuoted(minIndent, inFlow) {
    const src = this.src
    const len = this.len
    const openOffset = this.pos
    this.pos++ // skip opening "

    // Fast path: single-line string with no escapes or line breaks
    let p = this.pos
    while (p < len) {
      const c = src.charCodeAt(p)
      if (c === 0x22 /* " */) {
        const out = src.slice(this.pos, p)
        this.pos = p + 1
        return out
      }
      if (c === 0x5c /* \ */ || c === 0x0a || c === 0x0d) break
      p++
    }

    // Slow path: escapes and/or multiline folding
    let out = p > this.pos ? src.slice(this.pos, p) : ''
    let lastEscapedEnd = 0
    this.pos = p

    while (this.pos < len) {
      const c = src.charCodeAt(this.pos)
      if (c === 0x22 /* " */) {
        this.pos++
        return out
      }
      if (c === 0x5c /* \ */) {
        const nextPos = this.pos + 1
        if (nextPos < len) {
          const nc = src.charCodeAt(nextPos)
          if (nc === 0x0a || nc === 0x0d) {
            // Escaped line break: swallow break and leading spaces/tabs on next line
            this.pos = nextPos
            this.consumeBreak()
            if (this.docMarkerAt(this.pos) !== 0) {
              throw yamlErrorAt(
                'syntax',
                'Document marker not allowed inside double-quoted string',
                src,
                this.pos
              )
            }
            // Enforce minIndent on continuation line if non-blank
            let spaces = 0
            while (this.pos < len && src.charCodeAt(this.pos) === 0x20) {
              this.pos++
              spaces++
            }
            const afterSpaces = this.pos
            while (
              this.pos < len &&
              (src.charCodeAt(this.pos) === 0x20 ||
                src.charCodeAt(this.pos) === 0x09)
            ) {
              this.pos++
            }
            if (
              !this.isBreakOrEof(this.pos) &&
              spaces <= minIndent &&
              minIndent >= 0
            ) {
              throw yamlErrorAt(
                'syntax',
                'Insufficient indentation in multiline double-quoted string',
                src,
                afterSpaces
              )
            }
            lastEscapedEnd = out.length
            continue
          }
        }
        const esc = decodeDoubleEscape(src, nextPos)
        out += esc.char
        lastEscapedEnd = out.length
        this.pos = esc.nextPos
        continue
      }

      if (c === 0x0a || c === 0x0d) {
        // Trim unescaped trailing spaces/tabs only down to `lastEscapedEnd`
        // so escaped `\t` / `\ ` before a line break are preserved.
        if (out.length > lastEscapedEnd) {
          let trimEnd = out.length
          while (trimEnd > lastEscapedEnd) {
            const tc = out.charCodeAt(trimEnd - 1)
            if (tc === 0x20 || tc === 0x09) trimEnd--
            else break
          }
          if (trimEnd < out.length) out = out.slice(0, trimEnd)
        }
        let breaks = 0
        while (this.consumeBreak()) {
          breaks++
          if (this.docMarkerAt(this.pos) !== 0) {
            throw yamlErrorAt(
              'syntax',
              'Document marker not allowed inside double-quoted string',
              src,
              this.pos
            )
          }
          let spaces = 0
          while (this.pos < len && src.charCodeAt(this.pos) === 0x20) {
            this.pos++
            spaces++
          }
          const afterSpaces = this.pos
          while (
            this.pos < len &&
            (src.charCodeAt(this.pos) === 0x20 ||
              src.charCodeAt(this.pos) === 0x09)
          ) {
            this.pos++
          }
          if (this.isBreakOrEof(this.pos)) {
            continue
          }
          if (spaces <= minIndent && minIndent >= 0 && !inFlow) {
            throw yamlErrorAt(
              'syntax',
              'Insufficient indentation in multiline double-quoted string',
              src,
              afterSpaces
            )
          }
          if (spaces <= minIndent && minIndent >= 0 && inFlow) {
            throw yamlErrorAt(
              'syntax',
              'Insufficient indentation in multiline double-quoted string',
              src,
              afterSpaces
            )
          }
          break
        }
        if (breaks === 1) {
          out += ' '
        } else {
          out += '\n'.repeat(breaks - 1)
        }
        continue
      }

      // Accumulate plain chunk inside double quotes
      const segStart = this.pos
      let segEnd = segStart + 1
      while (segEnd < len) {
        const ch = src.charCodeAt(segEnd)
        if (ch === 0x22 || ch === 0x5c || ch === 0x0a || ch === 0x0d) break
        segEnd++
      }
      // If followed by a line break, trim trailing spaces/tabs from this raw segment only
      // (so escaped `\ ` before a line break is preserved!)
      if (
        segEnd < len &&
        (src.charCodeAt(segEnd) === 0x0a || src.charCodeAt(segEnd) === 0x0d)
      ) {
        let trimEnd = segEnd
        while (trimEnd > segStart) {
          const tc = src.charCodeAt(trimEnd - 1)
          if (tc === 0x20 || tc === 0x09) trimEnd--
          else break
        }
        if (trimEnd > segStart) out += src.slice(segStart, trimEnd)
        this.pos = segEnd
        // Now handle the break without trimming previously escaped trailing spaces
        let breaks = 0
        while (this.consumeBreak()) {
          breaks++
          if (this.docMarkerAt(this.pos) !== 0) {
            throw yamlErrorAt(
              'syntax',
              'Document marker not allowed inside double-quoted string',
              src,
              this.pos
            )
          }
          let spaces = 0
          while (this.pos < len && src.charCodeAt(this.pos) === 0x20) {
            this.pos++
            spaces++
          }
          const afterSpaces = this.pos
          while (
            this.pos < len &&
            (src.charCodeAt(this.pos) === 0x20 ||
              src.charCodeAt(this.pos) === 0x09)
          ) {
            this.pos++
          }
          if (this.isBreakOrEof(this.pos)) continue
          if (spaces <= minIndent && minIndent >= 0) {
            throw yamlErrorAt(
              'syntax',
              'Insufficient indentation in multiline double-quoted string',
              src,
              afterSpaces
            )
          }
          break
        }
        out += breaks === 1 ? ' ' : '\n'.repeat(breaks - 1)
      } else {
        out += src.slice(segStart, segEnd)
        this.pos = segEnd
      }
    }

    throw yamlErrorAt(
      'syntax',
      'Unterminated double-quoted string',
      src,
      openOffset
    )
  }

  /**
   * Read a single-quoted scalar starting at `this.pos` (`'`).
   * Fast-paths single-line strings without `''` with a single `src.slice()`.
   *
   * @param {number} minIndent
   * @returns {string}
   */
  readSingleQuoted(minIndent) {
    const src = this.src
    const len = this.len
    const openOffset = this.pos
    this.pos++ // skip opening '

    // Fast path: single-line without ''
    let p = this.pos
    while (p < len) {
      const c = src.charCodeAt(p)
      if (c === 0x27 /* ' */) {
        if (p + 1 < len && src.charCodeAt(p + 1) === 0x27) break
        const out = src.slice(this.pos, p)
        this.pos = p + 1
        return out
      }
      if (c === 0x0a || c === 0x0d) break
      p++
    }

    let out = p > this.pos ? src.slice(this.pos, p) : ''
    this.pos = p

    while (this.pos < len) {
      const c = src.charCodeAt(this.pos)
      if (c === 0x27 /* ' */) {
        if (this.pos + 1 < len && src.charCodeAt(this.pos + 1) === 0x27) {
          out += "'"
          this.pos += 2
          continue
        }
        this.pos++
        return out
      }
      if (c === 0x0a || c === 0x0d) {
        out = trimTrailingSpacesTabs(out)
        let breaks = 0
        while (this.consumeBreak()) {
          breaks++
          if (this.docMarkerAt(this.pos) !== 0) {
            throw yamlErrorAt(
              'syntax',
              'Document marker not allowed inside single-quoted string',
              src,
              this.pos
            )
          }
          let spaces = 0
          while (this.pos < len && src.charCodeAt(this.pos) === 0x20) {
            this.pos++
            spaces++
          }
          const afterSpaces = this.pos
          while (
            this.pos < len &&
            (src.charCodeAt(this.pos) === 0x20 ||
              src.charCodeAt(this.pos) === 0x09)
          ) {
            this.pos++
          }
          if (this.isBreakOrEof(this.pos)) continue
          if (spaces <= minIndent && minIndent >= 0) {
            throw yamlErrorAt(
              'syntax',
              'Insufficient indentation in multiline single-quoted string',
              src,
              afterSpaces
            )
          }
          break
        }
        out += breaks === 1 ? ' ' : '\n'.repeat(breaks - 1)
        continue
      }

      const segStart = this.pos
      let segEnd = segStart + 1
      while (segEnd < len) {
        const ch = src.charCodeAt(segEnd)
        if (ch === 0x27 || ch === 0x0a || ch === 0x0d) break
        segEnd++
      }
      out += src.slice(segStart, segEnd)
      this.pos = segEnd
    }

    throw yamlErrorAt(
      'syntax',
      'Unterminated single-quoted string',
      src,
      openOffset
    )
  }

  /**
   * Read a block scalar (`|` literal or `>` folded) starting at `this.pos`.
   * Implements YAML 1.2.2 §8.1 chomping (`-`, `+`, clip), explicit/auto
   * indentation, more-indented folded line preservation, and tab checks.
   *
   * @param {number} parentIndent
   * @returns {{ text: string, style: string }}
   */
  readBlockScalar(parentIndent) {
    const src = this.src
    const len = this.len
    const headerOffset = this.pos
    const folded = src.charCodeAt(this.pos) === 0x3e /* > */
    this.pos++

    // Parse header indicators: optional chomp (- / +) and indent digit (1..9)
    let chomp = 0 // 0 = clip, -1 = strip, 1 = keep
    let explicitIndent = 0

    for (let k = 0; k < 2 && this.pos < len; k++) {
      const c = src.charCodeAt(this.pos)
      if (c === 0x2d /* - */) {
        if (chomp !== 0) {
          throw yamlErrorAt(
            'syntax',
            'Duplicate chomping indicator in block scalar header',
            src,
            this.pos
          )
        }
        chomp = -1
        this.pos++
      } else if (c === 0x2b /* + */) {
        if (chomp !== 0) {
          throw yamlErrorAt(
            'syntax',
            'Duplicate chomping indicator in block scalar header',
            src,
            this.pos
          )
        }
        chomp = 1
        this.pos++
      } else if (c >= 0x31 && c <= 0x39) {
        if (explicitIndent !== 0) {
          throw yamlErrorAt(
            'syntax',
            'Duplicate indentation indicator in block scalar header',
            src,
            this.pos
          )
        }
        explicitIndent = c - 0x30
        this.pos++
      } else if (c === 0x30 /* 0 */) {
        throw yamlErrorAt(
          'syntax',
          'Block scalar indentation indicator cannot be 0',
          src,
          this.pos
        )
      } else {
        break
      }
    }

    // Trailing whitespace and optional comment on header line
    const hadWs = this.skipHorizontalWs()
    if (this.pos < len && src.charCodeAt(this.pos) === 0x23 /* # */) {
      if (!hadWs) {
        throw yamlErrorAt(
          'syntax',
          'Comment in block scalar header must be preceded by whitespace',
          src,
          this.pos
        )
      }
      this.skipComment()
    }
    if (!this.isBreakOrEof(this.pos)) {
      throw yamlErrorAt(
        'syntax',
        'Unexpected character in block scalar header',
        src,
        headerOffset
      )
    }
    if (!this.consumeBreak()) {
      return { text: '', style: folded ? STYLE_FOLDED : STYLE_LITERAL }
    }

    const baseIndent = Math.max(parentIndent, 0)
    let contentIndent = explicitIndent > 0 ? baseIndent + explicitIndent : -1

    /** @type {string[]} */
    const lines = []
    /** @type {boolean[]} */
    const isEmptyLine = []
    let maxLeadingBlankSpaces = 0
    let maxLeadingBlankOffset = this.pos
    let foundContent = false

    while (this.pos < len) {
      const lineStartPos = this.pos
      // Stop on document marker at column 0
      if (this.docMarkerAt(lineStartPos) !== 0) {
        break
      }

      // Count leading spaces
      let spaces = 0
      while (this.pos < len && src.charCodeAt(this.pos) === 0x20) {
        this.pos++
        spaces++
      }

      // Blank line (ends in break or EOF immediately after spaces)
      if (this.isBreakOrEof(this.pos)) {
        if (!foundContent && spaces > maxLeadingBlankSpaces) {
          maxLeadingBlankSpaces = spaces
          maxLeadingBlankOffset = lineStartPos
        }
        if (contentIndent >= 0 && spaces > contentIndent) {
          // Spaces beyond contentIndent are content on a whitespace-only line!
          lines.push(' '.repeat(spaces - contentIndent))
          isEmptyLine.push(false)
        } else {
          lines.push('')
          isEmptyLine.push(true)
        }
        if (!this.consumeBreak()) break
        continue
      }

      // Non-empty line: check indentation
      if (contentIndent < 0) {
        if (spaces <= parentIndent) {
          if (src.charCodeAt(this.pos) === 0x09 /* \t */) {
            throw yamlErrorAt(
              'syntax',
              'Tab character cannot be used for block scalar indentation',
              src,
              this.pos
            )
          }
          // Dedented: block scalar ended before any content line
          this.pos = lineStartPos
          break
        }
        if (maxLeadingBlankSpaces > spaces) {
          throw yamlErrorAt(
            'syntax',
            'Leading blank line has more spaces than block scalar content',
            src,
            maxLeadingBlankOffset
          )
        }
        contentIndent = spaces
      } else if (spaces < contentIndent) {
        // Dedented: end of block scalar
        this.pos = lineStartPos
        break
      }

      foundContent = true
      const contentStart = lineStartPos + contentIndent
      this.pos = contentStart
      while (this.pos < len && !this.isBreakOrEof(this.pos)) {
        this.pos++
      }
      lines.push(src.slice(contentStart, this.pos))
      isEmptyLine.push(false)
      if (!this.consumeBreak()) break
    }

    // Separate trailing empty lines
    let lastContentIdx = lines.length - 1
    while (lastContentIdx >= 0 && isEmptyLine[lastContentIdx]) {
      lastContentIdx--
    }

    const trailingEmptyCount = lines.length - 1 - lastContentIdx

    if (lastContentIdx < 0) {
      // No non-empty content lines at all
      if (chomp === 1) {
        return {
          text: '\n'.repeat(lines.length),
          style: folded ? STYLE_FOLDED : STYLE_LITERAL,
        }
      }
      return { text: '', style: folded ? STYLE_FOLDED : STYLE_LITERAL }
    }

    let body = ''
    if (folded) {
      // YAML 1.2.2 §8.1.3 folded block scalar rules
      let prevMoreIndented = false
      let pendingEmpty = 0
      let started = false

      for (let i = 0; i <= lastContentIdx; i++) {
        if (isEmptyLine[i]) {
          // Empty line before first content is kept verbatim as '\n'
          if (started) {
            pendingEmpty++
          } else {
            body += '\n'
          }
          continue
        }
        const line = lines[i]
        const firstCh = line.length > 0 ? line.charCodeAt(0) : 0
        const moreIndented = firstCh === 0x20 || firstCh === 0x09

        if (!started) {
          body += line
          started = true
        } else if (pendingEmpty > 0) {
          if (moreIndented || prevMoreIndented) {
            body += '\n'.repeat(pendingEmpty + 1)
          } else {
            body += '\n'.repeat(pendingEmpty)
          }
          body += line
          pendingEmpty = 0
        } else if (moreIndented || prevMoreIndented) {
          body += `\n${line}`
        } else {
          body += ` ${line}`
        }
        prevMoreIndented = moreIndented
      }
    } else {
      for (let i = 0; i <= lastContentIdx; i++) {
        if (i > 0) body += '\n'
        body += lines[i]
      }
    }

    if (chomp === -1) {
      return { text: body, style: folded ? STYLE_FOLDED : STYLE_LITERAL }
    }
    if (chomp === 1) {
      return {
        text: `${body}${'\n'.repeat(1 + trailingEmptyCount)}`,
        style: folded ? STYLE_FOLDED : STYLE_LITERAL,
      }
    }
    // Clip: single trailing newline
    return {
      text: `${body}\n`,
      style: folded ? STYLE_FOLDED : STYLE_LITERAL,
    }
  }

  /**
   * Read a plain (unquoted) scalar starting at `this.pos`.
   * Writes result into `this.plainStart`, `this.plainEnd`, `this.plainText`,
   * and `this.plainMultiline` (zero per-scalar object allocation).
   *
   * @param {number} minIndent
   * @param {boolean} inFlow
   * @param {boolean} allowColonStop - Stop on `: ` / `:\n` / `:`+flow
   */
  readPlainScalar(minIndent, inFlow, allowColonStop) {
    const src = this.src
    const len = this.len
    const start = this.pos

    // Scan first line
    let p = start
    let lastNonWs = start
    while (p < len) {
      const c = src.charCodeAt(p)
      if (c === 0x0a || c === 0x0d) break
      if (c === 0x20 || c === 0x09) {
        p++
        continue
      }
      if (c === 0x23 /* # */ && p > start) {
        const prev = src.charCodeAt(p - 1)
        if (prev === 0x20 || prev === 0x09) break
      }
      if (inFlow && c < 128 && (CHAR_FLAGS[c] & F_FLOW) !== 0) {
        break
      }
      if (c === 0x3a /* : */ && allowColonStop) {
        const next = p + 1 < len ? src.charCodeAt(p + 1) : -1
        if (
          next === -1 ||
          next === 0x20 ||
          next === 0x09 ||
          next === 0x0a ||
          next === 0x0d ||
          (inFlow && next < 128 && (CHAR_FLAGS[next] & F_FLOW) !== 0)
        ) {
          break
        }
      }
      p++
      lastNonWs = p
    }

    this.pos = lastNonWs

    // Check if the scalar ends on this line (colon, comment, flow indicator, EOF)
    if (p >= len) {
      this.plainStart = start
      this.plainEnd = lastNonWs
      this.plainText = null
      this.plainMultiline = false
      return
    }
    const stopChar = src.charCodeAt(p)
    if (stopChar !== 0x0a && stopChar !== 0x0d) {
      // Stopped at `:`, `#`, or flow indicator on the same line -> single-line fast path!
      this.plainStart = start
      this.plainEnd = lastNonWs
      this.plainText = null
      this.plainMultiline = false
      return
    }

    // Stopped at a line break: check whether continuation lines belong to this plain scalar
    const savedPos = this.pos
    const savedLineStart = this.lineStart
    const savedLineNum = this.lineNum
    this.pos = p

    let out = ''
    let multiline = false

    while (this.pos < len) {
      const beforeBreaksPos = this.pos
      const beforeBreaksLineStart = this.lineStart
      const beforeBreaksLineNum = this.lineNum

      let breaks = 0
      let nextIndent = 0
      let hasContinuation = false

      while (this.consumeBreak()) {
        breaks++
        if (this.docMarkerAt(this.pos) !== 0) {
          hasContinuation = false
          break
        }
        let spaces = 0
        while (this.pos < len && src.charCodeAt(this.pos) === 0x20) {
          this.pos++
          spaces++
        }
        while (
          this.pos < len &&
          (src.charCodeAt(this.pos) === 0x20 ||
            src.charCodeAt(this.pos) === 0x09)
        ) {
          this.pos++
        }
        if (this.isBreakOrEof(this.pos)) {
          continue
        }
        if (src.charCodeAt(this.pos) === 0x23 /* # */) {
          // Comment ends plain scalar!
          hasContinuation = false
          break
        }
        nextIndent = spaces
        if (nextIndent > minIndent) {
          // Check if continuation line starts with a flow indicator (in flow mode)
          const ch = src.charCodeAt(this.pos)
          if (inFlow && ch < 128 && (CHAR_FLAGS[ch] & F_FLOW) !== 0) {
            hasContinuation = false
            break
          }
          // Check if continuation starts with `:` + ws (explicit mapping value)
          if (
            ch === 0x3a &&
            allowColonStop &&
            this.isWsBreakOrEof(this.pos + 1)
          ) {
            hasContinuation = false
            break
          }
          hasContinuation = true
        }
        break
      }

      if (!hasContinuation) {
        if (!multiline) {
          this.pos = savedPos
          this.lineStart = savedLineStart
          this.lineNum = savedLineNum
          this.plainStart = start
          this.plainEnd = lastNonWs
          this.plainText = null
          this.plainMultiline = false
          return
        }
        this.pos = beforeBreaksPos
        this.lineStart = beforeBreaksLineStart
        this.lineNum = beforeBreaksLineNum
        this.plainStart = start
        this.plainEnd = lastNonWs
        this.plainText = out
        this.plainMultiline = true
        return
      }

      if (!multiline) {
        out = src.slice(start, lastNonWs)
        multiline = true
      }

      out += breaks === 1 ? ' ' : '\n'.repeat(breaks - 1)

      // Scan continuation line
      const segStart = this.pos
      let segP = segStart
      let segLastNonWs = segStart
      while (segP < len) {
        const c = src.charCodeAt(segP)
        if (c === 0x0a || c === 0x0d) break
        if (c === 0x20 || c === 0x09) {
          segP++
          continue
        }
        if (c === 0x23 /* # */ && segP > segStart) {
          const prev = src.charCodeAt(segP - 1)
          if (prev === 0x20 || prev === 0x09) break
        }
        if (inFlow && c < 128 && (CHAR_FLAGS[c] & F_FLOW) !== 0) {
          break
        }
        if (c === 0x3a /* : */ && allowColonStop) {
          const next = segP + 1 < len ? src.charCodeAt(segP + 1) : -1
          if (
            next === -1 ||
            next === 0x20 ||
            next === 0x09 ||
            next === 0x0a ||
            next === 0x0d ||
            (inFlow && next < 128 && (CHAR_FLAGS[next] & F_FLOW) !== 0)
          ) {
            break
          }
        }
        segP++
        segLastNonWs = segP
      }
      out += src.slice(segStart, segLastNonWs)
      this.pos = segLastNonWs
      if (
        segP >= len ||
        (src.charCodeAt(segP) !== 0x0a && src.charCodeAt(segP) !== 0x0d)
      ) {
        this.plainStart = start
        this.plainEnd = segLastNonWs
        this.plainText = out
        this.plainMultiline = true
        return
      }
      this.pos = segP
    }

    if (!multiline) {
      this.pos = savedPos
      this.lineStart = savedLineStart
      this.lineNum = savedLineNum
      this.plainStart = start
      this.plainEnd = lastNonWs
      this.plainText = null
      this.plainMultiline = false
      return
    }
    this.plainStart = start
    this.plainEnd = lastNonWs
    this.plainText = out
    this.plainMultiline = true
  }

  /**
   * Apply a YAML tag (builtin, custom, or unknown) to a decoded scalar value.
   *
   * @param {string | null} tag
   * @param {number} tagOffset
   * @param {unknown} value
   * @param {string | null} rawText - Exact scalar text (or null if resolved directly from slice)
   * @param {number} sliceStart
   * @param {number} sliceEnd
   * @param {boolean} quoted
   * @returns {unknown}
   */
  applyScalarTag(tag, tagOffset, value, rawText, sliceStart, sliceEnd, quoted) {
    const cfg = this.cfg
    if (tag === null) return value
    if (tag === '!') {
      // Non-specific tag forces plain scalars to string
      return rawText === null ? this.src.slice(sliceStart, sliceEnd) : rawText
    }
    const text =
      rawText === null ? this.src.slice(sliceStart, sliceEnd) : rawText

    // Custom registered tag takes precedence
    if (cfg.tags !== undefined && Object.hasOwn(cfg.tags, tag)) {
      return cfg.tags[tag](quoted ? text : value, tag)
    }

    const builtin = resolveBuiltinScalarTag(
      tag,
      text,
      cfg.schema,
      cfg.intAsBigInt,
      this.src,
      tagOffset
    )
    if (builtin !== NOT_MATCHED) return builtin

    if (cfg.unknownTags === 'ignore') {
      return quoted ? text : value
    }
    if (cfg.unknownTags === 'preserve') {
      return new YamlTag(tag, quoted ? text : value)
    }
    throw yamlErrorAt('invalid-tag', 'Unknown YAML tag', this.src, tagOffset)
  }

  /**
   * Apply a YAML tag to a completed collection (mapping or sequence).
   *
   * @param {string | null} tag
   * @param {number} tagOffset
   * @param {unknown} container
   * @param {boolean} isSeq
   * @returns {unknown}
   */
  applyCollectionTag(tag, tagOffset, container, isSeq) {
    const cfg = this.cfg
    if (tag === null || tag === '!') return container
    if (cfg.tags !== undefined && Object.hasOwn(cfg.tags, tag)) {
      return cfg.tags[tag](container, tag)
    }
    if (isSeq && tag === TAG_SEQ) return container
    if (!isSeq && tag === TAG_MAP) return container
    if (tag === TAG_SEQ || tag === TAG_MAP || tag === TAG_STR) {
      throw yamlErrorAt(
        'invalid-tag',
        'YAML tag does not match node kind',
        this.src,
        tagOffset
      )
    }
    if (cfg.unknownTags === 'ignore') return container
    if (cfg.unknownTags === 'preserve') return new YamlTag(tag, container)
    throw yamlErrorAt('invalid-tag', 'Unknown YAML tag', this.src, tagOffset)
  }

  /**
   * Register an anchor for a completed scalar value.
   *
   * @param {string | null} anchor
   * @param {unknown} value
   */
  registerScalarAnchor(anchor, value) {
    if (anchor !== null) {
      if (this.anchors === null) this.anchors = new Map()
      this.anchors.set(anchor, {
        value,
        weight: 1,
        aliasDepth: 0,
        building: false,
      })
    }
  }

  /**
   * Resolve an `*alias` reference with O(1) transitive expansion weight and
   * depth accounting (Billion Laughs defense).
   *
   * @param {string} name
   * @param {number} offset
   * @returns {{ value: unknown, weight: number, aliasDepth: number }}
   */
  resolveAlias(name, offset) {
    const entry = this.anchors === null ? undefined : this.anchors.get(name)
    if (entry === undefined) {
      throw yamlErrorAt(
        'undefined-alias',
        'Undefined YAML alias reference',
        this.src,
        offset
      )
    }
    if (entry.building) {
      throw yamlErrorAt(
        'circular-alias',
        'Circular YAML alias reference',
        this.src,
        offset
      )
    }
    const nextDepth = entry.aliasDepth + 1
    if (nextDepth > this.cfg.maxAliasDepth) {
      throw yamlErrorAt(
        'max-aliases',
        `Alias nesting depth exceeds maxAliasDepth (${this.cfg.maxAliasDepth})`,
        this.src,
        offset
      )
    }
    this.totalAliasWeight += entry.weight
    if (this.totalAliasWeight > this.cfg.maxAliasCount) {
      throw yamlErrorAt(
        'max-aliases',
        `Expanded alias count exceeds maxAliasCount (${this.cfg.maxAliasCount})`,
        this.src,
        offset
      )
    }
    return {
      value: entry.value,
      weight: entry.weight,
      aliasDepth: nextDepth,
    }
  }

  /**
   * Check whether a colon `:` at `this.pos` (after optional horizontal spaces)
   * is a block mapping value indicator (`:` followed by ws/break/EOF).
   *
   * @returns {boolean}
   */
  hasBlockColonAhead() {
    const src = this.src
    const len = this.len
    let p = this.pos
    while (
      p < len &&
      (src.charCodeAt(p) === 0x20 || src.charCodeAt(p) === 0x09)
    ) {
      p++
    }
    return (
      p < len &&
      src.charCodeAt(p) === 0x3a /* : */ &&
      this.isWsBreakOrEof(p + 1)
    )
  }

  /**
   * Check whether `:` is ahead in flow context (after optional flow ws).
   *
   * @param {boolean} allowAdjacent
   * @returns {boolean}
   */
  hasFlowColonAhead(allowAdjacent) {
    const src = this.src
    const len = this.len
    let p = this.pos
    while (
      p < len &&
      (src.charCodeAt(p) === 0x20 || src.charCodeAt(p) === 0x09)
    ) {
      p++
    }
    if (p >= len || src.charCodeAt(p) !== 0x3a) return false
    if (allowAdjacent) return true
    const next = p + 1 < len ? src.charCodeAt(p + 1) : -1
    return (
      next === -1 ||
      next === 0x20 ||
      next === 0x09 ||
      next === 0x0a ||
      next === 0x0d ||
      (next < 128 && (CHAR_FLAGS[next] & F_FLOW) !== 0)
    )
  }

  /**
   * Parse one complete YAML document iteratively using an explicit frame stack.
   *
   * @param {boolean} [sameLineDocStart=false] - True when content begins on the `---` line.
   * @returns {unknown}
   */
  parseDocument(sameLineDocStart = false) {
    const src = this.src
    const len = this.len
    const cfg = this.cfg
    const emit = this.emitEvent

    /** @type {Frame[]} */
    const stack = [makeFrameObj(FRAME_DOC, -1, -1, null, null, null, -1, 0, 0)]

    let depth = 1
    let state = ST_VALUE

    // Value-parsing context registers
    let ctxIndent = -1
    let ctxInFlow = false
    let ctxAllowBlockMap = true
    let ctxAllowIndentlessSeq = false
    let ctxBlockKeyOnly = false
    let ctxSameLineNoBlock = sameLineDocStart
    let ctxTabInSep = false

    // Result delivery registers
    /** @type {unknown} */
    let resVal = null
    let resWeight = 0
    let resAliasDepth = 0
    let resKeyOffset = 0
    let resKeyIsMerge = false
    let resWasQuotedOrFlow = false

    /**
     * Push a new frame onto the iterative stack with strict `maxDepth` check.
     *
     * @param {Frame} frame
     * @param {number} errOffset
     */
    const pushFrame = (frame, errOffset) => {
      if (depth > cfg.maxDepth) {
        releaseFrame(frame)
        throw yamlErrorAt(
          'max-depth',
          `YAML nesting exceeds maxDepth (${cfg.maxDepth})`,
          src,
          errOffset
        )
      }
      stack[depth++] = frame
    }

    /**
     * Allocate or reuse a pooled container frame.
     *
     * @param {number} kind
     * @param {number} indent
     * @param {number} parentIndent
     * @param {unknown} target
     * @param {string | null} anchor
     * @param {string | null} tag
     * @param {number} tagOffset
     * @returns {Frame}
     */
    const makeFrame = (
      kind,
      indent,
      parentIndent,
      target,
      anchor,
      tag,
      tagOffset
    ) =>
      makeFrameObj(
        kind,
        indent,
        parentIndent,
        target,
        anchor,
        tag,
        tagOffset,
        this.lineNum,
        this.col()
      )

    /**
     * Register an in-progress container anchor for circular-alias detection.
     *
     * @param {string | null} anchor
     * @param {unknown} target
     */
    const beginContainerAnchor = (anchor, target) => {
      if (anchor !== null) {
        if (this.anchors === null) this.anchors = new Map()
        this.anchors.set(anchor, {
          value: target,
          weight: 0,
          aliasDepth: 0,
          building: true,
        })
      }
    }

    /**
     * Finalize a completed container frame (merges, tags, anchor weight).
     *
     * @param {Frame} frame
     * @param {boolean} isSeq
     */
    const finishContainer = (frame, isSeq) => {
      if (!isSeq && frame.deferredMerges !== null) {
        applyMergeSources(
          frame.target,
          frame.deferredMerges,
          cfg,
          src,
          frame.keyOffset
        )
      }
      const val = this.applyCollectionTag(
        frame.tag,
        frame.tagOffset,
        frame.target,
        isSeq
      )
      if (frame.anchor !== null) {
        if (this.anchors === null) this.anchors = new Map()
        this.anchors.set(frame.anchor, {
          value: val,
          weight: frame.aliasWeight > 0 ? frame.aliasWeight + 1 : 1,
          aliasDepth: frame.maxChildAliasDepth,
          building: false,
        })
      }
      if (emit !== null) emit(isSeq ? '-SEQ' : '-MAP')
      resVal = val
      resWeight = frame.aliasWeight
      resAliasDepth = frame.maxChildAliasDepth
      resWasQuotedOrFlow =
        frame.kind === FRAME_FLOW_MAP || frame.kind === FRAME_FLOW_SEQ
      resKeyIsMerge = false
      depth--
      releaseFrame(frame)
      state = ST_DELIVER
    }

    while (state !== ST_DONE) {
      if (state === ST_VALUE) {
        // Skip leading whitespace / comments / blank lines
        const valueStartLine = this.lineNum
        if (ctxInFlow) {
          this.skipFlowWs(ctxIndent)
        } else {
          this.skipBlankLinesAndComments(false)
        }

        // Check for EOF or document marker or dedent -> empty null scalar
        if (
          this.pos >= len ||
          (!ctxInFlow && this.docMarkerAt(this.pos) !== 0)
        ) {
          const val = cfg.schema === 'failsafe' ? '' : null
          if (emit !== null) emit('=VAL :')
          resVal = val
          resWeight = 0
          resAliasDepth = 0
          resKeyIsMerge = false
          resWasQuotedOrFlow = false
          state = ST_DELIVER
          continue
        }

        const startCol = this.col()
        const startLine = this.lineNum
        const startOffset = this.pos

        // Check block indentation constraint
        if (!ctxInFlow && startLine > valueStartLine) {
          const ch = src.charCodeAt(this.pos)
          const isSeqDash =
            ch === 0x2d /* - */ && this.isWsBreakOrEof(this.pos + 1)
          const needed =
            ctxAllowIndentlessSeq && isSeqDash ? ctxIndent : ctxIndent + 1
          if (startCol < needed) {
            const val = cfg.schema === 'failsafe' ? '' : null
            if (emit !== null) emit('=VAL :')
            resVal = val
            resWeight = 0
            resAliasDepth = 0
            resKeyIsMerge = false
            resWasQuotedOrFlow = false
            state = ST_DELIVER
            continue
          }
        }

        // Check if a tab is used for block indentation on a new line
        let hadLeadingTab = false
        if (startLine > valueStartLine) {
          ctxSameLineNoBlock = false
          ctxTabInSep = false
        }
        if (
          !ctxInFlow &&
          startLine > valueStartLine &&
          src.charCodeAt(this.pos) === 0x09
        ) {
          hadLeadingTab = true
          // Tabs are disallowed as indentation before block collections
          let peek = this.pos
          while (
            peek < len &&
            (src.charCodeAt(peek) === 0x09 || src.charCodeAt(peek) === 0x20)
          ) {
            peek++
          }
          if (peek < len) {
            const pc = src.charCodeAt(peek)
            if (
              (pc === 0x2d || pc === 0x3f || pc === 0x3a) &&
              this.isWsBreakOrEof(peek + 1)
            ) {
              throw yamlErrorAt(
                'syntax',
                'Tab character cannot be used for block indentation',
                src,
                this.pos
              )
            }
          }
          this.pos = peek
        }

        const c = src.charCodeAt(this.pos)

        // Flow closing delimiter or comma -> empty scalar in flow context
        if (ctxInFlow && (c === 0x5d || c === 0x7d || c === 0x2c)) {
          const val = cfg.schema === 'failsafe' ? '' : null
          if (emit !== null) emit('=VAL :')
          resVal = val
          resWeight = 0
          resAliasDepth = 0
          resKeyIsMerge = false
          resWasQuotedOrFlow = false
          state = ST_DELIVER
          continue
        }

        // Read optional node properties (&anchor / !tag)
        const props = this.readProperties(
          ctxIndent,
          ctxInFlow,
          ctxAllowIndentlessSeq
        )
        let anchor = props === null ? null : props.anchor
        let tag = props === null ? null : props.tag
        let tagOffset = props === null ? -1 : props.tagOffset
        const propLine = props === null ? startLine : props.propLine
        const propCol = props === null ? startCol : props.propCol
        const propsOnOwnLine = props !== null && this.lineNum > propLine

        if (propsOnOwnLine) {
          ctxSameLineNoBlock = false
          ctxTabInSep = false
        }

        // If properties were at EOF / doc marker / dedent / flow-end / block-colon -> tagged/anchored empty scalar
        const atEndOfNode =
          this.pos >= len ||
          (!ctxInFlow && this.docMarkerAt(this.pos) !== 0) ||
          (ctxInFlow &&
            (src.charCodeAt(this.pos) === 0x5d ||
              src.charCodeAt(this.pos) === 0x7d ||
              src.charCodeAt(this.pos) === 0x2c ||
              (src.charCodeAt(this.pos) === 0x3a &&
                this.isWsBreakOrEof(this.pos + 1)))) ||
          (!ctxInFlow &&
            props !== null &&
            !propsOnOwnLine &&
            src.charCodeAt(this.pos) === 0x3a &&
            this.isWsBreakOrEof(this.pos + 1))

        if (atEndOfNode) {
          // Special case: `&k : val` in block context -> key is anchored empty scalar!
          if (
            !ctxInFlow &&
            ctxAllowBlockMap &&
            !ctxBlockKeyOnly &&
            this.pos < len &&
            src.charCodeAt(this.pos) === 0x3a &&
            this.isWsBreakOrEof(this.pos + 1)
          ) {
            const mapTarget = createMap(cfg)
            const mapFrame = makeFrame(
              FRAME_BLOCK_MAP,
              propCol,
              ctxIndent,
              mapTarget,
              null,
              null,
              -1
            )
            /** @type {unknown} */
            let keyVal = cfg.schema === 'failsafe' ? '' : null
            keyVal = this.applyScalarTag(
              tag,
              tagOffset,
              keyVal,
              '',
              this.pos,
              this.pos,
              false
            )
            this.registerScalarAnchor(anchor, keyVal)
            if (emit !== null) {
              emit('+MAP')
              emit(`=VAL${formatTreeProps(anchor, tag)} :`)
            }
            mapFrame.key = keyVal
            mapFrame.keyOffset = propCol
            mapFrame.hasKey = true
            pushFrame(mapFrame, startOffset)
            state = ST_BLOCK_MAP_AFTER_KEY
            continue
          }

          /** @type {unknown} */
          let val = cfg.schema === 'failsafe' ? '' : null
          val = this.applyScalarTag(
            tag,
            tagOffset,
            val,
            '',
            this.pos,
            this.pos,
            false
          )
          this.registerScalarAnchor(anchor, val)
          if (emit !== null) {
            emit(`=VAL${formatTreeProps(anchor, tag)} :`)
          }
          resVal = val
          resWeight = 0
          resAliasDepth = 0
          resKeyIsMerge = false
          resWasQuotedOrFlow = false
          state = ST_DELIVER
          continue
        }

        // Check block indentation if properties crossed onto a new line
        if (!ctxInFlow && propsOnOwnLine) {
          const nc = src.charCodeAt(this.pos)
          const isSeqDash = nc === 0x2d && this.isWsBreakOrEof(this.pos + 1)
          const needed =
            ctxAllowIndentlessSeq && isSeqDash ? ctxIndent : ctxIndent + 1
          if (this.col() < needed) {
            /** @type {unknown} */
            let val = cfg.schema === 'failsafe' ? '' : null
            val = this.applyScalarTag(
              tag,
              tagOffset,
              val,
              '',
              this.pos,
              this.pos,
              false
            )
            this.registerScalarAnchor(anchor, val)
            if (emit !== null) {
              emit(`=VAL${formatTreeProps(anchor, tag)} :`)
            }
            resVal = val
            resWeight = 0
            resAliasDepth = 0
            resKeyIsMerge = false
            resWasQuotedOrFlow = false
            state = ST_DELIVER
            continue
          }
        }

        const nodeOffset = this.pos
        const nodeCol = this.col()
        const nodeLine = this.lineNum
        const ch = src.charCodeAt(this.pos)

        // -------------------------------------------------------------------
        // 0. Outer mapping properties on own line followed by key properties
        //    (e.g. `&map\n  &key foo: bar` or `!!map\n&k !!str foo: bar`)
        // -------------------------------------------------------------------
        if (
          !ctxInFlow &&
          propsOnOwnLine &&
          ctxAllowBlockMap &&
          !ctxBlockKeyOnly &&
          (ch === 0x26 /* & */ || ch === 0x21) /* ! */
        ) {
          const mapTarget = createMap(cfg)
          const mapFrame = makeFrame(
            FRAME_BLOCK_MAP,
            nodeCol,
            ctxIndent,
            mapTarget,
            anchor,
            tag,
            tagOffset
          )
          beginContainerAnchor(anchor, mapTarget)
          if (emit !== null) {
            emit(`+MAP${formatTreeProps(anchor, tag)}`)
          }
          pushFrame(mapFrame, nodeOffset)
          state = ST_BLOCK_MAP_NEXT
          continue
        }

        // -------------------------------------------------------------------
        // 1. Alias (*name)
        // -------------------------------------------------------------------
        if (ch === 0x2a /* * */) {
          if (props !== null && !propsOnOwnLine) {
            throw yamlErrorAt(
              'syntax',
              'Alias node cannot have anchor or tag properties',
              src,
              nodeOffset
            )
          }
          this.pos++
          const name = this.readAnchorName(nodeOffset)
          const aliasRes = this.resolveAlias(name, nodeOffset)

          // Could this alias be a block mapping key? (`*a: value`)
          if (
            !ctxInFlow &&
            ctxAllowBlockMap &&
            !ctxBlockKeyOnly &&
            this.hasBlockColonAhead()
          ) {
            const mapTarget = createMap(cfg)
            const mapFrame = makeFrame(
              FRAME_BLOCK_MAP,
              nodeCol,
              ctxIndent,
              mapTarget,
              propsOnOwnLine ? anchor : null,
              propsOnOwnLine ? tag : null,
              propsOnOwnLine ? tagOffset : -1
            )
            beginContainerAnchor(mapFrame.anchor, mapTarget)
            if (emit !== null) {
              emit(`+MAP${formatTreeProps(mapFrame.anchor, mapFrame.tag)}`)
              emit(`=ALI *${name}`)
            }
            mapFrame.key = aliasRes.value
            mapFrame.keyOffset = nodeOffset
            mapFrame.hasKey = true
            mapFrame.aliasWeight = Math.min(
              cfg.maxAliasCount + 1,
              mapFrame.aliasWeight + aliasRes.weight
            )
            if (aliasRes.aliasDepth > mapFrame.maxChildAliasDepth) {
              mapFrame.maxChildAliasDepth = aliasRes.aliasDepth
            }
            pushFrame(mapFrame, nodeOffset)
            state = ST_BLOCK_MAP_AFTER_KEY
            continue
          }

          if (emit !== null) emit(`=ALI *${name}`)
          resVal = aliasRes.value
          resWeight = aliasRes.weight
          resAliasDepth = aliasRes.aliasDepth
          resKeyOffset = nodeOffset
          resKeyIsMerge = false
          resWasQuotedOrFlow = false
          state = ST_DELIVER
          continue
        }

        // -------------------------------------------------------------------
        // 2. Flow sequence (`[`) or Flow mapping (`{`)
        // -------------------------------------------------------------------
        if (ch === 0x5b /* [ */ || ch === 0x7b /* { */) {
          const isSeq = ch === 0x5b
          this.pos++

          // In block context where a block map is allowed, a single-line flow
          // collection might be an implicit key (`[1, 2]: val` or `{a: 1}: val`)!
          if (!ctxInFlow && ctxAllowBlockMap && !ctxBlockKeyOnly) {
            const wrapper = makeFrame(
              FRAME_MAYBE_BLOCK_KEY,
              propsOnOwnLine ? nodeCol : propCol,
              ctxIndent,
              null,
              null,
              null,
              -1
            )
            wrapper.startLine = nodeLine
            wrapper.startCol = propsOnOwnLine ? nodeCol : propCol
            if (propsOnOwnLine) {
              wrapper.outerAnchor = anchor
              wrapper.outerTag = tag
              wrapper.outerTagOffset = tagOffset
              anchor = null
              tag = null
              tagOffset = -1
            }
            pushFrame(wrapper, nodeOffset)
          }

          const target = isSeq ? [] : createMap(cfg)
          const flowFrame = makeFrame(
            isSeq ? FRAME_FLOW_SEQ : FRAME_FLOW_MAP,
            ctxIndent,
            ctxIndent,
            target,
            anchor,
            tag,
            tagOffset
          )
          beginContainerAnchor(anchor, target)
          if (emit !== null) {
            emit(
              `${isSeq ? '+SEQ' : '+MAP'} ${isSeq ? '[]' : '{}'}${formatTreeProps(anchor, tag)}`
            )
          }
          pushFrame(flowFrame, nodeOffset)
          state = isSeq ? ST_FLOW_SEQ_NEXT : ST_FLOW_MAP_NEXT
          continue
        }

        // -------------------------------------------------------------------
        // 3. Block sequence (`- `)
        // -------------------------------------------------------------------
        if (
          !ctxInFlow &&
          ch === 0x2d /* - */ &&
          this.isWsBreakOrEof(this.pos + 1)
        ) {
          if (ctxSameLineNoBlock) {
            throw yamlErrorAt(
              'syntax',
              'Block sequence cannot start on the same line as mapping key or document marker',
              src,
              nodeOffset
            )
          }
          if (ctxTabInSep || hadLeadingTab) {
            throw yamlErrorAt(
              'syntax',
              'Tab character cannot be used for block sequence indentation',
              src,
              nodeOffset
            )
          }
          if (props !== null && !propsOnOwnLine) {
            throw yamlErrorAt(
              'syntax',
              'Block sequence cannot share line with its own properties',
              src,
              nodeOffset
            )
          }
          /** @type {unknown[]} */
          const target = []
          const seqFrame = makeFrame(
            FRAME_BLOCK_SEQ,
            nodeCol,
            ctxIndent,
            target,
            anchor,
            tag,
            tagOffset
          )
          beginContainerAnchor(anchor, target)
          if (emit !== null) {
            emit(`+SEQ${formatTreeProps(anchor, tag)}`)
          }
          pushFrame(seqFrame, nodeOffset)
          state = ST_BLOCK_SEQ_NEXT
          continue
        }

        // -------------------------------------------------------------------
        // 4. Block mapping explicit key (`? `) or empty key (`: `)
        // -------------------------------------------------------------------
        if (
          !ctxInFlow &&
          ctxAllowBlockMap &&
          !ctxBlockKeyOnly &&
          (ch === 0x3f /* ? */ || ch === 0x3a) /* : */ &&
          this.isWsBreakOrEof(this.pos + 1)
        ) {
          if (ctxSameLineNoBlock) {
            throw yamlErrorAt(
              'syntax',
              'Block mapping cannot start on the same line as mapping key or document marker',
              src,
              nodeOffset
            )
          }
          if (ctxTabInSep || hadLeadingTab) {
            throw yamlErrorAt(
              'syntax',
              'Tab character cannot be used for block mapping indentation',
              src,
              nodeOffset
            )
          }
          if (props !== null && !propsOnOwnLine) {
            throw yamlErrorAt(
              'syntax',
              'Block mapping cannot share line with its own properties',
              src,
              nodeOffset
            )
          }
          const mapTarget = createMap(cfg)
          const mapFrame = makeFrame(
            FRAME_BLOCK_MAP,
            nodeCol,
            ctxIndent,
            mapTarget,
            anchor,
            tag,
            tagOffset
          )
          beginContainerAnchor(anchor, mapTarget)
          if (emit !== null) {
            emit(`+MAP${formatTreeProps(anchor, tag)}`)
          }
          pushFrame(mapFrame, nodeOffset)
          state = ST_BLOCK_MAP_NEXT
          continue
        }

        // -------------------------------------------------------------------
        // 5. Block scalar (`|` or `>`)
        // -------------------------------------------------------------------
        if (!ctxInFlow && (ch === 0x7c /* | */ || ch === 0x3e) /* > */) {
          const { text, style } = this.readBlockScalar(ctxIndent)
          const val = this.applyScalarTag(
            tag,
            tagOffset,
            text,
            text,
            nodeOffset,
            this.pos,
            true
          )
          this.registerScalarAnchor(anchor, val)
          if (emit !== null) {
            emit(
              `=VAL${formatTreeProps(anchor, tag)} ${style}${escapeTreeVal(text)}`
            )
          }
          resVal = val
          resWeight = 0
          resAliasDepth = 0
          resKeyOffset = nodeOffset
          resKeyIsMerge = false
          resWasQuotedOrFlow = true
          state = ST_DELIVER
          continue
        }

        // -------------------------------------------------------------------
        // 6. Double-quoted (`"`) or Single-quoted (`'`) scalar
        // -------------------------------------------------------------------
        if (ch === 0x22 /* " */ || ch === 0x27 /* ' */) {
          const isDouble = ch === 0x22
          const text = isDouble
            ? this.readDoubleQuoted(ctxIndent, ctxInFlow)
            : this.readSingleQuoted(ctxIndent)
          const singleLine = this.lineNum === nodeLine

          // Check if this quoted scalar is an implicit block mapping key
          if (
            !ctxInFlow &&
            ctxAllowBlockMap &&
            !ctxBlockKeyOnly &&
            singleLine &&
            this.hasBlockColonAhead()
          ) {
            if (ctxSameLineNoBlock) {
              throw yamlErrorAt(
                'syntax',
                'Nested block mapping cannot start on the same line as mapping value or document marker',
                src,
                nodeOffset
              )
            }
            if (ctxTabInSep || hadLeadingTab) {
              throw yamlErrorAt(
                'syntax',
                'Tab character cannot be used for block mapping indentation',
                src,
                nodeOffset
              )
            }
            const mapIndent = propsOnOwnLine ? nodeCol : propCol
            const mapTarget = createMap(cfg)
            const mapFrame = makeFrame(
              FRAME_BLOCK_MAP,
              mapIndent,
              ctxIndent,
              mapTarget,
              propsOnOwnLine ? anchor : null,
              propsOnOwnLine ? tag : null,
              propsOnOwnLine ? tagOffset : -1
            )
            beginContainerAnchor(mapFrame.anchor, mapTarget)
            const keyAnchor = propsOnOwnLine ? null : anchor
            const keyTag = propsOnOwnLine ? null : tag
            const keyTagOffset = propsOnOwnLine ? -1 : tagOffset
            const keyVal = this.applyScalarTag(
              keyTag,
              keyTagOffset,
              text,
              text,
              nodeOffset,
              this.pos,
              true
            )
            this.registerScalarAnchor(keyAnchor, keyVal)
            if (emit !== null) {
              emit(`+MAP${formatTreeProps(mapFrame.anchor, mapFrame.tag)}`)
              emit(
                `=VAL${formatTreeProps(keyAnchor, keyTag)} ${isDouble ? STYLE_DOUBLE : STYLE_SINGLE}${escapeTreeVal(text)}`
              )
            }
            mapFrame.key = keyVal
            mapFrame.keyOffset = nodeOffset
            mapFrame.hasKey = true
            pushFrame(mapFrame, nodeOffset)
            state = ST_BLOCK_MAP_AFTER_KEY
            continue
          }

          const val = this.applyScalarTag(
            tag,
            tagOffset,
            text,
            text,
            nodeOffset,
            this.pos,
            true
          )
          this.registerScalarAnchor(anchor, val)
          if (emit !== null) {
            emit(
              `=VAL${formatTreeProps(anchor, tag)} ${isDouble ? STYLE_DOUBLE : STYLE_SINGLE}${escapeTreeVal(text)}`
            )
          }
          resVal = val
          resWeight = 0
          resAliasDepth = 0
          resKeyOffset = nodeOffset
          resKeyIsMerge = false
          resWasQuotedOrFlow = true
          state = ST_DELIVER
          continue
        }

        // -------------------------------------------------------------------
        // 7. Disallowed plain-scalar-start indicators
        // -------------------------------------------------------------------
        if (
          ch === 0x40 /* @ */ ||
          ch === 0x60 /* ` */ ||
          ch === 0x25 /* % */ ||
          ch === 0x23 /* # (comment without preceding whitespace) */
        ) {
          throw yamlErrorAt(
            'syntax',
            'Disallowed indicator character at start of scalar',
            src,
            nodeOffset
          )
        }
        if (
          (ch === 0x2d /* - */ || ch === 0x3f /* ? */ || ch === 0x3a) /* : */ &&
          (this.isWsBreakOrEof(this.pos + 1) ||
            (ctxInFlow &&
              this.pos + 1 < len &&
              src.charCodeAt(this.pos + 1) < 128 &&
              (CHAR_FLAGS[src.charCodeAt(this.pos + 1)] & F_FLOW) !== 0))
        ) {
          throw yamlErrorAt(
            'syntax',
            'Indicator character cannot be used as a plain scalar here',
            src,
            nodeOffset
          )
        }

        // -------------------------------------------------------------------
        // 8. Plain scalar (or implicit block mapping key!)
        // -------------------------------------------------------------------
        this.readPlainScalar(ctxIndent, ctxInFlow, true)
        const pStart = this.plainStart
        const pEnd = this.plainEnd
        const pText = this.plainText
        const pMultiline = this.plainMultiline

        // Check if this single-line plain scalar is immediately followed by `: ` -> block mapping!
        if (
          !ctxInFlow &&
          ctxAllowBlockMap &&
          !ctxBlockKeyOnly &&
          !pMultiline &&
          this.hasBlockColonAhead()
        ) {
          if (ctxSameLineNoBlock) {
            throw yamlErrorAt(
              'syntax',
              'Nested block mapping cannot start on the same line as mapping value or document marker',
              src,
              nodeOffset
            )
          }
          if (ctxTabInSep || hadLeadingTab) {
            throw yamlErrorAt(
              'syntax',
              'Tab character cannot be used for block mapping indentation',
              src,
              nodeOffset
            )
          }
          const mapIndent = propsOnOwnLine ? nodeCol : propCol
          const mapTarget = createMap(cfg)
          const mapFrame = makeFrame(
            FRAME_BLOCK_MAP,
            mapIndent,
            ctxIndent,
            mapTarget,
            propsOnOwnLine ? anchor : null,
            propsOnOwnLine ? tag : null,
            propsOnOwnLine ? tagOffset : -1
          )
          beginContainerAnchor(mapFrame.anchor, mapTarget)

          const keyAnchor = propsOnOwnLine ? null : anchor
          const keyTag = propsOnOwnLine ? null : tag
          const keyTagOffset = propsOnOwnLine ? -1 : tagOffset

          const isMerge =
            cfg.mergeKeys &&
            keyTag === null &&
            pText === null &&
            pEnd - pStart === 2 &&
            src.charCodeAt(pStart) === 0x3c &&
            src.charCodeAt(pStart + 1) === 0x3c

          let keyVal
          if (isMerge || keyTag === TAG_MERGE) {
            keyVal = MERGE_KEY_SENTINEL
            mapFrame.keyIsMerge = true
          } else if (keyTag === null) {
            keyVal = resolvePlainScalar(
              src,
              pStart,
              pEnd,
              cfg.schema,
              cfg.intAsBigInt,
              nodeOffset
            )
          } else {
            const raw = pText === null ? src.slice(pStart, pEnd) : pText
            const base =
              keyTag === '!'
                ? raw
                : resolvePlainScalar(
                    raw,
                    0,
                    raw.length,
                    cfg.schema,
                    cfg.intAsBigInt,
                    nodeOffset
                  )
            keyVal = this.applyScalarTag(
              keyTag,
              keyTagOffset,
              base,
              raw,
              pStart,
              pEnd,
              false
            )
          }

          this.registerScalarAnchor(keyAnchor, keyVal)
          if (emit !== null) {
            const raw = pText === null ? src.slice(pStart, pEnd) : pText
            emit(`+MAP${formatTreeProps(mapFrame.anchor, mapFrame.tag)}`)
            emit(
              `=VAL${formatTreeProps(keyAnchor, keyTag)} ${STYLE_PLAIN}${escapeTreeVal(raw)}`
            )
          }
          mapFrame.key = keyVal
          mapFrame.keyOffset = nodeOffset
          mapFrame.hasKey = true
          pushFrame(mapFrame, nodeOffset)
          state = ST_BLOCK_MAP_AFTER_KEY
          continue
        }

        // Plain scalar value
        const isMergeScalar =
          cfg.mergeKeys &&
          ctxInFlow &&
          tag === null &&
          pText === null &&
          pEnd - pStart === 2 &&
          src.charCodeAt(pStart) === 0x3c &&
          src.charCodeAt(pStart + 1) === 0x3c

        let scalarVal
        if (tag !== null) {
          const raw = pText === null ? src.slice(pStart, pEnd) : pText
          const base =
            tag === '!'
              ? raw
              : resolvePlainScalar(
                  raw,
                  0,
                  raw.length,
                  cfg.schema,
                  cfg.intAsBigInt,
                  nodeOffset
                )
          scalarVal = this.applyScalarTag(
            tag,
            tagOffset,
            base,
            raw,
            pStart,
            pEnd,
            false
          )
        } else if (pText === null) {
          scalarVal = resolvePlainScalar(
            src,
            pStart,
            pEnd,
            cfg.schema,
            cfg.intAsBigInt,
            nodeOffset
          )
        } else {
          scalarVal = resolvePlainScalar(
            pText,
            0,
            pText.length,
            cfg.schema,
            cfg.intAsBigInt,
            nodeOffset
          )
        }

        this.registerScalarAnchor(anchor, scalarVal)
        if (emit !== null) {
          const raw = pText === null ? src.slice(pStart, pEnd) : pText
          emit(
            `=VAL${formatTreeProps(anchor, tag)} ${STYLE_PLAIN}${escapeTreeVal(raw)}`
          )
        }
        resVal = scalarVal
        resWeight = 0
        resAliasDepth = 0
        resKeyOffset = nodeOffset
        resKeyIsMerge = isMergeScalar || (cfg.mergeKeys && tag === TAG_MERGE)
        resWasQuotedOrFlow = false
        state = ST_DELIVER
        continue
      }

      // =====================================================================
      // ST_DELIVER: hand `resVal` to the active frame on top of the stack
      // =====================================================================
      if (state === ST_DELIVER) {
        const frame = stack[depth - 1]
        const kind = frame.kind

        if (kind === FRAME_DOC) {
          frame.target = resVal
          state = ST_DONE
          continue
        }

        if (kind === FRAME_MAYBE_BLOCK_KEY) {
          // A flow collection just completed in a block-map-eligible position.
          // If it stayed on a single line and is followed by block `:`, promote
          // it into the first key of a new FRAME_BLOCK_MAP!
          depth-- // pop wrapper
          if (this.lineNum === frame.startLine && this.hasBlockColonAhead()) {
            const mapTarget = createMap(cfg)
            const mapFrame = makeFrame(
              FRAME_BLOCK_MAP,
              frame.startCol,
              frame.parentIndent,
              mapTarget,
              frame.outerAnchor,
              frame.outerTag,
              frame.outerTagOffset
            )
            beginContainerAnchor(mapFrame.anchor, mapTarget)
            if (emit !== null) {
              // Note: for event tree, key events already fired; flow keys are rare
              // and handled via direct value mode.
            }
            mapFrame.key = resVal
            mapFrame.keyOffset = resKeyOffset
            mapFrame.hasKey = true
            mapFrame.aliasWeight = Math.min(cfg.maxAliasCount + 1, resWeight)
            mapFrame.maxChildAliasDepth = resAliasDepth
            pushFrame(mapFrame, resKeyOffset)
            state = ST_BLOCK_MAP_AFTER_KEY
            continue
          }
          // Otherwise, forward the flow collection to the true parent frame
          state = ST_DELIVER
          continue
        }

        if (kind === FRAME_BLOCK_SEQ) {
          const arr = /** @type {unknown[]} */ (frame.target)
          arr.push(resVal)
          if (resWeight > 0) {
            frame.aliasWeight = Math.min(
              cfg.maxAliasCount + 1,
              frame.aliasWeight + resWeight
            )
          }
          if (resAliasDepth > frame.maxChildAliasDepth) {
            frame.maxChildAliasDepth = resAliasDepth
          }
          state = ST_BLOCK_SEQ_NEXT
          continue
        }

        if (kind === FRAME_BLOCK_MAP) {
          if (resWeight > 0) {
            frame.aliasWeight = Math.min(
              cfg.maxAliasCount + 1,
              frame.aliasWeight + resWeight
            )
          }
          if (resAliasDepth > frame.maxChildAliasDepth) {
            frame.maxChildAliasDepth = resAliasDepth
          }
          if (frame.phase === PHASE_EXPLICIT_KEY) {
            frame.key = resVal
            frame.keyIsMerge = resKeyIsMerge
            frame.hasKey = true
            state = ST_BLOCK_MAP_AFTER_KEY
            continue
          }
          // PHASE_EXPECT_VAL
          if (frame.keyIsMerge) {
            if (frame.deferredMerges === null) frame.deferredMerges = []
            frame.deferredMerges.push(resVal)
          } else {
            setMapEntry(
              frame.target,
              frame.key,
              resVal,
              cfg,
              src,
              frame.keyOffset
            )
          }
          frame.key = null
          frame.keyIsMerge = false
          frame.hasKey = false
          frame.explicitKey = false
          state = ST_BLOCK_MAP_NEXT
          continue
        }

        if (kind === FRAME_FLOW_SEQ) {
          // Check for single-pair implicit mapping inside flow sequence: `[ a: b ]`
          if (
            !frame.explicitKey &&
            this.hasFlowColonAhead(resWasQuotedOrFlow)
          ) {
            const pairTarget = createMap(cfg)
            const pairFrame = makeFrame(
              FRAME_FLOW_PAIR,
              frame.indent,
              frame.indent,
              pairTarget,
              null,
              null,
              -1
            )
            pairFrame.key = resVal
            pairFrame.keyOffset = resKeyOffset
            pairFrame.keyIsMerge = resKeyIsMerge
            pairFrame.hasKey = true
            pairFrame.aliasWeight = resWeight
            pairFrame.maxChildAliasDepth = resAliasDepth
            // Consume ':'
            this.skipHorizontalWs()
            this.pos++ // skip ':'
            if (emit !== null) emit('+MAP {}')
            pushFrame(pairFrame, resKeyOffset)
            ctxIndent = frame.indent
            ctxInFlow = true
            ctxAllowBlockMap = false
            ctxAllowIndentlessSeq = false
            ctxBlockKeyOnly = false
            state = ST_VALUE
            continue
          }

          const arr = /** @type {unknown[]} */ (frame.target)
          arr.push(resVal)
          if (resWeight > 0) {
            frame.aliasWeight = Math.min(
              cfg.maxAliasCount + 1,
              frame.aliasWeight + resWeight
            )
          }
          if (resAliasDepth > frame.maxChildAliasDepth) {
            frame.maxChildAliasDepth = resAliasDepth
          }
          frame.explicitKey = false
          frame.needComma = true
          state = ST_FLOW_SEQ_NEXT
          continue
        }

        if (kind === FRAME_FLOW_PAIR) {
          if (frame.phase === PHASE_EXPLICIT_KEY) {
            frame.key = resVal
            frame.keyOffset = resKeyOffset
            frame.keyIsMerge = resKeyIsMerge
            frame.keyWasQuotedOrFlow = resWasQuotedOrFlow
            frame.hasKey = true
            frame.phase = PHASE_EXPECT_VAL
            this.skipFlowWs(frame.indent)
            if (
              this.pos < len &&
              src.charCodeAt(this.pos) === 0x3a &&
              (frame.keyWasQuotedOrFlow ||
                this.isWsBreakOrEof(this.pos + 1) ||
                (src.charCodeAt(this.pos + 1) < 128 &&
                  (CHAR_FLAGS[src.charCodeAt(this.pos + 1)] & F_FLOW) !== 0))
            ) {
              this.pos++
              ctxIndent = frame.indent
              ctxInFlow = true
              ctxAllowBlockMap = false
              ctxAllowIndentlessSeq = false
              ctxBlockKeyOnly = false
              state = ST_VALUE
              continue
            }
            // No `:` -> null value
            resVal = cfg.schema === 'failsafe' ? '' : null
            resWeight = 0
            resAliasDepth = 0
            if (emit !== null) emit('=VAL :')
            state = ST_DELIVER
            continue
          }
          if (resWeight > 0) {
            frame.aliasWeight = Math.min(
              cfg.maxAliasCount + 1,
              frame.aliasWeight + resWeight
            )
          }
          if (resAliasDepth > frame.maxChildAliasDepth) {
            frame.maxChildAliasDepth = resAliasDepth
          }
          if (frame.keyIsMerge) {
            applyMergeSources(frame.target, [resVal], cfg, src, frame.keyOffset)
          } else {
            setMapEntry(
              frame.target,
              frame.key,
              resVal,
              cfg,
              src,
              frame.keyOffset
            )
          }
          if (emit !== null) emit('-MAP')
          resVal = frame.target
          resWeight = frame.aliasWeight
          resAliasDepth = frame.maxChildAliasDepth
          resWasQuotedOrFlow = true
          depth-- // pop FRAME_FLOW_PAIR
          // Deliver the completed single-pair map into parent FRAME_FLOW_SEQ
          const seqFrame = stack[depth - 1]
          seqFrame.explicitKey = true // prevent re-wrapping
          state = ST_DELIVER
          continue
        }

        if (kind === FRAME_FLOW_MAP) {
          if (resWeight > 0) {
            frame.aliasWeight = Math.min(
              cfg.maxAliasCount + 1,
              frame.aliasWeight + resWeight
            )
          }
          if (resAliasDepth > frame.maxChildAliasDepth) {
            frame.maxChildAliasDepth = resAliasDepth
          }
          if (
            frame.phase === PHASE_EXPECT_KEY ||
            frame.phase === PHASE_EXPLICIT_KEY
          ) {
            frame.key = resVal
            frame.keyOffset = resKeyOffset
            frame.keyIsMerge = resKeyIsMerge
            frame.keyWasQuotedOrFlow = resWasQuotedOrFlow
            frame.hasKey = true
            state = ST_FLOW_MAP_AFTER_KEY
            continue
          }
          // PHASE_EXPECT_VAL
          if (frame.keyIsMerge) {
            if (frame.deferredMerges === null) frame.deferredMerges = []
            frame.deferredMerges.push(resVal)
          } else {
            setMapEntry(
              frame.target,
              frame.key,
              resVal,
              cfg,
              src,
              frame.keyOffset
            )
          }
          frame.key = null
          frame.keyIsMerge = false
          frame.hasKey = false
          frame.explicitKey = false
          frame.needComma = true
          state = ST_FLOW_MAP_NEXT
          continue
        }
      }

      // =====================================================================
      // ST_BLOCK_SEQ_NEXT
      // =====================================================================
      if (state === ST_BLOCK_SEQ_NEXT) {
        const frame = stack[depth - 1]
        this.skipBlankLinesAndComments(false)

        if (
          this.pos >= len ||
          this.docMarkerAt(this.pos) !== 0 ||
          this.col() !== frame.indent ||
          src.charCodeAt(this.pos) !== 0x2d /* - */ ||
          !this.isWsBreakOrEof(this.pos + 1)
        ) {
          // If dedented less than frame.indent, check for bad indentation
          if (
            this.pos < len &&
            this.docMarkerAt(this.pos) === 0 &&
            this.col() > frame.indent
          ) {
            throw yamlErrorAt(
              'syntax',
              'Unexpected indentation in block sequence',
              src,
              this.pos
            )
          }
          finishContainer(frame, true)
          continue
        }

        // Consume `-`
        this.pos++
        // Skip horizontal whitespace after `-` and record if any tab appeared
        const afterDash = this.pos
        let sawTab = false
        while (this.pos < len) {
          const hc = src.charCodeAt(this.pos)
          if (hc === 0x20) this.pos++
          else if (hc === 0x09) {
            sawTab = true
            this.pos++
          } else break
        }
        const hadWs = this.pos > afterDash
        if (this.pos < len && src.charCodeAt(this.pos) === 0x23 && hadWs) {
          this.skipComment()
        }

        ctxIndent = frame.indent
        ctxInFlow = false
        ctxAllowBlockMap = true
        ctxAllowIndentlessSeq = false
        ctxBlockKeyOnly = false
        ctxSameLineNoBlock = false
        ctxTabInSep = !this.isBreakOrEof(this.pos) && sawTab
        state = ST_VALUE
        continue
      }

      // =====================================================================
      // ST_BLOCK_MAP_NEXT
      // =====================================================================
      if (state === ST_BLOCK_MAP_NEXT) {
        const frame = stack[depth - 1]
        this.skipBlankLinesAndComments(false)

        if (
          this.pos >= len ||
          this.docMarkerAt(this.pos) !== 0 ||
          this.col() < frame.indent
        ) {
          finishContainer(frame, false)
          continue
        }

        if (this.col() > frame.indent) {
          throw yamlErrorAt(
            'syntax',
            'Unexpected indentation in block mapping',
            src,
            this.pos
          )
        }

        const c = src.charCodeAt(this.pos)

        if (c === 0x09 /* \t */) {
          throw yamlErrorAt(
            'syntax',
            'Tab character cannot be used for block indentation',
            src,
            this.pos
          )
        }

        // Explicit key `?`
        if (c === 0x3f /* ? */ && this.isWsBreakOrEof(this.pos + 1)) {
          frame.keyOffset = this.pos
          this.pos++
          const afterQ = this.pos
          let sawTab = false
          while (this.pos < len) {
            const hc = src.charCodeAt(this.pos)
            if (hc === 0x20) this.pos++
            else if (hc === 0x09) {
              sawTab = true
              this.pos++
            } else break
          }
          if (
            this.pos > afterQ &&
            this.pos < len &&
            src.charCodeAt(this.pos) === 0x23
          ) {
            this.skipComment()
          }
          frame.phase = PHASE_EXPLICIT_KEY
          frame.explicitKey = true
          ctxIndent = frame.indent
          ctxInFlow = false
          ctxAllowBlockMap = true
          ctxAllowIndentlessSeq = true
          ctxBlockKeyOnly = false
          ctxSameLineNoBlock = false
          ctxTabInSep = !this.isBreakOrEof(this.pos) && sawTab
          state = ST_VALUE
          continue
        }

        // Empty key (`: value`)
        if (c === 0x3a /* : */ && this.isWsBreakOrEof(this.pos + 1)) {
          frame.key = cfg.schema === 'failsafe' ? '' : null
          frame.keyOffset = this.pos
          frame.keyIsMerge = false
          frame.hasKey = true
          if (emit !== null) emit('=VAL :')
          state = ST_BLOCK_MAP_AFTER_KEY
          continue
        }

        // Implicit key on current line: parse key properties + single-line key
        const keyLine = this.lineNum
        const keyStartOffset = this.pos
        const props = this.readProperties(frame.indent, false)
        const keyAnchor = props === null ? null : props.anchor
        const keyTag = props === null ? null : props.tag
        const keyTagOffset = props === null ? -1 : props.tagOffset

        if (props !== null && this.lineNum > keyLine) {
          throw yamlErrorAt(
            'syntax',
            'Implicit block mapping key cannot span multiple lines',
            src,
            keyStartOffset
          )
        }

        // Anchored/tagged empty key (`&k : val`)
        if (
          this.pos < len &&
          src.charCodeAt(this.pos) === 0x3a &&
          this.isWsBreakOrEof(this.pos + 1)
        ) {
          /** @type {unknown} */
          let keyVal = cfg.schema === 'failsafe' ? '' : null
          keyVal = this.applyScalarTag(
            keyTag,
            keyTagOffset,
            keyVal,
            '',
            this.pos,
            this.pos,
            false
          )
          this.registerScalarAnchor(keyAnchor, keyVal)
          if (emit !== null) {
            emit(`=VAL${formatTreeProps(keyAnchor, keyTag)} :`)
          }
          frame.key = keyVal
          frame.keyOffset = keyStartOffset
          frame.keyIsMerge = false
          frame.hasKey = true
          state = ST_BLOCK_MAP_AFTER_KEY
          continue
        }

        if (this.pos >= len) {
          throw yamlErrorAt(
            'syntax',
            'Expected mapping key followed by :',
            src,
            keyStartOffset
          )
        }

        const kc = src.charCodeAt(this.pos)

        // Alias key (`*a: val`)
        if (kc === 0x2a /* * */) {
          if (props !== null) {
            throw yamlErrorAt(
              'syntax',
              'Alias node cannot have anchor or tag properties',
              src,
              this.pos
            )
          }
          const aliasOff = this.pos
          this.pos++
          const name = this.readAnchorName(aliasOff)
          const aliasRes = this.resolveAlias(name, aliasOff)
          if (emit !== null) emit(`=ALI *${name}`)
          frame.key = aliasRes.value
          frame.keyOffset = aliasOff
          frame.keyIsMerge = false
          frame.hasKey = true
          frame.aliasWeight = Math.min(
            cfg.maxAliasCount + 1,
            frame.aliasWeight + aliasRes.weight
          )
          if (aliasRes.aliasDepth > frame.maxChildAliasDepth) {
            frame.maxChildAliasDepth = aliasRes.aliasDepth
          }
          state = ST_BLOCK_MAP_AFTER_KEY
          continue
        }

        // Flow collection as implicit key (`[1, 2]: val` or `{a: 1}: val`)
        if (kc === 0x5b || kc === 0x7b) {
          const isSeq = kc === 0x5b
          this.pos++
          frame.phase = PHASE_EXPLICIT_KEY
          frame.keyOffset = keyStartOffset
          const target = isSeq ? [] : createMap(cfg)
          const flowFrame = makeFrame(
            isSeq ? FRAME_FLOW_SEQ : FRAME_FLOW_MAP,
            frame.indent,
            frame.indent,
            target,
            keyAnchor,
            keyTag,
            keyTagOffset
          )
          beginContainerAnchor(keyAnchor, target)
          if (emit !== null) {
            emit(
              `${isSeq ? '+SEQ' : '+MAP'} ${isSeq ? '[]' : '{}'}${formatTreeProps(keyAnchor, keyTag)}`
            )
          }
          pushFrame(flowFrame, keyStartOffset)
          state = isSeq ? ST_FLOW_SEQ_NEXT : ST_FLOW_MAP_NEXT
          continue
        }

        // Quoted key (`"foo": val` or `'foo': val`)
        if (kc === 0x22 || kc === 0x27) {
          const isDouble = kc === 0x22
          const text = isDouble
            ? this.readDoubleQuoted(frame.indent, false)
            : this.readSingleQuoted(frame.indent)
          if (this.lineNum !== keyLine) {
            throw yamlErrorAt(
              'syntax',
              'Implicit block mapping key cannot span multiple lines',
              src,
              keyStartOffset
            )
          }
          const keyVal = this.applyScalarTag(
            keyTag,
            keyTagOffset,
            text,
            text,
            keyStartOffset,
            this.pos,
            true
          )
          this.registerScalarAnchor(keyAnchor, keyVal)
          if (emit !== null) {
            emit(
              `=VAL${formatTreeProps(keyAnchor, keyTag)} ${isDouble ? STYLE_DOUBLE : STYLE_SINGLE}${escapeTreeVal(text)}`
            )
          }
          frame.key = keyVal
          frame.keyOffset = keyStartOffset
          frame.keyIsMerge = false
          frame.hasKey = true
          state = ST_BLOCK_MAP_AFTER_KEY
          continue
        }

        // Plain scalar key (fast path!)
        this.readPlainScalar(frame.indent, false, true)
        const kpStart = this.plainStart
        const kpEnd = this.plainEnd
        if (this.plainMultiline || this.lineNum !== keyLine) {
          throw yamlErrorAt(
            'syntax',
            'Implicit block mapping key cannot span multiple lines',
            src,
            keyStartOffset
          )
        }
        const isMerge =
          cfg.mergeKeys &&
          keyTag === null &&
          this.plainText === null &&
          kpEnd - kpStart === 2 &&
          src.charCodeAt(kpStart) === 0x3c &&
          src.charCodeAt(kpStart + 1) === 0x3c

        let keyVal
        if (isMerge || (cfg.mergeKeys && keyTag === TAG_MERGE)) {
          keyVal = MERGE_KEY_SENTINEL
          frame.keyIsMerge = true
        } else if (keyTag === null) {
          keyVal = resolvePlainScalar(
            src,
            kpStart,
            kpEnd,
            cfg.schema,
            cfg.intAsBigInt,
            keyStartOffset
          )
          frame.keyIsMerge = false
        } else {
          const raw = src.slice(kpStart, kpEnd)
          const base =
            keyTag === '!'
              ? raw
              : resolvePlainScalar(
                  raw,
                  0,
                  raw.length,
                  cfg.schema,
                  cfg.intAsBigInt,
                  keyStartOffset
                )
          keyVal = this.applyScalarTag(
            keyTag,
            keyTagOffset,
            base,
            raw,
            kpStart,
            kpEnd,
            false
          )
          frame.keyIsMerge = false
        }
        this.registerScalarAnchor(keyAnchor, keyVal)
        if (emit !== null) {
          const raw = src.slice(kpStart, kpEnd)
          emit(
            `=VAL${formatTreeProps(keyAnchor, keyTag)} ${STYLE_PLAIN}${escapeTreeVal(raw)}`
          )
        }
        frame.key = keyVal
        frame.keyOffset = keyStartOffset
        frame.hasKey = true

        // Fast-path inline `key: value` when `:` is immediately at `this.pos`
        // (avoids bouncing through ST_BLOCK_MAP_AFTER_KEY + ST_VALUE + ST_DELIVER!)
        if (
          emit === null &&
          !frame.keyIsMerge &&
          this.pos < len &&
          src.charCodeAt(this.pos) === 0x3a /* : */ &&
          this.pos + 1 < len &&
          src.charCodeAt(this.pos + 1) === 0x20 /* space */
        ) {
          let vp = this.pos + 2
          while (vp < len && src.charCodeAt(vp) === 0x20) vp++
          if (vp < len) {
            const vc = src.charCodeAt(vp)
            // Fast path for single-line plain scalar value (not indicator/quote/break/comment)
            if (
              vc > 0x20 &&
              vc !== 0x22 && // "
              vc !== 0x27 && // '
              vc !== 0x5b && // [
              vc !== 0x7b && // {
              vc !== 0x26 && // &
              vc !== 0x21 && // !
              vc !== 0x2a && // *
              vc !== 0x7c && // |
              vc !== 0x3e && // >
              vc !== 0x23 && // #
              vc !== 0x25 && // %
              vc !== 0x40 && // @
              vc !== 0x60 && // `
              vc !== 0x2d && // - (could be - item or negative number; fall back)
              vc !== 0x3f && // ?
              vc !== 0x3a // :
            ) {
              // Scan rest of line; bail out to general path if `: ` appears or line continues
              let ve = vp
              let vLastNonWs = vp
              let bail = false
              while (ve < len) {
                const ch = src.charCodeAt(ve)
                if (ch === 0x0a || ch === 0x0d) break
                if (ch === 0x20 || ch === 0x09) {
                  ve++
                  continue
                }
                if (ch === 0x23 /* # */ && ve > vp) {
                  const prev = src.charCodeAt(ve - 1)
                  if (prev === 0x20 || prev === 0x09) break
                }
                if (ch === 0x3a /* : */ && this.isWsBreakOrEof(ve + 1)) {
                  bail = true
                  break
                }
                ve++
                vLastNonWs = ve
              }
              // Confirm next line is NOT a more-indented plain scalar continuation
              if (!bail) {
                let nextLinePos = ve
                // Skip trailing comment if stopped on ` #`
                if (nextLinePos < len && src.charCodeAt(nextLinePos) === 0x23) {
                  while (
                    nextLinePos < len &&
                    src.charCodeAt(nextLinePos) !== 0x0a &&
                    src.charCodeAt(nextLinePos) !== 0x0d
                  ) {
                    nextLinePos++
                  }
                }
                let nextLineStart = nextLinePos
                let hadBreak = false
                if (nextLinePos < len) {
                  const nc = src.charCodeAt(nextLinePos)
                  if (nc === 0x0a) {
                    nextLineStart = nextLinePos + 1
                    hadBreak = true
                  } else if (nc === 0x0d) {
                    nextLineStart =
                      nextLinePos + 1 < len &&
                      src.charCodeAt(nextLinePos + 1) === 0x0a
                        ? nextLinePos + 2
                        : nextLinePos + 1
                    hadBreak = true
                  }
                }
                let okSingleLine = true
                if (hadBreak && nextLineStart < len) {
                  let sp = nextLineStart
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
                      (spaces > frame.indent && fch !== 0x23)
                    ) {
                      okSingleLine = false
                    }
                  }
                }
                if (okSingleLine) {
                  const val = resolvePlainScalar(
                    src,
                    vp,
                    vLastNonWs,
                    cfg.schema,
                    cfg.intAsBigInt,
                    vp
                  )
                  setMapEntry(
                    frame.target,
                    keyVal,
                    val,
                    cfg,
                    src,
                    keyStartOffset
                  )
                  frame.key = null
                  frame.hasKey = false
                  if (hadBreak) {
                    this.pos = nextLineStart
                    this.lineStart = nextLineStart
                    this.lineNum++
                  } else {
                    this.pos = nextLinePos
                  }
                  continue
                }
              }
            }
          }
        }

        state = ST_BLOCK_MAP_AFTER_KEY
        continue
      }

      // =====================================================================
      // ST_BLOCK_MAP_AFTER_KEY
      // =====================================================================
      if (state === ST_BLOCK_MAP_AFTER_KEY) {
        const frame = stack[depth - 1]
        if (frame.explicitKey) {
          this.skipBlankLinesAndComments(false)
          if (
            this.pos < len &&
            this.docMarkerAt(this.pos) === 0 &&
            this.col() === frame.indent &&
            src.charCodeAt(this.pos) === 0x3a /* : */ &&
            this.isWsBreakOrEof(this.pos + 1)
          ) {
            this.pos++ // skip ':'
            const afterColon = this.pos
            let sawTab = false
            while (this.pos < len) {
              const hc = src.charCodeAt(this.pos)
              if (hc === 0x20) this.pos++
              else if (hc === 0x09) {
                sawTab = true
                this.pos++
              } else break
            }
            if (
              this.pos > afterColon &&
              this.pos < len &&
              src.charCodeAt(this.pos) === 0x23
            ) {
              this.skipComment()
            }
            frame.phase = PHASE_EXPECT_VAL
            ctxIndent = frame.indent
            ctxInFlow = false
            ctxAllowBlockMap = true
            ctxAllowIndentlessSeq = true
            ctxBlockKeyOnly = false
            ctxSameLineNoBlock = false
            ctxTabInSep = !this.isBreakOrEof(this.pos) && sawTab
            state = ST_VALUE
            continue
          }
          // Explicit key with omitted value -> null
          const nullVal = cfg.schema === 'failsafe' ? '' : null
          if (emit !== null) emit('=VAL :')
          if (!frame.keyIsMerge) {
            setMapEntry(
              frame.target,
              frame.key,
              nullVal,
              cfg,
              src,
              frame.keyOffset
            )
          }
          frame.key = null
          frame.keyIsMerge = false
          frame.hasKey = false
          frame.explicitKey = false
          state = ST_BLOCK_MAP_NEXT
          continue
        }

        // Implicit key: must be followed by `:` + ws/break/EOF on same line
        this.skipHorizontalWs()
        if (
          this.pos >= len ||
          src.charCodeAt(this.pos) !== 0x3a /* : */ ||
          !this.isWsBreakOrEof(this.pos + 1)
        ) {
          throw yamlErrorAt(
            'syntax',
            'Expected : after block mapping key',
            src,
            this.pos
          )
        }
        this.pos++ // skip ':'
        frame.phase = PHASE_EXPECT_VAL
        ctxIndent = frame.indent
        ctxInFlow = false
        ctxAllowBlockMap = true
        ctxAllowIndentlessSeq = true
        ctxBlockKeyOnly = false
        ctxSameLineNoBlock = true
        ctxTabInSep = false
        state = ST_VALUE
        continue
      }

      // =====================================================================
      // ST_FLOW_SEQ_NEXT
      // =====================================================================
      if (state === ST_FLOW_SEQ_NEXT) {
        const frame = stack[depth - 1]
        if (this.pos < len && src.charCodeAt(this.pos) <= 0x23) {
          this.skipFlowWs(frame.indent)
        }

        if (this.pos >= len) {
          throw yamlErrorAt(
            'syntax',
            'Unterminated flow sequence',
            src,
            this.pos
          )
        }

        let c = src.charCodeAt(this.pos)
        if (c === 0x5d /* ] */) {
          this.pos++
          finishContainer(frame, true)
          continue
        }

        if (frame.needComma) {
          if (c !== 0x2c /* , */) {
            throw yamlErrorAt(
              'syntax',
              'Expected , or ] in flow sequence',
              src,
              this.pos
            )
          }
          this.pos++
          frame.needComma = false
          if (this.pos < len && src.charCodeAt(this.pos) <= 0x23) {
            this.skipFlowWs(frame.indent)
          }
          if (this.pos >= len) {
            throw yamlErrorAt(
              'syntax',
              'Unterminated flow sequence',
              src,
              this.pos
            )
          }
          c = src.charCodeAt(this.pos)
          if (c === 0x5d /* ] */) {
            // Trailing comma allowed in YAML 1.2
            this.pos++
            finishContainer(frame, true)
            continue
          }
        }

        // Explicit single-pair mapping inside flow sequence (`[ ? a : b ]`)
        if (c === 0x3f /* ? */ && this.isWsBreakOrEof(this.pos + 1)) {
          const pairOff = this.pos
          this.pos++
          const pairTarget = createMap(cfg)
          const pairFrame = makeFrame(
            FRAME_FLOW_PAIR,
            frame.indent,
            frame.indent,
            pairTarget,
            null,
            null,
            -1
          )
          pairFrame.phase = PHASE_EXPLICIT_KEY
          if (emit !== null) emit('+MAP {}')
          pushFrame(pairFrame, pairOff)
          ctxIndent = frame.indent
          ctxInFlow = true
          ctxAllowBlockMap = false
          ctxAllowIndentlessSeq = false
          ctxBlockKeyOnly = false
          state = ST_VALUE
          continue
        }

        // Empty-key single-pair mapping inside flow sequence (`[ : b ]`)
        if (
          c === 0x3a /* : */ &&
          (this.isWsBreakOrEof(this.pos + 1) ||
            (src.charCodeAt(this.pos + 1) < 128 &&
              (CHAR_FLAGS[src.charCodeAt(this.pos + 1)] & F_FLOW) !== 0))
        ) {
          const pairOff = this.pos
          this.pos++
          const pairTarget = createMap(cfg)
          const pairFrame = makeFrame(
            FRAME_FLOW_PAIR,
            frame.indent,
            frame.indent,
            pairTarget,
            null,
            null,
            -1
          )
          pairFrame.key = cfg.schema === 'failsafe' ? '' : null
          pairFrame.keyOffset = pairOff
          pairFrame.phase = PHASE_EXPECT_VAL
          if (emit !== null) {
            emit('+MAP {}')
            emit('=VAL :')
          }
          pushFrame(pairFrame, pairOff)
          ctxIndent = frame.indent
          ctxInFlow = true
          ctxAllowBlockMap = false
          ctxAllowIndentlessSeq = false
          ctxBlockKeyOnly = false
          state = ST_VALUE
          continue
        }

        // Reject stray `}` or unexpected `,` inside `[`
        if (c === 0x7d /* } */ || c === 0x2c /* , */) {
          throw yamlErrorAt(
            'syntax',
            'Unexpected delimiter inside flow sequence',
            src,
            this.pos
          )
        }

        // Parse next flow sequence item
        ctxIndent = frame.indent
        ctxInFlow = true
        ctxAllowBlockMap = false
        ctxAllowIndentlessSeq = false
        ctxBlockKeyOnly = false
        state = ST_VALUE
        continue
      }

      // =====================================================================
      // ST_FLOW_MAP_NEXT
      // =====================================================================
      if (state === ST_FLOW_MAP_NEXT) {
        const frame = stack[depth - 1]
        if (this.pos < len && src.charCodeAt(this.pos) <= 0x23) {
          this.skipFlowWs(frame.indent)
        }

        if (this.pos >= len) {
          throw yamlErrorAt(
            'syntax',
            'Unterminated flow mapping',
            src,
            this.pos
          )
        }

        let c = src.charCodeAt(this.pos)
        if (c === 0x7d /* } */) {
          this.pos++
          finishContainer(frame, false)
          continue
        }

        if (frame.needComma) {
          if (c !== 0x2c /* , */) {
            throw yamlErrorAt(
              'syntax',
              'Expected , or } in flow mapping',
              src,
              this.pos
            )
          }
          this.pos++
          frame.needComma = false
          if (this.pos < len && src.charCodeAt(this.pos) <= 0x23) {
            this.skipFlowWs(frame.indent)
          }
          if (this.pos >= len) {
            throw yamlErrorAt(
              'syntax',
              'Unterminated flow mapping',
              src,
              this.pos
            )
          }
          c = src.charCodeAt(this.pos)
          if (c === 0x7d /* } */) {
            // Trailing comma allowed in YAML 1.2
            this.pos++
            finishContainer(frame, false)
            continue
          }
        }

        // Fast path for JSON-style `"key":` in flow mappings (skips 2 state bounces)
        if (c === 0x22 /* " */ && emit === null) {
          const keyOff = this.pos
          const keyStr = this.readDoubleQuoted(frame.indent, true)
          if (this.pos < len && src.charCodeAt(this.pos) === 0x3a /* : */) {
            this.pos++
            frame.key = keyStr
            frame.keyOffset = keyOff
            frame.keyIsMerge = false
            frame.keyWasQuotedOrFlow = true
            frame.hasKey = true
            frame.phase = PHASE_EXPECT_VAL
            ctxIndent = frame.indent
            ctxInFlow = true
            ctxAllowBlockMap = false
            ctxAllowIndentlessSeq = false
            ctxBlockKeyOnly = false
            state = ST_VALUE
            continue
          }
          frame.key = keyStr
          frame.keyOffset = keyOff
          frame.keyIsMerge = false
          frame.keyWasQuotedOrFlow = true
          frame.hasKey = true
          state = ST_FLOW_MAP_AFTER_KEY
          continue
        }

        if (c === 0x5d /* ] */) {
          throw yamlErrorAt(
            'syntax',
            'Mismatched ] inside flow mapping',
            src,
            this.pos
          )
        }

        // Explicit key `?` inside flow mapping
        if (
          c === 0x3f /* ? */ &&
          (this.isWsBreakOrEof(this.pos + 1) ||
            (src.charCodeAt(this.pos + 1) < 128 &&
              (CHAR_FLAGS[src.charCodeAt(this.pos + 1)] & F_FLOW) !== 0))
        ) {
          frame.keyOffset = this.pos
          this.pos++
          frame.phase = PHASE_EXPLICIT_KEY
          frame.explicitKey = true
          ctxIndent = frame.indent
          ctxInFlow = true
          ctxAllowBlockMap = false
          ctxAllowIndentlessSeq = false
          ctxBlockKeyOnly = false
          state = ST_VALUE
          continue
        }

        // Empty key (`{ : val }`)
        if (
          c === 0x3a /* : */ &&
          (this.isWsBreakOrEof(this.pos + 1) ||
            (src.charCodeAt(this.pos + 1) < 128 &&
              (CHAR_FLAGS[src.charCodeAt(this.pos + 1)] & F_FLOW) !== 0))
        ) {
          frame.key = cfg.schema === 'failsafe' ? '' : null
          frame.keyOffset = this.pos
          frame.keyIsMerge = false
          frame.keyWasQuotedOrFlow = false
          frame.hasKey = true
          if (emit !== null) emit('=VAL :')
          state = ST_FLOW_MAP_AFTER_KEY
          continue
        }

        // Parse flow mapping key
        frame.phase = PHASE_EXPECT_KEY
        ctxIndent = frame.indent
        ctxInFlow = true
        ctxAllowBlockMap = false
        ctxAllowIndentlessSeq = false
        ctxBlockKeyOnly = false
        state = ST_VALUE
        continue
      }

      // =====================================================================
      // ST_FLOW_MAP_AFTER_KEY
      // =====================================================================
      if (state === ST_FLOW_MAP_AFTER_KEY) {
        const frame = stack[depth - 1]
        this.skipFlowWs(frame.indent)

        if (this.pos < len && src.charCodeAt(this.pos) === 0x3a /* : */) {
          const next = this.pos + 1 < len ? src.charCodeAt(this.pos + 1) : -1
          const validColon =
            frame.keyWasQuotedOrFlow ||
            next === -1 ||
            next === 0x20 ||
            next === 0x09 ||
            next === 0x0a ||
            next === 0x0d ||
            (next < 128 && (CHAR_FLAGS[next] & F_FLOW) !== 0)
          if (validColon) {
            this.pos++ // skip ':'
            frame.phase = PHASE_EXPECT_VAL
            ctxIndent = frame.indent
            ctxInFlow = true
            ctxAllowBlockMap = false
            ctxAllowIndentlessSeq = false
            ctxBlockKeyOnly = false
            state = ST_VALUE
            continue
          }
        }

        // Key with omitted value (`{ a, b }` -> `{ a: null, b: null }`)
        const nullVal = cfg.schema === 'failsafe' ? '' : null
        if (emit !== null) emit('=VAL :')
        if (!frame.keyIsMerge) {
          setMapEntry(
            frame.target,
            frame.key,
            nullVal,
            cfg,
            src,
            frame.keyOffset
          )
        }
        frame.key = null
        frame.keyIsMerge = false
        frame.hasKey = false
        frame.explicitKey = false
        frame.needComma = true
        state = ST_FLOW_MAP_NEXT
      }
    }

    const docResult = stack[0].target
    releaseFrame(stack[0])
    return docResult
  }

  /**
   * Parse all documents in the YAML stream.
   *
   * @param {boolean} singleOnly - If `true`, throw `multiple-documents` on 2nd doc.
   * @returns {unknown[]}
   */
  parseStream(singleOnly) {
    const src = this.src
    const len = this.len
    const cfg = this.cfg
    const emit = this.emitEvent

    /** @type {unknown[]} */
    const docs = []
    if (emit !== null) emit('+STR')

    // Skip optional leading BOM
    if (this.pos < len && src.charCodeAt(this.pos) === 0xfeff) {
      this.pos++
      this.lineStart = this.pos
    }

    let expectExplicitStart = false

    while (this.pos < len) {
      this.skipBlankLinesAndComments(true)
      if (this.pos >= len) break

      // Skip BOM between documents
      if (src.charCodeAt(this.pos) === 0xfeff && this.pos === this.lineStart) {
        this.pos++
        this.lineStart = this.pos
        continue
      }

      // Skip bare `...` document end markers
      if (this.docMarkerAt(this.pos) === 2) {
        this.pos += 3
        const hadWs = this.skipHorizontalWs()
        if (this.pos < len && src.charCodeAt(this.pos) === 0x23 && hadWs) {
          this.skipComment()
        }
        if (!this.isBreakOrEof(this.pos)) {
          throw yamlErrorAt(
            'syntax',
            'Unexpected content after ... document end marker',
            src,
            this.pos
          )
        }
        this.consumeBreak()
        this.resetDocState()
        expectExplicitStart = false
        continue
      }

      this.resetDocState()

      // Parse directives if at column 0 and `%`
      if (this.pos === this.lineStart && src.charCodeAt(this.pos) === 0x25) {
        this.parseDirectives()
        this.skipBlankLinesAndComments(true)
        if (this.pos >= len || this.docMarkerAt(this.pos) !== 1) {
          throw yamlErrorAt(
            'syntax',
            'Expected --- document start marker after directives',
            src,
            this.pos
          )
        }
      }

      let explicitStart = false
      let sameLineAfterDocStart = false
      if (this.docMarkerAt(this.pos) === 1) {
        explicitStart = true
        this.pos += 3
        const hadWs = this.skipHorizontalWs()
        if (this.pos < len && src.charCodeAt(this.pos) === 0x23 && hadWs) {
          this.skipComment()
        }
        if (this.isBreakOrEof(this.pos)) {
          this.consumeBreak()
        } else {
          sameLineAfterDocStart = true
        }
      } else if (expectExplicitStart) {
        throw yamlErrorAt(
          'syntax',
          'Expected --- or ... document marker',
          src,
          this.pos
        )
      }

      if (singleOnly && docs.length >= 1) {
        throw yamlErrorAt(
          'multiple-documents',
          'Multiple YAML documents found; use parseAll() for multi-document streams',
          src,
          this.pos
        )
      }
      if (docs.length >= cfg.maxDocuments) {
        throw yamlErrorAt(
          'max-documents',
          `YAML stream exceeds maxDocuments (${cfg.maxDocuments})`,
          src,
          this.pos
        )
      }

      if (emit !== null) emit(explicitStart ? '+DOC ---' : '+DOC')

      const docVal = this.parseDocument(sameLineAfterDocStart)
      docs.push(docVal)

      // Trailing whitespace / comments / optional `...`
      this.skipBlankLinesAndComments(true)
      let explicitEnd = false
      if (this.pos < len && this.docMarkerAt(this.pos) === 2) {
        explicitEnd = true
        this.pos += 3
        const hadWs = this.skipHorizontalWs()
        if (this.pos < len && src.charCodeAt(this.pos) === 0x23 && hadWs) {
          this.skipComment()
        }
        if (!this.isBreakOrEof(this.pos)) {
          throw yamlErrorAt(
            'syntax',
            'Unexpected content after ... document end marker',
            src,
            this.pos
          )
        }
        this.consumeBreak()
        expectExplicitStart = false
      } else if (this.pos < len) {
        // Remaining content must start with `---` (or BOM + `---` / directives)
        if (this.docMarkerAt(this.pos) !== 1) {
          throw yamlErrorAt(
            'syntax',
            'Unexpected trailing content after document',
            src,
            this.pos
          )
        }
        expectExplicitStart = true
      }

      if (emit !== null) emit(explicitEnd ? '-DOC ...' : '-DOC')
    }

    if (emit !== null) emit('-STR')
    return docs
  }
}

/**
 * Trim trailing spaces (`0x20`) and tabs (`0x09`) from `str`.
 *
 * @param {string} str
 * @returns {string}
 */
function trimTrailingSpacesTabs(str) {
  let end = str.length
  while (end > 0) {
    const c = str.charCodeAt(end - 1)
    if (c === 0x20 || c === 0x09) end--
    else break
  }
  return end === str.length ? str : str.slice(0, end)
}

/**
 * Acquire a pooled {@link Frame} object (or allocate a fresh one).
 *
 * @param {number} kind
 * @param {number} indent
 * @param {number} parentIndent
 * @param {unknown} target
 * @param {string | null} anchor
 * @param {string | null} tag
 * @param {number} tagOffset
 * @param {number} startLine
 * @param {number} startCol
 * @returns {Frame}
 */
function makeFrameObj(
  kind,
  indent,
  parentIndent,
  target,
  anchor,
  tag,
  tagOffset,
  startLine,
  startCol
) {
  const f = FRAME_POOL.pop()
  if (f !== undefined) {
    f.kind = kind
    f.indent = indent
    f.parentIndent = parentIndent
    f.phase = PHASE_EXPECT_KEY
    f.target = target
    f.key = null
    f.keyOffset = 0
    f.keyIsMerge = false
    f.keyWasQuotedOrFlow = false
    f.hasKey = false
    f.explicitKey = false
    f.anchor = anchor
    f.tag = tag
    f.tagOffset = tagOffset
    f.aliasWeight = 0
    f.maxChildAliasDepth = 0
    f.startLine = startLine
    f.startCol = startCol
    f.outerAnchor = null
    f.outerTag = null
    f.outerTagOffset = -1
    f.mergeSources = 0
    f.deferredMerges = null
    f.needComma = false
    return f
  }
  return {
    kind,
    indent,
    parentIndent,
    phase: PHASE_EXPECT_KEY,
    target,
    key: null,
    keyOffset: 0,
    keyIsMerge: false,
    keyWasQuotedOrFlow: false,
    hasKey: false,
    explicitKey: false,
    anchor,
    tag,
    tagOffset,
    aliasWeight: 0,
    maxChildAliasDepth: 0,
    startLine,
    startCol,
    outerAnchor: null,
    outerTag: null,
    outerTagOffset: -1,
    mergeSources: 0,
    deferredMerges: null,
    needComma: false,
  }
}

/**
 * Return a {@link Frame} to the module pool, clearing object references so GC
 * can reclaim parsed values immediately.
 *
 * @param {Frame} f
 */
function releaseFrame(f) {
  if (FRAME_POOL.length < MAX_FRAME_POOL) {
    f.target = null
    f.key = null
    f.deferredMerges = null
    FRAME_POOL.push(f)
  }
}

const SHARED_PARSER = new YamlParser()
let parserBusy = false

/**
 * Run a parse using the pooled module-level {@link YamlParser} (falling back to
 * a fresh instance if re-entered via a custom tag resolver).
 *
 * @param {string} src
 * @param {ResolvedParseConfig} cfg
 * @param {EventSink | null} emitEvent
 * @param {boolean} singleOnly
 * @returns {unknown[]}
 */
function runParse(src, cfg, emitEvent, singleOnly) {
  if (parserBusy) {
    const p = new YamlParser()
    p.init(src, cfg, emitEvent)
    return p.parseStream(singleOnly)
  }
  parserBusy = true
  try {
    SHARED_PARSER.init(src, cfg, emitEvent)
    return SHARED_PARSER.parseStream(singleOnly)
  } finally {
    SHARED_PARSER.src = ''
    SHARED_PARSER.anchors = null
    SHARED_PARSER.tagHandles = null
    SHARED_PARSER.emitEvent = null
    parserBusy = false
  }
}

/**
 * Parse a single YAML 1.2 document into a JavaScript value.
 *
 * Empty or comment-only input returns `null` (or `""` under `'failsafe'` schema).
 * Throws {@link YamlError} with code `'multiple-documents'` if the input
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
  const docs = runParse(src, cfg, null, true)
  if (docs.length === 0) {
    return /** @type {T} */ (cfg.schema === 'failsafe' ? '' : null)
  }
  return /** @type {T} */ (docs[0])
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
    if (fast !== FALLBACK) {
      return /** @type {T[]} */ (fast)
    }
  }
  validateCharacters(src)
  return /** @type {T[]} */ (runParse(src, cfg, null, false))
}

/**
 * Internal helper used by the conformance test suite to collect YAML 1.2
 * event-stream lines (`+STR`, `+DOC`, `+MAP`, `+SEQ`, `=VAL`, `=ALI`, etc.)
 * from the exact same parser engine without affecting the public hot path.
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
  const docs = runParse(src, cfg, (ev) => events.push(ev), false)
  return { docs, events }
}

export { YamlError } from './errors.js'
export { YamlTag } from './values.js'
