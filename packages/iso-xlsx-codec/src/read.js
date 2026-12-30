/**
 * Selective ZIP + streaming XML OOXML `.xlsx` reader (`iso-xlsx-codec/read`).
 *
 * Composes `iso-zip-codec/reader` (`openZip`) and `iso-xml-codec/scanner`
 * (`XmlScanner`) so untouched sheets are never decompressed and worksheet XML
 * streams in bounded `O(row)` working memory.
 *
 * @module
 */

import { XmlScanner } from 'iso-xml-codec/scanner'
import { openZip } from 'iso-zip-codec/reader'
import { EXCEL_MAX_ROWS } from './constants.js'
import { decodeCellRef, unescapeOoxmlString } from './coords.js'
import { excelSerialToDate, parseIsoDateCell } from './dates.js'
import {
  checkAborted,
  resolveXlsxLimits,
  wrapCodecError,
  XlsxError,
  xlsxError,
} from './errors.js'
import {
  findWorkbookTarget,
  localName,
  parseRelationshipsXml,
  parseSharedStringsStream,
  parseStylesXml,
  parseWorkbookXml,
  relsPathForPart,
  resolveWorkbookParts,
  xmlScannerOptions,
} from './ooxml.js'
import { noop, raceAbort, readBoundedBytes } from './stream.js'

/**
 * @import { ZipArchive, ZipCodec, ZipEntry } from 'iso-zip-codec/types'
 * @import {
 *   XlsxCellValue,
 *   XlsxLimits,
 *   XlsxOpenOptions,
 *   XlsxReadObjectsOptions,
 *   XlsxReadOptions,
 *   XlsxReadSource,
 *   XlsxScalarValue,
 *   XlsxSerial60Policy,
 *   XlsxSheet,
 *   XlsxSheetHandle as XlsxSheetHandleInterface,
 *   XlsxSheetReadOptions,
 *   XlsxSheetSelector,
 *   XlsxSheetState,
 *   XlsxStreamRow,
 *   XlsxStreamRowsOptions,
 *   XlsxWorkbook,
 *   XlsxWorkbookHandle as XlsxWorkbookHandleInterface,
 *   XlsxXmlLimits,
 * } from './types.js'
 */

/**
 * @typedef {{
 *   sheetIndex: number
 *   date1904: boolean
 *   xfIsDate: Uint8Array
 *   sharedStrings: readonly string[] | null
 *   limits: XlsxLimits
 *   xmlLimits?: XlsxXmlLimits
 *   serial60: XlsxSerial60Policy
 *   rawDates: boolean
 *   cellBudget?: { count: number }
 *   onMissingSharedStrings?: () => never
 * }} WorksheetScanContext
 */

const VALID_SERIAL60 = new Set(['error', 'raw', 'null', 'feb28', 'mar1'])

/** @param {XlsxSerial60Policy | undefined} value */
function resolveSerial60(value) {
  if (value === undefined) return 'error'
  if (!VALID_SERIAL60.has(value)) throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
  return value
}

/**
 * Assign a property safely without prototype pollution on `__proto__`,
 * `constructor`, or `prototype`.
 *
 * @param {Record<string, XlsxCellValue>} obj
 * @param {string} key
 * @param {XlsxCellValue} value
 * @param {boolean} nullPrototype
 */
function setSafeCellProp(obj, key, value, nullPrototype) {
  if (
    nullPrototype ||
    (key !== '__proto__' && key !== 'constructor' && key !== 'prototype')
  ) {
    obj[key] = value
  } else {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
}

/** @param {XlsxCellValue} val @returns {string} */
function headerCellToString(val) {
  if (val === null || val === undefined) return ''
  if (typeof val === 'string') return val
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  if (val instanceof Date) return val.toISOString()
  if (typeof val === 'object') {
    if ('formula' in val) return headerCellToString(val.value)
    if ('error' in val) return val.error
  }
  return ''
}

/** @param {readonly XlsxCellValue[]} cells */
function isEmptyRow(cells) {
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] !== null && cells[i] !== undefined) return false
  }
  return true
}

/** @param {string} raw */
function parsePositiveInt(raw) {
  if (raw.length === 0) return -1
  let n = 0
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i)
    if (c < 48 || c > 57) return -1
    n = n * 10 + (c - 48)
    if (n > EXCEL_MAX_ROWS) return -1
  }
  return n > 0 ? n : -1
}

/**
 * Create a streaming `XmlScanner` configured for OOXML worksheet XML.
 *
 * @internal
 * @param {WorksheetScanContext} ctx
 * @param {(row: XlsxStreamRow) => void} onRow
 * @param {((ref: string) => void) | undefined} onMerge
 * @returns {XmlScanner}
 */
export function createWorksheetScanner(ctx, onRow, onMerge) {
  const {
    sheetIndex,
    date1904,
    xfIsDate,
    sharedStrings,
    limits,
    xmlLimits,
    serial60,
    rawDates,
    onMissingSharedStrings,
  } = ctx

  const {
    maxRows,
    maxColumns: maxCols,
    maxCells,
    maxCellChars: maxChars,
  } = limits
  const maxRawChars = maxChars * 7
  const cellBudget = ctx.cellBudget ?? { count: 0 }

  let inSheetData = false
  let inRow = false
  let inCell = false
  let inValue = false
  let inFormula = false
  let inInlineStr = false
  let inText = false
  let inMergeCells = false
  let phoneticDepth = 0

  let lastRowIndex = -1
  let currentRowIndex = -1
  let rowHadExplicitR = false
  /** @type {XlsxCellValue[]} */
  let currentRowCells = []
  let lastColIndex = -1

  let cellCol = -1
  let cellType = ''
  let cellStyleIdx = -1
  let hasFormula = false
  let hasValueEl = false
  let hasInlineEl = false
  let formulaBuf = ''
  let valBuf = ''
  let inlineBuf = ''

  /** @param {keyof XlsxLimits} limit @param {number} [col] */
  const failLimit = (limit, col) =>
    xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
      sheetIndex,
      row: currentRowIndex,
      column: col,
      limit,
    })

  /** @param {string} raw */
  const decodeBoundedString = (raw) => {
    const decoded = unescapeOoxmlString(raw)
    if (decoded.length > maxChars) throw failLimit('maxCellChars', cellCol)
    return decoded
  }

  /** @param {string} value */
  const appendCellText = (value) => {
    if (inValue) {
      valBuf += value
      if (valBuf.length > maxRawChars) throw failLimit('maxCellChars', cellCol)
    } else if (inText) {
      inlineBuf += value
      if (inlineBuf.length > maxRawChars) {
        throw failLimit('maxCellChars', cellCol)
      }
    } else if (inFormula) {
      formulaBuf += value
      if (formulaBuf.length > maxRawChars) {
        throw failLimit('maxCellChars', cellCol)
      }
    }
  }

  const flushCell = () => {
    /** @type {XlsxScalarValue} */
    let scalar = null
    let hasContent = false

    if (cellType === 's') {
      if (hasValueEl && valBuf.length > 0) {
        if (sharedStrings === null) {
          if (onMissingSharedStrings) onMissingSharedStrings()
          throw xlsxError('ERR_XLSX_INVALID_XML', {
            sheetIndex,
            row: currentRowIndex,
            column: cellCol,
          })
        }
        const trimmed = valBuf.trim()
        const idx = Number.parseInt(trimmed, 10)
        if (
          !Number.isInteger(idx) ||
          idx < 0 ||
          idx >= sharedStrings.length ||
          String(idx) !== trimmed
        ) {
          throw xlsxError('ERR_XLSX_INVALID_XML', {
            sheetIndex,
            row: currentRowIndex,
            column: cellCol,
          })
        }
        scalar = sharedStrings[idx]
        hasContent = true
      }
    } else if (cellType === 'inlineStr') {
      if (hasInlineEl) {
        scalar = decodeBoundedString(inlineBuf)
        hasContent = true
      }
    } else if (cellType === 'str') {
      if (hasValueEl) {
        scalar = decodeBoundedString(valBuf)
        hasContent = true
      }
    } else if (cellType === 'b') {
      if (hasValueEl && valBuf.length > 0) {
        const v = valBuf.trim()
        if (v === '1' || v === 'true' || v === 'TRUE') {
          scalar = true
          hasContent = true
        } else if (v === '0' || v === 'false' || v === 'FALSE') {
          scalar = false
          hasContent = true
        } else {
          throw xlsxError('ERR_XLSX_INVALID_VALUE', {
            sheetIndex,
            row: currentRowIndex,
            column: cellCol,
          })
        }
      }
    } else if (cellType === 'e') {
      if (hasValueEl && valBuf.length > 0) {
        scalar = { error: valBuf }
        hasContent = true
      }
    } else if (cellType === 'd') {
      if (hasValueEl && valBuf.length > 0) {
        scalar = parseIsoDateCell(valBuf)
        hasContent = true
      }
    } else if (cellType === '' || cellType === 'n') {
      if (hasValueEl && valBuf.length > 0) {
        const num = Number(valBuf)
        if (!Number.isFinite(num)) {
          throw xlsxError('ERR_XLSX_INVALID_VALUE', {
            sheetIndex,
            row: currentRowIndex,
            column: cellCol,
          })
        }
        const isDate =
          !rawDates &&
          cellStyleIdx >= 0 &&
          cellStyleIdx < xfIsDate.length &&
          xfIsDate[cellStyleIdx] === 1
        scalar = isDate
          ? !date1904 && num >= 60 && num < 61 && serial60 === 'raw'
            ? num
            : excelSerialToDate(num, {
                date1904,
                serial60: serial60 === 'raw' ? 'error' : serial60,
              })
          : num
        hasContent = true
      }
    } else {
      throw xlsxError('ERR_XLSX_INVALID_XML', {
        sheetIndex,
        row: currentRowIndex,
        column: cellCol,
      })
    }

    if (!hasContent && !hasFormula) return
    const decodedFormula =
      hasFormula && formulaBuf.length > 0 ? decodeBoundedString(formulaBuf) : ''
    // Empty `<f/>` (e.g. shared formula follower) yields its cached value directly
    if (decodedFormula.length === 0 && !hasContent) return

    /** @type {XlsxCellValue} */
    const finalValue =
      decodedFormula.length > 0
        ? { formula: decodedFormula, value: scalar }
        : scalar

    if (cellCol >= currentRowCells.length) {
      const added = cellCol - currentRowCells.length + 1
      if (cellBudget.count + added > maxCells) {
        throw failLimit('maxCells', cellCol)
      }
      for (let i = currentRowCells.length; i < cellCol; i++) {
        currentRowCells.push(null)
      }
      currentRowCells.push(finalValue)
      cellBudget.count += added
    } else {
      currentRowCells[cellCol] = finalValue
    }
  }

  return new XmlScanner(
    {
      onOpenTag(name, attrs, selfClosing) {
        const local = localName(name)
        if (inCell) {
          if (local === 'v') {
            hasValueEl = true
            valBuf = ''
            if (!selfClosing) inValue = true
          } else if (local === 'f') {
            hasFormula = true
            formulaBuf = ''
            if (!selfClosing) inFormula = true
          } else if (local === 'is') {
            hasInlineEl = true
            inlineBuf = ''
            if (!selfClosing) inInlineStr = true
          } else if (inInlineStr) {
            if (local === 'rPh') {
              if (!selfClosing) phoneticDepth++
            } else if (local === 't' && phoneticDepth === 0 && !selfClosing) {
              inText = true
            }
          }
          return
        }

        if (inRow) {
          if (local !== 'c') return
          if (attrs.r) {
            const coords = decodeCellRef(attrs.r)
            if (rowHadExplicitR) {
              if (coords.row !== currentRowIndex) {
                throw xlsxError('ERR_XLSX_INVALID_CELL_REF', {
                  sheetIndex,
                  row: currentRowIndex,
                  column: coords.col,
                })
              }
            } else {
              if (coords.row <= lastRowIndex) {
                throw xlsxError('ERR_XLSX_INVALID_CELL_REF', {
                  sheetIndex,
                  row: coords.row,
                  column: coords.col,
                })
              }
              currentRowIndex = coords.row
              rowHadExplicitR = true
            }
            cellCol = coords.col
          } else {
            cellCol = lastColIndex + 1
          }
          if (cellCol < 0 || cellCol >= maxCols) {
            throw failLimit('maxColumns', cellCol)
          }
          if (currentRowIndex < 0 || currentRowIndex >= maxRows) {
            throw failLimit('maxRows', cellCol)
          }
          lastColIndex = cellCol
          cellType = attrs.t ?? ''
          cellStyleIdx =
            attrs.s === undefined ? -1 : Number.parseInt(attrs.s, 10)
          hasFormula = false
          hasValueEl = false
          hasInlineEl = false
          formulaBuf = ''
          valBuf = ''
          inlineBuf = ''
          if (!selfClosing) inCell = true
          return
        }

        if (inSheetData) {
          if (local !== 'row') return
          if (attrs.r) {
            const parsed = parsePositiveInt(attrs.r)
            if (parsed === -1) {
              throw xlsxError('ERR_XLSX_INVALID_CELL_REF', { sheetIndex })
            }
            currentRowIndex = parsed - 1
            if (currentRowIndex <= lastRowIndex) {
              throw xlsxError('ERR_XLSX_INVALID_CELL_REF', {
                sheetIndex,
                row: currentRowIndex,
              })
            }
            rowHadExplicitR = true
          } else {
            currentRowIndex = lastRowIndex + 1
            rowHadExplicitR = false
          }
          if (currentRowIndex >= maxRows) throw failLimit('maxRows')
          currentRowCells = []
          lastColIndex = -1
          if (selfClosing) lastRowIndex = currentRowIndex
          else inRow = true
          return
        }

        if (local === 'sheetData') {
          if (!selfClosing) inSheetData = true
        } else if (onMerge !== undefined) {
          if (local === 'mergeCells') {
            if (!selfClosing) inMergeCells = true
          } else if (inMergeCells && local === 'mergeCell' && attrs.ref) {
            onMerge(attrs.ref)
          }
        }
      },
      onText: appendCellText,
      onCdata: appendCellText,
      onCloseTag(name) {
        const local = localName(name)
        if (inCell) {
          if (local === 'v') inValue = false
          else if (local === 'f') inFormula = false
          else if (local === 't') inText = false
          else if (local === 'rPh' && phoneticDepth > 0) phoneticDepth--
          else if (local === 'is') {
            inInlineStr = false
            inText = false
            phoneticDepth = 0
          } else if (local === 'c') {
            inCell = false
            inValue = false
            inFormula = false
            inInlineStr = false
            inText = false
            phoneticDepth = 0
            flushCell()
          }
        } else if (inRow && local === 'row') {
          inRow = false
          lastRowIndex = currentRowIndex
          if (currentRowCells.length > 0) {
            onRow({ row: currentRowIndex, cells: currentRowCells })
          }
          currentRowCells = []
        } else if (inSheetData && local === 'sheetData') {
          inSheetData = false
        } else if (inMergeCells && local === 'mergeCells') {
          inMergeCells = false
        }
      },
    },
    xmlScannerOptions(xmlLimits)
  )
}

/**
 * Stream rows from a worksheet XML `ReadableStream<Uint8Array>` with bounded
 * chunk slicing, backpressure, and cancellation propagation.
 *
 * @internal
 * @param {ReadableStream<Uint8Array>} stream
 * @param {WorksheetScanContext} ctx
 * @param {{
 *   includeEmptyRows?: boolean
 *   signal?: AbortSignal
 *   onMerge?: (ref: string) => void
 * }} [options]
 * @returns {AsyncGenerator<XlsxStreamRow, void, void>}
 */
export async function* streamWorksheetXml(stream, ctx, options) {
  const signal = options?.signal
  const includeEmptyRows = options?.includeEmptyRows ?? false
  const maxChunk = ctx.limits.maxXmlChunkBytes
  const maxCells = ctx.limits.maxCells
  const cellBudget = ctx.cellBudget ?? { count: 0 }
  const scanCtx = ctx.cellBudget === undefined ? { ...ctx, cellBudget } : ctx
  let nextExpectedRow = 0

  /** @type {XlsxStreamRow[]} */
  const ready = []
  const scanner = createWorksheetScanner(
    scanCtx,
    (row) => ready.push(row),
    options?.onMerge
  )

  /** @returns {Generator<XlsxStreamRow, void, void>} */
  function* drainReady() {
    if (ready.length === 0) return
    const batch = ready.splice(0, ready.length)
    for (const item of batch) {
      if (includeEmptyRows && item.row > nextExpectedRow) {
        const gap = item.row - nextExpectedRow
        cellBudget.count += gap
        if (cellBudget.count > maxCells) {
          throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
            sheetIndex: ctx.sheetIndex,
            row: item.row,
            limit: 'maxCells',
          })
        }
        for (let r = nextExpectedRow; r < item.row; r++) {
          checkAborted(signal)
          yield { row: r, cells: [] }
        }
      }
      checkAborted(signal)
      yield item
      nextExpectedRow = item.row + 1
    }
  }

  const reader = stream.getReader()
  let completed = false
  try {
    while (true) {
      checkAborted(signal)
      const { done, value } = await raceAbort(reader.read(), signal)
      if (done) {
        completed = true
        break
      }
      if (!value || value.byteLength === 0) continue
      for (let off = 0; off < value.byteLength; off += maxChunk) {
        checkAborted(signal)
        scanner.write(
          off === 0 && value.byteLength <= maxChunk
            ? value
            : value.subarray(off, Math.min(off + maxChunk, value.byteLength))
        )
        yield* drainReady()
      }
    }
    scanner.end()
    yield* drainReady()
  } catch (err) {
    throw wrapCodecError(err)
  } finally {
    if (!completed) await reader.cancel().catch(noop)
    reader.releaseLock()
  }
}

/**
 * Lazy handle to a single worksheet inside an {@link XlsxWorkbookHandle}.
 *
 * @implements {XlsxSheetHandleInterface}
 */
export class XlsxSheetHandle {
  /** @type {XlsxWorkbookHandle} */
  #workbook
  /** @type {ZipEntry} */
  #entry
  /** @readonly @type {string} */
  name
  /** @readonly @type {number} */
  index
  /** @readonly @type {XlsxSheetState} */
  state
  /** @readonly @type {string} */
  path

  /**
   * @internal
   * @param {XlsxWorkbookHandle} workbook
   * @param {{ name: string, index: number, state: XlsxSheetState, path: string, entry: ZipEntry }} info
   */
  constructor(workbook, info) {
    this.#workbook = workbook
    this.#entry = info.entry
    this.name = info.name
    this.index = info.index
    this.state = info.state
    this.path = info.path
  }

  /** @param {Partial<XlsxLimits> | undefined} overrides */
  #effectiveLimits(overrides) {
    return overrides === undefined
      ? this.#workbook._limits
      : resolveXlsxLimits({ ...this.#workbook._limits, ...overrides })
  }

  /**
   * Stream rows from this worksheet in `O(row)` working memory.
   *
   * @param {XlsxSheetReadOptions} [options]
   * @returns {AsyncGenerator<XlsxStreamRow, void, void>}
   */
  async *streamRows(options) {
    const signal = options?.signal ?? this.#workbook._signal
    checkAborted(signal)
    const limits = this.#effectiveLimits(options?.limits)
    const sharedStrings = await this.#workbook._getSharedStrings(limits, signal)
    yield* streamWorksheetXml(
      this.#entry.stream({ signal, codec: this.#workbook._codec }),
      {
        sheetIndex: this.index,
        date1904: this.#workbook.date1904,
        xfIsDate: this.#workbook._xfIsDate,
        sharedStrings,
        limits,
        xmlLimits: this.#workbook._xmlLimits,
        serial60: resolveSerial60(
          options?.serial60 ?? this.#workbook._serial60
        ),
        rawDates: options?.rawDates ?? this.#workbook._rawDates,
      },
      { includeEmptyRows: options?.includeEmptyRows ?? false, signal }
    )
  }

  /**
   * Internal worksheet materializer sharing an optional cross-sheet cell budget.
   *
   * @internal
   * @param {XlsxSheetReadOptions | undefined} options
   * @param {{ count: number } | undefined} sharedCellBudget
   * @returns {Promise<XlsxSheet>}
   */
  async _readWithBudget(options, sharedCellBudget) {
    const signal = options?.signal ?? this.#workbook._signal
    checkAborted(signal)
    const limits = this.#effectiveLimits(options?.limits)
    const skipEmptyRows = options?.skipEmptyRows ?? false
    const sharedStrings = await this.#workbook._getSharedStrings(limits, signal)

    /** @type {XlsxCellValue[][]} */
    const rows = []
    /** @type {string[]} */
    const merges = []
    const cellBudget = sharedCellBudget ?? { count: 0 }
    let nextExpectedRow = 0

    const scanner = createWorksheetScanner(
      {
        sheetIndex: this.index,
        date1904: this.#workbook.date1904,
        xfIsDate: this.#workbook._xfIsDate,
        sharedStrings,
        limits,
        xmlLimits: this.#workbook._xmlLimits,
        serial60: resolveSerial60(
          options?.serial60 ?? this.#workbook._serial60
        ),
        rawDates: options?.rawDates ?? this.#workbook._rawDates,
        cellBudget,
      },
      (item) => {
        if (skipEmptyRows) {
          if (!isEmptyRow(item.cells)) rows.push(item.cells)
          return
        }
        if (item.row > nextExpectedRow) {
          const gap = item.row - nextExpectedRow
          cellBudget.count += gap
          if (cellBudget.count > limits.maxCells) {
            throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
              sheetIndex: this.index,
              row: item.row,
              limit: 'maxCells',
            })
          }
          for (let r = nextExpectedRow; r < item.row; r++) rows.push([])
        }
        rows.push(item.cells)
        nextExpectedRow = item.row + 1
      },
      (ref) => merges.push(ref)
    )

    await readBoundedBytes(
      this.#entry.stream({ signal, codec: this.#workbook._codec }),
      limits.maxXmlChunkBytes,
      signal,
      (slice) => scanner.write(slice)
    )
    try {
      scanner.end()
    } catch (err) {
      throw wrapCodecError(err)
    }

    return {
      name: this.name,
      index: this.index,
      state: this.state,
      rows,
      merges,
    }
  }

  /**
   * Selectively decompress and materialize this worksheet.
   *
   * @param {XlsxSheetReadOptions} [options]
   * @returns {Promise<XlsxSheet>}
   */
  read(options) {
    return this._readWithBudget(options, undefined)
  }

  /**
   * Stream this worksheet as header-keyed objects in `O(row)` memory.
   *
   * @param {Omit<XlsxReadObjectsOptions, 'sheet'>} [options]
   * @returns {AsyncGenerator<Record<string, XlsxCellValue>, void, void>}
   */
  async *streamObjects(options) {
    const nullPrototype = options?.nullPrototype ?? false
    const skipEmptyRows = options?.skipEmptyRows ?? true
    const rejectDuplicateHeaders = options?.rejectDuplicateHeaders ?? false
    const transformHeader = options?.transformHeader
    const headersOpt = options?.headers ?? true
    const maxCells = this.#effectiveLimits(options?.limits).maxCells

    /** @param {readonly string[]} names */
    const buildActiveHeaders = (names) => {
      /** @type {Array<{ index: number, key: string }>} */
      const pairs = []
      const seen = rejectDuplicateHeaders ? new Set() : null
      for (let i = 0; i < names.length; i++) {
        const key = transformHeader ? transformHeader(names[i], i) : names[i]
        if (key === '') continue
        if (seen !== null) {
          if (seen.has(key)) {
            throw xlsxError('ERR_XLSX_INVALID_VALUE', {
              sheetIndex: this.index,
              column: i,
            })
          }
          seen.add(key)
        }
        pairs.push({ index: i, key })
      }
      return pairs
    }

    /** @type {Array<{ index: number, key: string }> | null} */
    let activeHeaders = null
    let materializedProps = 0
    if (Array.isArray(headersOpt)) {
      activeHeaders = buildActiveHeaders(headersOpt.map(String))
    } else if (headersOpt !== true) {
      throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
    }

    for await (const item of this.streamRows({
      limits: options?.limits,
      serial60: options?.serial60,
      rawDates: options?.rawDates,
      includeEmptyRows: !skipEmptyRows,
      signal: options?.signal,
    })) {
      if (activeHeaders === null) {
        if (isEmptyRow(item.cells)) continue
        activeHeaders = buildActiveHeaders(item.cells.map(headerCellToString))
        continue
      }
      if (skipEmptyRows && isEmptyRow(item.cells)) continue
      materializedProps += activeHeaders.length
      if (materializedProps > maxCells) {
        throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
          sheetIndex: this.index,
          row: item.row,
          limit: 'maxCells',
        })
      }
      /** @type {Record<string, XlsxCellValue>} */
      const obj = nullPrototype ? Object.create(null) : {}
      for (let i = 0; i < activeHeaders.length; i++) {
        const { index, key } = activeHeaders[i]
        setSafeCellProp(
          obj,
          key,
          index < item.cells.length ? item.cells[index] : null,
          nullPrototype
        )
      }
      yield obj
    }
  }

  /**
   * Read this worksheet as header-keyed objects.
   *
   * @param {Omit<XlsxReadObjectsOptions, 'sheet'>} [options]
   * @returns {Promise<Record<string, XlsxCellValue>[]>}
   */
  async readObjects(options) {
    /** @type {Record<string, XlsxCellValue>[]} */
    const out = []
    for await (const obj of this.streamObjects(options)) out.push(obj)
    return out
  }
}

/**
 * Central-directory indexed OOXML workbook handle returned by {@link openXlsx}.
 *
 * @implements {XlsxWorkbookHandleInterface}
 */
export class XlsxWorkbookHandle {
  /** @readonly @type {boolean} */
  date1904
  /** @readonly @type {readonly string[]} */
  sheetNames
  /** @readonly @type {readonly XlsxSheetHandle[]} */
  sheets
  /** @type {Map<string, XlsxSheetHandle>} */
  #byName = new Map()
  /** @type {ZipEntry | undefined} */
  #sharedStringsEntry
  /** @type {Promise<{ strings: string[], maxCharLen: number }> | null} */
  #sharedStringsPromise = null
  /** @internal @type {Uint8Array} */
  _xfIsDate
  /** @internal @type {XlsxLimits} */
  _limits
  /** @internal @type {XlsxXmlLimits | undefined} */
  _xmlLimits
  /** @internal @type {ZipCodec | undefined} */
  _codec
  /** @internal @type {XlsxSerial60Policy} */
  _serial60
  /** @internal @type {boolean} */
  _rawDates
  /** @internal @type {AbortSignal | undefined} */
  _signal

  /**
   * @internal
   * @param {{
   *   date1904: boolean
   *   sheetInfos: Array<{ name: string, index: number, state: XlsxSheetState, path: string, entry: ZipEntry }>
   *   sharedStringsEntry: ZipEntry | undefined
   *   xfIsDate: Uint8Array
   *   limits: XlsxLimits
   *   xmlLimits?: XlsxXmlLimits
   *   codec?: ZipCodec
   *   serial60: XlsxSerial60Policy
   *   rawDates: boolean
   *   signal?: AbortSignal
   * }} init
   */
  constructor(init) {
    this.date1904 = init.date1904
    this.#sharedStringsEntry = init.sharedStringsEntry
    this._xfIsDate = init.xfIsDate
    this._limits = init.limits
    this._xmlLimits = init.xmlLimits
    this._codec = init.codec
    this._serial60 = init.serial60
    this._rawDates = init.rawDates
    this._signal = init.signal

    const handles = init.sheetInfos.map((info) => {
      const handle = new XlsxSheetHandle(this, info)
      if (!this.#byName.has(info.name)) this.#byName.set(info.name, handle)
      return handle
    })
    this.sheets = Object.freeze(handles)
    this.sheetNames = Object.freeze(handles.map((s) => s.name))
  }

  /**
   * Lazily load and cache `sharedStrings.xml` using workbook-level limits/signal
   * and validate the cached table against each caller's effective `limits`.
   *
   * @internal
   * @param {XlsxLimits} limits
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<readonly string[] | null>}
   */
  async _getSharedStrings(limits, signal) {
    if (this.#sharedStringsEntry === undefined) return null
    checkAborted(signal)
    if (this.#sharedStringsPromise === null) {
      const entry = this.#sharedStringsEntry
      this.#sharedStringsPromise = parseSharedStringsStream(
        entry.stream({ signal: this._signal, codec: this._codec }),
        this._limits,
        this._xmlLimits,
        this._signal
      ).catch((err) => {
        this.#sharedStringsPromise = null
        throw err
      })
    }
    const table = await raceAbort(this.#sharedStringsPromise, signal)
    if (table.strings.length > limits.maxSharedStrings) {
      throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxSharedStrings' })
    }
    if (table.maxCharLen > limits.maxCellChars) {
      throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxCellChars' })
    }
    return table.strings
  }

  /**
   * @param {XlsxSheetSelector} selector
   * @returns {XlsxSheetHandle | undefined}
   */
  getSheet(selector) {
    if (typeof selector === 'number') {
      return Number.isInteger(selector) && selector >= 0
        ? this.sheets[selector]
        : undefined
    }
    return typeof selector === 'string' ? this.#byName.get(selector) : undefined
  }

  /** @param {XlsxSheetSelector} selector */
  #requireSheet(selector) {
    const handle = this.getSheet(selector)
    if (handle === undefined) {
      throw xlsxError(
        'ERR_XLSX_SHEET_NOT_FOUND',
        typeof selector === 'number' ? { sheetIndex: selector } : undefined
      )
    }
    return handle
  }

  /** @param {XlsxSheetSelector} selector @param {XlsxSheetReadOptions} [options] */
  readSheet(selector, options) {
    return this.#requireSheet(selector).read(options)
  }

  /** @param {XlsxSheetSelector} [selector] @param {XlsxSheetReadOptions} [options] */
  streamRows(selector, options) {
    return this.#requireSheet(selector ?? 0).streamRows(options)
  }

  /** @param {XlsxSheetSelector} [selector] @param {Omit<XlsxReadObjectsOptions, 'sheet'>} [options] */
  readObjects(selector, options) {
    return this.#requireSheet(selector ?? 0).readObjects(options)
  }

  /** @param {XlsxSheetSelector} [selector] @param {Omit<XlsxReadObjectsOptions, 'sheet'>} [options] */
  streamObjects(selector, options) {
    return this.#requireSheet(selector ?? 0).streamObjects(options)
  }
}

/**
 * Open an OOXML `.xlsx` archive via central-directory random access (`openZip`).
 *
 * @param {XlsxReadSource} source
 * @param {XlsxOpenOptions} [options]
 * @returns {Promise<XlsxWorkbookHandle>}
 */
export async function openXlsx(source, options) {
  const signal = options?.signal
  checkAborted(signal)
  const limits = resolveXlsxLimits(options?.limits)
  const serial60 = resolveSerial60(options?.serial60)
  const rawDates = options?.rawDates ?? false
  const xmlLimits = options?.xmlLimits
  const codec = options?.codec

  /** @type {ZipArchive} */
  let archive
  try {
    archive = await openZip(source, {
      limits: options?.zipLimits,
      codec,
      signal,
    })
  } catch (err) {
    throw wrapCodecError(err)
  }

  /** @param {string} path @param {number} [sheetIndex] */
  const readPart = async (path, sheetIndex) => {
    const entry = archive.get(path)
    if (entry === undefined) {
      throw xlsxError(
        'ERR_XLSX_INVALID_ARCHIVE',
        sheetIndex === undefined ? undefined : { sheetIndex }
      )
    }
    try {
      return await entry.bytes({ signal, codec })
    } catch (err) {
      throw wrapCodecError(err)
    }
  }

  const rootRels = parseRelationshipsXml(
    await readPart('_rels/.rels'),
    xmlLimits
  )
  const workbookPath = findWorkbookTarget(rootRels.list)
  const wbMeta = parseWorkbookXml(
    await readPart(workbookPath),
    limits,
    xmlLimits
  )
  const wbRels = parseRelationshipsXml(
    await readPart(relsPathForPart(workbookPath)),
    xmlLimits
  )
  const resolved = resolveWorkbookParts(wbMeta, wbRels, workbookPath)

  const sheetInfos = resolved.sheets.map((s) => {
    const entry = archive.get(s.path)
    if (entry === undefined) {
      throw xlsxError('ERR_XLSX_INVALID_ARCHIVE', { sheetIndex: s.index })
    }
    return { ...s, entry }
  })

  const stylesEntry =
    resolved.stylesPath === null ? undefined : archive.get(resolved.stylesPath)
  const xfIsDate =
    stylesEntry === undefined
      ? new Uint8Array(0)
      : parseStylesXml(
          await readPart(/** @type {string} */ (resolved.stylesPath)),
          limits,
          xmlLimits
        ).xfIsDate

  return new XlsxWorkbookHandle({
    date1904: wbMeta.date1904,
    sheetInfos,
    sharedStringsEntry:
      resolved.sharedStringsPath === null
        ? undefined
        : archive.get(resolved.sharedStringsPath),
    xfIsDate,
    limits,
    xmlLimits,
    codec,
    serial60,
    rawDates,
    signal,
  })
}

/**
 * Read an OOXML `.xlsx` workbook into memory, enforcing cumulative `maxCells`
 * across all selected worksheets.
 *
 * @param {XlsxReadSource} source
 * @param {XlsxReadOptions} [options]
 * @returns {Promise<XlsxWorkbook>}
 */
export async function readXlsx(source, options) {
  const wb = await openXlsx(source, options)
  const skipEmptyRows = options?.skipEmptyRows ?? false
  const selectors = options?.sheets
  const cellBudget = { count: 0 }
  const handles =
    selectors === undefined
      ? wb.sheets
      : selectors.map((sel) => {
          const h = wb.getSheet(sel)
          if (h === undefined) {
            throw xlsxError(
              'ERR_XLSX_SHEET_NOT_FOUND',
              typeof sel === 'number' ? { sheetIndex: sel } : undefined
            )
          }
          return h
        })

  /** @type {XlsxSheet[]} */
  const sheets = []
  for (const h of handles) {
    sheets.push(await h._readWithBudget({ skipEmptyRows }, cellBudget))
  }
  return { date1904: wb.date1904, sheets }
}

/**
 * Stream rows from a single worksheet in `O(row)` working memory.
 *
 * @param {XlsxReadSource} source
 * @param {XlsxStreamRowsOptions} [options]
 * @returns {AsyncGenerator<XlsxStreamRow, void, void>}
 */
export async function* streamXlsxRows(source, options) {
  const wb = await openXlsx(source, options)
  yield* wb.streamRows(options?.sheet ?? 0, {
    includeEmptyRows: options?.includeEmptyRows ?? false,
    signal: options?.signal,
  })
}

/**
 * Read a single worksheet as header-keyed objects (safe against `__proto__`,
 * `constructor`, and `prototype` keys).
 *
 * @param {XlsxReadSource} source
 * @param {XlsxReadObjectsOptions} [options]
 * @returns {Promise<Record<string, XlsxCellValue>[]>}
 */
export async function readXlsxObjects(source, options) {
  const wb = await openXlsx(source, options)
  return wb.readObjects(options?.sheet ?? 0, options)
}

export { XlsxError }
