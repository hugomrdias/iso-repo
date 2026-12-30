/**
 * Structured, privacy-safe XLSX codec error class.
 *
 * @module
 */

import {
  DEFAULT_XLSX_LIMITS,
  EXCEL_MAX_CELL_CHARS,
  EXCEL_MAX_COLUMNS,
  EXCEL_MAX_ROWS,
  EXCEL_MAX_STYLES,
} from './constants.js'

/**
 * @import { XlsxErrorCode, XlsxErrorDetails, XlsxLimits } from './types.js'
 */

const symbol = Symbol.for('iso-repo/xlsx-error')
const zipErrorSymbol = Symbol.for('iso-repo/zip-error')
const xmlErrorSymbol = Symbol.for('iso-repo/xml-error')
const csvErrorSymbol = Symbol.for('iso-repo/csv-error')

/** @type {Readonly<Record<XlsxErrorCode, string>>} */
const ERROR_MESSAGES = {
  ERR_XLSX_INVALID_ARCHIVE: 'Invalid XLSX archive',
  ERR_XLSX_INVALID_ZIP: 'Invalid ZIP container',
  ERR_XLSX_INVALID_XML: 'Invalid OOXML document',
  ERR_XLSX_INVALID_RELATIONSHIP: 'Invalid OOXML relationship',
  ERR_XLSX_INVALID_CELL_REF: 'Invalid cell reference',
  ERR_XLSX_INVALID_SHEET_NAME: 'Invalid worksheet name',
  ERR_XLSX_SHEET_NOT_FOUND: 'Worksheet not found',
  ERR_XLSX_INVALID_VALUE: 'Invalid cell value',
  ERR_XLSX_INVALID_OPTIONS: 'Invalid option',
  ERR_XLSX_INVALID_STATE: 'Invalid writer or stream state',
  ERR_XLSX_LIMIT_EXCEEDED: 'XLSX limit exceeded',
  ERR_XLSX_UNSUPPORTED: 'Unsupported XLSX feature or layout',
  ERR_XLSX_ABORTED: 'Operation aborted',
}

/**
 * Error thrown on malformed, unsafe, unsupported, or limit-exceeding XLSX
 * workbooks and operations.
 *
 * Error messages intentionally never interpolate untrusted sheet names, cell
 * values, formulas, or archive paths so logs cannot leak private data or
 * suffer from log injection.
 */
export class XlsxError extends Error {
  /**
   * @param {XlsxErrorCode} code
   * @param {string} [message]
   * @param {XlsxErrorDetails} [details]
   */
  constructor(code, message, details) {
    super(
      message ?? ERROR_MESSAGES[code],
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'XlsxError'
    /** @type {XlsxErrorCode} */
    this.code = code
    /** @type {number | undefined} */
    this.sheetIndex = undefined
    /** @type {number | undefined} */
    this.row = undefined
    /** @type {number | undefined} */
    this.column = undefined
    /** @type {keyof XlsxLimits | undefined} */
    this.limit = undefined
    if (details?.sheetIndex !== undefined) this.sheetIndex = details.sheetIndex
    if (details?.row !== undefined) this.row = details.row
    if (details?.column !== undefined) this.column = details.column
    if (details?.limit !== undefined) this.limit = details.limit
  }

  /**
   * Cross-realm and dual-package-safe type guard for {@link XlsxError}.
   *
   * @param {unknown} value
   * @returns {value is XlsxError}
   */
  static is(value) {
    return (
      value instanceof XlsxError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(XlsxError.prototype, symbol, { value: true })

/**
 * Create an {@link XlsxError} with the canonical privacy-safe message for `code`.
 *
 * @param {XlsxErrorCode} code
 * @param {XlsxErrorDetails} [details]
 * @param {string} [message]
 * @returns {XlsxError}
 */
export function xlsxError(code, details, message) {
  return new XlsxError(code, message, details)
}

/**
 * Throw `ERR_XLSX_ABORTED` if `signal` is already aborted.
 *
 * @param {AbortSignal | undefined} signal
 */
export function checkAborted(signal) {
  if (signal?.aborted) {
    throw new XlsxError('ERR_XLSX_ABORTED', 'Operation aborted', {
      cause: signal.reason,
    })
  }
}

/**
 * Race a single `ReadableStreamDefaultReader.read()` (or arbitrary promise)
 * against an optional `AbortSignal` with O(1) listener lifecycle (always
 * cleaned up in `finally` — never races on a shared unsettled promise).
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<T>}
 */
export async function raceAbort(promise, signal) {
  checkAborted(signal)
  if (signal === undefined) return promise
  /** @type {(() => void) | undefined} */
  let onAbort
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => {
      reject(
        new XlsxError('ERR_XLSX_ABORTED', 'Operation aborted', {
          cause: signal.reason,
        })
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, abortPromise])
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * Create a local `AbortController` optionally linked to a parent `AbortSignal`,
 * with a `dispose()` cleanup that detaches the parent listener.
 *
 * @param {AbortSignal | undefined} parentSignal
 * @returns {{
 *   signal: AbortSignal
 *   abort: (reason?: unknown) => void
 *   dispose: () => void
 * }}
 */
export function createCancelController(parentSignal) {
  const ac = new AbortController()
  if (parentSignal === undefined) {
    return {
      signal: ac.signal,
      abort(reason) {
        if (!ac.signal.aborted) ac.abort(reason)
      },
      dispose() {
        // No parent listener attached
      },
    }
  }
  if (parentSignal.aborted) {
    ac.abort(parentSignal.reason)
    return {
      signal: ac.signal,
      abort(reason) {
        if (!ac.signal.aborted) ac.abort(reason)
      },
      dispose() {
        // Already aborted
      },
    }
  }
  const onParentAbort = () => {
    if (!ac.signal.aborted) ac.abort(parentSignal.reason)
  }
  parentSignal.addEventListener('abort', onParentAbort, { once: true })
  return {
    signal: ac.signal,
    abort(reason) {
      if (!ac.signal.aborted) ac.abort(reason)
    },
    dispose() {
      parentSignal.removeEventListener('abort', onParentAbort)
    },
  }
}

/**
 * Validate and normalize {@link XlsxLimits} merging user overrides with defaults.
 *
 * @param {Partial<XlsxLimits> | undefined} overrides
 * @returns {XlsxLimits}
 */
export function resolveXlsxLimits(overrides) {
  if (overrides === undefined) return DEFAULT_XLSX_LIMITS
  if (typeof overrides !== 'object' || overrides === null) {
    throw xlsxError(
      'ERR_XLSX_INVALID_OPTIONS',
      undefined,
      'limits must be an object'
    )
  }

  /** @param {number | undefined} val @param {number} fallback @param {number} hardCap */
  const check = (val, fallback, hardCap) => {
    if (val === undefined) return fallback
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
      throw xlsxError(
        'ERR_XLSX_INVALID_OPTIONS',
        undefined,
        'Limit values must be positive integers'
      )
    }
    return Math.min(val, hardCap)
  }

  return {
    maxSheets: check(
      overrides.maxSheets,
      DEFAULT_XLSX_LIMITS.maxSheets,
      Number.MAX_SAFE_INTEGER
    ),
    maxRows: check(
      overrides.maxRows,
      DEFAULT_XLSX_LIMITS.maxRows,
      EXCEL_MAX_ROWS
    ),
    maxColumns: check(
      overrides.maxColumns,
      DEFAULT_XLSX_LIMITS.maxColumns,
      EXCEL_MAX_COLUMNS
    ),
    maxCells: check(
      overrides.maxCells,
      DEFAULT_XLSX_LIMITS.maxCells,
      Number.MAX_SAFE_INTEGER
    ),
    maxSharedStrings: check(
      overrides.maxSharedStrings,
      DEFAULT_XLSX_LIMITS.maxSharedStrings,
      Number.MAX_SAFE_INTEGER
    ),
    maxCellChars: check(
      overrides.maxCellChars,
      DEFAULT_XLSX_LIMITS.maxCellChars,
      EXCEL_MAX_CELL_CHARS
    ),
    maxStyles: check(
      overrides.maxStyles,
      DEFAULT_XLSX_LIMITS.maxStyles,
      EXCEL_MAX_STYLES
    ),
    maxXmlChunkBytes: check(
      overrides.maxXmlChunkBytes,
      DEFAULT_XLSX_LIMITS.maxXmlChunkBytes,
      16 * 1024 * 1024
    ),
    maxArchiveBytes: check(
      overrides.maxArchiveBytes,
      DEFAULT_XLSX_LIMITS.maxArchiveBytes,
      Number.MAX_SAFE_INTEGER
    ),
  }
}

/**
 * Walk a bounded `.cause` chain looking for an already-structured
 * {@link XlsxError} or `CsvError` wrapped inside a `ZipError` stream error.
 *
 * @param {unknown} err
 * @returns {XlsxError | null}
 */
function findNestedXlsxError(err) {
  let cur = err
  for (
    let depth = 0;
    depth < 8 && cur !== null && typeof cur === 'object';
    depth++
  ) {
    if (XlsxError.is(cur)) return cur
    cur = /** @type {{ cause?: unknown }} */ (cur).cause
  }
  return null
}

/**
 * Walk a bounded `.cause` chain looking for a `CsvError` (cross-realm marker).
 *
 * @param {unknown} err
 * @returns {{ code?: unknown } | null}
 */
function findNestedCsvError(err) {
  let cur = err
  for (
    let depth = 0;
    depth < 8 && cur !== null && typeof cur === 'object';
    depth++
  ) {
    if (csvErrorSymbol in cur) return /** @type {{ code?: unknown }} */ (cur)
    cur = /** @type {{ cause?: unknown }} */ (cur).cause
  }
  return null
}

/**
 * Wrap a ZIP, XML, or CSV error into a structured {@link XlsxError} preserving
 * cause and unwrapping any nested {@link XlsxError} propagated through
 * `iso-zip-codec` stream wrappers.
 *
 * Uses cross-realm `Symbol.for('iso-repo/*-error')` markers so writers and
 * readers do not pull in each other's codec modules for error classification.
 *
 * @param {unknown} err
 * @returns {XlsxError}
 */
export function wrapCodecError(err) {
  const nestedXlsx = findNestedXlsxError(err)
  if (nestedXlsx !== null) return nestedXlsx

  const nestedCsv = findNestedCsvError(err)
  if (nestedCsv !== null) {
    const code = nestedCsv.code
    if (
      code === 'ERR_CSV_MAX_BYTES' ||
      code === 'ERR_CSV_MAX_ROWS' ||
      code === 'ERR_CSV_MAX_COLUMNS' ||
      code === 'ERR_CSV_MAX_CELLS' ||
      code === 'ERR_CSV_MAX_FIELD_LENGTH'
    ) {
      return xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { cause: nestedCsv })
    }
    if (code === 'ERR_CSV_INVALID_OPTIONS') {
      return xlsxError('ERR_XLSX_INVALID_OPTIONS', { cause: nestedCsv })
    }
    return xlsxError('ERR_XLSX_INVALID_VALUE', { cause: nestedCsv })
  }

  if (typeof err === 'object' && err !== null) {
    const code = /** @type {{ code?: unknown }} */ (err).code
    if (zipErrorSymbol in err) {
      if (code === 'ERR_ZIP_ABORTED') {
        return xlsxError('ERR_XLSX_ABORTED', { cause: err })
      }
      if (code === 'ERR_ZIP_LIMIT_EXCEEDED') {
        return xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { cause: err })
      }
      return xlsxError('ERR_XLSX_INVALID_ZIP', { cause: err })
    }
    if (xmlErrorSymbol in err) {
      if (
        code === 'ERR_XML_MAX_BYTES' ||
        code === 'ERR_XML_MAX_DEPTH' ||
        code === 'ERR_XML_MAX_NODES' ||
        code === 'ERR_XML_MAX_ATTRIBUTES' ||
        code === 'ERR_XML_ENTITY_EXPANSION_LIMIT'
      ) {
        return xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { cause: err })
      }
      return xlsxError('ERR_XLSX_INVALID_XML', { cause: err })
    }
  }
  return xlsxError('ERR_XLSX_INVALID_ARCHIVE', { cause: err })
}
