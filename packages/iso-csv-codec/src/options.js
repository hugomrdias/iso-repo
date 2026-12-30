/**
 * Shared option normalization, presets, and prototype-safe key helpers.
 *
 * @module
 */

import { CsvError, csvError } from './errors.js'

/**
 * @import {
 *   CsvCastFn,
 *   CsvFormatValueFn,
 *   CsvParseObjectsOptions,
 *   CsvParseOptions,
 *   CsvStringifyOptions,
 *   CsvTransformHeaderFn,
 * } from './types.js'
 */

export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024
export const DEFAULT_MAX_ROWS = 1_000_000
export const DEFAULT_MAX_COLUMNS = 10_000
export const DEFAULT_MAX_CELLS = 10_000_000
export const DEFAULT_MAX_FIELD_LENGTH = 1_048_576

/**
 * Strict RFC 4180 CSV options preset.
 *
 * @type {Readonly<CsvParseObjectsOptions>}
 */
export const strictCsvOptions = /* @__PURE__ */ Object.freeze({
  delimiter: ',',
  quote: '"',
  strictQuotes: true,
  strictColumnCount: true,
  rejectDuplicateHeaders: true,
  bom: true,
  sepDirective: false,
  skipEmptyLines: false,
  trim: false,
  maxBytes: DEFAULT_MAX_BYTES,
  maxRows: DEFAULT_MAX_ROWS,
  maxColumns: DEFAULT_MAX_COLUMNS,
  maxCells: DEFAULT_MAX_CELLS,
  maxFieldLength: DEFAULT_MAX_FIELD_LENGTH,
})

/**
 * Tab-separated values (TSV) preset compatible with both parsers and serializers.
 *
 * @type {Readonly<CsvParseOptions & CsvStringifyOptions>}
 */
export const tsvOptions = /* @__PURE__ */ Object.freeze({
  delimiter: '\t',
  quote: '"',
  strictQuotes: true,
})

/**
 * Semicolon-delimited CSV preset compatible with both parsers and serializers.
 *
 * @type {Readonly<CsvParseOptions & CsvStringifyOptions>}
 */
export const semicolonCsvOptions = /* @__PURE__ */ Object.freeze({
  delimiter: ';',
  quote: '"',
  strictQuotes: true,
})

/**
 * @typedef {object} ResolvedParseConfig
 * @property {string} delimiter
 * @property {number} delimCode
 * @property {string} quote
 * @property {number} quoteCode
 * @property {boolean} hasQuote
 * @property {boolean} strictQuotes
 * @property {boolean} strictColumnCount
 * @property {boolean} bom
 * @property {boolean} sepDirective
 * @property {false | true | 'greedy'} skipEmptyLines
 * @property {boolean} trim
 * @property {boolean} trimSpace
 * @property {boolean} trimTab
 * @property {string} comment
 * @property {number} commentCode
 * @property {boolean} hasComment
 * @property {number} maxBytes
 * @property {number} maxRows
 * @property {number} maxColumns
 * @property {number} maxCells
 * @property {number} maxFieldLength
 * @property {CsvCastFn<any> | undefined} cast
 */

/**
 * @typedef {ResolvedParseConfig & {
 *   headers: true | readonly string[],
 *   rejectDuplicateHeaders: boolean,
 *   transformHeader: CsvTransformHeaderFn | undefined,
 *   nullPrototype: boolean,
 * }} ResolvedObjectConfig
 */

/**
 * @typedef {object} ResolvedStringifyConfig
 * @property {string} delimiter
 * @property {number} delimCode
 * @property {string} quote
 * @property {number} quoteCode
 * @property {boolean} hasQuote
 * @property {string} newline
 * @property {boolean} trailingNewline
 * @property {boolean} quoteAll
 * @property {boolean} bom
 * @property {boolean} escapeFormulas
 * @property {readonly string[] | undefined} columns
 * @property {boolean} header
 * @property {CsvFormatValueFn | undefined} formatValue
 */

/**
 * Validate a positive safe integer or `Infinity` resource bound.
 *
 * @param {number | undefined} value
 * @param {number} fallback
 * @param {string} name
 * @returns {number}
 */
export function validateLimit(value, fallback, name) {
  if (value === undefined) return fallback
  if (
    typeof value !== 'number' ||
    Number.isNaN(value) ||
    value <= 0 ||
    (value !== Number.POSITIVE_INFINITY && !Number.isSafeInteger(value))
  ) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      `${name} must be a positive safe integer or Infinity`
    )
  }
  return value
}

/**
 * Validate a single UTF-16 code unit character option, optionally allowing empty/false.
 *
 * @param {string | false | undefined} value
 * @param {string} fallback
 * @param {boolean} allowEmpty
 * @param {number} deny1
 * @param {number} deny2
 * @param {string} name
 * @returns {string}
 */
function resolveChar(value, fallback, allowEmpty, deny1, deny2, name) {
  if (value === undefined) return fallback
  if (allowEmpty && (value === false || value === '')) return ''
  if (typeof value !== 'string' || value.length !== 1) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      `${name} must be a single character`
    )
  }
  const code = value.charCodeAt(0)
  if (code === 10 || code === 13 || code === deny1 || code === deny2) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      `${name} conflicts with delimiter, quote, or newline`
    )
  }
  return value
}

/**
 * Validate that `value` is an array of strings.
 *
 * @param {unknown} value
 * @param {string} name
 * @returns {readonly string[]}
 */
export function assertStringArray(value, name) {
  if (!Array.isArray(value)) {
    throw new CsvError('ERR_CSV_INVALID_OPTIONS', `${name} must be an array`)
  }
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') {
      throw new CsvError(
        'ERR_CSV_INVALID_OPTIONS',
        `${name} entries must be strings`
      )
    }
  }
  return value
}

/**
 * Normalize and validate {@link CsvParseOptions}.
 *
 * @param {CsvParseOptions<any> | undefined} options
 * @returns {ResolvedParseConfig}
 */
export function normalizeParseOptions(options) {
  const delimiter = resolveChar(
    options?.delimiter,
    ',',
    false,
    -1,
    -1,
    'delimiter'
  )
  const delimCode = delimiter.charCodeAt(0)
  const quote = resolveChar(options?.quote, '"', true, delimCode, -1, 'quote')
  const hasQuote = quote.length === 1
  const quoteCode = hasQuote ? quote.charCodeAt(0) : -1
  const comment = resolveChar(
    options?.comment,
    '',
    true,
    delimCode,
    quoteCode,
    'comment'
  )
  const hasComment = comment.length === 1
  const commentCode = hasComment ? comment.charCodeAt(0) : -1

  const skipEmptyLines = options?.skipEmptyLines ?? false
  if (
    skipEmptyLines !== false &&
    skipEmptyLines !== true &&
    skipEmptyLines !== 'greedy'
  ) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      'skipEmptyLines must be false, true, or "greedy"'
    )
  }

  const cast = options?.cast
  if (cast !== undefined && typeof cast !== 'function') {
    throw new CsvError('ERR_CSV_INVALID_OPTIONS', 'cast must be a function')
  }

  const trim = options?.trim ?? false

  return {
    delimiter,
    delimCode,
    quote,
    quoteCode,
    hasQuote,
    strictQuotes: options?.strictQuotes ?? true,
    strictColumnCount: options?.strictColumnCount ?? false,
    bom: options?.bom ?? true,
    sepDirective: options?.sepDirective ?? false,
    skipEmptyLines,
    trim,
    trimSpace: trim && delimCode !== 32,
    trimTab: trim && delimCode !== 9,
    comment,
    commentCode,
    hasComment,
    maxBytes: validateLimit(options?.maxBytes, DEFAULT_MAX_BYTES, 'maxBytes'),
    maxRows: validateLimit(options?.maxRows, DEFAULT_MAX_ROWS, 'maxRows'),
    maxColumns: validateLimit(
      options?.maxColumns,
      DEFAULT_MAX_COLUMNS,
      'maxColumns'
    ),
    maxCells: validateLimit(options?.maxCells, DEFAULT_MAX_CELLS, 'maxCells'),
    maxFieldLength: validateLimit(
      options?.maxFieldLength,
      DEFAULT_MAX_FIELD_LENGTH,
      'maxFieldLength'
    ),
    cast,
  }
}

/**
 * Normalize and validate {@link CsvParseObjectsOptions}.
 *
 * @param {CsvParseObjectsOptions<any> | undefined} options
 * @returns {ResolvedObjectConfig}
 */
export function normalizeObjectOptions(options) {
  const base = normalizeParseOptions(options)
  const headers = options?.headers ?? true
  if (headers !== true) {
    assertStringArray(headers, 'headers')
  }

  const transformHeader = options?.transformHeader
  if (transformHeader !== undefined && typeof transformHeader !== 'function') {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      'transformHeader must be a function'
    )
  }

  return {
    ...base,
    headers,
    rejectDuplicateHeaders: options?.rejectDuplicateHeaders ?? false,
    transformHeader,
    nullPrototype: options?.nullPrototype ?? false,
  }
}

/**
 * Normalize and validate {@link CsvStringifyOptions}.
 *
 * @param {CsvStringifyOptions | undefined} options
 * @param {boolean} defaultHeader
 * @returns {ResolvedStringifyConfig}
 */
export function normalizeStringifyOptions(options, defaultHeader) {
  const delimiter = resolveChar(
    options?.delimiter,
    ',',
    false,
    -1,
    -1,
    'delimiter'
  )
  const delimCode = delimiter.charCodeAt(0)
  const quote = resolveChar(options?.quote, '"', true, delimCode, -1, 'quote')
  const hasQuote = quote.length === 1
  const quoteCode = hasQuote ? quote.charCodeAt(0) : -1

  const newline = options?.newline ?? '\r\n'
  if (typeof newline !== 'string' || newline.length === 0) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      'newline must be a non-empty string'
    )
  }

  const columns =
    options?.columns === undefined
      ? undefined
      : assertStringArray(options.columns, 'columns')

  const formatValue = options?.formatValue
  if (formatValue !== undefined && typeof formatValue !== 'function') {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      'formatValue must be a function'
    )
  }

  return {
    delimiter,
    delimCode,
    quote,
    quoteCode,
    hasQuote,
    newline,
    trailingNewline: options?.trailingNewline ?? true,
    quoteAll: options?.quoteAll ?? false,
    bom: options?.bom ?? false,
    escapeFormulas: options?.escapeFormulas ?? false,
    columns,
    header: options?.header ?? defaultHeader,
    formatValue,
  }
}

/**
 * Assign an own enumerable data property safely without mutating prototypes.
 *
 * @param {Record<string, any>} obj
 * @param {string} key
 * @param {unknown} value
 */
export function setSafeProp(obj, key, value) {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    Object.defineProperty(obj, key, {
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
 * Transform, bound, and validate resolved header keys once per document/stream.
 *
 * @param {readonly string[]} rawHeaders
 * @param {ResolvedObjectConfig} cfg
 * @param {number} rowNum
 * @returns {{ keys: string[], hasUnsafeHeader: boolean }}
 */
export function prepareHeaders(rawHeaders, cfg, rowNum) {
  const len = rawHeaders.length
  if (len > cfg.maxColumns) {
    throw csvError('ERR_CSV_MAX_COLUMNS', rowNum, cfg.maxColumns + 1, 0)
  }

  const transform = cfg.transformHeader
  /** @type {Set<string> | undefined} */
  const seen = cfg.rejectDuplicateHeaders ? new Set() : undefined
  /** @type {string[]} */
  const keys = new Array(len)
  let hasUnsafeHeader = false

  for (let i = 0; i < len; i++) {
    const key = transform ? transform(rawHeaders[i], i) : rawHeaders[i]
    if (seen !== undefined) {
      if (seen.has(key))
        throw csvError('ERR_CSV_DUPLICATE_HEADER', rowNum, i + 1, 0)
      seen.add(key)
    }
    if (
      !hasUnsafeHeader &&
      (key === '__proto__' || key === 'constructor' || key === 'prototype')
    ) {
      hasUnsafeHeader = true
    }
    keys[i] = key
  }

  return { keys, hasUnsafeHeader }
}
