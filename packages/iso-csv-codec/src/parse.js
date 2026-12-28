/**
 * Fast, strict, `indexOf`-accelerated RFC 4180 CSV & TSV parser.
 *
 * Uses monotonic newline/quote lookahead (`indexOf`) to bulk-scan unquoted
 * rows with zero regexes, and direct-to-object row construction in
 * {@link parseObjects} without intermediate row arrays.
 *
 * @module
 */

import { CsvError } from './errors.js'
import {
  normalizeObjectOptions,
  normalizeParseOptions,
  prepareHeaders,
  setSafeProp,
} from './options.js'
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
 * Check whether `[start, end)` contains only trimmable ASCII whitespace.
 *
 * @param {string} src
 * @param {number} start
 * @param {number} end
 * @param {boolean} trimTab
 * @returns {boolean}
 */
function isBlankSpan(src, start, end, trimTab) {
  for (let i = start; i < end; i++) {
    const c = src.charCodeAt(i)
    if (c !== 32 && !(trimTab && c === 9)) return false
  }
  return true
}

/**
 * Slice `[start, end)` with optional ASCII space (and optional tab) trimming.
 *
 * @param {string} src
 * @param {number} start
 * @param {number} end
 * @param {boolean} trimTab
 * @returns {string}
 */
function sliceTrimmed(src, start, end, trimTab) {
  let s = start
  let e = end
  while (s < e) {
    const c = src.charCodeAt(s)
    if (c === 32 || (trimTab && c === 9)) s++
    else break
  }
  while (e > s) {
    const c = src.charCodeAt(e - 1)
    if (c === 32 || (trimTab && c === 9)) e--
    else break
  }
  return src.slice(s, e)
}

/**
 * Find the end of an unquoted field inside a row that contains quotes elsewhere.
 *
 * @param {string} src
 * @param {number} start
 * @param {number} len
 * @param {ResolvedParseConfig} cfg
 * @param {number} rowNum
 * @param {number} colNum
 * @returns {{ value: string, nextPos: number, term: number }}
 */
function readUnquotedFieldInMixedRow(src, start, len, cfg, rowNum, colNum) {
  const delimCode = cfg.delimCode
  const quoteCode = cfg.quoteCode
  const strictQuotes = cfg.strictQuotes
  const maxFieldLength = cfg.maxFieldLength

  let i = start
  while (i < len) {
    const c = src.charCodeAt(i)
    if (c === delimCode) {
      const value = cfg.trim
        ? sliceTrimmed(src, start, i, cfg.trimTab)
        : src.slice(start, i)
      if (value.length > maxFieldLength) {
        throw new CsvError(
          'max-field-length',
          'CSV field exceeds maximum length',
          { row: rowNum, column: colNum, offset: start }
        )
      }
      return { value, nextPos: i + 1, term: TERM_DELIM }
    }
    if (c === 10) {
      const value = cfg.trim
        ? sliceTrimmed(src, start, i, cfg.trimTab)
        : src.slice(start, i)
      if (value.length > maxFieldLength) {
        throw new CsvError(
          'max-field-length',
          'CSV field exceeds maximum length',
          { row: rowNum, column: colNum, offset: start }
        )
      }
      return { value, nextPos: i + 1, term: TERM_EOL }
    }
    if (c === 13) {
      const value = cfg.trim
        ? sliceTrimmed(src, start, i, cfg.trimTab)
        : src.slice(start, i)
      if (value.length > maxFieldLength) {
        throw new CsvError(
          'max-field-length',
          'CSV field exceeds maximum length',
          { row: rowNum, column: colNum, offset: start }
        )
      }
      const nextPos =
        i + 1 < len && src.charCodeAt(i + 1) === 10 ? i + 2 : i + 1
      return { value, nextPos, term: TERM_EOL }
    }
    if (strictQuotes && c === quoteCode) {
      throw new CsvError(
        'unexpected-quote',
        'Unexpected quote character inside unquoted CSV field',
        { row: rowNum, column: colNum, offset: i }
      )
    }
    i++
  }

  const value = cfg.trim
    ? sliceTrimmed(src, start, len, cfg.trimTab)
    : src.slice(start, len)
  if (value.length > maxFieldLength) {
    throw new CsvError('max-field-length', 'CSV field exceeds maximum length', {
      row: rowNum,
      column: colNum,
      offset: start,
    })
  }
  return { value, nextPos: len, term: TERM_EOF }
}

/**
 * Read a single quoted field starting at `quoteStart` (`src[quoteStart] === quoteChar`).
 * Uses `indexOf(quoteChar)` to jump across field content with zero regexes.
 *
 * @param {string} src
 * @param {number} quoteStart
 * @param {number} len
 * @param {ResolvedParseConfig} cfg
 * @param {number} rowNum
 * @param {number} colNum
 * @returns {{ value: string, nextPos: number, term: number }}
 */
function readQuotedField(src, quoteStart, len, cfg, rowNum, colNum) {
  const quoteChar = cfg.quote
  const quoteCode = cfg.quoteCode
  const delimCode = cfg.delimCode
  const maxFieldLength = cfg.maxFieldLength

  let q = src.indexOf(quoteChar, quoteStart + 1)
  if (q === -1) {
    if (cfg.strictQuotes) {
      throw new CsvError('unclosed-quote', 'Unclosed quoted CSV field', {
        row: rowNum,
        column: colNum,
        offset: quoteStart,
      })
    }
    const raw = src.slice(quoteStart + 1, len)
    if (raw.length > maxFieldLength) {
      throw new CsvError(
        'max-field-length',
        'CSV field exceeds maximum length',
        { row: rowNum, column: colNum, offset: quoteStart }
      )
    }
    return { value: raw, nextPos: len, term: TERM_EOF }
  }

  /** @type {string} */
  let value
  let afterQuote

  if (q + 1 >= len || src.charCodeAt(q + 1) !== quoteCode) {
    // Fast path: no doubled quotes inside this field.
    const spanLen = q - (quoteStart + 1)
    if (spanLen > maxFieldLength) {
      throw new CsvError(
        'max-field-length',
        'CSV field exceeds maximum length',
        { row: rowNum, column: colNum, offset: quoteStart }
      )
    }
    value = src.slice(quoteStart + 1, q)
    afterQuote = q + 1
  } else {
    // Unescape doubled quotes via indexOf loop.
    let segStart = quoteStart + 1
    let out = ''
    while (true) {
      const pieceLen = q - segStart
      if (out.length + pieceLen + 1 > maxFieldLength) {
        throw new CsvError(
          'max-field-length',
          'CSV field exceeds maximum length',
          { row: rowNum, column: colNum, offset: quoteStart }
        )
      }
      out += src.slice(segStart, q) + quoteChar
      segStart = q + 2
      q = src.indexOf(quoteChar, segStart)
      if (q === -1) {
        if (cfg.strictQuotes) {
          throw new CsvError('unclosed-quote', 'Unclosed quoted CSV field', {
            row: rowNum,
            column: colNum,
            offset: quoteStart,
          })
        }
        const tailLen = len - segStart
        if (out.length + tailLen > maxFieldLength) {
          throw new CsvError(
            'max-field-length',
            'CSV field exceeds maximum length',
            { row: rowNum, column: colNum, offset: quoteStart }
          )
        }
        return {
          value: out + src.slice(segStart, len),
          nextPos: len,
          term: TERM_EOF,
        }
      }
      if (q + 1 >= len || src.charCodeAt(q + 1) !== quoteCode) {
        const tailLen = q - segStart
        if (out.length + tailLen > maxFieldLength) {
          throw new CsvError(
            'max-field-length',
            'CSV field exceeds maximum length',
            { row: rowNum, column: colNum, offset: quoteStart }
          )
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
      if (c === 32 || (cfg.trimTab && c === 9)) k++
      else break
    }
  }

  if (k >= len) {
    return { value, nextPos: len, term: TERM_EOF }
  }

  const nextChar = src.charCodeAt(k)
  if (nextChar === delimCode) {
    return { value, nextPos: k + 1, term: TERM_DELIM }
  }
  if (nextChar === 10) {
    return { value, nextPos: k + 1, term: TERM_EOL }
  }
  if (nextChar === 13) {
    const nextPos = k + 1 < len && src.charCodeAt(k + 1) === 10 ? k + 2 : k + 1
    return { value, nextPos, term: TERM_EOL }
  }

  if (cfg.strictQuotes) {
    throw new CsvError(
      'invalid-closing-quote',
      'Unexpected character after closing quote in CSV field',
      { row: rowNum, column: colNum, offset: k }
    )
  }

  // Relaxed mode: append trailing characters until delimiter or newline.
  let end = afterQuote
  while (end < len) {
    const c = src.charCodeAt(end)
    if (c === delimCode || c === 10 || c === 13) break
    end++
  }
  const extra = cfg.trim
    ? sliceTrimmed(src, afterQuote, end, cfg.trimTab)
    : src.slice(afterQuote, end)
  const combined = value + extra
  if (combined.length > maxFieldLength) {
    throw new CsvError('max-field-length', 'CSV field exceeds maximum length', {
      row: rowNum,
      column: colNum,
      offset: quoteStart,
    })
  }
  if (end >= len) return { value: combined, nextPos: len, term: TERM_EOF }
  const endCode = src.charCodeAt(end)
  if (endCode === delimCode) {
    return { value: combined, nextPos: end + 1, term: TERM_DELIM }
  }
  if (endCode === 10) {
    return { value: combined, nextPos: end + 1, term: TERM_EOL }
  }
  const nextPos =
    end + 1 < len && src.charCodeAt(end + 1) === 10 ? end + 2 : end + 1
  return { value: combined, nextPos, term: TERM_EOL }
}

/**
 * Parse a single row that contains at least one quote character into an array.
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
  const quoteCode = cfg.quoteCode
  const maxColumns = cfg.maxColumns
  const cast = applyCast ? cfg.cast : undefined
  const trim = cfg.trim
  const trimTab = cfg.trimTab

  /** @type {any[]} */
  const row = []
  let p = startPos
  let col = 0

  while (true) {
    if (col >= maxColumns) {
      throw new CsvError(
        'max-columns',
        'CSV row exceeds maximum column count',
        { row: rowNum, column: col + 1, offset: p }
      )
    }
    if (col >= remainingCells) {
      throw new CsvError('max-cells', 'CSV input exceeds maximum cell count', {
        row: rowNum,
        column: col + 1,
        offset: p,
      })
    }

    let fieldStart = p
    if (trim) {
      while (fieldStart < len) {
        const c = src.charCodeAt(fieldStart)
        if (c === 32 || (trimTab && c === 9)) fieldStart++
        else break
      }
    }

    /** @type {{ value: string, nextPos: number, term: number }} */
    let field
    /** @type {boolean} */
    let quoted

    if (fieldStart < len && src.charCodeAt(fieldStart) === quoteCode) {
      quoted = true
      field = readQuotedField(src, fieldStart, len, cfg, rowNum, col + 1)
    } else {
      quoted = false
      field = readUnquotedFieldInMixedRow(src, p, len, cfg, rowNum, col + 1)
    }

    row.push(
      cast === undefined
        ? field.value
        : cast(field.value, { row: rowNum, column: col, quoted })
    )
    col++
    p = field.nextPos

    if (field.term !== TERM_DELIM) {
      return { row, nextPos: p }
    }
  }
}

/**
 * Parse an unquoted line `[pos, lineEnd)` into an array with full bounds,
 * optional trimming, optional casting, and monotonic `nextDelim` tracking.
 *
 * @param {string} src
 * @param {number} pos
 * @param {number} lineEnd
 * @param {number} nextDelim
 * @param {ResolvedParseConfig} cfg
 * @param {number} rowNum
 * @param {number} remainingCells
 * @param {boolean} applyCast
 * @returns {{ row: any[], nextDelim: number }}
 */
function parseUnquotedLineToArray(
  src,
  pos,
  lineEnd,
  nextDelim,
  cfg,
  rowNum,
  remainingCells,
  applyCast
) {
  const delimChar = cfg.delimiter
  const maxColumns = cfg.maxColumns
  const maxFieldLength = cfg.maxFieldLength
  const trim = cfg.trim
  const trimTab = cfg.trimTab
  const cast = applyCast ? cfg.cast : undefined
  const checkFieldLen = lineEnd - pos > maxFieldLength

  /** @type {any[]} */
  const row = []
  let p = pos
  let col = 0
  let delim = nextDelim

  while (true) {
    if (col >= maxColumns) {
      throw new CsvError(
        'max-columns',
        'CSV row exceeds maximum column count',
        { row: rowNum, column: col + 1, offset: p }
      )
    }
    if (col >= remainingCells) {
      throw new CsvError('max-cells', 'CSV input exceeds maximum cell count', {
        row: rowNum,
        column: col + 1,
        offset: p,
      })
    }

    if (delim !== -1 && delim < p) {
      delim = src.indexOf(delimChar, p)
    }
    const end = delim === -1 || delim >= lineEnd ? lineEnd : delim
    const raw = trim ? sliceTrimmed(src, p, end, trimTab) : src.slice(p, end)

    if (checkFieldLen && raw.length > maxFieldLength) {
      throw new CsvError(
        'max-field-length',
        'CSV field exceeds maximum length',
        { row: rowNum, column: col + 1, offset: p }
      )
    }

    row.push(
      cast === undefined
        ? raw
        : cast(raw, { row: rowNum, column: col, quoted: false })
    )
    col++

    if (delim === -1 || delim >= lineEnd) break
    p = delim + 1
  }

  return { row, nextDelim: delim }
}

/**
 * Parse a complete RFC 4180 CSV or TSV document into an array of row arrays.
 *
 * Accepts `string` or UTF-8 `Uint8Array` input, enforces `maxBytes`, `maxRows`,
 * `maxColumns`, `maxCells`, and `maxFieldLength`, strips an optional UTF-8 BOM,
 * and validates RFC 4180 quoting strictly by default.
 *
 * @template [T=string]
 * @param {CsvInput} input
 * @param {CsvParseOptions<T>} [options]
 * @returns {CsvRow<T>[]}
 */
export function parse(input, options) {
  const cfg = normalizeParseOptions(options)
  const src = decodeCsvInput(input, cfg.maxBytes, cfg.bom)
  const len = src.length
  if (len === 0) return []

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
  const fastSplitEligible = !trim && cast === undefined

  /** @type {CsvRow<T>[]} */
  const rows = []
  let expectedCols = -1
  let totalCells = 0

  let pos = 0
  let nextQuote = hasQuote ? src.indexOf(quoteChar, 0) : -1
  let nextDelim = src.indexOf(delimChar, 0)
  let nextNl = src.indexOf('\n', 0)
  let nextCr = src.indexOf('\r', 0)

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

    if (hasComment && src.charCodeAt(pos) === commentCode) {
      pos = afterLine
      continue
    }

    if (lineEnd === pos) {
      if (skipEmpty !== false) {
        pos = afterLine
        continue
      }
      const rowNum = rows.length + 1
      if (rows.length >= maxRows) {
        throw new CsvError('max-rows', 'CSV input exceeds maximum row count', {
          row: rowNum,
          column: 1,
          offset: pos,
        })
      }
      if (totalCells + 1 > maxCells) {
        throw new CsvError(
          'max-cells',
          'CSV input exceeds maximum cell count',
          { row: rowNum, column: 1, offset: pos }
        )
      }
      if (strictCols) {
        if (expectedCols === -1) expectedCols = 1
        else if (expectedCols !== 1) {
          throw new CsvError(
            'column-mismatch',
            'CSV row column count does not match expected column count',
            { row: rowNum, column: 1, offset: pos }
          )
        }
      }
      const emptyVal =
        cast === undefined
          ? /** @type {T} */ ('')
          : cast('', { row: rowNum, column: 0, quoted: false })
      totalCells += 1
      rows.push([emptyVal])
      pos = afterLine
      continue
    }

    if (nextQuote !== -1 && nextQuote < pos) {
      nextQuote = src.indexOf(quoteChar, pos)
    }

    if (nextQuote === -1 || nextQuote >= lineEnd) {
      // Fast unquoted row path: provably free of quotes on [pos, lineEnd).
      if (
        skipEmpty === 'greedy' &&
        isBlankSpan(src, pos, lineEnd, delimCode !== 9)
      ) {
        pos = afterLine
        continue
      }

      const rowNum = rows.length + 1
      if (rows.length >= maxRows) {
        throw new CsvError('max-rows', 'CSV input exceeds maximum row count', {
          row: rowNum,
          column: 1,
          offset: pos,
        })
      }

      if (nextDelim !== -1 && nextDelim < pos) {
        nextDelim = src.indexOf(delimChar, pos)
      }

      const lineLen = lineEnd - pos
      const remainingCells = maxCells - totalCells
      /** @type {any[]} */
      let row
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
        const res = parseUnquotedLineToArray(
          src,
          pos,
          lineEnd,
          nextDelim,
          cfg,
          rowNum,
          remainingCells,
          true
        )
        row = res.row
        nextDelim = res.nextDelim
      }

      if (strictCols) {
        if (expectedCols === -1) expectedCols = row.length
        else if (row.length !== expectedCols) {
          throw new CsvError(
            'column-mismatch',
            'CSV row column count does not match expected column count',
            { row: rowNum, column: row.length, offset: pos }
          )
        }
      }

      totalCells += row.length
      rows.push(row)
      pos = afterLine
    } else {
      // Quoted row path (may span multiple lines).
      const rowNum = rows.length + 1
      if (rows.length >= maxRows) {
        throw new CsvError('max-rows', 'CSV input exceeds maximum row count', {
          row: rowNum,
          column: 1,
          offset: pos,
        })
      }

      const res = parseQuotedRowToArray(
        src,
        pos,
        len,
        cfg,
        rowNum,
        maxCells - totalCells,
        true
      )
      if (strictCols) {
        if (expectedCols === -1) expectedCols = res.row.length
        else if (res.row.length !== expectedCols) {
          throw new CsvError(
            'column-mismatch',
            'CSV row column count does not match expected column count',
            { row: rowNum, column: res.row.length, offset: pos }
          )
        }
      }

      totalCells += res.row.length
      rows.push(res.row)
      pos = res.nextPos
    }
  }

  return rows
}

/**
 * Parse a quoted row directly into a record object without creating an intermediate array.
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
  const quoteCode = cfg.quoteCode
  const maxColumns = cfg.maxColumns
  const headerCount = keys.length
  const strictCols = cfg.strictColumnCount
  const cast = cfg.cast
  const trim = cfg.trim
  const trimTab = cfg.trimTab

  /** @type {Record<string, any>} */
  const record = cfg.nullPrototype ? Object.create(null) : {}
  let p = startPos
  let col = 0

  while (true) {
    if (col >= maxColumns) {
      throw new CsvError(
        'max-columns',
        'CSV row exceeds maximum column count',
        { row: errorRowNum, column: col + 1, offset: p }
      )
    }

    let fieldStart = p
    if (trim) {
      while (fieldStart < len) {
        const c = src.charCodeAt(fieldStart)
        if (c === 32 || (trimTab && c === 9)) fieldStart++
        else break
      }
    }

    /** @type {{ value: string, nextPos: number, term: number }} */
    let field
    /** @type {boolean} */
    let quoted

    if (fieldStart < len && src.charCodeAt(fieldStart) === quoteCode) {
      quoted = true
      field = readQuotedField(src, fieldStart, len, cfg, errorRowNum, col + 1)
    } else {
      quoted = false
      field = readUnquotedFieldInMixedRow(
        src,
        p,
        len,
        cfg,
        errorRowNum,
        col + 1
      )
    }

    if (col < headerCount) {
      const key = keys[col]
      const val =
        cast === undefined
          ? field.value
          : cast(field.value, {
              row: dataRowNum,
              column: col,
              header: key,
              quoted,
            })
      if (hasUnsafeHeader) setSafeProp(record, key, val)
      else record[key] = val
    } else if (strictCols) {
      throw new CsvError(
        'column-mismatch',
        'CSV row column count does not match header column count',
        { row: errorRowNum, column: col + 1, offset: p }
      )
    }

    col++
    p = field.nextPos

    if (field.term !== TERM_DELIM) {
      if (col < headerCount) {
        if (strictCols) {
          throw new CsvError(
            'column-mismatch',
            'CSV row column count does not match header column count',
            { row: errorRowNum, column: col, offset: startPos }
          )
        }
        for (let i = col; i < headerCount; i++) {
          const key = keys[i]
          const val =
            cast === undefined
              ? ''
              : cast('', {
                  row: dataRowNum,
                  column: i,
                  header: key,
                  quoted: false,
                })
          if (hasUnsafeHeader) setSafeProp(record, key, val)
          else record[key] = val
        }
      }
      return { record, nextPos: p }
    }
  }
}

/**
 * Parse a complete RFC 4180 CSV or TSV document directly into an array of
 * header-keyed objects without allocating intermediate row arrays.
 *
 * Preserves exact string values by default (no silent number/boolean guessing)
 * and guards against `__proto__`, `constructor`, and `prototype` pollution.
 *
 * @template [T=string]
 * @param {CsvInput} input
 * @param {CsvParseObjectsOptions<T>} [options]
 * @returns {CsvRecord<T>[]}
 */
export function parseObjects(input, options) {
  const cfg = normalizeObjectOptions(options)
  const src = decodeCsvInput(input, cfg.maxBytes, cfg.bom)
  const len = src.length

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
  let nextQuote = hasQuote ? src.indexOf(quoteChar, 0) : -1
  let nextDelim = src.indexOf(delimChar, 0)
  let nextNl = src.indexOf('\n', 0)
  let nextCr = src.indexOf('\r', 0)

  // Step 1: resolve header row from input when `headers: true`.
  while (keys === undefined && pos < len) {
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

    if (hasComment && src.charCodeAt(pos) === commentCode) {
      pos = afterLine
      continue
    }
    if (lineEnd === pos) {
      if (skipEmpty !== false) {
        pos = afterLine
        continue
      }
      const prepared = prepareHeaders([''], cfg, 1)
      keys = prepared.keys
      hasUnsafeHeader = prepared.hasUnsafeHeader
      pos = afterLine
      break
    }

    if (nextQuote !== -1 && nextQuote < pos) {
      nextQuote = src.indexOf(quoteChar, pos)
    }

    if (nextQuote === -1 || nextQuote >= lineEnd) {
      if (
        skipEmpty === 'greedy' &&
        isBlankSpan(src, pos, lineEnd, delimCode !== 9)
      ) {
        pos = afterLine
        continue
      }
      const headerRes = parseUnquotedLineToArray(
        src,
        pos,
        lineEnd,
        nextDelim,
        cfg,
        1,
        Number.POSITIVE_INFINITY,
        false
      )
      nextDelim = headerRes.nextDelim
      const prepared = prepareHeaders(headerRes.row, cfg, 1)
      keys = prepared.keys
      hasUnsafeHeader = prepared.hasUnsafeHeader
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
      const prepared = prepareHeaders(res.row, cfg, 1)
      keys = prepared.keys
      hasUnsafeHeader = prepared.hasUnsafeHeader
      pos = res.nextPos
    }
  }

  if (keys === undefined || pos >= len) return []

  const headerCount = keys.length
  const headerRowOffset = Array.isArray(cfg.headers) ? 1 : 2
  const fastDirectEligible =
    headerCount > 0 && !trim && cast === undefined && !hasUnsafeHeader

  /** @type {CsvRecord<T>[]} */
  const records = []
  let totalCells = 0

  // Step 2: parse data rows directly into record objects.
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

    if (hasComment && src.charCodeAt(pos) === commentCode) {
      pos = afterLine
      continue
    }

    if (lineEnd === pos) {
      if (skipEmpty !== false) {
        pos = afterLine
        continue
      }
      const dataRowNum = records.length + 1
      const errorRowNum = records.length + headerRowOffset
      if (records.length >= maxRows) {
        throw new CsvError('max-rows', 'CSV input exceeds maximum row count', {
          row: errorRowNum,
          column: 1,
          offset: pos,
        })
      }
      if (strictCols && headerCount !== 1) {
        throw new CsvError(
          'column-mismatch',
          'CSV row column count does not match header column count',
          { row: errorRowNum, column: 1, offset: pos }
        )
      }
      if (totalCells + headerCount > maxCells) {
        throw new CsvError(
          'max-cells',
          'CSV input exceeds maximum cell count',
          { row: errorRowNum, column: 1, offset: pos }
        )
      }
      /** @type {Record<string, any>} */
      const record = nullProto ? Object.create(null) : {}
      for (let i = 0; i < headerCount; i++) {
        const key = keys[i]
        const val =
          cast === undefined
            ? ''
            : cast('', {
                row: dataRowNum,
                column: i,
                header: key,
                quoted: false,
              })
        if (hasUnsafeHeader) setSafeProp(record, key, val)
        else record[key] = val
      }
      totalCells += headerCount
      records.push(record)
      pos = afterLine
      continue
    }

    if (nextQuote !== -1 && nextQuote < pos) {
      nextQuote = src.indexOf(quoteChar, pos)
    }

    if (nextQuote === -1 || nextQuote >= lineEnd) {
      if (
        skipEmpty === 'greedy' &&
        isBlankSpan(src, pos, lineEnd, delimCode !== 9)
      ) {
        pos = afterLine
        continue
      }

      const dataRowNum = records.length + 1
      const errorRowNum = records.length + headerRowOffset
      if (records.length >= maxRows) {
        throw new CsvError('max-rows', 'CSV input exceeds maximum row count', {
          row: errorRowNum,
          column: 1,
          offset: pos,
        })
      }
      if (totalCells + headerCount > maxCells) {
        throw new CsvError(
          'max-cells',
          'CSV input exceeds maximum cell count',
          { row: errorRowNum, column: 1, offset: pos }
        )
      }

      const lineLen = lineEnd - pos

      if (fastDirectEligible && lineLen <= maxFieldLength) {
        // Ultra-fast direct-to-object path: zero intermediate arrays, zero regex,
        // monotonic nextDelim, single monomorphic hidden class per table.
        /** @type {Record<string, any>} */
        const record = nullProto ? Object.create(null) : {}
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
            throw new CsvError(
              'column-mismatch',
              'CSV row column count does not match header column count',
              { row: errorRowNum, column: headerCount + 1, offset: p }
            )
          }
          if (lineEnd - p >= maxColumns - headerCount) {
            let extraCol = headerCount
            let ep = p
            while (true) {
              if (extraCol >= maxColumns) {
                throw new CsvError(
                  'max-columns',
                  'CSV row exceeds maximum column count',
                  { row: errorRowNum, column: extraCol + 1, offset: ep }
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
            throw new CsvError(
              'column-mismatch',
              'CSV row column count does not match header column count',
              { row: errorRowNum, column: col, offset: pos }
            )
          }
          for (; col < headerCount; col++) {
            record[keys[col]] = ''
          }
        }

        totalCells += headerCount
        records.push(record)
        pos = afterLine
      } else {
        // General unquoted direct-to-object path (trim / cast / unsafe headers / long line).
        /** @type {Record<string, any>} */
        const record = nullProto ? Object.create(null) : {}
        const checkFieldLen = lineLen > maxFieldLength
        let p = pos
        let col = 0

        while (true) {
          if (col >= maxColumns) {
            throw new CsvError(
              'max-columns',
              'CSV row exceeds maximum column count',
              { row: errorRowNum, column: col + 1, offset: p }
            )
          }
          if (nextDelim !== -1 && nextDelim < p) {
            nextDelim = src.indexOf(delimChar, p)
          }
          const end =
            nextDelim === -1 || nextDelim >= lineEnd ? lineEnd : nextDelim
          const raw = trim
            ? sliceTrimmed(src, p, end, cfg.trimTab)
            : src.slice(p, end)

          if (checkFieldLen && raw.length > maxFieldLength) {
            throw new CsvError(
              'max-field-length',
              'CSV field exceeds maximum length',
              { row: errorRowNum, column: col + 1, offset: p }
            )
          }

          if (col < headerCount) {
            const key = keys[col]
            const val =
              cast === undefined
                ? raw
                : cast(raw, {
                    row: dataRowNum,
                    column: col,
                    header: key,
                    quoted: false,
                  })
            if (hasUnsafeHeader) setSafeProp(record, key, val)
            else record[key] = val
          } else if (strictCols) {
            throw new CsvError(
              'column-mismatch',
              'CSV row column count does not match header column count',
              { row: errorRowNum, column: col + 1, offset: p }
            )
          }

          col++
          if (nextDelim === -1 || nextDelim >= lineEnd) break
          p = nextDelim + 1
        }

        if (col < headerCount) {
          if (strictCols) {
            throw new CsvError(
              'column-mismatch',
              'CSV row column count does not match header column count',
              { row: errorRowNum, column: col, offset: pos }
            )
          }
          for (; col < headerCount; col++) {
            const key = keys[col]
            const val =
              cast === undefined
                ? ''
                : cast('', {
                    row: dataRowNum,
                    column: col,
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
    } else {
      // Quoted direct-to-object path.
      const dataRowNum = records.length + 1
      const errorRowNum = records.length + headerRowOffset
      if (records.length >= maxRows) {
        throw new CsvError('max-rows', 'CSV input exceeds maximum row count', {
          row: errorRowNum,
          column: 1,
          offset: pos,
        })
      }
      if (totalCells + headerCount > maxCells) {
        throw new CsvError(
          'max-cells',
          'CSV input exceeds maximum cell count',
          { row: errorRowNum, column: 1, offset: pos }
        )
      }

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
    }
  }

  return records
}
