/**
 * Fast, strict, `indexOf`-accelerated RFC 4180 CSV & TSV parser.
 *
 * Uses monotonic newline, delimiter, and quote lookahead (`indexOf`) to
 * bulk-scan unquoted rows with zero regexes, and direct-to-object row
 * construction in {@link parseObjects} without intermediate row arrays.
 *
 * @module
 */

import { csvError } from './errors.js'
import {
  normalizeObjectOptions,
  normalizeParseOptions,
  prepareHeaders,
  setSafeProp,
} from './options.js'
import { applySepDirective, matchSepDirective } from './sep.js'
import { isBlankSpan, parseUnquotedLine, sliceTrimmed } from './shared.js'
import { decodeCsvInput } from './utf8.js'

/**
 * @import {
 *   CsvInput,
 *   CsvParseObjectsOptions,
 *   CsvParseOptions,
 *   CsvRecord,
 *   CsvRow,
 * } from './types.js'
 * @import { ResolvedObjectConfig, ResolvedParseConfig } from './options.js'
 */

const TERM_DELIM = 0
const TERM_EOL = 1
const TERM_EOF = 2

/**
 * Read an unquoted field inside a row that contains quotes elsewhere.
 *
 * @param {string} src
 * @param {number} start
 * @param {number} len
 * @param {ResolvedParseConfig} cfg
 * @param {number} rowNum
 * @param {number} colNum
 * @returns {{ value: string, nextPos: number, term: number, quoted: boolean }}
 */
function readUnquotedFieldInMixedRow(src, start, len, cfg, rowNum, colNum) {
  const delimCode = cfg.delimCode
  const quoteCode = cfg.quoteCode
  const strictQuotes = cfg.strictQuotes

  let i = start
  let term = TERM_EOF
  let nextPos = len

  while (i < len) {
    const c = src.charCodeAt(i)
    if (c === delimCode) {
      term = TERM_DELIM
      nextPos = i + 1
      break
    }
    if (c === 10 || c === 13) {
      term = TERM_EOL
      nextPos =
        c === 13 && i + 1 < len && src.charCodeAt(i + 1) === 10 ? i + 2 : i + 1
      break
    }
    if (strictQuotes && c === quoteCode) {
      throw csvError('ERR_CSV_UNEXPECTED_QUOTE', rowNum, colNum, i)
    }
    i++
  }

  const value = cfg.trim
    ? sliceTrimmed(src, start, i, cfg.trimSpace, cfg.trimTab)
    : src.slice(start, i)
  if (value.length > cfg.maxFieldLength) {
    throw csvError('ERR_CSV_MAX_FIELD_LENGTH', rowNum, colNum, start)
  }
  return { value, nextPos, term, quoted: false }
}

/**
 * Read a single quoted field starting at `quoteStart` (`src[quoteStart] === quoteChar`).
 *
 * @param {string} src
 * @param {number} quoteStart
 * @param {number} len
 * @param {ResolvedParseConfig} cfg
 * @param {number} rowNum
 * @param {number} colNum
 * @returns {{ value: string, nextPos: number, term: number, quoted: boolean }}
 */
function readQuotedField(src, quoteStart, len, cfg, rowNum, colNum) {
  const quoteChar = cfg.quote
  const quoteCode = cfg.quoteCode
  const delimCode = cfg.delimCode
  const maxFieldLength = cfg.maxFieldLength

  let q = src.indexOf(quoteChar, quoteStart + 1)
  if (q === -1) {
    if (cfg.strictQuotes) {
      throw csvError('ERR_CSV_UNCLOSED_QUOTE', rowNum, colNum, quoteStart)
    }
    const raw = src.slice(quoteStart + 1, len)
    if (raw.length > maxFieldLength) {
      throw csvError('ERR_CSV_MAX_FIELD_LENGTH', rowNum, colNum, quoteStart)
    }
    return { value: raw, nextPos: len, term: TERM_EOF, quoted: true }
  }

  /** @type {string} */
  let value
  let afterQuote

  if (q + 1 >= len || src.charCodeAt(q + 1) !== quoteCode) {
    if (q - (quoteStart + 1) > maxFieldLength) {
      throw csvError('ERR_CSV_MAX_FIELD_LENGTH', rowNum, colNum, quoteStart)
    }
    value = src.slice(quoteStart + 1, q)
    afterQuote = q + 1
  } else {
    let segStart = quoteStart + 1
    let out = ''
    while (true) {
      if (out.length + (q - segStart) + 1 > maxFieldLength) {
        throw csvError('ERR_CSV_MAX_FIELD_LENGTH', rowNum, colNum, quoteStart)
      }
      out += src.slice(segStart, q) + quoteChar
      segStart = q + 2
      q = src.indexOf(quoteChar, segStart)
      if (q === -1) {
        if (cfg.strictQuotes) {
          throw csvError('ERR_CSV_UNCLOSED_QUOTE', rowNum, colNum, quoteStart)
        }
        if (out.length + (len - segStart) > maxFieldLength) {
          throw csvError('ERR_CSV_MAX_FIELD_LENGTH', rowNum, colNum, quoteStart)
        }
        return {
          value: out + src.slice(segStart, len),
          nextPos: len,
          term: TERM_EOF,
          quoted: true,
        }
      }
      if (q + 1 >= len || src.charCodeAt(q + 1) !== quoteCode) {
        if (out.length + (q - segStart) > maxFieldLength) {
          throw csvError('ERR_CSV_MAX_FIELD_LENGTH', rowNum, colNum, quoteStart)
        }
        value = out + src.slice(segStart, q)
        afterQuote = q + 1
        break
      }
    }
  }

  let k = afterQuote
  if (cfg.trim) {
    while (k < len) {
      const c = src.charCodeAt(k)
      if ((cfg.trimSpace && c === 32) || (cfg.trimTab && c === 9)) k++
      else break
    }
  }

  if (k >= len) return { value, nextPos: len, term: TERM_EOF, quoted: true }
  const nextChar = src.charCodeAt(k)
  if (nextChar === delimCode) {
    return { value, nextPos: k + 1, term: TERM_DELIM, quoted: true }
  }
  if (nextChar === 10 || nextChar === 13) {
    return {
      value,
      nextPos:
        nextChar === 13 && k + 1 < len && src.charCodeAt(k + 1) === 10
          ? k + 2
          : k + 1,
      term: TERM_EOL,
      quoted: true,
    }
  }

  if (cfg.strictQuotes) {
    throw csvError('ERR_CSV_INVALID_CLOSING_QUOTE', rowNum, colNum, k)
  }

  const tail = readUnquotedFieldInMixedRow(
    src,
    afterQuote,
    len,
    cfg,
    rowNum,
    colNum
  )
  const combined = value + tail.value
  if (combined.length > maxFieldLength) {
    throw csvError('ERR_CSV_MAX_FIELD_LENGTH', rowNum, colNum, quoteStart)
  }
  return {
    value: combined,
    nextPos: tail.nextPos,
    term: tail.term,
    quoted: true,
  }
}

/**
 * Read one field (quoted or unquoted) from a mixed/quoted row without extra allocations.
 *
 * @param {string} src
 * @param {number} p
 * @param {number} len
 * @param {ResolvedParseConfig} cfg
 * @param {number} rowNum
 * @param {number} colNum
 * @returns {{ value: string, nextPos: number, term: number, quoted: boolean }}
 */
function readMixedRowField(src, p, len, cfg, rowNum, colNum) {
  let fieldStart = p
  if (cfg.trim) {
    while (fieldStart < len) {
      const c = src.charCodeAt(fieldStart)
      if ((cfg.trimSpace && c === 32) || (cfg.trimTab && c === 9)) fieldStart++
      else break
    }
  }
  return fieldStart < len && src.charCodeAt(fieldStart) === cfg.quoteCode
    ? readQuotedField(src, fieldStart, len, cfg, rowNum, colNum)
    : readUnquotedFieldInMixedRow(src, p, len, cfg, rowNum, colNum)
}

/**
 * Parse a single row containing at least one quote character into an array.
 *
 * @param {string} src
 * @param {number} startPos
 * @param {number} len
 * @param {ResolvedParseConfig} cfg
 * @param {number} rowNum
 * @param {number} remainingCells
 * @param {boolean} applyCast
 * @returns {{ row: any[], nextPos: number }}
 */
function parseQuotedRowToArray(
  src,
  startPos,
  len,
  cfg,
  rowNum,
  remainingCells,
  applyCast
) {
  const maxColumns = cfg.maxColumns
  const cast = applyCast ? cfg.cast : undefined

  /** @type {any[]} */
  const row = []
  let p = startPos
  let col = 0

  while (true) {
    if (col >= maxColumns)
      throw csvError('ERR_CSV_MAX_COLUMNS', rowNum, col + 1, p)
    if (col >= remainingCells)
      throw csvError('ERR_CSV_MAX_CELLS', rowNum, col + 1, p)

    const field = readMixedRowField(src, p, len, cfg, rowNum, col + 1)
    row.push(
      cast === undefined
        ? field.value
        : cast(field.value, { row: rowNum, column: col, quoted: field.quoted })
    )
    col++
    p = field.nextPos
    if (field.term !== TERM_DELIM) return { row, nextPos: p }
  }
}

/**
 * Fill missing trailing columns on a short record object (or throw when strict).
 *
 * @param {Record<string, any>} record
 * @param {readonly string[]} keys
 * @param {number} startCol
 * @param {ResolvedObjectConfig} cfg
 * @param {boolean} hasUnsafeHeader
 * @param {number} dataRowNum
 * @param {number} errorRowNum
 * @param {number} offset
 */
function fillMissingColumns(
  record,
  keys,
  startCol,
  cfg,
  hasUnsafeHeader,
  dataRowNum,
  errorRowNum,
  offset
) {
  if (cfg.strictColumnCount) {
    throw csvError('ERR_CSV_COLUMN_MISMATCH', errorRowNum, startCol, offset)
  }
  const cast = cfg.cast
  for (let i = startCol; i < keys.length; i++) {
    const key = keys[i]
    const val =
      cast === undefined
        ? ''
        : cast('', { row: dataRowNum, column: i, header: key, quoted: false })
    if (hasUnsafeHeader) setSafeProp(record, key, val)
    else record[key] = val
  }
}

/**
 * Parse a quoted row directly into a record object without an intermediate array.
 *
 * @param {string} src
 * @param {number} startPos
 * @param {number} len
 * @param {ResolvedObjectConfig} cfg
 * @param {readonly string[]} keys
 * @param {boolean} hasUnsafeHeader
 * @param {number} dataRowNum
 * @param {number} errorRowNum
 * @returns {{ record: Record<string, any>, nextPos: number }}
 */
function parseQuotedRowToObject(
  src,
  startPos,
  len,
  cfg,
  keys,
  hasUnsafeHeader,
  dataRowNum,
  errorRowNum
) {
  const maxColumns = cfg.maxColumns
  const headerCount = keys.length
  const strictCols = cfg.strictColumnCount
  const cast = cfg.cast

  /** @type {Record<string, any>} */
  const record = cfg.nullPrototype ? Object.create(null) : {}
  let p = startPos
  let col = 0

  while (true) {
    if (col >= maxColumns) {
      throw csvError('ERR_CSV_MAX_COLUMNS', errorRowNum, col + 1, p)
    }

    const field = readMixedRowField(src, p, len, cfg, errorRowNum, col + 1)
    if (col < headerCount) {
      const key = keys[col]
      const val =
        cast === undefined
          ? field.value
          : cast(field.value, {
              row: dataRowNum,
              column: col,
              header: key,
              quoted: field.quoted,
            })
      if (hasUnsafeHeader) setSafeProp(record, key, val)
      else record[key] = val
    } else if (strictCols) {
      throw csvError('ERR_CSV_COLUMN_MISMATCH', errorRowNum, col + 1, p)
    }

    col++
    p = field.nextPos

    if (field.term !== TERM_DELIM) {
      if (col < headerCount) {
        fillMissingColumns(
          record,
          keys,
          col,
          cfg,
          hasUnsafeHeader,
          dataRowNum,
          errorRowNum,
          startPos
        )
      }
      return { record, nextPos: p }
    }
  }
}

/**
 * Parse a complete RFC 4180 CSV or TSV document into an array of row arrays.
 *
 * @template [T=string]
 * @param {CsvInput} input
 * @param {CsvParseOptions<T>} [options]
 * @returns {CsvRow<T>[]}
 */
export function parse(input, options) {
  let cfg = normalizeParseOptions(options)
  const src = decodeCsvInput(input, cfg.maxBytes, cfg.bom)
  const len = src.length
  if (len === 0) return []

  let pos = 0
  if (cfg.sepDirective) {
    const sep = matchSepDirective(src)
    if (sep !== undefined) {
      cfg = applySepDirective(cfg, sep.delimiter)
      pos = sep.nextPos
      if (pos >= len) return []
    }
  }

  const delimChar = cfg.delimiter
  const delimCode = cfg.delimCode
  const quoteChar = cfg.quote
  const hasQuote = cfg.hasQuote
  const hasComment = cfg.hasComment
  const commentCode = cfg.commentCode
  const skipEmpty = cfg.skipEmptyLines
  const strictCols = cfg.strictColumnCount
  const maxRows = cfg.maxRows
  const maxColumns = cfg.maxColumns
  const maxCells = cfg.maxCells
  const maxFieldLength = cfg.maxFieldLength
  const fastSplitEligible = !cfg.trim && cfg.cast === undefined

  /** @type {CsvRow<T>[]} */
  const rows = []
  let expectedCols = -1
  let totalCells = 0

  let nextQuote = hasQuote ? src.indexOf(quoteChar, pos) : -1
  let nextDelim = src.indexOf(delimChar, pos)
  let nextNl = src.indexOf('\n', pos)
  let nextCr = src.indexOf('\r', pos)

  while (pos < len) {
    if (nextNl !== -1 && nextNl < pos) nextNl = src.indexOf('\n', pos)
    if (nextCr !== -1 && nextCr < pos) nextCr = src.indexOf('\r', pos)

    let lineEnd
    let afterLine
    if (nextCr !== -1 && (nextNl === -1 || nextCr < nextNl)) {
      lineEnd = nextCr
      afterLine = nextCr + 1 === nextNl ? nextNl + 1 : nextCr + 1
    } else if (nextNl === -1) {
      lineEnd = len
      afterLine = len
    } else {
      lineEnd = nextNl
      afterLine = nextNl + 1
    }

    if (
      (hasComment && src.charCodeAt(pos) === commentCode) ||
      (lineEnd === pos && skipEmpty !== false)
    ) {
      pos = afterLine
      continue
    }

    if (nextQuote !== -1 && nextQuote < pos) {
      nextQuote = src.indexOf(quoteChar, pos)
    }

    /** @type {any[]} */
    let row
    let nextPos

    if (nextQuote === -1 || nextQuote >= lineEnd) {
      if (
        skipEmpty === 'greedy' &&
        isBlankSpan(src, pos, lineEnd, delimCode !== 32, delimCode !== 9)
      ) {
        pos = afterLine
        continue
      }

      const rowNum = rows.length + 1
      if (rows.length >= maxRows)
        throw csvError('ERR_CSV_MAX_ROWS', rowNum, 1, pos)
      if (nextDelim !== -1 && nextDelim < pos) {
        nextDelim = src.indexOf(delimChar, pos)
      }

      const lineLen = lineEnd - pos
      const remainingCells = maxCells - totalCells
      if (
        fastSplitEligible &&
        lineLen < maxColumns &&
        lineLen < remainingCells &&
        lineLen <= maxFieldLength
      ) {
        row =
          nextDelim === -1 || nextDelim >= lineEnd
            ? [src.slice(pos, lineEnd)]
            : src.slice(pos, lineEnd).split(delimChar)
      } else {
        const res = parseUnquotedLine(
          src,
          pos,
          lineEnd,
          nextDelim,
          cfg,
          rowNum,
          remainingCells,
          true,
          0,
          false
        )
        row = res.row
        nextDelim = res.nextDelim
      }
      nextPos = afterLine
    } else {
      const rowNum = rows.length + 1
      if (rows.length >= maxRows)
        throw csvError('ERR_CSV_MAX_ROWS', rowNum, 1, pos)
      const res = parseQuotedRowToArray(
        src,
        pos,
        len,
        cfg,
        rowNum,
        maxCells - totalCells,
        true
      )
      row = res.row
      nextPos = res.nextPos
    }

    if (strictCols) {
      if (expectedCols === -1) expectedCols = row.length
      else if (row.length !== expectedCols) {
        throw csvError(
          'ERR_CSV_COLUMN_MISMATCH',
          rows.length + 1,
          row.length,
          pos
        )
      }
    }

    totalCells += row.length
    rows.push(row)
    pos = nextPos
  }

  return rows
}

/**
 * Parse a complete RFC 4180 CSV or TSV document directly into an array of
 * header-keyed objects without allocating intermediate row arrays.
 *
 * @template [T=string]
 * @param {CsvInput} input
 * @param {CsvParseObjectsOptions<T>} [options]
 * @returns {CsvRecord<T>[]}
 */
export function parseObjects(input, options) {
  let cfg = normalizeObjectOptions(options)
  const src = decodeCsvInput(input, cfg.maxBytes, cfg.bom)
  const len = src.length

  /** @type {string[] | undefined} */
  let keys
  let hasUnsafeHeader = false

  if (Array.isArray(cfg.headers)) {
    const prepared = prepareHeaders(cfg.headers, cfg, 1)
    keys = prepared.keys
    hasUnsafeHeader = prepared.hasUnsafeHeader
  }

  if (len === 0) return []

  let pos = 0
  if (cfg.sepDirective) {
    const sep = matchSepDirective(src)
    if (sep !== undefined) {
      cfg = applySepDirective(cfg, sep.delimiter)
      pos = sep.nextPos
      if (pos >= len) return []
    }
  }

  const delimChar = cfg.delimiter
  const delimCode = cfg.delimCode
  const quoteChar = cfg.quote
  const hasQuote = cfg.hasQuote
  const hasComment = cfg.hasComment
  const commentCode = cfg.commentCode
  const skipEmpty = cfg.skipEmptyLines
  const trim = cfg.trim
  const strictCols = cfg.strictColumnCount
  const maxRows = cfg.maxRows
  const maxColumns = cfg.maxColumns
  const maxCells = cfg.maxCells
  const maxFieldLength = cfg.maxFieldLength
  const cast = cfg.cast
  const nullProto = cfg.nullPrototype

  const headerRowOffset = Array.isArray(cfg.headers) ? 1 : 2
  /** @type {CsvRecord<T>[]} */
  const records = []
  let totalCells = 0
  let headerCount = keys === undefined ? 0 : keys.length
  let fastDirectEligible =
    headerCount > 0 && !trim && cast === undefined && !hasUnsafeHeader

  let nextQuote = hasQuote ? src.indexOf(quoteChar, pos) : -1
  let nextDelim = src.indexOf(delimChar, pos)
  let nextNl = src.indexOf('\n', pos)
  let nextCr = src.indexOf('\r', pos)

  while (pos < len) {
    if (nextNl !== -1 && nextNl < pos) nextNl = src.indexOf('\n', pos)
    if (nextCr !== -1 && nextCr < pos) nextCr = src.indexOf('\r', pos)

    let lineEnd
    let afterLine
    if (nextCr !== -1 && (nextNl === -1 || nextCr < nextNl)) {
      lineEnd = nextCr
      afterLine = nextCr + 1 === nextNl ? nextNl + 1 : nextCr + 1
    } else if (nextNl === -1) {
      lineEnd = len
      afterLine = len
    } else {
      lineEnd = nextNl
      afterLine = nextNl + 1
    }

    if (
      (hasComment && src.charCodeAt(pos) === commentCode) ||
      (lineEnd === pos && skipEmpty !== false)
    ) {
      pos = afterLine
      continue
    }

    if (nextQuote !== -1 && nextQuote < pos) {
      nextQuote = src.indexOf(quoteChar, pos)
    }

    const isUnquotedLine = nextQuote === -1 || nextQuote >= lineEnd
    if (
      isUnquotedLine &&
      skipEmpty === 'greedy' &&
      isBlankSpan(src, pos, lineEnd, delimCode !== 32, delimCode !== 9)
    ) {
      pos = afterLine
      continue
    }

    // Resolve header row from the first non-skipped record when `headers: true`.
    if (keys === undefined) {
      /** @type {string[]} */
      let rawHeaders
      if (isUnquotedLine) {
        const headerRes = parseUnquotedLine(
          src,
          pos,
          lineEnd,
          nextDelim,
          cfg,
          1,
          Number.POSITIVE_INFINITY,
          false,
          0,
          false
        )
        rawHeaders = headerRes.row
        nextDelim = headerRes.nextDelim
        pos = afterLine
      } else {
        const res = parseQuotedRowToArray(
          src,
          pos,
          len,
          cfg,
          1,
          Number.POSITIVE_INFINITY,
          false
        )
        rawHeaders = res.row
        pos = res.nextPos
      }
      const prepared = prepareHeaders(rawHeaders, cfg, 1)
      keys = prepared.keys
      hasUnsafeHeader = prepared.hasUnsafeHeader
      headerCount = keys.length
      fastDirectEligible =
        headerCount > 0 && !trim && cast === undefined && !hasUnsafeHeader
      continue
    }

    const dataRowNum = records.length + 1
    const errorRowNum = records.length + headerRowOffset
    if (records.length >= maxRows) {
      throw csvError('ERR_CSV_MAX_ROWS', errorRowNum, 1, pos)
    }
    if (totalCells + headerCount > maxCells) {
      throw csvError('ERR_CSV_MAX_CELLS', errorRowNum, 1, pos)
    }

    if (!isUnquotedLine) {
      const res = parseQuotedRowToObject(
        src,
        pos,
        len,
        cfg,
        keys,
        hasUnsafeHeader,
        dataRowNum,
        errorRowNum
      )
      totalCells += headerCount
      records.push(res.record)
      pos = res.nextPos
      continue
    }

    const lineLen = lineEnd - pos
    /** @type {Record<string, any>} */
    const record = nullProto ? Object.create(null) : {}

    if (fastDirectEligible && lineLen <= maxFieldLength) {
      // Ultra-fast direct-to-object path: zero intermediate arrays, monotonic
      // nextDelim, single monomorphic hidden class per table.
      let p = pos
      let col = 0
      let hasExtra = false

      while (col < headerCount) {
        if (nextDelim !== -1 && nextDelim < p) {
          nextDelim = src.indexOf(delimChar, p)
        }
        if (nextDelim === -1 || nextDelim >= lineEnd) {
          record[keys[col]] = src.slice(p, lineEnd)
          col++
          break
        }
        record[keys[col]] = src.slice(p, nextDelim)
        col++
        p = nextDelim + 1
        if (col === headerCount) {
          hasExtra = true
          break
        }
      }

      if (hasExtra) {
        if (strictCols) {
          throw csvError(
            'ERR_CSV_COLUMN_MISMATCH',
            errorRowNum,
            headerCount + 1,
            p
          )
        }
        if (lineEnd - p >= maxColumns - headerCount) {
          let extraCol = headerCount
          let ep = p
          while (true) {
            if (extraCol >= maxColumns) {
              throw csvError(
                'ERR_CSV_MAX_COLUMNS',
                errorRowNum,
                extraCol + 1,
                ep
              )
            }
            if (nextDelim !== -1 && nextDelim < ep) {
              nextDelim = src.indexOf(delimChar, ep)
            }
            extraCol++
            if (nextDelim === -1 || nextDelim >= lineEnd) break
            ep = nextDelim + 1
          }
        }
      } else if (col < headerCount) {
        if (strictCols) {
          throw csvError('ERR_CSV_COLUMN_MISMATCH', errorRowNum, col, pos)
        }
        for (; col < headerCount; col++) record[keys[col]] = ''
      }
    } else {
      const res = parseUnquotedLine(
        src,
        pos,
        lineEnd,
        nextDelim,
        cfg,
        errorRowNum,
        Number.POSITIVE_INFINITY,
        false,
        0,
        false
      )
      nextDelim = res.nextDelim
      const rawRow = res.row
      if (strictCols && rawRow.length !== headerCount) {
        throw csvError(
          'ERR_CSV_COLUMN_MISMATCH',
          errorRowNum,
          rawRow.length,
          pos
        )
      }
      for (let i = 0; i < headerCount; i++) {
        const key = keys[i]
        const raw = i < rawRow.length ? rawRow[i] : ''
        const val =
          cast === undefined
            ? raw
            : cast(raw, {
                row: dataRowNum,
                column: i,
                header: key,
                quoted: false,
              })
        if (hasUnsafeHeader) setSafeProp(record, key, val)
        else record[key] = val
      }
    }

    totalCells += headerCount
    records.push(record)
    pos = afterLine
  }

  return records
}
