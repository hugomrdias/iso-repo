/**
 * Shared option normalization, presets, and prototype-safe key helpers.
 *
 * @module
 */

import { CsvError } from './errors.js'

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
 * Enforces strict quoting, consistent column counts across rows, duplicate
 * header rejection, UTF-8 BOM stripping, and default resource limits.
 *
 * @type {Readonly<CsvParseObjectsOptions>}
 */
export const strictCsvOptions = Object.freeze({
  delimiter: ',',
  quote: '"',
  strictQuotes: true,
  strictColumnCount: true,
  rejectDuplicateHeaders: true,
  bom: true,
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
export const tsvOptions = Object.freeze({
  delimiter: '\t',
  quote: '"',
  strictQuotes: true,
})

/**
 * Semicolon-delimited CSV preset (common in European spreadsheets and bank exports),
 * compatible with both parsers and serializers.
 *
 * @type {Readonly<CsvParseOptions & CsvStringifyOptions>}
 */
export const semicolonCsvOptions = Object.freeze({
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
 * @property {false | true | 'greedy'} skipEmptyLines
 * @property {boolean} trim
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
      'invalid-options',
      `${name} must be a positive safe integer or Infinity`
    )
  }
  return value
}

/**
 * Validate a single UTF-16 code unit delimiter character.
 *
 * @param {string | undefined} value
 * @returns {string}
 */
function resolveDelimiter(value) {
  const delim = value === undefined ? ',' : value
  if (typeof delim !== 'string' || delim.length !== 1) {
    throw new CsvError(
      'invalid-options',
      'delimiter must be a single character'
    )
  }
  const code = delim.charCodeAt(0)
  if (code === 10 || code === 13) {
    throw new CsvError(
      'invalid-options',
      'delimiter cannot be a newline character'
    )
  }
  return delim
}

/**
 * Validate a quote character (`false` or `''` disables quoting).
 *
 * @param {string | false | undefined} value
 * @param {number} delimCode
 * @returns {string}
 */
function resolveQuote(value, delimCode) {
  if (value === undefined) return '"'
  if (value === false || value === '') return ''
  if (typeof value !== 'string' || value.length !== 1) {
    throw new CsvError(
      'invalid-options',
      'quote must be a single character, empty string, or false'
    )
  }
  const code = value.charCodeAt(0)
  if (code === 10 || code === 13 || code === delimCode) {
    throw new CsvError(
      'invalid-options',
      'quote cannot match delimiter or newline characters'
    )
  }
  return value
}

/**
 * Validate an optional single-character comment prefix.
 *
 * @param {string | undefined} value
 * @param {number} delimCode
 * @param {number} quoteCode
 * @returns {string}
 */
function resolveComment(value, delimCode, quoteCode) {
  if (value === undefined || value === '') return ''
  if (typeof value !== 'string' || value.length !== 1) {
    throw new CsvError(
      'invalid-options',
      'comment must be a single character or empty string'
    )
  }
  const code = value.charCodeAt(0)
  if (code === 10 || code === 13 || code === delimCode || code === quoteCode) {
    throw new CsvError(
      'invalid-options',
      'comment cannot match delimiter, quote, or newline characters'
    )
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
  const delimiter = resolveDelimiter(options?.delimiter)
  const delimCode = delimiter.charCodeAt(0)
  const quote = resolveQuote(options?.quote, delimCode)
  const hasQuote = quote.length === 1
  const quoteCode = hasQuote ? quote.charCodeAt(0) : -1
  const comment = resolveComment(options?.comment, delimCode, quoteCode)
  const hasComment = comment.length === 1
  const commentCode = hasComment ? comment.charCodeAt(0) : -1

  const skipEmptyLines = options?.skipEmptyLines ?? false
  if (
    skipEmptyLines !== false &&
    skipEmptyLines !== true &&
    skipEmptyLines !== 'greedy'
  ) {
    throw new CsvError(
      'invalid-options',
      'skipEmptyLines must be false, true, or "greedy"'
    )
  }

  const cast = options?.cast
  if (cast !== undefined && typeof cast !== 'function') {
    throw new CsvError('invalid-options', 'cast must be a function')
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
    skipEmptyLines,
    trim,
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
  if (headers !== true && !Array.isArray(headers)) {
    throw new CsvError(
      'invalid-options',
      'headers must be true or an array of column names'
    )
  }
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i++) {
      if (typeof headers[i] !== 'string') {
        throw new CsvError('invalid-options', 'headers entries must be strings')
      }
    }
  }

  const transformHeader = options?.transformHeader
  if (transformHeader !== undefined && typeof transformHeader !== 'function') {
    throw new CsvError('invalid-options', 'transformHeader must be a function')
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
  const delimiter = resolveDelimiter(options?.delimiter)
  const delimCode = delimiter.charCodeAt(0)
  const quote = resolveQuote(options?.quote, delimCode)
  const hasQuote = quote.length === 1
  const quoteCode = hasQuote ? quote.charCodeAt(0) : -1

  const newline = options?.newline ?? '\r\n'
  if (typeof newline !== 'string' || newline.length === 0) {
    throw new CsvError('invalid-options', 'newline must be a non-empty string')
  }

  const columns = options?.columns
  if (columns !== undefined) {
    if (!Array.isArray(columns)) {
      throw new CsvError('invalid-options', 'columns must be an array')
    }
    for (let i = 0; i < columns.length; i++) {
      if (typeof columns[i] !== 'string') {
        throw new CsvError('invalid-options', 'columns entries must be strings')
      }
    }
  }

  const formatValue = options?.formatValue
  if (formatValue !== undefined && typeof formatValue !== 'function') {
    throw new CsvError('invalid-options', 'formatValue must be a function')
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
 * Whether `key` is a prototype-sensitive object property name.
 *
 * @param {string} key
 * @returns {boolean}
 */
export function isUnsafeKey(key) {
  return key === '__proto__' || key === 'constructor' || key === 'prototype'
}

/**
 * Assign an own enumerable data property safely without mutating prototypes.
 *
 * @param {Record<string, any>} obj
 * @param {string} key
 * @param {unknown} value
 */
export function setSafeProp(obj, key, value) {
  if (isUnsafeKey(key)) {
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
    throw new CsvError(
      'max-columns',
      'CSV header exceeds maximum column count',
      { row: rowNum, column: cfg.maxColumns + 1, offset: 0 }
    )
  }

  const transform = cfg.transformHeader
  const rejectDup = cfg.rejectDuplicateHeaders
  /** @type {Set<string> | undefined} */
  const seen = rejectDup ? new Set() : undefined
  /** @type {string[]} */
  const keys = new Array(len)
  let hasUnsafeHeader = false

  for (let i = 0; i < len; i++) {
    const key = transform ? transform(rawHeaders[i], i) : rawHeaders[i]
    if (seen !== undefined) {
      if (seen.has(key)) {
        throw new CsvError(
          'duplicate-header',
          'Duplicate CSV header column detected',
          { row: rowNum, column: i + 1, offset: 0 }
        )
      }
      seen.add(key)
    }
    if (!hasUnsafeHeader && isUnsafeKey(key)) {
      hasUnsafeHeader = true
    }
    keys[i] = key
  }

  return { keys, hasUnsafeHeader }
}
