/**
 * Optional streaming CSV ↔ XLSX transforms (`iso-xlsx-codec/csv`) composing
 * `iso-csv-codec/scanner`, `iso-zip-codec`, and `iso-xml-codec`.
 *
 * @module
 */

import { CsvScanner, createCsvStringifyStream } from 'iso-csv-codec/scanner'
import { readZipStream, ZipError } from 'iso-zip-codec/reader'
import {
  formatDateIso,
  formatExcelDuration,
  formatExcelTime,
  parseStrictIsoDate,
} from './dates.js'
import {
  checkAborted,
  resolveXlsxLimits,
  wrapCodecError,
  XlsxError,
  xlsxError,
} from './errors.js'
import {
  EMPTY_STYLES,
  findWorkbookTarget,
  parseRelationshipsXml,
  parseSharedStringsStream,
  parseStylesXml,
  parseWorkbookXml,
  relsPathForPart,
  resolveWorkbookParts,
} from './ooxml.js'
import {
  decodeDateSerial,
  openXlsx,
  resolveDateOutOfRange,
  resolveFormatNumber,
  resolveSerial60,
  streamWorksheetXml,
} from './read.js'
import {
  concatChunks,
  createCancelController,
  createPushChannel,
  drainBytes,
  iterateSource,
  noop,
  raceAbort,
  wrapReadable,
} from './stream.js'
import { streamXlsx, XlsxStreamWriter } from './write.js'

/**
 * @import {
 *   CsvToXlsxOptions,
 *   XlsxCellInput,
 *   XlsxCellValue,
 *   XlsxCsvInputSource,
 *   XlsxDateOutOfRangePolicy,
 *   XlsxFormatNumber,
 *   XlsxReadSource,
 *   XlsxRowInput,
 *   XlsxSerial60Policy,
 *   XlsxStreamRow,
 *   XlsxToCsvOptions,
 *   XlsxToCsvSource,
 * } from './types.js'
 */

const VALID_MODES = new Set(['strict', 'buffered'])
const STRICT_MODE_HINT =
  'Strict forward XLSX stream requires metadata before worksheets and known-size ZIP headers; pass { mode: "buffered" }'

/**
 * Default numeric cell formatter for XLSX → CSV when `rawDates` is false and
 * neither `formatNumber` nor `formatValue` is provided: decodes calendar dates
 * and datetimes via `decodeDateSerial`, formats clock times as `HH:mm:ss`, and
 * formats elapsed durations as `[-]HH:mm:ss`.
 *
 * @param {XlsxSerial60Policy} serial60
 * @param {XlsxDateOutOfRangePolicy} dateOutOfRange
 * @param {number} sheetIndex
 * @returns {XlsxFormatNumber}
 */
function createDefaultCsvFormatNumber(serial60, dateOutOfRange, sheetIndex) {
  return (value, format, ctx) => {
    if (format.kind === 'date' || format.kind === 'datetime') {
      return decodeDateSerial(
        value,
        ctx.date1904,
        serial60,
        dateOutOfRange,
        sheetIndex,
        ctx.row,
        ctx.column
      )
    }
    if (format.kind === 'time') {
      return value >= 0 ? formatExcelTime(value) : value
    }
    if (format.kind === 'duration') {
      return formatExcelDuration(value)
    }
    return value
  }
}

/**
 * Parse a strict JSON-style number without leading zeros (preserving IDs/ZIPs
 * like `"00123"` and >53-bit integer IDs as strings).
 *
 * @param {string} s
 * @returns {number | null}
 */
function parseStrictNumber(s) {
  const len = s.length
  if (len === 0 || len > 64) return null
  let i = s.charCodeAt(0) === 45 ? 1 : 0
  if (i >= len) return null

  const first = s.charCodeAt(i)
  if (first === 48) {
    i++
    if (i < len) {
      const next = s.charCodeAt(i)
      if (next !== 46 && next !== 101 && next !== 69) return null
    }
  } else if (first >= 49 && first <= 57) {
    while (++i < len && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) {
      // integer digits
    }
  } else {
    return null
  }

  let hasFracOrExp = false
  if (i < len && s.charCodeAt(i) === 46) {
    hasFracOrExp = true
    const start = ++i
    while (i < len && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) i++
    if (i === start) return null
  }
  if (i < len && (s.charCodeAt(i) === 101 || s.charCodeAt(i) === 69)) {
    hasFracOrExp = true
    i++
    if (i < len && (s.charCodeAt(i) === 43 || s.charCodeAt(i) === 45)) i++
    const start = i
    while (i < len && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) i++
    if (i === start) return null
  }
  if (i !== len) return null

  const num = Number(s)
  if (!Number.isFinite(num) || (!hasFracOrExp && !Number.isSafeInteger(num))) {
    return null
  }
  return Object.is(num, -0) ? 0 : num
}

/** @param {string} value @returns {XlsxCellInput} */
function coerceCsvField(value) {
  if (value.length === 0) return null
  if (value === 'true' || value === 'TRUE') return true
  if (value === 'false' || value === 'FALSE') return false
  return parseStrictNumber(value) ?? parseStrictIsoDate(value) ?? value
}

/** @param {CsvToXlsxOptions | undefined} options */
function extractCsvParseOptions(options) {
  const limits = resolveXlsxLimits(options?.limits)
  return {
    delimiter: options?.delimiter,
    quote: options?.quote,
    strictQuotes: options?.strictQuotes,
    strictColumnCount: options?.strictColumnCount,
    bom: options?.bom,
    skipEmptyLines: options?.skipEmptyLines,
    trim: options?.trim,
    comment: options?.comment,
    maxBytes: options?.maxBytes,
    maxRows: limits.maxRows,
    maxColumns: limits.maxColumns,
    maxCells: limits.maxCells,
    maxFieldLength: limits.maxCellChars,
  }
}

/**
 * @param {string[]} row
 * @param {number} rowIndex
 * @param {CsvToXlsxOptions | undefined} options
 * @returns {XlsxRowInput}
 */
function transformCsvRow(row, rowIndex, options) {
  const cast = options?.cast
  const coerceTypes = options?.coerceTypes ?? false
  const headerRow = options?.headerRow ?? true
  if (cast === undefined && (!coerceTypes || (headerRow && rowIndex === 0))) {
    return row
  }
  /** @type {XlsxCellInput[]} */
  const out = new Array(row.length)
  for (let col = 0; col < row.length; col++) {
    out[col] =
      cast === undefined
        ? coerceCsvField(row[col])
        : cast(row[col], { row: rowIndex, column: col })
  }
  return out
}

/**
 * Stream a CSV/TSV source into an OOXML `.xlsx` `ReadableStream` in `O(row)`
 * working memory, preserving exact strings by default.
 *
 * @param {XlsxCsvInputSource} csvSource
 * @param {CsvToXlsxOptions} [options]
 * @returns {ReadableStream<Uint8Array<ArrayBuffer>>}
 */
export function streamCsvToXlsx(csvSource, options) {
  const signal = options?.signal
  checkAborted(signal)
  const cancelCtrl = createCancelController(signal)
  const combinedSignal = cancelCtrl.signal
  const csvOpts = extractCsvParseOptions(options)
  const needsTransform =
    options?.cast !== undefined || (options?.coerceTypes ?? false)

  /** @returns {AsyncGenerator<XlsxRowInput, void, void>} */
  async function* csvRows() {
    const scanner = new CsvScanner(csvOpts)
    let rowIndex = 0
    const chunks =
      typeof csvSource === 'string' || csvSource instanceof Uint8Array
        ? [csvSource]
        : csvSource
    for await (const chunk of iterateSource(chunks, combinedSignal)) {
      for (const row of scanner.updateIter(chunk)) {
        checkAborted(combinedSignal)
        yield needsTransform ? transformCsvRow(row, rowIndex, options) : row
        rowIndex++
      }
    }
    for (const row of scanner.finishIter()) {
      checkAborted(combinedSignal)
      yield needsTransform ? transformCsvRow(row, rowIndex, options) : row
      rowIndex++
    }
  }

  return wrapReadable(
    streamXlsx(
      [
        {
          name: options?.sheetName ?? 'Sheet1',
          rows: csvRows(),
          columns: options?.columns,
          freeze: options?.freeze,
        },
      ],
      {
        method: options?.method,
        date1904: options?.date1904,
        limits: options?.limits,
        codec: options?.codec,
        defaultLastModified: options?.defaultLastModified,
        chunkSize: options?.chunkSize,
        signal: combinedSignal,
      }
    ),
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
 * Convert a CSV/TSV input into an OOXML `.xlsx` `Uint8Array<ArrayBuffer>`.
 *
 * @param {XlsxCsvInputSource} csvInput
 * @param {CsvToXlsxOptions} [options]
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export function csvToXlsx(csvInput, options) {
  return drainBytes(streamCsvToXlsx(csvInput, options), options?.signal)
}

/**
 * Create a backpressured Web `ReadableWritablePair` transforming CSV/TSV
 * chunks into an `.xlsx` byte stream in `O(row)` working memory.
 *
 * @param {CsvToXlsxOptions} [options]
 * @returns {ReadableWritablePair<Uint8Array<ArrayBuffer>, string | Uint8Array>}
 */
export function createCsvToXlsxStream(options) {
  const scanner = new CsvScanner(extractCsvParseOptions(options))
  const writer = new XlsxStreamWriter({
    sheets: [
      {
        name: options?.sheetName ?? 'Sheet1',
        columns: options?.columns,
        freeze: options?.freeze,
      },
    ],
    method: options?.method,
    date1904: options?.date1904,
    limits: options?.limits,
    codec: options?.codec,
    defaultLastModified: options?.defaultLastModified,
    chunkSize: options?.chunkSize,
    signal: options?.signal,
  })
  const needsTransform =
    options?.cast !== undefined || (options?.coerceTypes ?? false)
  let rowIndex = 0

  /** @param {Iterable<string[]>} rows */
  const writeBatch = async (rows) => {
    for (const row of rows) {
      await writer.writeRow(
        needsTransform ? transformCsvRow(row, rowIndex, options) : row
      )
      rowIndex++
    }
  }

  return {
    readable: writer.readable,
    writable: new WritableStream({
      async write(chunk) {
        try {
          await writeBatch(scanner.updateIter(chunk))
        } catch (err) {
          const wrapped = wrapCodecError(err)
          writer.abort(wrapped)
          throw wrapped
        }
      },
      async close() {
        try {
          await writeBatch(scanner.finishIter())
          await writer.close()
        } catch (err) {
          const wrapped = wrapCodecError(err)
          writer.abort(wrapped)
          throw wrapped
        }
      },
      abort(reason) {
        writer.abort(reason)
      },
    }),
  }
}

// ---------------------------------------------------------------------------
// XLSX -> CSV
// ---------------------------------------------------------------------------

/**
 * @param {XlsxToCsvSource} source
 * @returns {source is XlsxReadSource}
 */
function isRandomAccessSource(source) {
  return (
    source instanceof Uint8Array ||
    source instanceof ArrayBuffer ||
    (typeof Blob !== 'undefined' && source instanceof Blob) ||
    (typeof source === 'object' &&
      source !== null &&
      'size' in source &&
      'read' in source &&
      typeof source.size === 'number' &&
      typeof source.read === 'function')
  )
}

/**
 * @param {XlsxCellValue} cell
 * @param {number} row
 * @param {number} column
 * @param {((date: Date) => string) | undefined} formatDate
 * @param {((value: XlsxCellValue, ctx: { row: number, column: number }) => string) | undefined} formatValue
 * @returns {string | number | boolean}
 */
function cellToCsvField(cell, row, column, formatDate, formatValue) {
  if (formatValue !== undefined) return formatValue(cell, { row, column })
  const val =
    typeof cell === 'object' && cell !== null && 'formula' in cell
      ? cell.value
      : cell
  if (val === null || val === undefined) return ''
  if (
    typeof val === 'string' ||
    typeof val === 'number' ||
    typeof val === 'boolean'
  ) {
    return val
  }
  if (val instanceof Date)
    return formatDate ? formatDate(val) : formatDateIso(val)
  if (typeof val === 'object' && 'error' in val) return val.error
  return ''
}

/**
 * Buffer a forward-only byte stream up to `maxArchiveBytes` (`mode: 'buffered'`).
 *
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>} source
 * @param {number} maxArchiveBytes
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
async function bufferForwardStream(source, maxArchiveBytes, signal) {
  /** @type {Uint8Array[]} */
  const chunks = []
  let total = 0
  for await (const chunk of iterateSource(source, signal)) {
    if (!chunk || chunk.byteLength === 0) continue
    total += chunk.byteLength
    if (total > maxArchiveBytes) {
      throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxArchiveBytes' })
    }
    chunks.push(chunk)
  }
  return concatChunks(chunks, total)
}

/**
 * Strict single-pass forward-only XLSX row stream via `readZipStream`.
 * Requires metadata entries before worksheets and known-size local headers.
 *
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>} source
 * @param {XlsxToCsvOptions | undefined} options
 * @param {(() => void) | undefined} onTargetComplete
 * @returns {AsyncGenerator<XlsxStreamRow, void, void>}
 */
async function* streamStrictForwardXlsxRows(source, options, onTargetComplete) {
  const signal = options?.signal
  checkAborted(signal)
  const limits = resolveXlsxLimits(options?.limits)
  const xmlLimits = options?.xmlLimits
  const selector = options?.sheet ?? 0
  const includeEmptyRows = options?.includeEmptyRows ?? false
  const serial60 = resolveSerial60(options?.serial60)
  const dateOutOfRange = resolveDateOutOfRange(options?.dateOutOfRange)
  const rawDates = options?.rawDates ?? false
  const userFormatNumber = resolveFormatNumber(options?.formatNumber)
  const formatValue = options?.formatValue

  /** @type {string | null} */
  let workbookPath = null
  /** @type {string | null} */
  let wbRelsPath = null
  /** @type {ReturnType<typeof parseWorkbookXml> | null} */
  let wbMeta = null
  /** @type {ReturnType<typeof parseRelationshipsXml> | null} */
  let wbRels = null
  /** @type {string | null} */
  let targetSheetPath = null
  let targetSheetIndex = -1
  /** @type {string | null} */
  let stylesPath = null
  let seenStyles = false
  /** @type {string | null} */
  let sharedStringsPath = null
  let styles = EMPTY_STYLES
  /** @type {string[] | null} */
  let sharedStrings = null
  let foundTarget = false

  const tryResolve = () => {
    if (wbMeta === null || wbRels === null || workbookPath === null) return
    const resolved = resolveWorkbookParts(wbMeta, wbRels, workbookPath)
    const match =
      typeof selector === 'number'
        ? resolved.sheets[selector]
        : resolved.sheets.find((s) => s.name === selector)
    if (match === undefined) {
      throw xlsxError(
        'ERR_XLSX_SHEET_NOT_FOUND',
        typeof selector === 'number' ? { sheetIndex: selector } : undefined
      )
    }
    targetSheetPath = match.path
    targetSheetIndex = match.index
    stylesPath = resolved.stylesPath
    sharedStringsPath = resolved.sharedStringsPath
  }

  try {
    for await (const entry of readZipStream(source, {
      limits: options?.zipLimits,
      codec: options?.codec,
      signal,
    })) {
      checkAborted(signal)
      const entryOpts = { signal, codec: options?.codec }

      if (entry.name === '_rels/.rels') {
        workbookPath = findWorkbookTarget(
          parseRelationshipsXml(await entry.bytes(entryOpts), xmlLimits).list
        )
        wbRelsPath = relsPathForPart(workbookPath)
      } else if (workbookPath !== null && entry.name === workbookPath) {
        wbMeta = parseWorkbookXml(
          await entry.bytes(entryOpts),
          limits,
          xmlLimits
        )
        tryResolve()
      } else if (wbRelsPath !== null && entry.name === wbRelsPath) {
        wbRels = parseRelationshipsXml(await entry.bytes(entryOpts), xmlLimits)
        tryResolve()
      } else if (stylesPath !== null && entry.name === stylesPath) {
        styles = parseStylesXml(await entry.bytes(entryOpts), limits, xmlLimits)
        seenStyles = true
      } else if (
        sharedStringsPath !== null &&
        entry.name === sharedStringsPath
      ) {
        sharedStrings = (
          await parseSharedStringsStream(
            entry.stream(entryOpts),
            limits,
            xmlLimits,
            signal
          )
        ).strings
      } else if (targetSheetPath !== null && entry.name === targetSheetPath) {
        if (
          stylesPath !== null &&
          !seenStyles &&
          (!rawDates || userFormatNumber !== undefined)
        ) {
          throw xlsxError(
            'ERR_XLSX_UNSUPPORTED',
            { sheetIndex: targetSheetIndex },
            STRICT_MODE_HINT
          )
        }
        const effectiveFormatNumber =
          userFormatNumber ??
          (!rawDates && formatValue === undefined
            ? createDefaultCsvFormatNumber(
                serial60,
                dateOutOfRange,
                targetSheetIndex
              )
            : undefined)
        foundTarget = true
        yield* streamWorksheetXml(
          entry.stream(entryOpts),
          {
            sheetIndex: targetSheetIndex,
            date1904: wbMeta?.date1904 ?? false,
            styles,
            sharedStrings,
            limits,
            xmlLimits,
            serial60,
            dateOutOfRange,
            rawDates,
            formatNumber: effectiveFormatNumber,
            onMissingSharedStrings() {
              throw xlsxError(
                'ERR_XLSX_UNSUPPORTED',
                { sheetIndex: targetSheetIndex },
                STRICT_MODE_HINT
              )
            },
          },
          { includeEmptyRows, signal }
        )
        onTargetComplete?.()
        break
      } else if (
        targetSheetPath === null &&
        entry.name.includes('worksheets/') &&
        entry.name.endsWith('.xml')
      ) {
        throw xlsxError('ERR_XLSX_UNSUPPORTED', undefined, STRICT_MODE_HINT)
      } else {
        await entry.drain()
      }
    }
  } catch (err) {
    if (
      ZipError.is(err) &&
      err.code === 'ERR_ZIP_UNSUPPORTED_STREAM_DESCRIPTOR'
    ) {
      throw xlsxError('ERR_XLSX_UNSUPPORTED', { cause: err }, STRICT_MODE_HINT)
    }
    throw wrapCodecError(err)
  }

  if (!foundTarget) {
    throw wbMeta === null || wbRels === null
      ? xlsxError('ERR_XLSX_INVALID_ARCHIVE')
      : xlsxError(
          'ERR_XLSX_SHEET_NOT_FOUND',
          typeof selector === 'number' ? { sheetIndex: selector } : undefined
        )
  }
}

/**
 * Internal builder shared by {@link streamXlsxToCsv} and {@link createXlsxToCsvStream}.
 *
 * @param {XlsxToCsvSource} source
 * @param {XlsxToCsvOptions | undefined} options
 * @param {(() => void) | undefined} onTargetComplete
 * @returns {ReadableStream<Uint8Array<ArrayBuffer> | string>}
 */
function buildXlsxToCsvStream(source, options, onTargetComplete) {
  const signal = options?.signal
  checkAborted(signal)

  const mode = options?.mode ?? 'strict'
  if (!VALID_MODES.has(mode)) throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
  const output = options?.output ?? 'bytes'
  if (output !== 'bytes' && output !== 'string') {
    throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
  }
  const serial60 = resolveSerial60(options?.serial60)
  const dateOutOfRange = resolveDateOutOfRange(options?.dateOutOfRange)
  const rawDates = options?.rawDates ?? false
  const userFormatNumber = resolveFormatNumber(options?.formatNumber)
  const formatDate = options?.formatDate
  const formatValue = options?.formatValue
  const includeEmptyRows = options?.includeEmptyRows ?? false
  const selector = options?.sheet ?? 0
  const useDefaultCsvFormat =
    !rawDates && userFormatNumber === undefined && formatValue === undefined

  const cancelCtrl = createCancelController(signal)
  const combinedSignal = cancelCtrl.signal
  const combinedOpts = { ...options, signal: combinedSignal }

  /** @type {AsyncGenerator<XlsxStreamRow, void, void> | null} */
  let rowIter = null
  /** @type {Promise<void> | null} */
  let activePull = null
  let cancelled = false

  const closeRowIter = async () => {
    if (rowIter !== null) {
      const it = rowIter
      rowIter = null
      await it.return(undefined).catch(noop)
    }
  }

  /** @param {unknown} [reason] */
  const cancelAll = async (reason) => {
    cancelled = true
    cancelCtrl.abort(reason)
    if (activePull !== null) await activePull.catch(noop)
    await closeRowIter()
    cancelCtrl.dispose()
  }

  const rowReadable = new ReadableStream(
    {
      pull(controller) {
        if (cancelled) return
        activePull = (async () => {
          try {
            checkAborted(combinedSignal)
            if (rowIter === null) {
              if (isRandomAccessSource(source)) {
                const wb = await openXlsx(source, combinedOpts)
                const sheetHandle = wb.getSheet(selector)
                rowIter = wb.streamRows(selector, {
                  includeEmptyRows,
                  formatNumber: useDefaultCsvFormat
                    ? createDefaultCsvFormatNumber(
                        serial60,
                        dateOutOfRange,
                        sheetHandle?.index ?? 0
                      )
                    : userFormatNumber,
                  signal: combinedSignal,
                })
              } else if (mode === 'strict') {
                rowIter = streamStrictForwardXlsxRows(
                  source,
                  combinedOpts,
                  onTargetComplete
                )
              } else {
                const bytes = await bufferForwardStream(
                  source,
                  resolveXlsxLimits(options?.limits).maxArchiveBytes,
                  combinedSignal
                )
                const wb = await openXlsx(bytes, combinedOpts)
                const sheetHandle = wb.getSheet(selector)
                rowIter = wb.streamRows(selector, {
                  includeEmptyRows,
                  formatNumber: useDefaultCsvFormat
                    ? createDefaultCsvFormatNumber(
                        serial60,
                        dateOutOfRange,
                        sheetHandle?.index ?? 0
                      )
                    : userFormatNumber,
                  signal: combinedSignal,
                })
              }
            }
            const { done, value } = await raceAbort(
              rowIter.next(),
              combinedSignal
            )
            if (done) {
              rowIter = null
              cancelCtrl.dispose()
              controller.close()
              return
            }
            const cells = value.cells
            const csvRow = new Array(cells.length)
            for (let col = 0; col < cells.length; col++) {
              csvRow[col] = cellToCsvField(
                cells[col],
                value.row,
                col,
                formatDate,
                formatValue
              )
            }
            controller.enqueue(csvRow)
          } catch (err) {
            await closeRowIter()
            cancelCtrl.dispose()
            if (!cancelled) controller.error(wrapCodecError(err))
          } finally {
            activePull = null
          }
        })()
        return activePull
      },
      cancel: cancelAll,
    },
    { highWaterMark: 1 }
  )

  const stringifyBase = {
    delimiter: options?.delimiter,
    quote: options?.quote,
    newline: options?.newline,
    trailingNewline: options?.trailingNewline,
    quoteAll: options?.quoteAll,
    bom: options?.bom,
    escapeFormulas: options?.escapeFormulas ?? true,
  }
  const piped =
    /** @type {ReadableStream<Uint8Array<ArrayBuffer> | string>} */ (
      output === 'bytes'
        ? rowReadable.pipeThrough(
            createCsvStringifyStream({ ...stringifyBase, output: 'bytes' })
          )
        : rowReadable.pipeThrough(
            createCsvStringifyStream({ ...stringifyBase, output: 'string' })
          )
    )

  return wrapReadable(piped, {
    onDone: cancelCtrl.dispose,
    onCancel: cancelAll,
  })
}

/**
 * Stream CSV chunks (`Uint8Array<ArrayBuffer>` by default, or `string` when
 * `output: 'string'`) from a random-access or forward-only XLSX source.
 *
 * @overload
 * @param {XlsxToCsvSource} source
 * @param {XlsxToCsvOptions & { output: 'string' }} options
 * @returns {ReadableStream<string>}
 */
/**
 * @overload
 * @param {XlsxToCsvSource} source
 * @param {XlsxToCsvOptions & { output?: 'bytes' }} [options]
 * @returns {ReadableStream<Uint8Array<ArrayBuffer>>}
 */
/**
 * @overload
 * @param {XlsxToCsvSource} source
 * @param {XlsxToCsvOptions} [options]
 * @returns {ReadableStream<Uint8Array<ArrayBuffer> | string>}
 */
/**
 * @param {XlsxToCsvSource} source
 * @param {XlsxToCsvOptions} [options]
 * @returns {ReadableStream<Uint8Array<ArrayBuffer> | string>}
 */
export function streamXlsxToCsv(source, options) {
  return buildXlsxToCsvStream(source, options, undefined)
}

/**
 * Create a backpressured Web `ReadableWritablePair` transforming incoming
 * `.xlsx` byte chunks into CSV chunks (`Uint8Array<ArrayBuffer>` by default).
 *
 * @overload
 * @param {XlsxToCsvOptions & { output: 'string' }} options
 * @returns {ReadableWritablePair<string, Uint8Array>}
 */
/**
 * @overload
 * @param {XlsxToCsvOptions & { output?: 'bytes' }} [options]
 * @returns {ReadableWritablePair<Uint8Array<ArrayBuffer>, Uint8Array>}
 */
/**
 * @param {XlsxToCsvOptions} [options]
 * @returns {ReadableWritablePair<Uint8Array<ArrayBuffer> | string, Uint8Array>}
 */
export function createXlsxToCsvStream(options) {
  const ch = createPushChannel()
  const readable = buildXlsxToCsvStream(ch.readable, options, () => {
    ch.markCompletedCleanly()
  })
  return {
    readable,
    writable: new WritableStream({
      write: (chunk) => ch.push(chunk),
      close: () => ch.close(),
      abort: (reason) => ch.abort(reason),
    }),
  }
}

/**
 * Convert an XLSX worksheet into CSV text (`string` by default) or UTF-8 bytes
 * (`output: 'bytes'`).
 *
 * @overload
 * @param {XlsxToCsvSource} source
 * @param {XlsxToCsvOptions & { output: 'bytes' }} options
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
/**
 * @overload
 * @param {XlsxToCsvSource} source
 * @param {XlsxToCsvOptions & { output?: 'string' }} [options]
 * @returns {Promise<string>}
 */
/**
 * @param {XlsxToCsvSource} source
 * @param {XlsxToCsvOptions} [options]
 * @returns {Promise<string | Uint8Array<ArrayBuffer>>}
 */
export async function xlsxToCsv(source, options) {
  const output = options?.output ?? 'string'
  if (output !== 'string' && output !== 'bytes') {
    throw xlsxError('ERR_XLSX_INVALID_OPTIONS')
  }
  if (output === 'bytes') {
    return drainBytes(
      streamXlsxToCsv(source, { ...options, output: 'bytes' }),
      options?.signal
    )
  }
  /** @type {string[]} */
  const parts = []
  for await (const chunk of iterateSource(
    streamXlsxToCsv(source, { ...options, output: 'string' }),
    options?.signal
  )) {
    if (chunk) parts.push(chunk)
  }
  return parts.join('')
}

export { XlsxError }
