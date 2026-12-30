/**
 * Metadata-first buffered (`writeXlsx`) and true `O(row)` streaming
 * (`streamXlsx`, `createXlsxWriteStream`, `XlsxStreamWriter`) OOXML `.xlsx`
 * writer composing `iso-zip-codec/writer` (zero XML parser dependency).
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
  resolveXlsxLimits,
  wrapCodecError,
  XlsxError,
  xlsxError,
} from './errors.js'
import {
  createCancelController,
  createPushChannel,
  iterateSource,
  noop,
  wrapReadable,
} from './stream.js'
import {
  STREAM_STYLE_DATE,
  STREAM_STYLE_DATETIME,
  STREAMING_STYLES_XML,
  StyleRegistry,
} from './styles.js'

/**
 * @import { ZipCompressionMethodInput, ZipInputEntry } from 'iso-zip-codec/types'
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

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const DEFAULT_CHUNK_CHARS = 32_768
const MS_PER_DAY = 86_400_000

/**
 * Validate worksheet specs: non-empty, `<= maxSheets`, valid unique names.
 *
 * @param {readonly { name: string }[]} sheets
 * @param {XlsxLimits} limits
 */
function validateWorkbookSheets(sheets, limits) {
  if (!Array.isArray(sheets) || sheets.length === 0) {
    throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
  }
  if (sheets.length > limits.maxSheets) {
    throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxSheets' })
  }
  const seen = new Set()
  for (let i = 0; i < sheets.length; i++) {
    const s = sheets[i]
    if (typeof s !== 'object' || s === null) {
      throw xlsxError('ERR_XLSX_INVALID_OPTIONS', { sheetIndex: i })
    }
    validateSheetName(s.name, i)
    const lower = s.name.toLowerCase()
    if (seen.has(lower)) {
      throw xlsxError('ERR_XLSX_INVALID_SHEET_NAME', { sheetIndex: i })
    }
    seen.add(lower)
  }
}

/**
 * Build metadata-first ZIP entries emitted before `xl/worksheets/sheetN.xml`.
 *
 * @param {readonly { name: string }[]} sheets
 * @param {boolean} date1904
 * @param {ZipCompressionMethodInput} method
 * @param {string} stylesXml
 * @param {SharedStringTable | null} sharedStrings
 * @returns {ZipInputEntry[]}
 */
function buildMetadataEntries(
  sheets,
  date1904,
  method,
  stylesXml,
  sharedStrings
) {
  const n = sheets.length
  const hasSs = sharedStrings !== null && sharedStrings.strings.length > 0

  let ct =
    `${XML_DECL}<Types xmlns="${NS_CONTENT_TYPES}">` +
    `<Default Extension="rels" ContentType="${CT_RELS}"/>` +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    `<Override PartName="/xl/workbook.xml" ContentType="${CT_WORKBOOK}"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="${CT_STYLES}"/>`
  if (hasSs) {
    ct += `<Override PartName="/xl/sharedStrings.xml" ContentType="${CT_SHARED_STRINGS}"/>`
  }

  let wb =
    `${XML_DECL}<workbook xmlns="${NS_SPREADSHEETML}" xmlns:r="${NS_OFFICE_RELS}">` +
    (date1904 ? '<workbookPr date1904="1"/>' : '') +
    '<sheets>'

  let wbRels = `${XML_DECL}<Relationships xmlns="${NS_PACKAGE_RELS}">`

  for (let i = 0; i < n; i++) {
    const id = i + 1
    ct += `<Override PartName="/xl/worksheets/sheet${id}.xml" ContentType="${CT_WORKSHEET}"/>`
    wb += `<sheet name="${escapeOoxmlAttr(sheets[i].name)}" sheetId="${id}" r:id="rId${id}"/>`
    wbRels += `<Relationship Id="rId${id}" Type="${REL_WORKSHEET}" Target="worksheets/sheet${id}.xml"/>`
  }
  ct += '</Types>'
  wb += '</sheets></workbook>'
  wbRels += `<Relationship Id="rId${n + 1}" Type="${REL_STYLES}" Target="styles.xml"/>`
  if (hasSs) {
    wbRels += `<Relationship Id="rId${n + 2}" Type="${REL_SHARED_STRINGS}" Target="sharedStrings.xml"/>`
  }
  wbRels += '</Relationships>'

  const rootRels =
    `${XML_DECL}<Relationships xmlns="${NS_PACKAGE_RELS}">` +
    `<Relationship Id="rId1" Type="${REL_OFFICE_DOC}" Target="xl/workbook.xml"/>` +
    '</Relationships>'

  /** @type {ZipInputEntry[]} */
  const entries = [
    { name: '[Content_Types].xml', data: UTF8_ENCODER.encode(ct), method },
    { name: '_rels/.rels', data: UTF8_ENCODER.encode(rootRels), method },
    { name: 'xl/workbook.xml', data: UTF8_ENCODER.encode(wb), method },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: UTF8_ENCODER.encode(wbRels),
      method,
    },
    { name: 'xl/styles.xml', data: UTF8_ENCODER.encode(stylesXml), method },
  ]
  if (hasSs && sharedStrings !== null) {
    entries.push({
      name: 'xl/sharedStrings.xml',
      data: UTF8_ENCODER.encode(sharedStrings.toXml()),
      method,
    })
  }
  return entries
}

/**
 * Build `<sheetViews>` + `<cols>` + `<sheetData>` worksheet prefix XML.
 *
 * @param {{ columns?: readonly XlsxColumnSpec[], freeze?: XlsxFreezePane }} spec
 * @param {boolean} isFirstSheet
 * @returns {string}
 */
function buildSheetPrefixXml(spec, isFirstSheet) {
  let views = ''
  if (spec.freeze !== undefined) {
    const rows = spec.freeze.rows ?? 0
    const cols = spec.freeze.columns ?? 0
    if (
      !Number.isInteger(rows) ||
      rows < 0 ||
      rows >= EXCEL_MAX_ROWS ||
      !Number.isInteger(cols) ||
      cols < 0 ||
      cols >= EXCEL_MAX_COLUMNS
    ) {
      throw xlsxError('ERR_XLSX_INVALID_VALUE')
    }
    if (rows > 0 || cols > 0) {
      const topLeft = encodeCellRef(rows, cols)
      const pane =
        rows > 0 && cols > 0
          ? 'bottomRight'
          : rows > 0
            ? 'bottomLeft'
            : 'topRight'
      views =
        `<sheetViews><sheetView${isFirstSheet ? ' tabSelected="1"' : ''} workbookViewId="0">` +
        `<pane${cols > 0 ? ` xSplit="${cols}"` : ''}${rows > 0 ? ` ySplit="${rows}"` : ''} topLeftCell="${topLeft}" activePane="${pane}" state="frozen"/>` +
        `<selection pane="${pane}" activeCell="${topLeft}" sqref="${topLeft}"/>` +
        '</sheetView></sheetViews>'
    }
  }

  let colsXml = ''
  if (spec.columns !== undefined && spec.columns.length > 0) {
    const seen = new Set()
    /** @type {Array<{ idx: number, xml: string }>} */
    const resolved = []
    for (let i = 0; i < spec.columns.length; i++) {
      const col = spec.columns[i]
      if (col === undefined || col === null) continue
      const idx = col.index ?? i
      if (!Number.isInteger(idx) || idx < 0 || idx >= EXCEL_MAX_COLUMNS) {
        throw xlsxError('ERR_XLSX_INVALID_VALUE', {
          column: typeof idx === 'number' ? idx : undefined,
        })
      }
      if (seen.has(idx)) {
        throw xlsxError('ERR_XLSX_INVALID_VALUE', { column: idx })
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
          throw xlsxError('ERR_XLSX_INVALID_VALUE', { column: idx })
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
    if (resolved.length > 0) {
      resolved.sort((a, b) => a.idx - b.idx)
      colsXml = `<cols>${resolved.map((c) => c.xml).join('')}</cols>`
    }
  }

  return `${XML_DECL}<worksheet xmlns="${NS_SPREADSHEETML}">${views}${colsXml}<sheetData>`
}

/**
 * Build worksheet suffix XML (`</sheetData>` + optional `<autoFilter>` + `<mergeCells>`).
 *
 * @param {readonly (string | XlsxMergeRange)[] | undefined} merges
 * @param {string | undefined} autoFilter
 * @returns {string}
 */
function buildSheetSuffixXml(merges, autoFilter) {
  let xml = '</sheetData>'
  if (autoFilter) xml += `<autoFilter ref="${normalizeRangeRef(autoFilter)}"/>`
  if (merges !== undefined && merges.length > 0) {
    xml += `<mergeCells count="${merges.length}">`
    for (const m of merges) xml += `<mergeCell ref="${normalizeRangeRef(m)}"/>`
    xml += '</mergeCells>'
  }
  return `${xml}</worksheet>`
}

/** Shared strings interner for buffered `writeXlsx({ sharedStrings: true })`. */
class SharedStringTable {
  /** @type {Map<string, number>} */
  #map = new Map()
  /** @type {string[]} */
  strings = []
  totalCount = 0
  /** @type {number} */
  #max

  /** @param {number} max */
  constructor(max) {
    this.#max = max
  }

  /** @param {string} str */
  intern(str) {
    this.totalCount++
    const existing = this.#map.get(str)
    if (existing !== undefined) return existing
    if (this.strings.length >= this.#max) {
      throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxSharedStrings' })
    }
    const idx = this.strings.length
    this.#map.set(str, idx)
    this.strings.push(str)
    return idx
  }

  /** @returns {string} */
  toXml() {
    let xml = `${XML_DECL}<sst xmlns="${NS_SPREADSHEETML}" count="${this.totalCount}" uniqueCount="${this.strings.length}">`
    for (let i = 0; i < this.strings.length; i++) {
      const raw = this.strings[i]
      const sp = needsXmlSpacePreserve(raw) ? ' xml:space="preserve"' : ''
      xml += `<si><t${sp}>${escapeOoxmlText(raw)}</t></si>`
    }
    return `${xml}</sst>`
  }
}

/** @param {Date} date */
function isUtcMidnight(date) {
  const ms = date.getTime()
  return ((ms % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY === 0
}

/**
 * @param {Date} date
 * @param {{ streaming: boolean, styleRegistry: StyleRegistry | null }} ctx
 */
function defaultDateStyleIndex(date, ctx) {
  const midnight = isUtcMidnight(date)
  if (ctx.streaming) return midnight ? STREAM_STYLE_DATE : STREAM_STYLE_DATETIME
  const reg = /** @type {StyleRegistry} */ (ctx.styleRegistry)
  return midnight ? reg.dateXfIndex : reg.dateTimeXfIndex
}

/** @param {number} sheetIndex @param {number} row @param {number} column */
function failCellValue(sheetIndex, row, column) {
  return xlsxError('ERR_XLSX_INVALID_VALUE', { sheetIndex, row, column })
}

/** @param {number} sheetIndex @param {number} row @param {number} column */
function failCellChars(sheetIndex, row, column) {
  return xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
    sheetIndex,
    row,
    column,
    limit: 'maxCellChars',
  })
}

/**
 * @param {string} errStr
 * @param {number} sheetIndex
 * @param {number} row
 * @param {number} col
 */
function checkErrLiteral(errStr, sheetIndex, row, col) {
  if (
    typeof errStr !== 'string' ||
    errStr.length < 2 ||
    errStr.length > 64 ||
    errStr.charCodeAt(0) !== 35
  ) {
    throw failCellValue(sheetIndex, row, col)
  }
  return errStr
}

/**
 * Serialize a single cell into OOXML `<c ...>...</c>`.
 * Ordinary JS strings always serialize as literal strings, never `<f>`.
 *
 * @param {number} sheetIndex
 * @param {number} row
 * @param {number} col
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
function serializeCellXml(sheetIndex, row, col, input, ctx) {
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
          formulaStr = /** @type {{ formula: string }} */ (value).formula
          value = /** @type {{ value?: unknown }} */ (value).value ?? null
        } else if ('error' in value) {
          isError = true
          errorStr = /** @type {{ error: string }} */ (value).error
        }
      }
    } else {
      throw failCellValue(sheetIndex, row, col)
    }
  }

  if (style !== undefined && ctx.streaming) {
    throw xlsxError('ERR_XLSX_UNSUPPORTED', { sheetIndex, row, column: col })
  }

  const ref = encodeCellRef(row, col)
  let styleIdx =
    style !== undefined && ctx.styleRegistry !== null
      ? ctx.styleRegistry.register(
          style,
          value instanceof Date
            ? isUtcMidnight(value)
              ? 'yyyy-mm-dd'
              : 'yyyy-mm-dd hh:mm:ss'
            : undefined
        )
      : 0

  if (isFormula) {
    if (typeof formulaStr !== 'string') {
      throw failCellValue(sheetIndex, row, col)
    }
    const clean = formulaStr.startsWith('=') ? formulaStr.slice(1) : formulaStr
    if (clean.length === 0) throw failCellValue(sheetIndex, row, col)
    if (clean.length > ctx.maxCellChars) {
      throw failCellChars(sheetIndex, row, col)
    }
    let typeAttr = ''
    let cachedXml = ''
    if (value !== null && value !== undefined) {
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw failCellValue(sheetIndex, row, col)
        cachedXml = `<v>${Object.is(value, -0) ? 0 : value}</v>`
      } else if (typeof value === 'string') {
        if (value.length > ctx.maxCellChars) {
          throw failCellChars(sheetIndex, row, col)
        }
        typeAttr = ' t="str"'
        cachedXml = `<v>${escapeOoxmlText(value)}</v>`
      } else if (typeof value === 'boolean') {
        typeAttr = ' t="b"'
        cachedXml = `<v>${value ? 1 : 0}</v>`
      } else if (value instanceof Date) {
        const serial = dateToExcelSerial(value, { date1904: ctx.date1904 })
        if (styleIdx === 0) styleIdx = defaultDateStyleIndex(value, ctx)
        cachedXml = `<v>${serial}</v>`
      } else if (typeof value === 'object' && 'error' in value) {
        typeAttr = ' t="e"'
        cachedXml = `<v>${escapeOoxmlText(checkErrLiteral(/** @type {{ error: string }} */ (value).error, sheetIndex, row, col))}</v>`
      } else {
        throw failCellValue(sheetIndex, row, col)
      }
    }
    const sAttr = styleIdx > 0 ? ` s="${styleIdx}"` : ''
    return `<c r="${ref}"${sAttr}${typeAttr}><f>${escapeOoxmlText(clean)}</f>${cachedXml}</c>`
  }

  const sAttr = styleIdx > 0 ? ` s="${styleIdx}"` : ''
  if (isError) {
    return `<c r="${ref}"${sAttr} t="e"><v>${escapeOoxmlText(checkErrLiteral(errorStr, sheetIndex, row, col))}</v></c>`
  }
  if (value === null || value === undefined) {
    return styleIdx > 0 ? `<c r="${ref}" s="${styleIdx}"/>` : ''
  }
  if (typeof value === 'string') {
    if (value.length > ctx.maxCellChars) {
      throw failCellChars(sheetIndex, row, col)
    }
    if (ctx.sharedStrings !== null) {
      return `<c r="${ref}"${sAttr} t="s"><v>${ctx.sharedStrings.intern(value)}</v></c>`
    }
    const sp = needsXmlSpacePreserve(value) ? ' xml:space="preserve"' : ''
    return `<c r="${ref}"${sAttr} t="inlineStr"><is><t${sp}>${escapeOoxmlText(value)}</t></is></c>`
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw failCellValue(sheetIndex, row, col)
    return `<c r="${ref}"${sAttr}><v>${Object.is(value, -0) ? 0 : value}</v></c>`
  }
  if (typeof value === 'boolean') {
    return `<c r="${ref}"${sAttr} t="b"><v>${value ? 1 : 0}</v></c>`
  }
  if (value instanceof Date) {
    const serial = dateToExcelSerial(value, { date1904: ctx.date1904 })
    const s = styleIdx > 0 ? styleIdx : defaultDateStyleIndex(value, ctx)
    return `<c r="${ref}" s="${s}"><v>${serial}</v></c>`
  }
  throw failCellValue(sheetIndex, row, col)
}

/**
 * Serialize a single row into `<row r="N">...</row>` (or `''` if empty).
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
    throw xlsxError('ERR_XLSX_INVALID_VALUE', { sheetIndex, row: rowIndex })
  }
  if (row.length > ctx.maxColumns) {
    throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
      sheetIndex,
      row: rowIndex,
      column: row.length,
      limit: 'maxColumns',
    })
  }
  if (row.length === 0) return ''

  let cellsXml = ''
  for (let col = 0; col < row.length; col++) {
    const cellXml = serializeCellXml(sheetIndex, rowIndex, col, row[col], ctx)
    if (cellXml.length > 0) {
      if (++ctx.totalCells.count > ctx.maxCells) {
        throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
          sheetIndex,
          row: rowIndex,
          column: col,
          limit: 'maxCells',
        })
      }
      cellsXml += cellXml
    }
  }
  return cellsXml.length > 0 ? `<row r="${rowIndex + 1}">${cellsXml}</row>` : ''
}

/** @param {number | undefined} chunkSize */
function resolveChunkSize(chunkSize) {
  const size = chunkSize ?? DEFAULT_CHUNK_CHARS
  if (!Number.isInteger(size) || size < 256) {
    throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
  }
  return size
}

/**
 * Build a complete `.xlsx` workbook in memory as a plain `Uint8Array<ArrayBuffer>`
 * with metadata entries emitted strictly before worksheet XML.
 *
 * @param {XlsxWorkbookInput} workbook
 * @param {XlsxWriteOptions} [options]
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function writeXlsx(workbook, options) {
  const signal = options?.signal
  checkAborted(signal)
  if (typeof workbook !== 'object' || workbook === null) {
    throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
  }

  const limits = resolveXlsxLimits(options?.limits)
  validateWorkbookSheets(workbook.sheets, limits)

  const date1904 = options?.date1904 ?? workbook.date1904 ?? false
  const method = options?.method ?? 'deflate'
  const styleRegistry = new StyleRegistry(limits.maxStyles)
  const sharedStrings = options?.sharedStrings
    ? new SharedStringTable(limits.maxSharedStrings)
    : null
  const rowCtx = {
    date1904,
    maxColumns: limits.maxColumns,
    maxCellChars: limits.maxCellChars,
    maxCells: limits.maxCells,
    totalCells: { count: 0 },
    styleRegistry,
    sharedStrings,
    streaming: false,
  }

  /** @type {Uint8Array[]} */
  const sheetPayloads = []
  for (let sIdx = 0; sIdx < workbook.sheets.length; sIdx++) {
    checkAborted(signal)
    const sheet = workbook.sheets[sIdx]
    const parts = [buildSheetPrefixXml(sheet, sIdx === 0)]
    let rowIndex = 0
    for (const row of sheet.rows) {
      if (rowIndex >= limits.maxRows) {
        throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
          sheetIndex: sIdx,
          row: rowIndex,
          limit: 'maxRows',
        })
      }
      const xml = serializeRowXml(sIdx, rowIndex++, row, rowCtx)
      if (xml.length > 0) parts.push(xml)
    }
    parts.push(buildSheetSuffixXml(sheet.merges, sheet.autoFilter))
    sheetPayloads.push(UTF8_ENCODER.encode(parts.join('')))
  }

  const entries = buildMetadataEntries(
    workbook.sheets,
    date1904,
    method,
    styleRegistry.toXml(),
    sharedStrings
  )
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
 * Stream a multi-sheet `.xlsx` archive in true `O(row)` working memory.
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
  const chunkSize = resolveChunkSize(options?.chunkSize)
  const date1904 = options?.date1904 ?? false
  const method = options?.method ?? 'deflate'
  const prefixes = sheets.map((s, i) => buildSheetPrefixXml(s, i === 0))

  const cancelCtrl = createCancelController(signal)
  const combinedSignal = cancelCtrl.signal
  const totalCells = { count: 0 }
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

  /**
   * @param {XlsxStreamSheetInput} sheet
   * @param {number} sheetIndex
   */
  async function* streamSheet(sheet, sheetIndex) {
    let buf = prefixes[sheetIndex]
    let rowIndex = 0
    for await (const row of iterateSource(sheet.rows, combinedSignal)) {
      if (rowIndex >= limits.maxRows) {
        throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
          sheetIndex,
          row: rowIndex,
          limit: 'maxRows',
        })
      }
      const xml = serializeRowXml(sheetIndex, rowIndex++, row, rowCtx)
      if (xml.length > 0) {
        buf += xml
        if (buf.length >= chunkSize) {
          yield UTF8_ENCODER.encode(buf)
          buf = ''
        }
      }
    }
    yield UTF8_ENCODER.encode(`${buf}</sheetData></worksheet>`)
  }

  const entries = buildMetadataEntries(
    sheets,
    date1904,
    method,
    STREAMING_STYLES_XML,
    null
  )
  for (let i = 0; i < sheets.length; i++) {
    entries.push({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: streamSheet(sheets[i], i),
      method,
    })
  }

  return wrapReadable(
    streamZip(entries, {
      method,
      codec: options?.codec,
      defaultLastModified: options?.defaultLastModified,
      signal: combinedSignal,
    }),
    {
      onDone: cancelCtrl.dispose,
      onCancel(reason) {
        cancelCtrl.abort(reason)
        cancelCtrl.dispose()
      },
    }
  )
}

/**
 * Incremental `O(row)` streaming OOXML `.xlsx` writer.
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
  /** @type {ZipCompressionMethodInput} */
  #method
  /** @type {number} */
  #chunkSize
  /** @type {AbortSignal | undefined} */
  #signal
  #totalCells = { count: 0 }
  /** @type {{ date1904: boolean, maxColumns: number, maxCellChars: number, maxCells: number, totalCells: { count: number }, styleRegistry: null, sharedStrings: null, streaming: true }} */
  #rowCtx
  #started = false
  #busy = false
  #closed = false
  #aborted = false
  #sheetIndex = -1
  #rowIndex = 0
  #buf = ''
  /** @type {ReturnType<typeof createPushChannel> | null} */
  #channel = null
  /** @type {Promise<void> | null} */
  #sheetAddPromise = null

  /** @param {XlsxStreamWriterOptions} [options] */
  constructor(options) {
    const signal = options?.signal
    checkAborted(signal)
    const limits = resolveXlsxLimits(options?.limits)
    const sheets = options?.sheets ?? [{ name: 'Sheet1' }]
    validateWorkbookSheets(sheets, limits)

    this.#sheets = sheets
    this.#sheetPrefixes = sheets.map((s, i) => buildSheetPrefixXml(s, i === 0))
    this.#limits = limits
    this.#date1904 = options?.date1904 ?? false
    this.#method = options?.method ?? 'deflate'
    this.#chunkSize = resolveChunkSize(options?.chunkSize)
    this.#signal = signal
    this.#rowCtx = {
      date1904: this.#date1904,
      maxColumns: limits.maxColumns,
      maxCellChars: limits.maxCellChars,
      maxCells: limits.maxCells,
      totalCells: this.#totalCells,
      styleRegistry: null,
      sharedStrings: null,
      streaming: true,
    }

    this.#zipWriter = new ZipWriter({
      method: this.#method,
      codec: options?.codec,
      defaultLastModified: options?.defaultLastModified,
      signal,
    })
    this.readable = wrapReadable(this.#zipWriter.readable)
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   */
  async #runExclusive(fn) {
    if (this.#busy) throw xlsxError('ERR_XLSX_INVALID_STATE')
    this.#busy = true
    try {
      return await fn()
    } finally {
      this.#busy = false
    }
  }

  async #ensureStarted() {
    if (this.#started) return
    this.#started = true
    try {
      for (const entry of buildMetadataEntries(
        this.#sheets,
        this.#date1904,
        this.#method,
        STREAMING_STYLES_XML,
        null
      )) {
        await this.#zipWriter.add(entry)
      }
      this.#openSheet(0)
    } catch (err) {
      const wrapped = wrapCodecError(err)
      this.abort(wrapped)
      throw wrapped
    }
  }

  /** @param {number} idx */
  #openSheet(idx) {
    this.#sheetIndex = idx
    this.#rowIndex = 0
    this.#buf = this.#sheetPrefixes[idx]
    const ch = createPushChannel()
    this.#channel = ch
    this.#sheetAddPromise = this.#zipWriter.add({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: ch.readable,
      method: this.#method,
    })
    this.#sheetAddPromise.catch(noop)
  }

  async #finishCurrentSheet() {
    if (this.#channel === null) return
    const ch = this.#channel
    const addPromise = this.#sheetAddPromise
    this.#channel = null
    this.#sheetAddPromise = null
    const tail = UTF8_ENCODER.encode(`${this.#buf}</sheetData></worksheet>`)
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

  /** @param {XlsxRowInput} row */
  async #writeRowLocked(row) {
    checkAborted(this.#signal)
    if (this.#closed || this.#aborted) {
      throw xlsxError('ERR_XLSX_INVALID_STATE')
    }
    await this.#ensureStarted()
    if (this.#rowIndex >= this.#limits.maxRows) {
      const err = xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
        sheetIndex: this.#sheetIndex,
        row: this.#rowIndex,
        limit: 'maxRows',
      })
      this.abort(err)
      throw err
    }

    let rowXml
    try {
      rowXml = serializeRowXml(
        this.#sheetIndex,
        this.#rowIndex,
        row,
        this.#rowCtx
      )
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

  /** @param {XlsxRowInput} row */
  writeRow(row) {
    return this.#runExclusive(() => this.#writeRowLocked(row))
  }

  /** @param {Iterable<XlsxRowInput> | AsyncIterable<XlsxRowInput>} rows */
  writeRows(rows) {
    return this.#runExclusive(async () => {
      checkAborted(this.#signal)
      for await (const row of iterateSource(rows, this.#signal)) {
        await this.#writeRowLocked(row)
      }
    })
  }

  nextSheet() {
    return this.#runExclusive(async () => {
      checkAborted(this.#signal)
      if (this.#closed || this.#aborted) {
        throw xlsxError('ERR_XLSX_INVALID_STATE')
      }
      await this.#ensureStarted()
      if (this.#sheetIndex + 1 >= this.#sheets.length) {
        const err = xlsxError('ERR_XLSX_INVALID_STATE', {
          sheetIndex: this.#sheetIndex + 1,
        })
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

  close() {
    return this.#runExclusive(async () => {
      if (this.#closed) return
      if (this.#aborted) throw xlsxError('ERR_XLSX_INVALID_STATE')
      await this.#ensureStarted()
      await this.#finishCurrentSheet()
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

  /** @param {unknown} [reason] */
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
 * that streams a single-sheet `.xlsx` archive in `O(row)` working memory.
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
