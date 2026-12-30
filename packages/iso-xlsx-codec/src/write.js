/**
 * Metadata-first buffered (`writeXlsx`) and true `O(row)` streaming
 * (`streamXlsx`, `createXlsxWriteStream`, `XlsxStreamWriter`) OOXML `.xlsx`
 * writer composing `iso-zip-codec/writer`.
 *
 * All modes emit package metadata (`[Content_Types].xml`, `_rels/.rels`,
 * `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, `xl/styles.xml`, and
 * optional `xl/sharedStrings.xml`) BEFORE `xl/worksheets/sheetN.xml`.
 *
 * Ordinary JS strings (including strings starting with `=`, `+`, `-`, `@`)
 * ALWAYS serialize as literal string cells (`inlineStr` / `sharedStrings`),
 * never `<f>` formula elements.
 *
 * @module
 */

import { streamZip, ZipWriter, zip } from 'iso-zip-codec/writer'
import {
  CT_RELS,
  CT_SHARED_STRINGS,
  CT_STYLES,
  CT_WORKBOOK,
  CT_WORKSHEET,
  EXCEL_MAX_COLUMNS,
  EXCEL_MAX_ROWS,
  NS_CONTENT_TYPES,
  NS_OFFICE_RELS,
  NS_PACKAGE_RELS,
  NS_SPREADSHEETML,
  REL_OFFICE_DOC,
  REL_SHARED_STRINGS,
  REL_STYLES,
  REL_WORKSHEET,
  UTF8_ENCODER,
} from './constants.js'
import {
  encodeCellRef,
  escapeOoxmlAttr,
  escapeOoxmlText,
  needsXmlSpacePreserve,
  normalizeRangeRef,
  validateSheetName,
} from './coords.js'
import { dateToExcelSerial } from './dates.js'
import {
  checkAborted,
  createCancelController,
  raceAbort,
  resolveXlsxLimits,
  wrapCodecError,
  XlsxError,
  xlsxError,
} from './errors.js'
import {
  STREAM_STYLE_DATE,
  STREAM_STYLE_DATETIME,
  STREAMING_STYLES_XML,
  StyleRegistry,
} from './styles.js'

/**
 * @import { ZipInputEntry } from 'iso-zip-codec/types'
 * @import {
 *   XlsxCellInput,
 *   XlsxCellStyle,
 *   XlsxColumnSpec,
 *   XlsxFreezePane,
 *   XlsxLimits,
 *   XlsxMergeRange,
 *   XlsxRowInput,
 *   XlsxStreamSheetInput,
 *   XlsxStreamSheetSpec,
 *   XlsxStreamWriterOptions,
 *   XlsxWorkbookInput,
 *   XlsxWriteOptions,
 *   XlsxWriteStreamOptions,
 * } from './types.js'
 */

const DEFAULT_CHUNK_CHARS = 32_768
const MS_PER_DAY = 86_400_000

/**
 * Validate a list of worksheet specs: non-empty, bounded by `maxSheets`,
 * valid Excel sheet names, and case-insensitive unique across the workbook.
 *
 * @param {readonly { name: string }[]} sheets
 * @param {XlsxLimits} limits
 */
function validateWorkbookSheets(sheets, limits) {
  if (!Array.isArray(sheets) || sheets.length === 0) {
    throw xlsxError(
      'ERR_XLSX_INVALID_OPTIONS',
      undefined,
      'Workbook must contain at least one worksheet'
    )
  }
  if (sheets.length > limits.maxSheets) {
    throw xlsxError(
      'ERR_XLSX_LIMIT_EXCEEDED',
      { limit: 'maxSheets' },
      'Worksheet count exceeds maxSheets'
    )
  }
  /** @type {Set<string>} */
  const seen = new Set()
  for (let i = 0; i < sheets.length; i++) {
    const s = sheets[i]
    if (typeof s !== 'object' || s === null) {
      throw xlsxError(
        'ERR_XLSX_INVALID_OPTIONS',
        { sheetIndex: i },
        'Worksheet definition must be an object'
      )
    }
    validateSheetName(s.name, i)
    const lower = s.name.toLowerCase()
    if (seen.has(lower)) {
      throw xlsxError(
        'ERR_XLSX_INVALID_SHEET_NAME',
        { sheetIndex: i },
        'Duplicate worksheet name (case-insensitive)'
      )
    }
    seen.add(lower)
  }
}

/**
 * Build `[Content_Types].xml`.
 *
 * @param {number} sheetCount
 * @param {boolean} hasSharedStrings
 * @returns {string}
 */
function buildContentTypesXml(sheetCount, hasSharedStrings) {
  let xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="${NS_CONTENT_TYPES}">` +
    `<Default Extension="rels" ContentType="${CT_RELS}"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="${CT_WORKBOOK}"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="${CT_STYLES}"/>`
  if (hasSharedStrings) {
    xml += `<Override PartName="/xl/sharedStrings.xml" ContentType="${CT_SHARED_STRINGS}"/>`
  }
  for (let i = 1; i <= sheetCount; i++) {
    xml += `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="${CT_WORKSHEET}"/>`
  }
  xml += '</Types>'
  return xml
}

/**
 * Build root `_rels/.rels`.
 *
 * @returns {string}
 */
function buildRootRelsXml() {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="${NS_PACKAGE_RELS}">` +
    `<Relationship Id="rId1" Type="${REL_OFFICE_DOC}" Target="xl/workbook.xml"/>` +
    `</Relationships>`
  )
}

/**
 * Build `xl/workbook.xml`.
 *
 * @param {readonly { name: string }[]} sheets
 * @param {boolean} date1904
 * @returns {string}
 */
function buildWorkbookXml(sheets, date1904) {
  let xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="${NS_SPREADSHEETML}" xmlns:r="${NS_OFFICE_RELS}">`
  if (date1904) {
    xml += '<workbookPr date1904="1"/>'
  }
  xml += '<sheets>'
  for (let i = 0; i < sheets.length; i++) {
    const id = i + 1
    xml += `<sheet name="${escapeOoxmlAttr(sheets[i].name)}" sheetId="${id}" r:id="rId${id}"/>`
  }
  xml += '</sheets></workbook>'
  return xml
}

/**
 * Build `xl/_rels/workbook.xml.rels`.
 *
 * @param {number} sheetCount
 * @param {boolean} hasSharedStrings
 * @returns {string}
 */
function buildWorkbookRelsXml(sheetCount, hasSharedStrings) {
  let xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="${NS_PACKAGE_RELS}">`
  for (let i = 1; i <= sheetCount; i++) {
    xml += `<Relationship Id="rId${i}" Type="${REL_WORKSHEET}" Target="worksheets/sheet${i}.xml"/>`
  }
  const stylesId = sheetCount + 1
  xml += `<Relationship Id="rId${stylesId}" Type="${REL_STYLES}" Target="styles.xml"/>`
  if (hasSharedStrings) {
    const ssId = sheetCount + 2
    xml += `<Relationship Id="rId${ssId}" Type="${REL_SHARED_STRINGS}" Target="sharedStrings.xml"/>`
  }
  xml += '</Relationships>'
  return xml
}

/**
 * Build `<sheetViews>` XML for a frozen pane configuration.
 *
 * @param {XlsxFreezePane | undefined} freeze
 * @param {boolean} isFirstSheet
 * @returns {string}
 */
function buildSheetViewsXml(freeze, isFirstSheet) {
  if (freeze === undefined) return ''
  const rows = freeze.rows ?? 0
  const cols = freeze.columns ?? 0
  if (
    !Number.isInteger(rows) ||
    rows < 0 ||
    rows >= EXCEL_MAX_ROWS ||
    !Number.isInteger(cols) ||
    cols < 0 ||
    cols >= EXCEL_MAX_COLUMNS
  ) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Invalid freeze pane row/column counts'
    )
  }
  if (rows === 0 && cols === 0) return ''

  const topLeft = encodeCellRef(rows, cols)
  let paneAttrs = ''
  if (cols > 0) paneAttrs += ` xSplit="${cols}"`
  if (rows > 0) paneAttrs += ` ySplit="${rows}"`
  const activePane =
    rows > 0 && cols > 0 ? 'bottomRight' : rows > 0 ? 'bottomLeft' : 'topRight'
  paneAttrs += ` topLeftCell="${topLeft}" activePane="${activePane}" state="frozen"`

  const tabSelected = isFirstSheet ? ' tabSelected="1"' : ''
  return (
    `<sheetViews><sheetView${tabSelected} workbookViewId="0">` +
    `<pane${paneAttrs}/>` +
    `<selection pane="${activePane}" activeCell="${topLeft}" sqref="${topLeft}"/>` +
    `</sheetView></sheetViews>`
  )
}

/**
 * Build `<cols>` XML for column width/visibility definitions.
 *
 * @param {readonly XlsxColumnSpec[] | undefined} columns
 * @returns {string}
 */
function buildColsXml(columns) {
  if (columns === undefined || columns.length === 0) return ''
  /** @type {Set<number>} */
  const seen = new Set()
  /** @type {Array<{ idx: number, xml: string }>} */
  const resolved = []
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i]
    if (col === undefined || col === null) continue
    const idx = col.index ?? i
    if (!Number.isInteger(idx) || idx < 0 || idx >= EXCEL_MAX_COLUMNS) {
      throw xlsxError(
        'ERR_XLSX_INVALID_VALUE',
        { column: typeof idx === 'number' ? idx : undefined },
        'Column spec index out of bounds'
      )
    }
    if (seen.has(idx)) {
      throw xlsxError(
        'ERR_XLSX_INVALID_VALUE',
        { column: idx },
        'Duplicate column specification index'
      )
    }
    seen.add(idx)
    let attrs = `min="${idx + 1}" max="${idx + 1}"`
    let hasAttr = false
    if (col.width !== undefined) {
      if (
        typeof col.width !== 'number' ||
        !Number.isFinite(col.width) ||
        col.width < 0
      ) {
        throw xlsxError(
          'ERR_XLSX_INVALID_VALUE',
          { column: idx },
          'Column width must be a non-negative finite number'
        )
      }
      attrs += ` width="${col.width}" customWidth="1"`
      hasAttr = true
    }
    if (col.hidden) {
      attrs += ' hidden="1"'
      hasAttr = true
    }
    if (hasAttr) resolved.push({ idx, xml: `<col ${attrs}/>` })
  }
  if (resolved.length === 0) return ''
  resolved.sort((a, b) => a.idx - b.idx)
  let inner = ''
  for (let i = 0; i < resolved.length; i++) inner += resolved[i].xml
  return `<cols>${inner}</cols>`
}

/**
 * Build worksheet XML prefix up through `<sheetData>`.
 *
 * @param {{ columns?: readonly XlsxColumnSpec[], freeze?: XlsxFreezePane }} spec
 * @param {boolean} isFirstSheet
 * @returns {string}
 */
function buildSheetPrefixXml(spec, isFirstSheet) {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="${NS_SPREADSHEETML}">` +
    buildSheetViewsXml(spec.freeze, isFirstSheet) +
    buildColsXml(spec.columns) +
    `<sheetData>`
  )
}

/**
 * Build worksheet XML suffix starting from `</sheetData>`.
 *
 * @param {readonly (string | XlsxMergeRange)[] | undefined} merges
 * @param {string | undefined} autoFilter
 * @returns {string}
 */
function buildSheetSuffixXml(merges, autoFilter) {
  let xml = '</sheetData>'
  if (autoFilter !== undefined && autoFilter.length > 0) {
    xml += `<autoFilter ref="${normalizeRangeRef(autoFilter)}"/>`
  }
  if (merges !== undefined && merges.length > 0) {
    xml += `<mergeCells count="${merges.length}">`
    for (const m of merges) {
      xml += `<mergeCell ref="${normalizeRangeRef(m)}"/>`
    }
    xml += '</mergeCells>'
  }
  xml += '</worksheet>'
  return xml
}

/**
 * Build `xl/sharedStrings.xml` from deduplicated strings.
 *
 * @param {readonly string[]} strings
 * @param {number} totalCount
 * @returns {string}
 */
function buildSharedStringsXml(strings, totalCount) {
  let xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<sst xmlns="${NS_SPREADSHEETML}" count="${totalCount}" uniqueCount="${strings.length}">`
  for (let i = 0; i < strings.length; i++) {
    const raw = strings[i]
    const escaped = escapeOoxmlText(raw)
    if (needsXmlSpacePreserve(raw)) {
      xml += `<si><t xml:space="preserve">${escaped}</t></si>`
    } else {
      xml += `<si><t>${escaped}</t></si>`
    }
  }
  xml += '</sst>'
  return xml
}

/**
 * Validate an Excel error cell literal string (must start with `#`).
 *
 * @param {string} errStr
 * @param {number} sheetIndex
 * @param {number} row
 * @param {number} col
 * @returns {string}
 */
function validateExcelError(errStr, sheetIndex, row, col) {
  if (
    typeof errStr !== 'string' ||
    errStr.length < 2 ||
    errStr.length > 64 ||
    errStr.charCodeAt(0) !== 35
  ) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      { sheetIndex, row, column: col },
      'Excel error cell must start with "#"'
    )
  }
  return errStr
}

/**
 * Shared strings interner for buffered `writeXlsx({ sharedStrings: true })`.
 */
class SharedStringTable {
  /** @type {Map<string, number>} */
  #map = new Map()
  /** @type {string[]} */
  strings = []
  totalCount = 0
  /** @type {number} */
  #maxSharedStrings

  /** @param {number} maxSharedStrings */
  constructor(maxSharedStrings) {
    this.#maxSharedStrings = maxSharedStrings
  }

  /**
   * @param {string} str
   * @returns {number}
   */
  intern(str) {
    this.totalCount++
    const existing = this.#map.get(str)
    if (existing !== undefined) return existing
    if (this.strings.length >= this.#maxSharedStrings) {
      throw xlsxError(
        'ERR_XLSX_LIMIT_EXCEEDED',
        { limit: 'maxSharedStrings' },
        'Shared string count exceeds maxSharedStrings'
      )
    }
    const idx = this.strings.length
    this.#map.set(str, idx)
    this.strings.push(str)
    return idx
  }
}

/**
 * Check if a `Date` falls exactly on UTC midnight.
 *
 * @param {Date} date
 * @returns {boolean}
 */
function isUtcMidnight(date) {
  const ms = date.getTime()
  return ((ms % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY === 0
}

/**
 * Serialize a single cell into OOXML `<c ...>...</c>`, returning `''` for
 * unstyled blank cells.
 *
 * @param {number} sheetIndex
 * @param {number} rowIndex
 * @param {number} colIndex
 * @param {XlsxCellInput} input
 * @param {{
 *   date1904: boolean
 *   maxCellChars: number
 *   styleRegistry: StyleRegistry | null
 *   sharedStrings: SharedStringTable | null
 *   streaming: boolean
 * }} ctx
 * @returns {string}
 */
function serializeCellXml(sheetIndex, rowIndex, colIndex, input, ctx) {
  if (input === null || input === undefined) return ''

  /** @type {unknown} */
  let value = input
  /** @type {XlsxCellStyle | undefined} */
  let style
  let isFormula = false
  let formulaStr = ''
  let isError = false
  let errorStr = ''

  if (typeof input === 'object' && !(input instanceof Date)) {
    if ('formula' in input) {
      isFormula = true
      formulaStr = input.formula
      value = input.value ?? null
      style = input.style
    } else if ('error' in input) {
      isError = true
      errorStr = input.error
      style = 'style' in input ? input.style : undefined
    } else if ('value' in input) {
      value = input.value
      style = input.style
      if (
        typeof value === 'object' &&
        value !== null &&
        !(value instanceof Date)
      ) {
        if ('formula' in value) {
          isFormula = true
          formulaStr = /** @type {{ formula: string, value?: unknown }} */ (
            value
          ).formula
          value =
            /** @type {{ formula: string, value?: unknown }} */ (value).value ??
            null
        } else if ('error' in value) {
          isError = true
          errorStr = /** @type {{ error: string }} */ (value).error
        }
      }
    } else {
      throw xlsxError(
        'ERR_XLSX_INVALID_VALUE',
        { sheetIndex, row: rowIndex, column: colIndex },
        'Unsupported cell object shape'
      )
    }
  }

  if (style !== undefined && ctx.streaming) {
    throw xlsxError(
      'ERR_XLSX_UNSUPPORTED',
      { sheetIndex, row: rowIndex, column: colIndex },
      'Custom cell styles are only supported in buffered writeXlsx'
    )
  }

  const ref = encodeCellRef(rowIndex, colIndex)
  let styleIdx = 0
  if (style !== undefined && ctx.styleRegistry !== null) {
    const defaultDateFmt =
      value instanceof Date
        ? isUtcMidnight(value)
          ? 'yyyy-mm-dd'
          : 'yyyy-mm-dd hh:mm:ss'
        : undefined
    styleIdx = ctx.styleRegistry.register(style, defaultDateFmt)
  }

  // Formula cell
  if (isFormula) {
    if (typeof formulaStr !== 'string') {
      throw xlsxError(
        'ERR_XLSX_INVALID_VALUE',
        { sheetIndex, row: rowIndex, column: colIndex },
        'Formula must be a string'
      )
    }
    const cleanFormula = formulaStr.startsWith('=')
      ? formulaStr.slice(1)
      : formulaStr
    if (cleanFormula.length === 0) {
      throw xlsxError(
        'ERR_XLSX_INVALID_VALUE',
        { sheetIndex, row: rowIndex, column: colIndex },
        'Formula string cannot be empty'
      )
    }
    if (cleanFormula.length > ctx.maxCellChars) {
      throw xlsxError(
        'ERR_XLSX_LIMIT_EXCEEDED',
        { sheetIndex, row: rowIndex, column: colIndex, limit: 'maxCellChars' },
        'Formula exceeds maxCellChars'
      )
    }

    let typeAttr = ''
    let cachedXml = ''
    if (value !== null && value !== undefined) {
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
          throw xlsxError(
            'ERR_XLSX_INVALID_VALUE',
            { sheetIndex, row: rowIndex, column: colIndex },
            'Numeric value must be finite'
          )
        }
        cachedXml = `<v>${Object.is(value, -0) ? 0 : value}</v>`
      } else if (typeof value === 'string') {
        if (value.length > ctx.maxCellChars) {
          throw xlsxError(
            'ERR_XLSX_LIMIT_EXCEEDED',
            {
              sheetIndex,
              row: rowIndex,
              column: colIndex,
              limit: 'maxCellChars',
            },
            'Formula cached string exceeds maxCellChars'
          )
        }
        typeAttr = ' t="str"'
        cachedXml = `<v>${escapeOoxmlText(value)}</v>`
      } else if (typeof value === 'boolean') {
        typeAttr = ' t="b"'
        cachedXml = `<v>${value ? 1 : 0}</v>`
      } else if (value instanceof Date) {
        const serial = dateToExcelSerial(value, { date1904: ctx.date1904 })
        if (styleIdx === 0) {
          styleIdx = ctx.streaming
            ? isUtcMidnight(value)
              ? STREAM_STYLE_DATE
              : STREAM_STYLE_DATETIME
            : isUtcMidnight(value)
              ? /** @type {StyleRegistry} */ (ctx.styleRegistry).dateXfIndex
              : /** @type {StyleRegistry} */ (ctx.styleRegistry).dateTimeXfIndex
        }
        cachedXml = `<v>${serial}</v>`
      } else if (typeof value === 'object' && 'error' in value) {
        const errLit = validateExcelError(
          /** @type {{ error: string }} */ (value).error,
          sheetIndex,
          rowIndex,
          colIndex
        )
        typeAttr = ' t="e"'
        cachedXml = `<v>${escapeOoxmlText(errLit)}</v>`
      } else {
        throw xlsxError(
          'ERR_XLSX_INVALID_VALUE',
          { sheetIndex, row: rowIndex, column: colIndex },
          'Unsupported formula cached value type'
        )
      }
    }

    const sAttr = styleIdx > 0 ? ` s="${styleIdx}"` : ''
    return `<c r="${ref}"${sAttr}${typeAttr}><f>${escapeOoxmlText(cleanFormula)}</f>${cachedXml}</c>`
  }

  // Error cell
  if (isError) {
    const errLit = validateExcelError(errorStr, sheetIndex, rowIndex, colIndex)
    const sAttr = styleIdx > 0 ? ` s="${styleIdx}"` : ''
    return `<c r="${ref}"${sAttr} t="e"><v>${escapeOoxmlText(errLit)}</v></c>`
  }

  // Blank styled cell
  if (value === null || value === undefined) {
    return styleIdx > 0 ? `<c r="${ref}" s="${styleIdx}"/>` : ''
  }

  // Literal string (NEVER serialized as `<f>`, even when starting with `=`)
  if (typeof value === 'string') {
    if (value.length > ctx.maxCellChars) {
      throw xlsxError(
        'ERR_XLSX_LIMIT_EXCEEDED',
        { sheetIndex, row: rowIndex, column: colIndex, limit: 'maxCellChars' },
        'Cell string exceeds maxCellChars'
      )
    }
    const sAttr = styleIdx > 0 ? ` s="${styleIdx}"` : ''
    if (ctx.sharedStrings !== null) {
      const ssIdx = ctx.sharedStrings.intern(value)
      return `<c r="${ref}"${sAttr} t="s"><v>${ssIdx}</v></c>`
    }
    const escaped = escapeOoxmlText(value)
    if (needsXmlSpacePreserve(value)) {
      return `<c r="${ref}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${escaped}</t></is></c>`
    }
    return `<c r="${ref}"${sAttr} t="inlineStr"><is><t>${escaped}</t></is></c>`
  }

  // Number
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw xlsxError(
        'ERR_XLSX_INVALID_VALUE',
        { sheetIndex, row: rowIndex, column: colIndex },
        'Numeric cell value must be finite'
      )
    }
    const sAttr = styleIdx > 0 ? ` s="${styleIdx}"` : ''
    return `<c r="${ref}"${sAttr}><v>${Object.is(value, -0) ? 0 : value}</v></c>`
  }

  // Boolean
  if (typeof value === 'boolean') {
    const sAttr = styleIdx > 0 ? ` s="${styleIdx}"` : ''
    return `<c r="${ref}"${sAttr} t="b"><v>${value ? 1 : 0}</v></c>`
  }

  // Date
  if (value instanceof Date) {
    const serial = dateToExcelSerial(value, { date1904: ctx.date1904 })
    if (styleIdx === 0) {
      styleIdx = ctx.streaming
        ? isUtcMidnight(value)
          ? STREAM_STYLE_DATE
          : STREAM_STYLE_DATETIME
        : isUtcMidnight(value)
          ? /** @type {StyleRegistry} */ (ctx.styleRegistry).dateXfIndex
          : /** @type {StyleRegistry} */ (ctx.styleRegistry).dateTimeXfIndex
    }
    return `<c r="${ref}" s="${styleIdx}"><v>${serial}</v></c>`
  }

  throw xlsxError(
    'ERR_XLSX_INVALID_VALUE',
    { sheetIndex, row: rowIndex, column: colIndex },
    'Unsupported cell value type'
  )
}

/**
 * Serialize a single row into `<row r="N">...</row>` (or `''` if completely empty).
 *
 * @param {number} sheetIndex
 * @param {number} rowIndex
 * @param {XlsxRowInput} row
 * @param {{
 *   date1904: boolean
 *   maxColumns: number
 *   maxCellChars: number
 *   maxCells: number
 *   totalCells: { count: number }
 *   styleRegistry: StyleRegistry | null
 *   sharedStrings: SharedStringTable | null
 *   streaming: boolean
 * }} ctx
 * @returns {string}
 */
function serializeRowXml(sheetIndex, rowIndex, row, ctx) {
  if (!Array.isArray(row)) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      { sheetIndex, row: rowIndex },
      'Row must be an array of cell values'
    )
  }
  const len = row.length
  if (len > ctx.maxColumns) {
    throw xlsxError(
      'ERR_XLSX_LIMIT_EXCEEDED',
      { sheetIndex, row: rowIndex, column: len, limit: 'maxColumns' },
      'Row column count exceeds maxColumns'
    )
  }
  if (len === 0) return ''

  let cellsXml = ''
  for (let col = 0; col < len; col++) {
    const cellXml = serializeCellXml(sheetIndex, rowIndex, col, row[col], ctx)
    if (cellXml.length > 0) {
      ctx.totalCells.count++
      if (ctx.totalCells.count > ctx.maxCells) {
        throw xlsxError(
          'ERR_XLSX_LIMIT_EXCEEDED',
          { sheetIndex, row: rowIndex, column: col, limit: 'maxCells' },
          'Total cell count exceeds maxCells'
        )
      }
      cellsXml += cellXml
    }
  }
  if (cellsXml.length === 0) return ''
  return `<row r="${rowIndex + 1}">${cellsXml}</row>`
}

/**
 * Build a complete `.xlsx` workbook in memory and return it as a plain
 * `Uint8Array<ArrayBuffer>`.
 *
 * Emits all metadata entries (`[Content_Types].xml`, `_rels/.rels`,
 * `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, `xl/styles.xml`, and
 * optional `xl/sharedStrings.xml`) BEFORE `xl/worksheets/sheetN.xml`.
 *
 * @param {XlsxWorkbookInput} workbook
 * @param {XlsxWriteOptions} [options]
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function writeXlsx(workbook, options) {
  const signal = options?.signal
  checkAborted(signal)

  if (typeof workbook !== 'object' || workbook === null) {
    throw xlsxError(
      'ERR_XLSX_INVALID_OPTIONS',
      undefined,
      'workbook must be an object'
    )
  }

  const limits = resolveXlsxLimits(options?.limits)
  validateWorkbookSheets(workbook.sheets, limits)

  const date1904 = options?.date1904 ?? workbook.date1904 ?? false
  const useSharedStrings = options?.sharedStrings ?? false
  const method = options?.method ?? 'deflate'

  const styleRegistry = new StyleRegistry(limits.maxStyles)
  const sharedStrings = useSharedStrings
    ? new SharedStringTable(limits.maxSharedStrings)
    : null
  const totalCells = { count: 0 }

  /** @type {Uint8Array[]} */
  const sheetPayloads = []

  for (let sIdx = 0; sIdx < workbook.sheets.length; sIdx++) {
    checkAborted(signal)
    const sheet = workbook.sheets[sIdx]
    const parts = [buildSheetPrefixXml(sheet, sIdx === 0)]

    let rowIndex = 0
    for (const row of sheet.rows) {
      if (rowIndex >= limits.maxRows) {
        throw xlsxError(
          'ERR_XLSX_LIMIT_EXCEEDED',
          { sheetIndex: sIdx, row: rowIndex, limit: 'maxRows' },
          'Row count exceeds maxRows'
        )
      }
      const rowXml = serializeRowXml(sIdx, rowIndex, row, {
        date1904,
        maxColumns: limits.maxColumns,
        maxCellChars: limits.maxCellChars,
        maxCells: limits.maxCells,
        totalCells,
        styleRegistry,
        sharedStrings,
        streaming: false,
      })
      if (rowXml.length > 0) parts.push(rowXml)
      rowIndex++
    }

    parts.push(buildSheetSuffixXml(sheet.merges, sheet.autoFilter))
    sheetPayloads.push(UTF8_ENCODER.encode(parts.join('')))
  }

  const hasSharedStrings =
    sharedStrings !== null && sharedStrings.strings.length > 0
  const sheetCount = workbook.sheets.length

  /** @type {ZipInputEntry[]} */
  const entries = [
    {
      name: '[Content_Types].xml',
      data: UTF8_ENCODER.encode(
        buildContentTypesXml(sheetCount, hasSharedStrings)
      ),
      method,
    },
    {
      name: '_rels/.rels',
      data: UTF8_ENCODER.encode(buildRootRelsXml()),
      method,
    },
    {
      name: 'xl/workbook.xml',
      data: UTF8_ENCODER.encode(buildWorkbookXml(workbook.sheets, date1904)),
      method,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: UTF8_ENCODER.encode(
        buildWorkbookRelsXml(sheetCount, hasSharedStrings)
      ),
      method,
    },
    {
      name: 'xl/styles.xml',
      data: UTF8_ENCODER.encode(styleRegistry.toXml()),
      method,
    },
  ]

  if (hasSharedStrings && sharedStrings !== null) {
    entries.push({
      name: 'xl/sharedStrings.xml',
      data: UTF8_ENCODER.encode(
        buildSharedStringsXml(sharedStrings.strings, sharedStrings.totalCount)
      ),
      method,
    })
  }

  for (let i = 0; i < sheetPayloads.length; i++) {
    entries.push({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: sheetPayloads[i],
      method,
    })
  }

  try {
    return await zip(entries, {
      method,
      codec: options?.codec,
      defaultLastModified: options?.defaultLastModified,
      signal,
    })
  } catch (err) {
    throw wrapCodecError(err)
  }
}

/**
 * Iterate sync iterable, async iterable, or `ReadableStream` of rows with
 * proper cancellation cleanup on early exit.
 *
 * @param {Iterable<XlsxRowInput> | AsyncIterable<XlsxRowInput> | ReadableStream<XlsxRowInput>} source
 * @param {AbortSignal | undefined} signal
 * @returns {AsyncGenerator<XlsxRowInput, void, void>}
 */
async function* iterateRowsSource(source, signal) {
  if (typeof source !== 'object' || source === null) {
    throw xlsxError(
      'ERR_XLSX_INVALID_OPTIONS',
      undefined,
      'Sheet rows must be an Iterable, AsyncIterable, or ReadableStream'
    )
  }

  if ('getReader' in source && typeof source.getReader === 'function') {
    const reader = /** @type {ReadableStream<XlsxRowInput>} */ (
      source
    ).getReader()
    let completed = false
    try {
      while (true) {
        checkAborted(signal)
        const { done, value } = await raceAbort(reader.read(), signal)
        if (done) {
          completed = true
          break
        }
        yield value
      }
    } finally {
      if (!completed) {
        try {
          await reader.cancel()
        } catch {
          // Ignore cancel errors
        }
      }
      reader.releaseLock()
    }
    return
  }

  if (Symbol.asyncIterator in source) {
    const iter = /** @type {AsyncIterable<XlsxRowInput>} */ (source)[
      Symbol.asyncIterator
    ]()
    let completed = false
    try {
      while (true) {
        checkAborted(signal)
        const { done, value } = await raceAbort(iter.next(), signal)
        if (done) {
          completed = true
          break
        }
        yield value
      }
    } finally {
      if (!completed && typeof iter.return === 'function') {
        try {
          await iter.return()
        } catch {
          // Ignore cleanup errors
        }
      }
    }
    return
  }

  if (Symbol.iterator in source) {
    for (const row of /** @type {Iterable<XlsxRowInput>} */ (source)) {
      checkAborted(signal)
      yield row
    }
    return
  }

  throw xlsxError(
    'ERR_XLSX_INVALID_OPTIONS',
    undefined,
    'Sheet rows must be an Iterable, AsyncIterable, or ReadableStream'
  )
}

/**
 * Stream a single worksheet's XML chunks as `Uint8Array` in `O(row)` memory.
 *
 * @param {XlsxStreamSheetInput} sheet
 * @param {number} sheetIndex
 * @param {string} prefixXml
 * @param {{
 *   date1904: boolean
 *   limits: XlsxLimits
 *   totalCells: { count: number }
 *   chunkSize: number
 *   signal?: AbortSignal
 * }} opts
 * @returns {AsyncGenerator<Uint8Array, void, void>}
 */
async function* streamSheetXmlChunks(sheet, sheetIndex, prefixXml, opts) {
  const { date1904, limits, totalCells, chunkSize, signal } = opts
  let buf = prefixXml
  let rowIndex = 0

  const rowCtx = {
    date1904,
    maxColumns: limits.maxColumns,
    maxCellChars: limits.maxCellChars,
    maxCells: limits.maxCells,
    totalCells,
    styleRegistry: null,
    sharedStrings: null,
    streaming: true,
  }

  for await (const row of iterateRowsSource(sheet.rows, signal)) {
    if (rowIndex >= limits.maxRows) {
      throw xlsxError(
        'ERR_XLSX_LIMIT_EXCEEDED',
        { sheetIndex, row: rowIndex, limit: 'maxRows' },
        'Row count exceeds maxRows'
      )
    }
    const rowXml = serializeRowXml(sheetIndex, rowIndex, row, rowCtx)
    if (rowXml.length > 0) {
      buf += rowXml
      if (buf.length >= chunkSize) {
        yield UTF8_ENCODER.encode(buf)
        buf = ''
      }
    }
    rowIndex++
  }

  buf += '</sheetData></worksheet>'
  yield UTF8_ENCODER.encode(buf)
}

/**
 * Stream a multi-sheet `.xlsx` archive as a Web `ReadableStream<Uint8Array>`
 * in true `O(row)` working memory.
 *
 * Emits metadata entries (`[Content_Types].xml`, `_rels/.rels`,
 * `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, `xl/styles.xml`) BEFORE
 * worksheet entries, using inline strings (`inlineStr`) and bit-3 ZIP data
 * descriptors without `<dimension>` or `sharedStrings.xml`.
 *
 * @param {readonly XlsxStreamSheetInput[]} sheets
 * @param {Omit<XlsxWriteOptions, 'sharedStrings'> & { chunkSize?: number }} [options]
 * @returns {ReadableStream<Uint8Array<ArrayBuffer>>}
 */
export function streamXlsx(sheets, options) {
  const signal = options?.signal
  checkAborted(signal)

  const limits = resolveXlsxLimits(options?.limits)
  validateWorkbookSheets(sheets, limits)

  const date1904 = options?.date1904 ?? false
  const method = options?.method ?? 'deflate'
  const chunkSize = options?.chunkSize ?? DEFAULT_CHUNK_CHARS
  if (!Number.isInteger(chunkSize) || chunkSize < 256) {
    throw xlsxError(
      'ERR_XLSX_INVALID_OPTIONS',
      undefined,
      'chunkSize must be an integer >= 256'
    )
  }

  const sheetCount = sheets.length
  // Validate freeze panes and column definitions eagerly before starting the ZIP stream
  const sheetPrefixes = sheets.map((s, i) => buildSheetPrefixXml(s, i === 0))
  const totalCells = { count: 0 }

  /** @type {ZipInputEntry[]} */
  const entries = [
    {
      name: '[Content_Types].xml',
      data: UTF8_ENCODER.encode(buildContentTypesXml(sheetCount, false)),
      method,
    },
    {
      name: '_rels/.rels',
      data: UTF8_ENCODER.encode(buildRootRelsXml()),
      method,
    },
    {
      name: 'xl/workbook.xml',
      data: UTF8_ENCODER.encode(buildWorkbookXml(sheets, date1904)),
      method,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: UTF8_ENCODER.encode(buildWorkbookRelsXml(sheetCount, false)),
      method,
    },
    {
      name: 'xl/styles.xml',
      data: UTF8_ENCODER.encode(STREAMING_STYLES_XML),
      method,
    },
  ]

  const cancelCtrl = createCancelController(signal)
  const combinedSignal = cancelCtrl.signal

  for (let i = 0; i < sheetCount; i++) {
    entries.push({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: streamSheetXmlChunks(sheets[i], i, sheetPrefixes[i], {
        date1904,
        limits,
        totalCells,
        chunkSize,
        signal: combinedSignal,
      }),
      method,
    })
  }

  const zipReadable = streamZip(entries, {
    method,
    codec: options?.codec,
    defaultLastModified: options?.defaultLastModified,
    signal: combinedSignal,
  })

  const reader = zipReadable.getReader()
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            cancelCtrl.dispose()
            reader.releaseLock()
            controller.close()
            return
          }
          controller.enqueue(value)
        } catch (err) {
          cancelCtrl.dispose()
          reader.releaseLock()
          controller.error(wrapCodecError(err))
        }
      },
      async cancel(reason) {
        cancelCtrl.abort(reason)
        cancelCtrl.dispose()
        try {
          await reader.cancel(reason)
        } catch {
          // Ignore cancel errors on already-errored stream
        } finally {
          reader.releaseLock()
        }
      },
    },
    { highWaterMark: 1 }
  )
}

/**
 * Create a 1-slot backpressured byte channel bridging imperative `push()` calls
 * into a pull-driven `ReadableStream<Uint8Array>` for `ZipWriter`.
 */
function createByteChannel() {
  /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
  let controller = null
  /** @type {((err?: unknown) => void) | null} */
  let pullWaiter = null
  let closed = false
  let canceled = false
  /** @type {unknown} */
  let errorReason = null

  /** @param {unknown} [err] */
  const settle = (err) => {
    const w = pullWaiter
    pullWaiter = null
    if (w) w(err)
  }

  const readable = new ReadableStream(
    {
      start(c) {
        controller = c
      },
      pull() {
        settle(undefined)
      },
      cancel(reason) {
        canceled = true
        errorReason =
          reason ?? xlsxError('ERR_XLSX_ABORTED', undefined, 'Stream cancelled')
        settle(errorReason)
      },
    },
    { highWaterMark: 1 }
  )

  return {
    readable,
    /** @param {Uint8Array} chunk */
    async push(chunk) {
      if (errorReason !== null) throw wrapCodecError(errorReason)
      if (closed || canceled || !controller) {
        throw xlsxError('ERR_XLSX_INVALID_STATE', undefined, 'Channel closed')
      }
      controller.enqueue(chunk)
      if (controller.desiredSize !== null && controller.desiredSize <= 0) {
        await new Promise((resolve, reject) => {
          if (errorReason !== null) {
            reject(wrapCodecError(errorReason))
            return
          }
          pullWaiter = (err) =>
            err === undefined ? resolve(undefined) : reject(wrapCodecError(err))
        })
      }
    },
    close() {
      if (closed || canceled) return
      closed = true
      settle(undefined)
      try {
        controller?.close()
      } catch {
        // Already closed
      }
    },
    /** @param {unknown} err */
    abort(err) {
      if (errorReason === null) errorReason = err
      closed = true
      settle(err)
      if (!canceled) {
        try {
          controller?.error(err)
        } catch {
          // Already errored/closed
        }
      }
    },
  }
}

/**
 * Incremental `O(row)` streaming OOXML `.xlsx` writer.
 *
 * Predeclares sheet names in its constructor so all package metadata entries
 * are emitted to the ZIP stream BEFORE any worksheet XML, while rows stream
 * incrementally with full Web Streams backpressure.
 */
export class XlsxStreamWriter {
  /** @readonly @type {ReadableStream<Uint8Array<ArrayBuffer>>} */
  readable
  /** @type {ZipWriter} */
  #zipWriter
  /** @type {readonly XlsxStreamSheetSpec[]} */
  #sheets
  /** @type {string[]} */
  #sheetPrefixes
  /** @type {XlsxLimits} */
  #limits
  /** @type {boolean} */
  #date1904
  /** @type {'store' | 'deflate' | 0 | 8} */
  #method
  /** @type {number} */
  #chunkSize
  /** @type {AbortSignal | undefined} */
  #signal
  /** @type {{ count: number }} */
  #totalCells = { count: 0 }

  #started = false
  #busy = false
  #closed = false
  #aborted = false
  #sheetIndex = -1
  #rowIndex = 0
  #buf = ''
  /** @type {ReturnType<typeof createByteChannel> | null} */
  #channel = null
  /** @type {Promise<void> | null} */
  #sheetAddPromise = null

  /**
   * @param {XlsxStreamWriterOptions} [options]
   */
  constructor(options) {
    const signal = options?.signal
    checkAborted(signal)

    const limits = resolveXlsxLimits(options?.limits)
    const sheets = options?.sheets ?? [{ name: 'Sheet1' }]
    validateWorkbookSheets(sheets, limits)

    // Eagerly validate freeze panes & column specs before constructing streams
    const sheetPrefixes = sheets.map((s, i) => buildSheetPrefixXml(s, i === 0))

    const chunkSize = options?.chunkSize ?? DEFAULT_CHUNK_CHARS
    if (!Number.isInteger(chunkSize) || chunkSize < 256) {
      throw xlsxError(
        'ERR_XLSX_INVALID_OPTIONS',
        undefined,
        'chunkSize must be an integer >= 256'
      )
    }

    this.#sheets = sheets
    this.#sheetPrefixes = sheetPrefixes
    this.#limits = limits
    this.#date1904 = options?.date1904 ?? false
    this.#method = options?.method ?? 'deflate'
    this.#chunkSize = chunkSize
    this.#signal = signal

    this.#zipWriter = new ZipWriter({
      method: this.#method,
      codec: options?.codec,
      defaultLastModified: options?.defaultLastModified,
      signal,
    })

    // Wrap ZipWriter.readable so stream errors always surface as XlsxError
    const zipReader = this.#zipWriter.readable.getReader()
    this.readable = new ReadableStream(
      {
        async pull(controller) {
          try {
            const { done, value } = await zipReader.read()
            if (done) {
              zipReader.releaseLock()
              controller.close()
              return
            }
            controller.enqueue(value)
          } catch (err) {
            zipReader.releaseLock()
            controller.error(wrapCodecError(err))
          }
        },
        async cancel(reason) {
          try {
            await zipReader.cancel(reason)
          } catch {
            // Ignore cancel errors on already-errored stream
          } finally {
            zipReader.releaseLock()
          }
        },
      },
      { highWaterMark: 1 }
    )
  }

  /**
   * Enforce exclusive access across async writer operations.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async #runExclusive(fn) {
    if (this.#busy) {
      throw xlsxError(
        'ERR_XLSX_INVALID_STATE',
        undefined,
        'Concurrent write operation in progress'
      )
    }
    this.#busy = true
    try {
      return await fn()
    } finally {
      this.#busy = false
    }
  }

  /**
   * Emit metadata entries first and open worksheet 0.
   */
  async #ensureStarted() {
    if (this.#started) return
    this.#started = true
    const sheetCount = this.#sheets.length
    try {
      await this.#zipWriter.add({
        name: '[Content_Types].xml',
        data: UTF8_ENCODER.encode(buildContentTypesXml(sheetCount, false)),
        method: this.#method,
      })
      await this.#zipWriter.add({
        name: '_rels/.rels',
        data: UTF8_ENCODER.encode(buildRootRelsXml()),
        method: this.#method,
      })
      await this.#zipWriter.add({
        name: 'xl/workbook.xml',
        data: UTF8_ENCODER.encode(
          buildWorkbookXml(this.#sheets, this.#date1904)
        ),
        method: this.#method,
      })
      await this.#zipWriter.add({
        name: 'xl/_rels/workbook.xml.rels',
        data: UTF8_ENCODER.encode(buildWorkbookRelsXml(sheetCount, false)),
        method: this.#method,
      })
      await this.#zipWriter.add({
        name: 'xl/styles.xml',
        data: UTF8_ENCODER.encode(STREAMING_STYLES_XML),
        method: this.#method,
      })
      this.#openSheet(0)
    } catch (err) {
      const wrapped = wrapCodecError(err)
      this.abort(wrapped)
      throw wrapped
    }
  }

  /**
   * Start streaming entry `xl/worksheets/sheet{idx+1}.xml`.
   *
   * @param {number} idx
   */
  #openSheet(idx) {
    this.#sheetIndex = idx
    this.#rowIndex = 0
    this.#buf = this.#sheetPrefixes[idx]
    const ch = createByteChannel()
    this.#channel = ch
    this.#sheetAddPromise = this.#zipWriter.add({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: ch.readable,
      method: this.#method,
    })
    // Prevent unhandled rejection if caller aborts before nextSheet/close
    this.#sheetAddPromise.catch(() => {
      // Handled when sheet finishes or writer aborts
    })
  }

  /**
   * Finish the currently active worksheet entry.
   */
  async #finishCurrentSheet() {
    if (this.#channel === null) return
    const ch = this.#channel
    const addPromise = this.#sheetAddPromise
    this.#channel = null
    this.#sheetAddPromise = null

    this.#buf += '</sheetData></worksheet>'
    const tail = UTF8_ENCODER.encode(this.#buf)
    this.#buf = ''
    try {
      await ch.push(tail)
      ch.close()
      if (addPromise !== null) await addPromise
    } catch (err) {
      const wrapped = wrapCodecError(err)
      this.abort(wrapped)
      throw wrapped
    }
  }

  /**
   * Internal unlocked row writer invoked under `#runExclusive`.
   *
   * @param {XlsxRowInput} row
   * @returns {Promise<void>}
   */
  async #writeRowLocked(row) {
    checkAborted(this.#signal)
    if (this.#closed || this.#aborted) {
      throw xlsxError(
        'ERR_XLSX_INVALID_STATE',
        undefined,
        'Cannot writeRow after writer is closed or aborted'
      )
    }
    await this.#ensureStarted()

    if (this.#rowIndex >= this.#limits.maxRows) {
      const err = xlsxError(
        'ERR_XLSX_LIMIT_EXCEEDED',
        { sheetIndex: this.#sheetIndex, row: this.#rowIndex, limit: 'maxRows' },
        'Row count exceeds maxRows'
      )
      this.abort(err)
      throw err
    }

    let rowXml
    try {
      rowXml = serializeRowXml(this.#sheetIndex, this.#rowIndex, row, {
        date1904: this.#date1904,
        maxColumns: this.#limits.maxColumns,
        maxCellChars: this.#limits.maxCellChars,
        maxCells: this.#limits.maxCells,
        totalCells: this.#totalCells,
        styleRegistry: null,
        sharedStrings: null,
        streaming: true,
      })
    } catch (err) {
      this.abort(err)
      throw err
    }

    this.#rowIndex++
    if (rowXml.length > 0) {
      this.#buf += rowXml
      if (this.#buf.length >= this.#chunkSize && this.#channel !== null) {
        const bytes = UTF8_ENCODER.encode(this.#buf)
        this.#buf = ''
        try {
          await this.#channel.push(bytes)
        } catch (err) {
          const wrapped = wrapCodecError(err)
          this.abort(wrapped)
          throw wrapped
        }
      }
    }
  }

  /**
   * Append a single row to the active worksheet, honoring downstream
   * backpressure.
   *
   * @param {XlsxRowInput} row
   * @returns {Promise<void>}
   */
  writeRow(row) {
    return this.#runExclusive(() => this.#writeRowLocked(row))
  }

  /**
   * Append multiple rows to the active worksheet.
   *
   * @param {Iterable<XlsxRowInput> | AsyncIterable<XlsxRowInput>} rows
   * @returns {Promise<void>}
   */
  writeRows(rows) {
    return this.#runExclusive(async () => {
      for await (const row of iterateRowsSource(rows, this.#signal)) {
        await this.#writeRowLocked(row)
      }
    })
  }

  /**
   * Close the current worksheet and advance to the next predeclared sheet.
   *
   * @returns {Promise<void>}
   */
  nextSheet() {
    return this.#runExclusive(async () => {
      checkAborted(this.#signal)
      if (this.#closed || this.#aborted) {
        throw xlsxError(
          'ERR_XLSX_INVALID_STATE',
          undefined,
          'Cannot advance sheet after writer is closed or aborted'
        )
      }
      await this.#ensureStarted()
      if (this.#sheetIndex + 1 >= this.#sheets.length) {
        const err = xlsxError(
          'ERR_XLSX_INVALID_STATE',
          { sheetIndex: this.#sheetIndex + 1 },
          'No more predeclared worksheets'
        )
        this.abort(err)
        throw err
      }
      await this.#finishCurrentSheet()
      try {
        this.#openSheet(this.#sheetIndex + 1)
      } catch (err) {
        const wrapped = wrapCodecError(err)
        this.abort(wrapped)
        throw wrapped
      }
    })
  }

  /**
   * Finalize any remaining worksheets and close the underlying ZIP archive.
   *
   * @returns {Promise<void>}
   */
  close() {
    return this.#runExclusive(async () => {
      if (this.#closed) return
      if (this.#aborted) {
        throw xlsxError(
          'ERR_XLSX_INVALID_STATE',
          undefined,
          'Cannot close aborted writer'
        )
      }
      await this.#ensureStarted()
      await this.#finishCurrentSheet()

      // Emit valid empty XML for any remaining predeclared sheets
      for (let idx = this.#sheetIndex + 1; idx < this.#sheets.length; idx++) {
        this.#openSheet(idx)
        await this.#finishCurrentSheet()
      }

      this.#closed = true
      try {
        await this.#zipWriter.close()
      } catch (err) {
        throw wrapCodecError(err)
      }
    })
  }

  /**
   * Abort writing and error `this.readable`.
   *
   * @param {unknown} [reason]
   */
  abort(reason) {
    if (this.#aborted) return
    this.#aborted = true
    const err =
      reason === undefined
        ? xlsxError('ERR_XLSX_ABORTED')
        : XlsxError.is(reason)
          ? reason
          : xlsxError('ERR_XLSX_ABORTED', { cause: reason })
    this.#channel?.abort(err)
    this.#channel = null
    this.#zipWriter.abort(err)
  }
}

/**
 * Create a backpressured Web `ReadableWritablePair<Uint8Array, XlsxRowInput>`
 * (compatible with `ReadableStream.prototype.pipeThrough`) that streams a
 * single-sheet `.xlsx` archive in `O(row)` working memory.
 *
 * @param {XlsxWriteStreamOptions} [options]
 * @returns {ReadableWritablePair<Uint8Array<ArrayBuffer>, XlsxRowInput>}
 */
export function createXlsxWriteStream(options) {
  const writer = new XlsxStreamWriter({
    ...options,
    sheets: [
      {
        name: options?.sheetName ?? 'Sheet1',
        columns: options?.columns,
        freeze: options?.freeze,
      },
    ],
  })

  return {
    readable: writer.readable,
    writable: new WritableStream({
      write: (row) => writer.writeRow(row),
      close: () => writer.close(),
      abort: (reason) => writer.abort(reason),
    }),
  }
}

export { XlsxError }
