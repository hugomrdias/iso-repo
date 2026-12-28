/**
 * Fast, deterministic, zero-dependency YAML 1.2.2 stringifier.
 *
 * Guarantees lossless round-tripping under the target schema (`core`, `json`,
 * or `failsafe`), safe quoting of ambiguous strings, explicit indentation
 * indicators for leading-space block scalars, cycle detection, and bounded
 * nesting depth.
 *
 * @module
 */

import { YamlError } from './errors.js'
import {
  canEmitPlain,
  canUseBlockLiteral,
  hasControlOrNonPrintable,
  quoteDouble,
  quoteSingle,
} from './strings.js'
import { YamlTag } from './values.js'

/**
 * @import { StringifyOptions, TagEncoder, YamlSchema } from './types.js'
 */

/**
 * @typedef {object} ResolvedStringifyConfig
 * @property {YamlSchema} schema
 * @property {number} indent
 * @property {number} lineWidth
 * @property {boolean | ((a: string, b: string) => number)} sortKeys
 * @property {boolean} forceQuotes
 * @property {'single' | 'double'} defaultQuote
 * @property {number} flowLevel
 * @property {boolean} skipUndefined
 * @property {boolean} allowNaN
 * @property {boolean} allowInfinity
 * @property {number} maxDepth
 * @property {boolean} trailingNewline
 * @property {TagEncoder | undefined} encodeTag
 */

/** @type {ResolvedStringifyConfig} */
const DEFAULT_CONFIG = {
  schema: 'core',
  indent: 2,
  lineWidth: 80,
  sortKeys: false,
  forceQuotes: false,
  defaultQuote: 'single',
  flowLevel: -1,
  skipUndefined: true,
  allowNaN: true,
  allowInfinity: true,
  maxDepth: 128,
  trailingNewline: true,
  encodeTag: undefined,
}

/** @type {WeakMap<StringifyOptions, ResolvedStringifyConfig>} */
const configCache = new WeakMap()

/** @type {string[]} */
const INDENT_CACHE = Array.from({ length: 65 }, (_, i) => ' '.repeat(i))

/**
 * @param {number} n
 * @returns {string}
 */
function spaces(n) {
  return n < INDENT_CACHE.length ? INDENT_CACHE[n] : ' '.repeat(n)
}

/**
 * @param {StringifyOptions | undefined} options
 * @returns {ResolvedStringifyConfig}
 */
function resolveConfig(options) {
  if (options === undefined) return DEFAULT_CONFIG
  const cached = configCache.get(options)
  if (cached !== undefined) return cached
  const indent = options.indent ?? 2
  if (!Number.isInteger(indent) || indent < 1 || indent > 16) {
    throw new RangeError('YAML indent must be an integer between 1 and 16')
  }
  /** @type {ResolvedStringifyConfig} */
  const cfg = {
    schema: options.schema ?? 'core',
    indent,
    lineWidth: options.lineWidth ?? 80,
    sortKeys: options.sortKeys ?? false,
    forceQuotes: options.forceQuotes ?? false,
    defaultQuote: options.defaultQuote ?? 'single',
    flowLevel: options.flowLevel ?? -1,
    skipUndefined: options.skipUndefined ?? true,
    allowNaN: options.allowNaN ?? true,
    allowInfinity: options.allowInfinity ?? true,
    maxDepth: options.maxDepth ?? 128,
    trailingNewline: options.trailingNewline ?? true,
    encodeTag: options.encodeTag,
  }
  if (Object.isFrozen(options)) {
    configCache.set(options, cfg)
  }
  return cfg
}

/**
 * Format a YAML tag prefix for emission.
 *
 * @param {string} tag
 * @returns {string}
 */
function formatTag(tag) {
  if (tag.startsWith('tag:yaml.org,2002:')) {
    return `!!${tag.slice(18)}`
  }
  if (tag.startsWith('!')) return tag
  return `!<${tag}>`
}

/**
 * Format a single-line string scalar (plain, single-quoted, or double-quoted).
 *
 * @param {string} str
 * @param {ResolvedStringifyConfig} cfg
 * @param {boolean} inFlow
 * @returns {string}
 */
function formatInlineString(str, cfg, inFlow) {
  if (!cfg.forceQuotes && canEmitPlain(str, cfg.schema, inFlow)) {
    return str
  }
  if (
    cfg.defaultQuote === 'single' &&
    !str.includes('\n') &&
    !hasControlOrNonPrintable(str)
  ) {
    return quoteSingle(str)
  }
  return quoteDouble(str)
}

/**
 * Format a multiline string as a YAML 1.2 block literal scalar (`|`, `|-`, `|+`).
 * Adds an explicit indentation indicator if the first non-empty line starts
 * with a space so leading whitespace survives round-tripping.
 *
 * @param {string} str
 * @param {number} indentLevel
 * @param {ResolvedStringifyConfig} cfg
 * @returns {string}
 */
function formatBlockLiteral(str, indentLevel, cfg) {
  // Determine chomp indicator
  let chomp = '-'
  let body = str
  if (str.endsWith('\n')) {
    if (str.endsWith('\n\n') || str === '\n') {
      chomp = '+'
      body = str.slice(0, -1)
    } else {
      chomp = ''
      body = str.slice(0, -1)
    }
  }

  const lines = body.split('\n')
  // Check if first non-empty line begins with a space -> requires explicit indent indicator
  let needExplicitIndent = false
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 0) {
      if (lines[i].charCodeAt(0) === 0x20) {
        needExplicitIndent = true
      }
      break
    }
  }

  const contentLevel = indentLevel === 0 ? 1 : indentLevel
  const contentIndent = spaces(contentLevel * cfg.indent)
  const indentIndicator = needExplicitIndent ? String(cfg.indent) : ''
  let out = `|${indentIndicator}${chomp}`
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    out += line.length === 0 ? '\n' : `\n${contentIndent}${line}`
  }
  return out
}

/**
 * Format a JS primitive scalar to YAML 1.2 text.
 *
 * @param {unknown} val
 * @param {number} indentLevel
 * @param {ResolvedStringifyConfig} cfg
 * @param {boolean} inFlow
 * @param {boolean} isKey
 * @returns {string}
 */
function formatScalar(val, indentLevel, cfg, inFlow, isKey) {
  if (val === null || val === undefined) {
    return 'null'
  }
  const t = typeof val
  if (t === 'boolean') {
    return val ? 'true' : 'false'
  }
  if (t === 'number') {
    const num = /** @type {number} */ (val)
    if (Number.isNaN(num)) {
      if (!cfg.allowNaN || cfg.schema === 'json') {
        throw new YamlError(
          'unsupported-type',
          'NaN is not allowed in the current YAML stringify configuration'
        )
      }
      return '.nan'
    }
    if (!Number.isFinite(num)) {
      if (!cfg.allowInfinity || cfg.schema === 'json') {
        throw new YamlError(
          'unsupported-type',
          'Infinity is not allowed in the current YAML stringify configuration'
        )
      }
      return num > 0 ? '.inf' : '-.inf'
    }
    if (Object.is(num, -0)) return '-0.0'
    return String(num)
  }
  if (t === 'bigint') {
    return /** @type {bigint} */ (val).toString()
  }
  if (t === 'string') {
    const str = /** @type {string} */ (val)
    if (
      !inFlow &&
      !isKey &&
      !cfg.forceQuotes &&
      cfg.schema !== 'json' &&
      canUseBlockLiteral(str)
    ) {
      return formatBlockLiteral(str, indentLevel, cfg)
    }
    return formatInlineString(str, cfg, inFlow)
  }
  throw new YamlError(
    'unsupported-type',
    `Unsupported value type for YAML serialization: ${t}`
  )
}

/**
 * Check whether `val` is a non-null object collection (Array, Map, plain object).
 *
 * @param {unknown} val
 * @returns {boolean}
 */
function isCollection(val) {
  return val !== null && typeof val === 'object' && !(val instanceof YamlTag)
}

/**
 * Check whether a collection is empty (`[]`, `{}`, empty `Map`, or object whose
 * enumerable properties are all skipped `undefined` values).
 *
 * @param {unknown} val
 * @param {ResolvedStringifyConfig} cfg
 * @returns {boolean}
 */
function isEmptyCollection(val, cfg) {
  if (Array.isArray(val)) return val.length === 0
  if (val instanceof Map) return val.size === 0
  const obj = /** @type {Record<string, unknown>} */ (val)
  const keys = Object.keys(obj)
  if (!cfg.skipUndefined) return keys.length === 0
  for (let i = 0; i < keys.length; i++) {
    if (obj[keys[i]] !== undefined) return false
  }
  return true
}

/**
 * Serialize `value` at `depth` into YAML 1.2 text.
 *
 * @param {unknown} value
 * @param {number} depth
 * @param {ResolvedStringifyConfig} cfg
 * @param {Set<object>} seen
 * @param {boolean} inFlow
 * @returns {string}
 */
function writeNode(value, depth, cfg, seen, inFlow) {
  if (depth > cfg.maxDepth) {
    throw new YamlError(
      'max-depth',
      `YAML stringify nesting exceeds maxDepth (${cfg.maxDepth})`
    )
  }

  // Handle custom encodeTag hook
  if (cfg.encodeTag !== undefined && !(value instanceof YamlTag)) {
    const custom = cfg.encodeTag(value)
    if (custom !== undefined) {
      value = new YamlTag(custom.tag, custom.value)
    }
  }

  // Handle YamlTag wrapper
  if (value instanceof YamlTag) {
    const tagStr = formatTag(value.tag)
    const inner = value.value
    if (isCollection(inner) && !isEmptyCollection(inner, cfg) && !inFlow) {
      const innerStr = writeNode(inner, depth, cfg, seen, false)
      return `${tagStr}\n${spaces(depth * cfg.indent)}${innerStr}`
    }
    return `${tagStr} ${writeNode(inner, depth, cfg, seen, inFlow)}`
  }

  if (value === undefined) {
    if (!cfg.skipUndefined) {
      throw new YamlError(
        'unsupported-type',
        'Cannot serialize undefined when skipUndefined is false'
      )
    }
    return 'null'
  }

  if (value === null || typeof value !== 'object') {
    return formatScalar(value, depth, cfg, inFlow, false)
  }

  const objRef = /** @type {object} */ (value)
  if (seen.has(objRef)) {
    throw new YamlError(
      'circular-reference',
      'Circular object reference cannot be serialized to YAML'
    )
  }

  const useFlow = inFlow || (cfg.flowLevel >= 0 && depth >= cfg.flowLevel)

  seen.add(objRef)
  try {
    if (Array.isArray(value)) {
      return writeArray(value, depth, cfg, seen, useFlow)
    }
    if (value instanceof Map) {
      return writeMap(value, depth, cfg, seen, useFlow)
    }
    if (value instanceof Date) {
      throw new YamlError(
        'unsupported-type',
        'Date objects require an encodeTag handler or ISO string conversion'
      )
    }
    if (
      value instanceof RegExp ||
      value instanceof Set ||
      value instanceof Uint8Array
    ) {
      throw new YamlError(
        'unsupported-type',
        'Unsupported built-in object type; register an encodeTag handler to serialize it'
      )
    }
    return writeObject(
      /** @type {Record<string, unknown>} */ (value),
      depth,
      cfg,
      seen,
      useFlow
    )
  } finally {
    seen.delete(objRef)
  }
}

/**
 * @param {unknown[]} arr
 * @param {number} depth
 * @param {ResolvedStringifyConfig} cfg
 * @param {Set<object>} seen
 * @param {boolean} inFlow
 * @returns {string}
 */
function writeArray(arr, depth, cfg, seen, inFlow) {
  if (arr.length === 0) return '[]'

  if (inFlow) {
    const items = new Array(arr.length)
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i]
      if (item === undefined && !cfg.skipUndefined) {
        throw new YamlError(
          'unsupported-type',
          'Cannot serialize undefined array element when skipUndefined is false'
        )
      }
      items[i] = writeNode(
        item === undefined ? null : item,
        depth + 1,
        cfg,
        seen,
        true
      )
    }
    return `[${items.join(', ')}]`
  }

  const pad = spaces(depth * cfg.indent)
  const childPad = spaces((depth + 1) * cfg.indent)
  let out = ''
  for (let i = 0; i < arr.length; i++) {
    if (i > 0) out += `\n${pad}`
    const item = arr[i]
    if (item === undefined && !cfg.skipUndefined) {
      throw new YamlError(
        'unsupported-type',
        'Cannot serialize undefined array element when skipUndefined is false'
      )
    }
    const normalized = item === undefined ? null : item
    const childFlow = cfg.flowLevel >= 0 && depth + 1 >= cfg.flowLevel
    if (
      isCollection(normalized) &&
      !isEmptyCollection(normalized, cfg) &&
      !childFlow
    ) {
      const body = writeNode(normalized, depth + 1, cfg, seen, false)
      // If indent >= 2, we can put the first line on `- ` when child starts cleanly;
      // otherwise put on next indented line for unambiguous indentation.
      if (cfg.indent >= 2) {
        const dashPrefix = `-${spaces(cfg.indent - 1)}`
        out += `${dashPrefix}${body}`
      } else {
        out += `-\n${childPad}${body}`
      }
    } else {
      out += `- ${writeNode(normalized, depth + 1, cfg, seen, false)}`
    }
  }
  return out
}

/**
 * @param {Record<string, unknown>} obj
 * @param {number} depth
 * @param {ResolvedStringifyConfig} cfg
 * @param {Set<object>} seen
 * @param {boolean} inFlow
 * @returns {string}
 */
function writeObject(obj, depth, cfg, seen, inFlow) {
  let keys = Object.keys(obj)
  if (cfg.sortKeys === true) {
    keys = keys.slice().sort()
  } else if (typeof cfg.sortKeys === 'function') {
    keys = keys.slice().sort(cfg.sortKeys)
  }

  /** @type {string[]} */
  const filteredKeys = []
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    const v = obj[k]
    if (v === undefined) {
      if (cfg.skipUndefined) continue
      throw new YamlError(
        'unsupported-type',
        'Cannot serialize undefined object property when skipUndefined is false'
      )
    }
    filteredKeys.push(k)
  }

  if (filteredKeys.length === 0) return '{}'

  if (inFlow) {
    const entries = new Array(filteredKeys.length)
    for (let i = 0; i < filteredKeys.length; i++) {
      const k = filteredKeys[i]
      const keyStr = formatInlineString(k, cfg, true)
      const valStr = writeNode(obj[k], depth + 1, cfg, seen, true)
      entries[i] = `${keyStr}: ${valStr}`
    }
    return `{${entries.join(', ')}}`
  }

  const pad = spaces(depth * cfg.indent)
  const childPad = spaces((depth + 1) * cfg.indent)
  let out = ''
  for (let i = 0; i < filteredKeys.length; i++) {
    if (i > 0) out += `\n${pad}`
    const k = filteredKeys[i]
    const v = obj[k]
    const keyStr = formatInlineString(k, cfg, false)
    const childFlow = cfg.flowLevel >= 0 && depth + 1 >= cfg.flowLevel
    if (isCollection(v) && !isEmptyCollection(v, cfg) && !childFlow) {
      const valStr = writeNode(v, depth + 1, cfg, seen, false)
      out += `${keyStr}:\n${childPad}${valStr}`
    } else {
      const valStr = writeNode(v, depth + 1, cfg, seen, false)
      out += `${keyStr}: ${valStr}`
    }
  }
  return out
}

/**
 * @param {Map<unknown, unknown>} map
 * @param {number} depth
 * @param {ResolvedStringifyConfig} cfg
 * @param {Set<object>} seen
 * @param {boolean} inFlow
 * @returns {string}
 */
function writeMap(map, depth, cfg, seen, inFlow) {
  if (map.size === 0) return '{}'

  /** @type {[unknown, unknown][]} */
  const entries = []
  for (const [k, v] of map) {
    if (v === undefined) {
      if (cfg.skipUndefined) continue
      throw new YamlError(
        'unsupported-type',
        'Cannot serialize undefined Map value when skipUndefined is false'
      )
    }
    entries.push([k, v])
  }

  if (entries.length === 0) return '{}'

  if (cfg.sortKeys === true) {
    entries.sort(([a], [b]) => {
      const sa = String(a)
      const sb = String(b)
      return sa < sb ? -1 : sa > sb ? 1 : 0
    })
  } else if (typeof cfg.sortKeys === 'function') {
    const cmp = cfg.sortKeys
    entries.sort(([a], [b]) => cmp(String(a), String(b)))
  }

  if (inFlow) {
    const parts = new Array(entries.length)
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i]
      const keyStr = isCollection(k)
        ? writeNode(k, depth + 1, cfg, seen, true)
        : formatScalar(k, depth, cfg, true, true)
      const valStr = writeNode(v, depth + 1, cfg, seen, true)
      parts[i] = `${keyStr}: ${valStr}`
    }
    return `{${parts.join(', ')}}`
  }

  const pad = spaces(depth * cfg.indent)
  const childPad = spaces((depth + 1) * cfg.indent)
  let out = ''
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) out += `\n${pad}`
    const [k, v] = entries[i]
    const childFlow = cfg.flowLevel >= 0 && depth + 1 >= cfg.flowLevel
    if (isCollection(k)) {
      // Complex key: use explicit `? key\n: val` syntax
      const keyStr = writeNode(k, depth + 1, cfg, seen, false)
      const keyBlock = isEmptyCollection(k, cfg)
        ? `? ${keyStr}`
        : `?\n${childPad}${keyStr}`
      if (isCollection(v) && !isEmptyCollection(v, cfg) && !childFlow) {
        const valStr = writeNode(v, depth + 1, cfg, seen, false)
        out += `${keyBlock}\n${pad}:\n${childPad}${valStr}`
      } else {
        const valStr = writeNode(v, depth + 1, cfg, seen, false)
        out += `${keyBlock}\n${pad}: ${valStr}`
      }
    } else {
      const keyStr = formatScalar(k, depth, cfg, false, true)
      if (isCollection(v) && !isEmptyCollection(v, cfg) && !childFlow) {
        const valStr = writeNode(v, depth + 1, cfg, seen, false)
        out += `${keyStr}:\n${childPad}${valStr}`
      } else {
        const valStr = writeNode(v, depth + 1, cfg, seen, false)
        out += `${keyStr}: ${valStr}`
      }
    }
  }
  return out
}

/**
 * Serialize a JavaScript value to a YAML 1.2 string.
 *
 * @param {unknown} value
 * @param {StringifyOptions} [options]
 * @returns {string}
 */
export function stringify(value, options) {
  const cfg = resolveConfig(options)
  /** @type {Set<object>} */
  const seen = new Set()
  const out = writeNode(value, 0, cfg, seen, false)
  if (cfg.trailingNewline) {
    return `${out}\n`
  }
  return out
}

/**
 * Serialize an iterable of JavaScript values into a multi-document YAML 1.2
 * stream separated by `---` markers.
 *
 * @param {Iterable<unknown>} values
 * @param {StringifyOptions} [options]
 * @returns {string}
 */
export function stringifyAll(values, options) {
  const cfg = resolveConfig(options)
  /** @type {string[]} */
  const parts = []
  for (const val of values) {
    /** @type {Set<object>} */
    const seen = new Set()
    const body = writeNode(val, 0, cfg, seen, false)
    parts.push(`---\n${body}\n`)
  }
  if (parts.length === 0) return ''
  const out = parts.join('')
  if (!cfg.trailingNewline && out.endsWith('\n')) {
    return out.slice(0, -1)
  }
  return out
}

export { YamlError } from './errors.js'
export { YamlTag } from './values.js'
