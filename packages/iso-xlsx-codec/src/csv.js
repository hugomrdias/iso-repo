/**
 * Optional streaming CSV ↔ XLSX transforms (`iso-xlsx-codec/csv`) composing
 * `iso-csv-codec/scanner`, `iso-zip-codec`, and `iso-xml-codec`.
 *
 * - CSV → XLSX (`csvToXlsx`, `streamCsvToXlsx`, `createCsvToXlsxStream`):
 *   true single-pass `O(row)` streaming piping `iso-csv-codec/scanner` into
 *   inline-string worksheet XML and `iso-zip-codec/writer`. Preserves exact
 *   strings (including leading zeros) by default; CSV formula-looking strings
 *   always become literal XLSX strings.
 * - XLSX → CSV (`xlsxToCsv`, `streamXlsxToCsv`, `createXlsxToCsvStream`):
 *   selective ZIP worksheet read → `XmlScanner` → `createCsvStringifyStream`
 *   with `escapeFormulas: true` by default and cached formula values exported
 *   without evaluation. Enforces an explicit `mode: 'strict' | 'buffered'`
 *   contract for forward-only byte streams.
 *
 * @module
 */

import { CsvScanner, createCsvStringifyStream } from 'iso-csv-codec/scanner'
import { readZipStream, ZipError } from 'iso-zip-codec/reader'
import { formatDateIso } from './dates.js'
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
  findWorkbookTarget,
  isSharedStringsRelType,
  isStylesRelType,
  isWorksheetRelType,
  parseRelationshipsXml,
  parseSharedStringsStream,
  parseStylesXml,
  parseWorkbookXml,
  relsPathForPart,
  resolveOoxmlTarget,
} from './ooxml.js'
import { openXlsx, streamWorksheetXml } from './read.js'
import { streamXlsx, XlsxStreamWriter } from './write.js'

/**
 * @import {
 *   CsvToXlsxOptions,
 *   XlsxCellInput,
 *   XlsxCellValue,
 *   XlsxCsvInputSource,
 *   XlsxReadSource,
 *   XlsxRowInput,
 *   XlsxSerial60Policy,
 *   XlsxSheetSelector,
 *   XlsxStreamRow,
 *   XlsxToCsvOptions,
 *   XlsxToCsvSource,
 * } from './types.js'
 */

const VALID_MODES = new Set(['strict', 'buffered'])

/** Intentional no-op for ignoring secondary stream cancellation errors. */
function noop() {
  // Intentionally empty
}

/**
 * Concatenate `Uint8Array` chunks into a single plain `Uint8Array<ArrayBuffer>`.
 *
 * @param {Uint8Array[]} chunks
 * @param {number} totalBytes
 * @returns {Uint8Array<ArrayBuffer>}
 */
function concatChunks(chunks, totalBytes) {
  const out = new Uint8Array(new ArrayBuffer(totalBytes))
  let offset = 0
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset)
    offset += chunks[i].byteLength
  }
  return out
}

/**
 * Check if a string is a strict finite JSON-style number without leading zeros
 * (preserving IDs/ZIP codes like `"00123"` as strings).
 *
 * @param {string} s
 * @returns {number | null}
 */
function parseStrictNumber(s) {
  const len = s.length
  if (len === 0 || len > 64) return null
  let i = 0
  if (s.charCodeAt(i) === 45) {
    // '-'
    i++
    if (i >= len) return null
  }
  const first = s.charCodeAt(i)
  if (first === 48) {
    // '0': next char must be end, '.', 'e', or 'E' (reject '00', '01', '0x...')
    i++
    if (i < len) {
      const next = s.charCodeAt(i)
      if (next !== 46 && next !== 101 && next !== 69) return null
    }
  } else if (first >= 49 && first <= 57) {
    i++
    while (i < len) {
      const c = s.charCodeAt(i)
      if (c >= 48 && c <= 57) i++
      else break
    }
  } else {
    return null
  }

  let hasFractionOrExp = false
  if (i < len && s.charCodeAt(i) === 46) {
    hasFractionOrExp = true
    i++
    if (i >= len) return null
    const c = s.charCodeAt(i)
    if (c < 48 || c > 57) return null
    i++
    while (i < len) {
      const d = s.charCodeAt(i)
      if (d >= 48 && d <= 57) i++
      else break
    }
  }

  if (i < len && (s.charCodeAt(i) === 101 || s.charCodeAt(i) === 69)) {
    hasFractionOrExp = true
    i++
    if (i < len && (s.charCodeAt(i) === 43 || s.charCodeAt(i) === 45)) i++
    if (i >= len) return null
    const c = s.charCodeAt(i)
    if (c < 48 || c > 57) return null
    i++
    while (i < len) {
      const d = s.charCodeAt(i)
      if (d >= 48 && d <= 57) i++
      else break
    }
  }

  if (i !== len) return null
  const num = Number(s)
  if (!Number.isFinite(num)) return null
  if (!hasFractionOrExp && !Number.isSafeInteger(num)) return null
  return Object.is(num, -0) ? 0 : num
}

/**
 * Parse an exact `YYYY-MM-DD` calendar date into a UTC `Date`, or `null`.
 *
 * @param {string} s
 * @returns {Date | null}
 */
function parseStrictIsoDate(s) {
  if (s.length !== 10 || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45) {
    return null
  }
  for (let i = 0; i < 10; i++) {
    if (i === 4 || i === 7) continue
    const c = s.charCodeAt(i)
    if (c < 48 || c > 57) return null
  }
  const year = Number.parseInt(s.slice(0, 4), 10)
  const month = Number.parseInt(s.slice(5, 7), 10)
  const day = Number.parseInt(s.slice(8, 10), 10)
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null
  }
  const d = new Date(Date.UTC(year, month - 1, day))
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null
  }
  return d
}

/**
 * Convert a single CSV string field when `coerceTypes` is enabled.
 *
 * @param {string} value
 * @returns {XlsxCellInput}
 */
function coerceCsvField(value) {
  if (value.length === 0) return null
  if (value === 'true' || value === 'TRUE') return true
  if (value === 'false' || value === 'FALSE') return false
  const num = parseStrictNumber(value)
  if (num !== null) return num
  const date = parseStrictIsoDate(value)
  if (date !== null) return date
  return value
}

/**
 * Extract `iso-csv-codec` parser options from {@link CsvToXlsxOptions}.
 *
 * @param {CsvToXlsxOptions | undefined} options
 */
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
 * Convert a parsed CSV string row into an {@link XlsxRowInput} according to
 * `cast` / `coerceTypes` / `headerRow`.
 *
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
  if (cast === undefined) {
    for (let col = 0; col < row.length; col++) {
      out[col] = coerceCsvField(row[col])
    }
  } else {
    for (let col = 0; col < row.length; col++) {
      out[col] = cast(row[col], { row: rowIndex, column: col })
    }
  }
  return out
}

/**
 * Abort-aware chunk iterator over {@link XlsxCsvInputSource} that always
 * cancels and unlocks `ReadableStream` readers or closes `AsyncIterable`
 * iterators on abort or early termination.
 *
 * @param {XlsxCsvInputSource} source
 * @param {AbortSignal | undefined} signal
 * @returns {AsyncGenerator<string | Uint8Array, void, void>}
 */
async function* iterateCsvSource(source, signal) {
  if (typeof source === 'string' || source instanceof Uint8Array) {
    checkAborted(signal)
    yield source
    return
  }
  if (source !== null && typeof source === 'object') {
    if ('getReader' in source && typeof source.getReader === 'function') {
      const reader = /** @type {ReadableStream<string | Uint8Array>} */ (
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
          await reader.cancel().catch(noop)
        }
        reader.releaseLock()
      }
      return
    }
    if (Symbol.asyncIterator in source) {
      const iter = /** @type {AsyncIterable<string | Uint8Array>} */ (source)[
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
          await iter.return().catch(noop)
        }
      }
      return
    }
    if (Symbol.iterator in source) {
      for (const chunk of /** @type {Iterable<string | Uint8Array>} */ (
        source
      )) {
        checkAborted(signal)
        yield chunk
      }
      return
    }
  }
  throw xlsxError(
    'ERR_XLSX_INVALID_OPTIONS',
    undefined,
    'CSV source must be a string, Uint8Array, Iterable, AsyncIterable, or ReadableStream'
  )
}

/**
 * Stream a CSV/TSV source directly into an OOXML `.xlsx` `ReadableStream` in
 * true single-pass `O(row)` working memory.
 *
 * Preserves all fields as exact literal strings by default (leading zeros
 * intact; formula-looking strings stay literal strings, never `<f>`).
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
  async function* csvRowGenerator() {
    const scanner = new CsvScanner(csvOpts)
    let rowIndex = 0
    for await (const chunk of iterateCsvSource(csvSource, combinedSignal)) {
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

  const xlsxReadable = streamXlsx(
    [
      {
        name: options?.sheetName ?? 'Sheet1',
        rows: csvRowGenerator(),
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
  )

  const reader = xlsxReadable.getReader()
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
 * Convert a CSV/TSV input into an OOXML `.xlsx` `Uint8Array<ArrayBuffer>` in
 * a single streaming pass.
 *
 * @param {XlsxCsvInputSource} csvInput
 * @param {CsvToXlsxOptions} [options]
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function csvToXlsx(csvInput, options) {
  const signal = options?.signal
  const stream = streamCsvToXlsx(csvInput, options)
  const reader = stream.getReader()
  /** @type {Uint8Array[]} */
  const chunks = []
  let total = 0
  let completed = false
  try {
    while (true) {
      const { done, value } = await raceAbort(reader.read(), signal)
      if (done) {
        completed = true
        break
      }
      if (value && value.byteLength > 0) {
        chunks.push(value)
        total += value.byteLength
      }
    }
  } catch (err) {
    throw wrapCodecError(err)
  } finally {
    if (!completed) {
      await reader.cancel().catch(noop)
    }
    reader.releaseLock()
  }
  return concatChunks(chunks, total)
}

/**
 * Create a backpressured Web `ReadableWritablePair<Uint8Array, string | Uint8Array>`
 * (compatible with `ReadableStream.prototype.pipeThrough`) that transforms
 * CSV/TSV chunks into an OOXML `.xlsx` byte stream in `O(row)` working memory.
 *
 * @param {CsvToXlsxOptions} [options]
 * @returns {ReadableWritablePair<Uint8Array<ArrayBuffer>, string | Uint8Array>}
 */
export function createCsvToXlsxStream(options) {
  const csvOpts = extractCsvParseOptions(options)
  const scanner = new CsvScanner(csvOpts)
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

  return {
    readable: writer.readable,
    writable: new WritableStream({
      async write(chunk) {
        try {
          for (const row of scanner.updateIter(chunk)) {
            await writer.writeRow(
              needsTransform ? transformCsvRow(row, rowIndex, options) : row
            )
            rowIndex++
          }
        } catch (err) {
          const wrapped = wrapCodecError(err)
          writer.abort(wrapped)
          throw wrapped
        }
      },
      async close() {
        try {
          for (const row of scanner.finishIter()) {
            await writer.writeRow(
              needsTransform ? transformCsvRow(row, rowIndex, options) : row
            )
            rowIndex++
          }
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
 * Determine whether `source` is a random-access {@link XlsxReadSource}.
 *
 * @param {XlsxToCsvSource} source
 * @returns {source is XlsxReadSource}
 */
function isRandomAccessSource(source) {
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    return true
  }
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    return true
  }
  if (
    typeof source === 'object' &&
    source !== null &&
    'size' in source &&
    'read' in source &&
    typeof source.size === 'number' &&
    typeof source.read === 'function'
  ) {
    return true
  }
  return false
}

/**
 * Convert an XLSX cell value into a CSV field value for `createCsvStringifyStream`.
 *
 * Formula cells export their cached result (never evaluated). Native JS numbers
 * remain numeric so `escapeFormulas: true` leaves negative numbers unescaped
 * while neutralizing dangerous strings.
 *
 * @param {XlsxCellValue} cell
 * @param {number} rowIndex
 * @param {number} colIndex
 * @param {((date: Date) => string) | undefined} formatDate
 * @param {((value: XlsxCellValue, ctx: { row: number, column: number }) => string) | undefined} formatValue
 * @returns {string | number | boolean}
 */
function cellToCsvField(cell, rowIndex, colIndex, formatDate, formatValue) {
  if (formatValue !== undefined) {
    return formatValue(cell, { row: rowIndex, column: colIndex })
  }
  let val = cell
  if (typeof val === 'object' && val !== null && 'formula' in val) {
    val = val.value
  }
  if (val === null || val === undefined) return ''
  if (
    typeof val === 'string' ||
    typeof val === 'number' ||
    typeof val === 'boolean'
  ) {
    return val
  }
  if (val instanceof Date) {
    return formatDate ? formatDate(val) : formatDateIso(val)
  }
  if (typeof val === 'object' && 'error' in val) {
    return val.error
  }
  return ''
}

/**
 * Buffer a forward-only byte stream up to `maxArchiveBytes` (used ONLY when
 * caller explicitly sets `mode: 'buffered'`).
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

  if ('getReader' in source && typeof source.getReader === 'function') {
    const reader = source.getReader()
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
        total += value.byteLength
        if (total > maxArchiveBytes) {
          throw xlsxError(
            'ERR_XLSX_LIMIT_EXCEEDED',
            { limit: 'maxArchiveBytes' },
            'Buffered XLSX stream exceeds maxArchiveBytes'
          )
        }
        chunks.push(value)
      }
    } finally {
      if (!completed) {
        await reader.cancel().catch(noop)
      }
      reader.releaseLock()
    }
  } else {
    const iter = source[Symbol.asyncIterator]()
    let completed = false
    try {
      while (true) {
        checkAborted(signal)
        const { done, value: chunk } = await raceAbort(iter.next(), signal)
        if (done) {
          completed = true
          break
        }
        if (!chunk || chunk.byteLength === 0) continue
        total += chunk.byteLength
        if (total > maxArchiveBytes) {
          throw xlsxError(
            'ERR_XLSX_LIMIT_EXCEEDED',
            { limit: 'maxArchiveBytes' },
            'Buffered XLSX stream exceeds maxArchiveBytes'
          )
        }
        chunks.push(chunk)
      }
    } finally {
      if (!completed && typeof iter.return === 'function') {
        await iter.return().catch(noop)
      }
    }
  }

  return concatChunks(chunks, total)
}

/**
 * Stream rows from a forward-only XLSX byte stream in strict single-pass mode
 * via `readZipStream`. Requires metadata entries (`_rels/.rels`,
 * `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, `xl/styles.xml`, and
 * `xl/sharedStrings.xml` if referenced) to precede the target worksheet AND
 * known-size local headers (no bit-3 data descriptors). Fails fast with
 * `ERR_XLSX_UNSUPPORTED` rather than silently buffering.
 *
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>} source
 * @param {XlsxToCsvOptions | undefined} options
 * @param {(() => void) | undefined} [onTargetComplete]
 * @returns {AsyncGenerator<XlsxStreamRow, void, void>}
 */
async function* streamStrictForwardXlsxRows(source, options, onTargetComplete) {
  const signal = options?.signal
  checkAborted(signal)

  const limits = resolveXlsxLimits(options?.limits)
  const xmlLimits = options?.xmlLimits
  const selector = options?.sheet ?? 0
  const includeEmptyRows = options?.includeEmptyRows ?? false
  /** @type {XlsxSerial60Policy} */
  const serial60 = options?.serial60 ?? 'error'
  const rawDates = options?.rawDates ?? false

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
  let xfIsDate = new Uint8Array(0)
  /** @type {string[] | null} */
  let sharedStrings = null
  let foundTarget = false

  const tryResolveWorkbookTargets = () => {
    if (wbMeta === null || wbRels === null || workbookPath === null) return
    /** @type {Array<{ name: string, index: number, path: string }>} */
    const sheets = []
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
        resolveOoxmlTarget(workbookPath, rel.target, rel.targetMode)
        continue
      }
      sheets.push({
        name: s.name,
        index: sheets.length,
        path: resolveOoxmlTarget(workbookPath, rel.target, rel.targetMode),
      })
    }

    const match =
      typeof selector === 'number'
        ? sheets[selector]
        : sheets.find((s) => s.name === selector)
    if (match === undefined) {
      throw xlsxError(
        'ERR_XLSX_SHEET_NOT_FOUND',
        typeof selector === 'number' ? { sheetIndex: selector } : undefined
      )
    }
    targetSheetPath = match.path
    targetSheetIndex = match.index

    for (const rel of wbRels.list) {
      if (isStylesRelType(rel.type) && stylesPath === null) {
        stylesPath = resolveOoxmlTarget(
          workbookPath,
          rel.target,
          rel.targetMode
        )
      } else if (
        isSharedStringsRelType(rel.type) &&
        sharedStringsPath === null
      ) {
        sharedStringsPath = resolveOoxmlTarget(
          workbookPath,
          rel.target,
          rel.targetMode
        )
      }
    }
  }

  try {
    for await (const entry of readZipStream(source, {
      limits: options?.zipLimits,
      codec: options?.codec,
      signal,
    })) {
      checkAborted(signal)

      if (entry.name === '_rels/.rels') {
        const bytes = await entry.bytes({ signal, codec: options?.codec })
        const rels = parseRelationshipsXml(bytes, xmlLimits)
        workbookPath = findWorkbookTarget(rels.list)
        wbRelsPath = relsPathForPart(workbookPath)
        continue
      }

      if (workbookPath !== null && entry.name === workbookPath) {
        const bytes = await entry.bytes({ signal, codec: options?.codec })
        wbMeta = parseWorkbookXml(bytes, limits, xmlLimits)
        tryResolveWorkbookTargets()
        continue
      }

      if (wbRelsPath !== null && entry.name === wbRelsPath) {
        const bytes = await entry.bytes({ signal, codec: options?.codec })
        wbRels = parseRelationshipsXml(bytes, xmlLimits)
        tryResolveWorkbookTargets()
        continue
      }

      if (stylesPath !== null && entry.name === stylesPath) {
        const bytes = await entry.bytes({ signal, codec: options?.codec })
        xfIsDate = parseStylesXml(bytes, limits, xmlLimits).xfIsDate
        seenStyles = true
        continue
      }

      if (sharedStringsPath !== null && entry.name === sharedStringsPath) {
        const ssTable = await parseSharedStringsStream(
          entry.stream({ signal, codec: options?.codec }),
          limits,
          xmlLimits,
          signal
        )
        sharedStrings = ssTable.strings
        continue
      }

      if (targetSheetPath !== null && entry.name === targetSheetPath) {
        if (stylesPath !== null && !seenStyles && !rawDates) {
          throw xlsxError(
            'ERR_XLSX_UNSUPPORTED',
            { sheetIndex: targetSheetIndex },
            'Strict streaming requires styles.xml before worksheets; pass mode: "buffered" to buffer'
          )
        }
        foundTarget = true
        yield* streamWorksheetXml(
          entry.stream({ signal, codec: options?.codec }),
          {
            sheetIndex: targetSheetIndex,
            date1904: wbMeta?.date1904 ?? false,
            xfIsDate,
            sharedStrings,
            limits,
            xmlLimits,
            serial60,
            rawDates,
            onMissingSharedStrings() {
              throw xlsxError(
                'ERR_XLSX_UNSUPPORTED',
                { sheetIndex: targetSheetIndex },
                'Strict streaming requires sharedStrings.xml before worksheets; pass mode: "buffered" to buffer'
              )
            },
          },
          { includeEmptyRows, signal }
        )
        onTargetComplete?.()
        break
      }

      // If a worksheet appears before workbook metadata was resolved, strict mode cannot stream it
      if (
        targetSheetPath === null &&
        entry.name.includes('worksheets/') &&
        entry.name.endsWith('.xml')
      ) {
        throw xlsxError(
          'ERR_XLSX_UNSUPPORTED',
          undefined,
          'Strict streaming requires metadata entries before worksheets; pass mode: "buffered" to buffer'
        )
      }

      await entry.drain()
    }
  } catch (err) {
    if (
      ZipError.is(err) &&
      err.code === 'ERR_ZIP_UNSUPPORTED_STREAM_DESCRIPTOR'
    ) {
      throw xlsxError(
        'ERR_XLSX_UNSUPPORTED',
        { cause: err },
        'Strict streaming does not support bit-3 data descriptors on forward-only streams; pass mode: "buffered" or a random-access source'
      )
    }
    throw wrapCodecError(err)
  }

  if (!foundTarget) {
    if (wbMeta === null || wbRels === null) {
      throw xlsxError(
        'ERR_XLSX_INVALID_ARCHIVE',
        undefined,
        'Missing workbook metadata in XLSX stream'
      )
    }
    throw xlsxError(
      'ERR_XLSX_SHEET_NOT_FOUND',
      typeof selector === 'number' ? { sheetIndex: selector } : undefined
    )
  }
}

/**
 * Internal builder for {@link streamXlsxToCsv} and {@link createXlsxToCsvStream}.
 *
 * @param {XlsxToCsvSource} source
 * @param {XlsxToCsvOptions | undefined} options
 * @param {(() => void) | undefined} [onTargetComplete]
 * @returns {ReadableStream<Uint8Array<ArrayBuffer> | string>}
 */
function buildXlsxToCsvStream(source, options, onTargetComplete) {
  const signal = options?.signal
  checkAborted(signal)

  const mode = options?.mode ?? 'strict'
  if (!VALID_MODES.has(mode)) {
    throw xlsxError(
      'ERR_XLSX_INVALID_OPTIONS',
      undefined,
      'mode must be "strict" or "buffered"'
    )
  }

  const output = options?.output ?? 'bytes'
  if (output !== 'bytes' && output !== 'string') {
    throw xlsxError(
      'ERR_XLSX_INVALID_OPTIONS',
      undefined,
      'output must be "bytes" or "string"'
    )
  }

  const stringifyBase = {
    delimiter: options?.delimiter,
    quote: options?.quote,
    newline: options?.newline,
    trailingNewline: options?.trailingNewline,
    quoteAll: options?.quoteAll,
    bom: options?.bom,
    escapeFormulas: options?.escapeFormulas ?? true,
  }

  const formatDate = options?.formatDate
  const formatValue = options?.formatValue
  const includeEmptyRows = options?.includeEmptyRows ?? false
  const selector = options?.sheet ?? 0

  const cancelCtrl = createCancelController(signal)
  const combinedSignal = cancelCtrl.signal
  const combinedOpts =
    options === undefined
      ? { signal: combinedSignal }
      : { ...options, signal: combinedSignal }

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
                rowIter = wb.streamRows(selector, {
                  includeEmptyRows,
                  signal: combinedSignal,
                })
              } else if (mode === 'strict') {
                rowIter = streamStrictForwardXlsxRows(
                  source,
                  combinedOpts,
                  onTargetComplete
                )
              } else {
                const limits = resolveXlsxLimits(options?.limits)
                const bytes = await bufferForwardStream(
                  source,
                  limits.maxArchiveBytes,
                  combinedSignal
                )
                const wb = await openXlsx(bytes, combinedOpts)
                rowIter = wb.streamRows(selector, {
                  includeEmptyRows,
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
      async cancel(reason) {
        cancelled = true
        cancelCtrl.abort(reason)
        if (activePull !== null) {
          await activePull.catch(noop)
        }
        await closeRowIter()
        cancelCtrl.dispose()
      },
    },
    { highWaterMark: 1 }
  )

  const piped =
    output === 'bytes'
      ? /** @type {ReadableStream<Uint8Array<ArrayBuffer>>} */ (
          rowReadable.pipeThrough(
            createCsvStringifyStream({ ...stringifyBase, output: 'bytes' })
          )
        )
      : rowReadable.pipeThrough(
          createCsvStringifyStream({ ...stringifyBase, output: 'string' })
        )

  const pipedReader = piped.getReader()
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          const { done, value } = await pipedReader.read()
          if (done) {
            cancelCtrl.dispose()
            pipedReader.releaseLock()
            controller.close()
            return
          }
          controller.enqueue(value)
        } catch (err) {
          cancelCtrl.dispose()
          pipedReader.releaseLock()
          controller.error(wrapCodecError(err))
        }
      },
      async cancel(reason) {
        cancelled = true
        cancelCtrl.abort(reason)
        if (activePull !== null) {
          await activePull.catch(noop)
        }
        await closeRowIter()
        cancelCtrl.dispose()
        try {
          await pipedReader.cancel(reason)
        } catch {
          // Ignore cancel errors on already-errored stream
        } finally {
          pipedReader.releaseLock()
        }
      },
    },
    { highWaterMark: 1 }
  )
}

/**
 * Stream CSV chunks (`Uint8Array<ArrayBuffer>` by default, or `string` when
 * `output: 'string'`) from a random-access or forward-only XLSX source.
 *
 * Defaults to `escapeFormulas: true` for spreadsheet safety and exports cached
 * formula results without evaluation.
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
 * Create a backpressured Web `ReadableWritablePair` that transforms incoming
 * `.xlsx` byte chunks into CSV chunks (`Uint8Array<ArrayBuffer>` by default).
 *
 * Enforces `mode: 'strict'` by default (requires metadata-first known-size ZIP
 * layout); pass `mode: 'buffered'` to explicitly allow buffering up to
 * `limits.maxArchiveBytes`.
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
  /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
  let controller = null
  /** @type {((err?: unknown) => void) | null} */
  let pullWaiter = null
  let completedCleanly = false
  let canceled = false
  /** @type {unknown} */
  let cancelErr = null

  /** @param {unknown} [err] */
  const settle = (err) => {
    const w = pullWaiter
    pullWaiter = null
    if (w) w(err)
  }

  const inputReadable = new ReadableStream(
    {
      start(c) {
        controller = c
      },
      pull() {
        settle(undefined)
      },
      cancel(reason) {
        canceled = true
        if (completedCleanly) {
          settle(undefined)
          return
        }
        cancelErr =
          reason ?? xlsxError('ERR_XLSX_ABORTED', undefined, 'Stream cancelled')
        settle(cancelErr)
      },
    },
    { highWaterMark: 1 }
  )

  const outputReadable = buildXlsxToCsvStream(inputReadable, options, () => {
    completedCleanly = true
  })

  const writable = new WritableStream({
    async write(chunk) {
      if (completedCleanly) return
      if (canceled) throw wrapCodecError(cancelErr)
      if (!controller) return
      controller.enqueue(chunk)
      if (controller.desiredSize !== null && controller.desiredSize <= 0) {
        await new Promise((resolve, reject) => {
          if (completedCleanly) {
            resolve(undefined)
            return
          }
          if (canceled) {
            reject(wrapCodecError(cancelErr))
            return
          }
          pullWaiter = (err) =>
            err === undefined ? resolve(undefined) : reject(wrapCodecError(err))
        })
      }
    },
    close() {
      if (!canceled && !completedCleanly) {
        try {
          controller?.close()
        } catch {
          // Already closed
        }
      }
    },
    abort(reason) {
      canceled = true
      cancelErr = reason
      settle(reason)
      try {
        controller?.error(reason)
      } catch {
        // Already errored
      }
    },
  })

  return {
    readable: outputReadable,
    writable,
  }
}

/**
 * Convert an XLSX worksheet into CSV text (`string` by default) or UTF-8 bytes
 * (`output: 'bytes'`).
 *
 * Selectively decompresses only the requested worksheet, defaults to
 * `escapeFormulas: true`, and exports cached formula results without evaluation.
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
  const signal = options?.signal
  const output = options?.output ?? 'string'
  if (output === 'bytes') {
    const stream = streamXlsxToCsv(source, { ...options, output: 'bytes' })
    const reader = stream.getReader()
    /** @type {Uint8Array[]} */
    const chunks = []
    let total = 0
    let completed = false
    try {
      while (true) {
        const { done, value } = await raceAbort(reader.read(), signal)
        if (done) {
          completed = true
          break
        }
        if (value && value.byteLength > 0) {
          chunks.push(value)
          total += value.byteLength
        }
      }
    } finally {
      if (!completed) await reader.cancel().catch(noop)
      reader.releaseLock()
    }
    return concatChunks(chunks, total)
  }

  const stream = streamXlsxToCsv(source, { ...options, output: 'string' })
  const reader = stream.getReader()
  /** @type {string[]} */
  const parts = []
  let completed = false
  try {
    while (true) {
      const { done, value } = await raceAbort(reader.read(), signal)
      if (done) {
        completed = true
        break
      }
      if (value) parts.push(value)
    }
  } finally {
    if (!completed) await reader.cancel().catch(noop)
    reader.releaseLock()
  }
  return parts.join('')
}

export { XlsxError }
