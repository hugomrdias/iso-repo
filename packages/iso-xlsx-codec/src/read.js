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
import { DEFAULT_XML_LIMITS, EXCEL_MAX_ROWS } from './constants.js'
import { decodeCellRef, unescapeOoxmlString } from './coords.js'
import { excelSerialToDate, parseIsoDateCell } from './dates.js'
import {
  checkAborted,
  raceAbort,
  resolveXlsxLimits,
  wrapCodecError,
  XlsxError,
  xlsxError,
} from './errors.js'
import {
  findWorkbookTarget,
  isSharedStringsRelType,
  isStylesRelType,
  isWorksheetRelType,
  localName,
  parseRelationshipsXml,
  parseSharedStringsStream,
  parseStylesXml,
  parseWorkbookXml,
  relsPathForPart,
  resolveOoxmlTarget,
} from './ooxml.js'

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

/**
 * Validate `serial60` option value.
 *
 * @param {XlsxSerial60Policy | undefined} value
 * @returns {XlsxSerial60Policy}
 */
function resolveSerial60(value) {
  if (value === undefined) return 'error'
  if (!VALID_SERIAL60.has(value)) {
    throw xlsxError(
      'ERR_XLSX_INVALID_OPTIONS',
      undefined,
      'Invalid serial60 policy'
    )
  }
  return value
}

/**
 * Safely assign a property onto an object without triggering prototype
 * pollution on `__proto__`, `constructor`, or `prototype`.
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

/**
 * Convert a header cell value into a string key for object row mapping.
 *
 * @param {XlsxCellValue} val
 * @returns {string}
 */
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

/**
 * Check if all cells in a row are null/empty.
 *
 * @param {readonly XlsxCellValue[]} cells
 * @returns {boolean}
 */
function isEmptyRow(cells) {
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] !== null && cells[i] !== undefined) return false
  }
  return true
}

/**
 * Parse a positive 1-based integer attribute (e.g. `<row r="5">`).
 *
 * @param {string} raw
 * @returns {number}
 */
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
 * Emits reconstructed sparse rows to `onRow` and merge refs to `onMerge`
 * without ever allocating from untrusted `<dimension>` attributes.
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
  const cellBudget = ctx.cellBudget ?? { count: 0 }

  // Per-cell state
  let cellCol = -1
  let cellType = ''
  let cellStyleIdx = -1
  let hasFormula = false
  let hasValueEl = false
  let hasInlineEl = false
  let formulaBuf = ''
  let valBuf = ''
  let inlineBuf = ''

  const maxRows = limits.maxRows
  const maxCols = limits.maxColumns
  const maxCells = limits.maxCells
  const maxChars = limits.maxCellChars
  const maxRawChars = maxChars * 7

  const flushCell = () => {
    /** @type {XlsxScalarValue} */
    let scalar = null
    let hasContent = false

    if (cellType === 's') {
      if (hasValueEl && valBuf.length > 0) {
        if (sharedStrings === null) {
          if (onMissingSharedStrings) onMissingSharedStrings()
          throw xlsxError(
            'ERR_XLSX_INVALID_XML',
            { sheetIndex, row: currentRowIndex, column: cellCol },
            'Worksheet references shared string without sharedStrings.xml'
          )
        }
        const idx = Number.parseInt(valBuf, 10)
        if (
          !Number.isInteger(idx) ||
          idx < 0 ||
          idx >= sharedStrings.length ||
          String(idx) !== valBuf.trim()
        ) {
          throw xlsxError(
            'ERR_XLSX_INVALID_XML',
            { sheetIndex, row: currentRowIndex, column: cellCol },
            'Shared string index out of bounds'
          )
        }
        scalar = sharedStrings[idx]
        hasContent = true
      }
    } else if (cellType === 'inlineStr') {
      if (hasInlineEl) {
        const decoded = unescapeOoxmlString(inlineBuf)
        if (decoded.length > maxChars) {
          throw xlsxError(
            'ERR_XLSX_LIMIT_EXCEEDED',
            {
              sheetIndex,
              row: currentRowIndex,
              column: cellCol,
              limit: 'maxCellChars',
            },
            'Inline string exceeds maxCellChars'
          )
        }
        scalar = decoded
        hasContent = true
      }
    } else if (cellType === 'str') {
      if (hasValueEl) {
        const decoded = unescapeOoxmlString(valBuf)
        if (decoded.length > maxChars) {
          throw xlsxError(
            'ERR_XLSX_LIMIT_EXCEEDED',
            {
              sheetIndex,
              row: currentRowIndex,
              column: cellCol,
              limit: 'maxCellChars',
            },
            'String value exceeds maxCellChars'
          )
        }
        scalar = decoded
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
          throw xlsxError(
            'ERR_XLSX_INVALID_VALUE',
            { sheetIndex, row: currentRowIndex, column: cellCol },
            'Invalid boolean cell value'
          )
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
          throw xlsxError(
            'ERR_XLSX_INVALID_VALUE',
            { sheetIndex, row: currentRowIndex, column: cellCol },
            'Invalid numeric cell value'
          )
        }
        const isDateCell =
          !rawDates &&
          cellStyleIdx >= 0 &&
          cellStyleIdx < xfIsDate.length &&
          xfIsDate[cellStyleIdx] === 1
        if (isDateCell) {
          if (!date1904 && num >= 60 && num < 61 && serial60 === 'raw') {
            scalar = num
          } else {
            scalar = excelSerialToDate(num, {
              date1904,
              serial60: serial60 === 'raw' ? 'error' : serial60,
            })
          }
        } else {
          scalar = num
        }
        hasContent = true
      }
    } else {
      throw xlsxError(
        'ERR_XLSX_INVALID_XML',
        { sheetIndex, row: currentRowIndex, column: cellCol },
        'Unsupported cell type attribute'
      )
    }

    if (!hasContent && !hasFormula) return

    let decodedFormula = ''
    if (hasFormula && formulaBuf.length > 0) {
      decodedFormula = unescapeOoxmlString(formulaBuf)
      if (decodedFormula.length > maxChars) {
        throw xlsxError(
          'ERR_XLSX_LIMIT_EXCEEDED',
          {
            sheetIndex,
            row: currentRowIndex,
            column: cellCol,
            limit: 'maxCellChars',
          },
          'Formula exceeds maxCellChars'
        )
      }
    }

    // Empty `<f/>` (e.g. shared formula follower) yields its cached value directly
    if (decodedFormula.length === 0 && !hasContent) return

    /** @type {XlsxCellValue} */
    const finalValue =
      decodedFormula.length > 0
        ? { formula: decodedFormula, value: scalar }
        : scalar

    if (cellCol > currentRowCells.length) {
      const gap = cellCol - currentRowCells.length
      if (cellBudget.count + gap + 1 > maxCells) {
        throw xlsxError(
          'ERR_XLSX_LIMIT_EXCEEDED',
          {
            sheetIndex,
            row: currentRowIndex,
            column: cellCol,
            limit: 'maxCells',
          },
          'Materialized cell count exceeds maxCells'
        )
      }
      for (let i = currentRowCells.length; i < cellCol; i++) {
        currentRowCells.push(null)
      }
      currentRowCells.push(finalValue)
      cellBudget.count += gap + 1
    } else if (cellCol === currentRowCells.length) {
      if (cellBudget.count + 1 > maxCells) {
        throw xlsxError(
          'ERR_XLSX_LIMIT_EXCEEDED',
          {
            sheetIndex,
            row: currentRowIndex,
            column: cellCol,
            limit: 'maxCells',
          },
          'Materialized cell count exceeds maxCells'
        )
      }
      currentRowCells.push(finalValue)
      cellBudget.count++
    } else {
      currentRowCells[cellCol] = finalValue
    }
  }

  /** @param {string} value */
  const appendCellText = (value) => {
    if (inValue) {
      valBuf += value
      if (valBuf.length > maxRawChars) {
        throw xlsxError(
          'ERR_XLSX_LIMIT_EXCEEDED',
          {
            sheetIndex,
            row: currentRowIndex,
            column: cellCol,
            limit: 'maxCellChars',
          },
          'Cell value exceeds maxCellChars'
        )
      }
    } else if (inText) {
      inlineBuf += value
      if (inlineBuf.length > maxRawChars) {
        throw xlsxError(
          'ERR_XLSX_LIMIT_EXCEEDED',
          {
            sheetIndex,
            row: currentRowIndex,
            column: cellCol,
            limit: 'maxCellChars',
          },
          'Inline string exceeds maxCellChars'
        )
      }
    } else if (inFormula) {
      formulaBuf += value
      if (formulaBuf.length > maxRawChars) {
        throw xlsxError(
          'ERR_XLSX_LIMIT_EXCEEDED',
          {
            sheetIndex,
            row: currentRowIndex,
            column: cellCol,
            limit: 'maxCellChars',
          },
          'Formula exceeds maxCellChars'
        )
      }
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
            return
          }
          if (local === 'f') {
            hasFormula = true
            formulaBuf = ''
            if (!selfClosing) inFormula = true
            return
          }
          if (local === 'is') {
            hasInlineEl = true
            inlineBuf = ''
            if (!selfClosing) inInlineStr = true
            return
          }
          if (inInlineStr) {
            if (local === 'rPh') {
              if (!selfClosing) phoneticDepth++
              return
            }
            if (local === 't' && phoneticDepth === 0) {
              if (!selfClosing) inText = true
            }
          }
          return
        }

        if (inRow) {
          if (local !== 'c') return
          const ref = attrs.r
          if (ref !== undefined && ref.length > 0) {
            const coords = decodeCellRef(ref)
            if (rowHadExplicitR && coords.row !== currentRowIndex) {
              throw xlsxError(
                'ERR_XLSX_INVALID_CELL_REF',
                { sheetIndex, row: currentRowIndex, column: coords.col },
                'Cell reference row does not match parent row attribute'
              )
            }
            if (!rowHadExplicitR) {
              if (coords.row <= lastRowIndex) {
                throw xlsxError(
                  'ERR_XLSX_INVALID_CELL_REF',
                  { sheetIndex, row: coords.row, column: coords.col },
                  'Worksheet row numbers must be strictly increasing'
                )
              }
              currentRowIndex = coords.row
              rowHadExplicitR = true
            }
            cellCol = coords.col
          } else {
            cellCol = lastColIndex + 1
          }
          if (cellCol < 0 || cellCol >= maxCols) {
            throw xlsxError(
              'ERR_XLSX_LIMIT_EXCEEDED',
              {
                sheetIndex,
                row: currentRowIndex,
                column: cellCol,
                limit: 'maxColumns',
              },
              'Column index exceeds maxColumns'
            )
          }
          if (currentRowIndex < 0 || currentRowIndex >= maxRows) {
            throw xlsxError(
              'ERR_XLSX_LIMIT_EXCEEDED',
              {
                sheetIndex,
                row: currentRowIndex,
                column: cellCol,
                limit: 'maxRows',
              },
              'Row index exceeds maxRows'
            )
          }
          lastColIndex = cellCol
          cellType = attrs.t ?? ''
          const sAttr = attrs.s
          cellStyleIdx = sAttr === undefined ? -1 : Number.parseInt(sAttr, 10)
          hasFormula = false
          hasValueEl = false
          hasInlineEl = false
          formulaBuf = ''
          valBuf = ''
          inlineBuf = ''

          if (!selfClosing) {
            inCell = true
          }
          return
        }

        if (inSheetData) {
          if (local !== 'row') return
          const rAttr = attrs.r
          if (rAttr !== undefined && rAttr.length > 0) {
            const parsed = parsePositiveInt(rAttr)
            if (parsed === -1) {
              throw xlsxError(
                'ERR_XLSX_INVALID_CELL_REF',
                { sheetIndex },
                'Invalid row number attribute'
              )
            }
            currentRowIndex = parsed - 1
            if (currentRowIndex <= lastRowIndex) {
              throw xlsxError(
                'ERR_XLSX_INVALID_CELL_REF',
                { sheetIndex, row: currentRowIndex },
                'Worksheet row numbers must be strictly increasing'
              )
            }
            rowHadExplicitR = true
          } else {
            currentRowIndex = lastRowIndex + 1
            rowHadExplicitR = false
          }
          if (currentRowIndex >= maxRows) {
            throw xlsxError(
              'ERR_XLSX_LIMIT_EXCEEDED',
              { sheetIndex, row: currentRowIndex, limit: 'maxRows' },
              'Row index exceeds maxRows'
            )
          }
          currentRowCells = []
          lastColIndex = -1
          if (selfClosing) {
            lastRowIndex = currentRowIndex
          } else {
            inRow = true
          }
          return
        }

        if (local === 'sheetData') {
          if (!selfClosing) inSheetData = true
          return
        }

        if (onMerge !== undefined) {
          if (local === 'mergeCells') {
            if (!selfClosing) inMergeCells = true
            return
          }
          if (inMergeCells && local === 'mergeCell') {
            const ref = attrs.ref
            if (ref !== undefined && ref.length > 0) onMerge(ref)
          }
        }
      },

      onText(value) {
        appendCellText(value)
      },

      onCdata(value) {
        appendCellText(value)
      },

      onCloseTag(name) {
        const local = localName(name)
        if (inCell) {
          if (local === 'v') {
            inValue = false
            return
          }
          if (local === 'f') {
            inFormula = false
            return
          }
          if (local === 't') {
            inText = false
            return
          }
          if (local === 'rPh' && phoneticDepth > 0) {
            phoneticDepth--
            return
          }
          if (local === 'is') {
            inInlineStr = false
            inText = false
            phoneticDepth = 0
            return
          }
          if (local === 'c') {
            inCell = false
            inValue = false
            inFormula = false
            inInlineStr = false
            inText = false
            phoneticDepth = 0
            flushCell()
          }
          return
        }

        if (inRow && local === 'row') {
          inRow = false
          lastRowIndex = currentRowIndex
          if (currentRowCells.length > 0) {
            onRow({ row: currentRowIndex, cells: currentRowCells })
          }
          currentRowCells = []
          return
        }

        if (inSheetData && local === 'sheetData') {
          inSheetData = false
          return
        }

        if (inMergeCells && local === 'mergeCells') {
          inMergeCells = false
        }
      },
    },
    {
      allowDoctype: false,
      strictChars: true,
      maxDepth: xmlLimits?.maxDepth ?? DEFAULT_XML_LIMITS.maxDepth,
      maxAttributes:
        xmlLimits?.maxAttributes ?? DEFAULT_XML_LIMITS.maxAttributes,
      maxBytes: xmlLimits?.maxBytes,
      maxNodes: xmlLimits?.maxNodes,
    }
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
        const slice =
          off === 0 && value.byteLength <= maxChunk
            ? value
            : value.subarray(off, Math.min(off + maxChunk, value.byteLength))
        scanner.write(slice)
        if (ready.length > 0) {
          const batch = ready.splice(0, ready.length)
          for (const item of batch) {
            if (includeEmptyRows && item.row > nextExpectedRow) {
              const gap = item.row - nextExpectedRow
              cellBudget.count += gap
              if (cellBudget.count > maxCells) {
                throw xlsxError(
                  'ERR_XLSX_LIMIT_EXCEEDED',
                  {
                    sheetIndex: ctx.sheetIndex,
                    row: item.row,
                    limit: 'maxCells',
                  },
                  'Sparse row gap exceeds maxCells'
                )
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
      }
    }

    scanner.end()
    if (ready.length > 0) {
      const batch = ready.splice(0, ready.length)
      for (const item of batch) {
        if (includeEmptyRows && item.row > nextExpectedRow) {
          const gap = item.row - nextExpectedRow
          cellBudget.count += gap
          if (cellBudget.count > maxCells) {
            throw xlsxError(
              'ERR_XLSX_LIMIT_EXCEEDED',
              {
                sheetIndex: ctx.sheetIndex,
                row: item.row,
                limit: 'maxCells',
              },
              'Sparse row gap exceeds maxCells'
            )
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
  } catch (err) {
    throw wrapCodecError(err)
  } finally {
    if (!completed) {
      try {
        await reader.cancel()
      } catch {
        // Ignore cancellation errors on errored streams
      }
    }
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

  /**
   * Stream rows from this worksheet in `O(row)` working memory.
   *
   * @param {XlsxSheetReadOptions} [options]
   * @returns {AsyncGenerator<XlsxStreamRow, void, void>}
   */
  async *streamRows(options) {
    const signal = options?.signal ?? this.#workbook._signal
    checkAborted(signal)

    const limits =
      options?.limits === undefined
        ? this.#workbook._limits
        : resolveXlsxLimits({ ...this.#workbook._limits, ...options.limits })
    const sharedStrings = await this.#workbook._getSharedStrings(limits, signal)

    const entryStream = this.#entry.stream({
      signal,
      codec: this.#workbook._codec,
    })

    yield* streamWorksheetXml(
      entryStream,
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
      {
        includeEmptyRows: options?.includeEmptyRows ?? false,
        signal,
      }
    )
  }

  /**
   * Internal worksheet materializer accepting an optional cross-sheet cell
   * budget counter so `readXlsx` enforces cumulative `maxCells` across sheets.
   *
   * @internal
   * @param {XlsxSheetReadOptions | undefined} options
   * @param {{ count: number } | undefined} sharedCellBudget
   * @returns {Promise<XlsxSheet>}
   */
  async _readWithBudget(options, sharedCellBudget) {
    const signal = options?.signal ?? this.#workbook._signal
    checkAborted(signal)

    const limits =
      options?.limits === undefined
        ? this.#workbook._limits
        : resolveXlsxLimits({ ...this.#workbook._limits, ...options.limits })
    const skipEmptyRows = options?.skipEmptyRows ?? false
    const sharedStrings = await this.#workbook._getSharedStrings(limits, signal)

    /** @type {XlsxCellValue[][]} */
    const rows = []
    /** @type {string[]} */
    const merges = []
    const maxChunk = limits.maxXmlChunkBytes
    const maxCells = limits.maxCells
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
          if (cellBudget.count > maxCells) {
            throw xlsxError(
              'ERR_XLSX_LIMIT_EXCEEDED',
              { sheetIndex: this.index, row: item.row, limit: 'maxCells' },
              'Sparse row gap exceeds maxCells'
            )
          }
          for (let r = nextExpectedRow; r < item.row; r++) {
            rows.push([])
          }
        }
        rows.push(item.cells)
        nextExpectedRow = item.row + 1
      },
      (ref) => merges.push(ref)
    )

    const entryStream = this.#entry.stream({
      signal,
      codec: this.#workbook._codec,
    })
    const reader = entryStream.getReader()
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
          const slice =
            off === 0 && value.byteLength <= maxChunk
              ? value
              : value.subarray(off, Math.min(off + maxChunk, value.byteLength))
          scanner.write(slice)
        }
      }
      scanner.end()
    } catch (err) {
      throw wrapCodecError(err)
    } finally {
      if (!completed) {
        try {
          await reader.cancel()
        } catch {
          // Ignore cancellation errors on errored streams
        }
      }
      reader.releaseLock()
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
   * Safe against `__proto__`, `constructor`, and `prototype` header keys.
   * Charges expanded object properties against `limits.maxCells`.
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
    const limits =
      options?.limits === undefined
        ? this.#workbook._limits
        : resolveXlsxLimits({ ...this.#workbook._limits, ...options.limits })
    const maxCells = limits.maxCells

    /** @type {Array<{ index: number, key: string }> | null} */
    let activeHeaders = null
    let materializedProps = 0

    /**
     * Build active header pairs, optionally rejecting duplicate header names.
     *
     * @param {readonly string[]} names
     * @returns {Array<{ index: number, key: string }>}
     */
    const buildActiveHeaders = (names) => {
      /** @type {Array<{ index: number, key: string }>} */
      const pairs = []
      /** @type {Set<string> | null} */
      const seen = rejectDuplicateHeaders ? new Set() : null
      for (let i = 0; i < names.length; i++) {
        const key = transformHeader ? transformHeader(names[i], i) : names[i]
        if (key === '') continue
        if (seen !== null) {
          if (seen.has(key)) {
            throw xlsxError(
              'ERR_XLSX_INVALID_VALUE',
              { sheetIndex: this.index, column: i },
              'Duplicate worksheet header column'
            )
          }
          seen.add(key)
        }
        pairs.push({ index: i, key })
      }
      return pairs
    }

    if (Array.isArray(headersOpt)) {
      activeHeaders = buildActiveHeaders(headersOpt.map((h) => String(h)))
    } else if (headersOpt !== true) {
      throw xlsxError(
        'ERR_XLSX_INVALID_OPTIONS',
        undefined,
        'headers must be true or a string array'
      )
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
        activeHeaders = buildActiveHeaders(
          item.cells.map((cell) => headerCellToString(cell))
        )
        continue
      }
      if (skipEmptyRows && isEmptyRow(item.cells)) continue

      materializedProps += activeHeaders.length
      if (materializedProps > maxCells) {
        throw xlsxError(
          'ERR_XLSX_LIMIT_EXCEEDED',
          { sheetIndex: this.index, row: item.row, limit: 'maxCells' },
          'Object row expansion exceeds maxCells'
        )
      }

      /** @type {Record<string, XlsxCellValue>} */
      const obj = nullPrototype ? Object.create(null) : {}
      for (let i = 0; i < activeHeaders.length; i++) {
        const { index, key } = activeHeaders[i]
        const val = index < item.cells.length ? item.cells[index] : null
        setSafeCellProp(obj, key, val, nullPrototype)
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
    for await (const obj of this.streamObjects(options)) {
      out.push(obj)
    }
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
   * Lazily load and cache `sharedStrings.xml` on first sheet read using
   * workbook-level limits/signal so concurrent callers with stricter limits or
   * per-call cancellation never poison or block sibling reads.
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
      const p = parseSharedStringsStream(
        entry.stream({ signal: this._signal, codec: this._codec }),
        this._limits,
        this._xmlLimits,
        this._signal
      ).catch((err) => {
        this.#sharedStringsPromise = null
        throw err
      })
      this.#sharedStringsPromise = p
    }
    const table = await raceAbort(this.#sharedStringsPromise, signal)
    if (table.strings.length > limits.maxSharedStrings) {
      throw xlsxError(
        'ERR_XLSX_LIMIT_EXCEEDED',
        { limit: 'maxSharedStrings' },
        'Shared strings count exceeds maxSharedStrings'
      )
    }
    if (table.maxCharLen > limits.maxCellChars) {
      throw xlsxError(
        'ERR_XLSX_LIMIT_EXCEEDED',
        { limit: 'maxCellChars' },
        'Shared string length exceeds maxCellChars'
      )
    }
    return table.strings
  }

  /**
   * Look up a worksheet handle by 0-based index or exact name.
   *
   * @param {XlsxSheetSelector} selector
   * @returns {XlsxSheetHandle | undefined}
   */
  getSheet(selector) {
    if (typeof selector === 'number') {
      if (!Number.isInteger(selector) || selector < 0) return undefined
      return this.sheets[selector]
    }
    if (typeof selector === 'string') {
      return this.#byName.get(selector)
    }
    return undefined
  }

  /**
   * Resolve a required sheet selector or throw `ERR_XLSX_SHEET_NOT_FOUND`.
   *
   * @param {XlsxSheetSelector} selector
   * @returns {XlsxSheetHandle}
   */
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

  /**
   * Selectively read a single worksheet by 0-based index or exact name.
   *
   * @param {XlsxSheetSelector} selector
   * @param {XlsxSheetReadOptions} [options]
   * @returns {Promise<XlsxSheet>}
   */
  readSheet(selector, options) {
    return this.#requireSheet(selector).read(options)
  }

  /**
   * Stream rows from a single worksheet (defaults to sheet `0`).
   *
   * @param {XlsxSheetSelector} [selector]
   * @param {XlsxSheetReadOptions} [options]
   * @returns {AsyncGenerator<XlsxStreamRow, void, void>}
   */
  streamRows(selector, options) {
    return this.#requireSheet(selector ?? 0).streamRows(options)
  }

  /**
   * Read a single worksheet as header-keyed objects (defaults to sheet `0`).
   *
   * @param {XlsxSheetSelector} [selector]
   * @param {Omit<XlsxReadObjectsOptions, 'sheet'>} [options]
   * @returns {Promise<Record<string, XlsxCellValue>[]>}
   */
  readObjects(selector, options) {
    return this.#requireSheet(selector ?? 0).readObjects(options)
  }

  /**
   * Stream a single worksheet as header-keyed objects (defaults to sheet `0`).
   *
   * @param {XlsxSheetSelector} [selector]
   * @param {Omit<XlsxReadObjectsOptions, 'sheet'>} [options]
   * @returns {AsyncGenerator<Record<string, XlsxCellValue>, void, void>}
   */
  streamObjects(selector, options) {
    return this.#requireSheet(selector ?? 0).streamObjects(options)
  }
}

/**
 * Look up a ZIP entry strictly by normalized path, trying exact match first.
 *
 * @param {ZipArchive} archive
 * @param {string} targetPath
 * @returns {ZipEntry | undefined}
 */
function findEntry(archive, targetPath) {
  return archive.get(targetPath)
}

/**
 * Open an OOXML `.xlsx` archive via central-directory random access (`openZip`).
 *
 * Only decompresses package metadata (`_rels/.rels`, `workbook.xml`,
 * `workbook.xml.rels`, and optional `styles.xml`). Worksheets and
 * `sharedStrings.xml` are decompressed lazily and selectively only when read.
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

  // 1. Resolve workbook strictly through `_rels/.rels`
  const rootRelsEntry = findEntry(archive, '_rels/.rels')
  if (rootRelsEntry === undefined) {
    throw xlsxError(
      'ERR_XLSX_INVALID_ARCHIVE',
      undefined,
      'Missing _rels/.rels in XLSX archive'
    )
  }
  let rootRelsBytes
  try {
    rootRelsBytes = await rootRelsEntry.bytes({ signal, codec })
  } catch (err) {
    throw wrapCodecError(err)
  }
  const rootRels = parseRelationshipsXml(rootRelsBytes, xmlLimits)
  const workbookPath = findWorkbookTarget(rootRels.list)

  // 2. Read workbook.xml & its relationships part
  const workbookEntry = findEntry(archive, workbookPath)
  if (workbookEntry === undefined) {
    throw xlsxError(
      'ERR_XLSX_INVALID_ARCHIVE',
      undefined,
      'Workbook part referenced by _rels/.rels not found'
    )
  }
  const wbRelsPath = relsPathForPart(workbookPath)
  const wbRelsEntry = findEntry(archive, wbRelsPath)
  if (wbRelsEntry === undefined) {
    throw xlsxError(
      'ERR_XLSX_INVALID_ARCHIVE',
      undefined,
      'Missing workbook relationships part'
    )
  }

  let workbookBytes
  let wbRelsBytes
  try {
    workbookBytes = await workbookEntry.bytes({ signal, codec })
    wbRelsBytes = await wbRelsEntry.bytes({ signal, codec })
  } catch (err) {
    throw wrapCodecError(err)
  }

  const wbMeta = parseWorkbookXml(workbookBytes, limits, xmlLimits)
  const wbRels = parseRelationshipsXml(wbRelsBytes, xmlLimits)

  // 3. Resolve sheets strictly via workbook.xml.rels
  /** @type {Array<{ name: string, index: number, state: XlsxSheetState, path: string, entry: ZipEntry }>} */
  const sheetInfos = []
  for (let i = 0; i < wbMeta.sheets.length; i++) {
    const s = wbMeta.sheets[i]
    const rel = wbRels.byId.get(s.rId)
    if (rel === undefined) {
      throw xlsxError(
        'ERR_XLSX_INVALID_RELATIONSHIP',
        { sheetIndex: i },
        'Worksheet relationship id not found in workbook.xml.rels'
      )
    }
    if (!isWorksheetRelType(rel.type)) {
      // Skip non-worksheet tabs (e.g. chartsheets) after validating their target path
      resolveOoxmlTarget(workbookPath, rel.target, rel.targetMode)
      continue
    }
    const targetPath = resolveOoxmlTarget(
      workbookPath,
      rel.target,
      rel.targetMode
    )
    const entry = findEntry(archive, targetPath)
    if (entry === undefined) {
      throw xlsxError(
        'ERR_XLSX_INVALID_ARCHIVE',
        { sheetIndex: i },
        'Worksheet part referenced by workbook.xml.rels not found'
      )
    }
    sheetInfos.push({
      name: s.name,
      index: sheetInfos.length,
      state: s.state,
      path: targetPath,
      entry,
    })
  }

  // 4. Resolve optional styles.xml & sharedStrings.xml strictly via workbook.xml.rels
  /** @type {ZipEntry | undefined} */
  let stylesEntry
  /** @type {ZipEntry | undefined} */
  let sharedStringsEntry
  for (const rel of wbRels.list) {
    if (isStylesRelType(rel.type) && stylesEntry === undefined) {
      const stylesPath = resolveOoxmlTarget(
        workbookPath,
        rel.target,
        rel.targetMode
      )
      stylesEntry = findEntry(archive, stylesPath)
    } else if (
      isSharedStringsRelType(rel.type) &&
      sharedStringsEntry === undefined
    ) {
      const ssPath = resolveOoxmlTarget(
        workbookPath,
        rel.target,
        rel.targetMode
      )
      sharedStringsEntry = findEntry(archive, ssPath)
    }
  }

  let xfIsDate = new Uint8Array(0)
  if (stylesEntry !== undefined) {
    let stylesBytes
    try {
      stylesBytes = await stylesEntry.bytes({ signal, codec })
    } catch (err) {
      throw wrapCodecError(err)
    }
    xfIsDate = parseStylesXml(stylesBytes, limits, xmlLimits).xfIsDate
  }

  return new XlsxWorkbookHandle({
    date1904: wbMeta.date1904,
    sheetInfos,
    sharedStringsEntry,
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
 * Read an OOXML `.xlsx` workbook into memory.
 *
 * When `options.sheets` is supplied (by 0-based index or exact name), only
 * those worksheets are decompressed — untouched sheets are skipped completely.
 *
 * @param {XlsxReadSource} source
 * @param {XlsxReadOptions} [options]
 * @returns {Promise<XlsxWorkbook>}
 */
export async function readXlsx(source, options) {
  const wb = await openXlsx(source, options)
  const skipEmptyRows = options?.skipEmptyRows ?? false
  const selectors = options?.sheets

  /** @type {XlsxSheet[]} */
  const sheets = []
  const cellBudget = { count: 0 }
  if (selectors === undefined) {
    for (const handle of wb.sheets) {
      sheets.push(await handle._readWithBudget({ skipEmptyRows }, cellBudget))
    }
  } else {
    for (const sel of selectors) {
      const handle = wb.getSheet(sel)
      if (handle === undefined) {
        throw xlsxError(
          'ERR_XLSX_SHEET_NOT_FOUND',
          typeof sel === 'number' ? { sheetIndex: sel } : undefined
        )
      }
      sheets.push(await handle._readWithBudget({ skipEmptyRows }, cellBudget))
    }
  }

  return {
    date1904: wb.date1904,
    sheets,
  }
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
  const selector = options?.sheet ?? 0
  yield* wb.streamRows(selector, {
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
  const selector = options?.sheet ?? 0
  return wb.readObjects(selector, options)
}

export { XlsxError }
