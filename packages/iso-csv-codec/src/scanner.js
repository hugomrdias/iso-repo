/**
 * Incremental `O(row)`-memory CSV/TSV streaming scanner, sync/async iterables,
 * and Web `TransformStream` codecs.
 *
 * Handles arbitrary `string` or `Uint8Array` chunk boundaries (including split
 * multi-byte UTF-8 sequences, split UTF-16 surrogate pairs, split UTF-8 BOMs,
 * split `\r\n` pairs, and split `""` escaped quotes) with zero Node-specific
 * stream dependencies.
 *
 * @module
 */

import { CsvError, csvError } from './errors.js'
import {
  normalizeObjectOptions,
  normalizeParseOptions,
  normalizeStringifyOptions,
  prepareHeaders,
  setSafeProp,
} from './options.js'
import {
  applySepDirective,
  MAX_SEP_DIRECTIVE_LENGTH,
  matchSepDirective,
  probeSepPrefix,
} from './sep.js'
import { isBlankSpan, parseUnquotedLine } from './shared.js'
import { formatObjectLine, formatRowLine } from './stringify.js'
import { encodeUtf8, utf8Length } from './utf8.js'

/**
 * @import {
 *   CsvAsyncSource,
 *   CsvInput,
 *   CsvParseObjectsOptions,
 *   CsvParseOptions,
 *   CsvParseStreamOptions,
 *   CsvRecord,
 *   CsvRow,
 *   CsvStringifyStreamOptions,
 *   CsvSyncSource,
 * } from './types.js'
 * @import {
 *   ResolvedObjectConfig,
 *   ResolvedParseConfig,
 *   ResolvedStringifyConfig,
 * } from './options.js'
 */

const STATE_ROW_START = 0
const STATE_FIELD_START = 1
const STATE_LEADING_WS = 2
const STATE_UNQUOTED = 3
const STATE_QUOTED = 4
const STATE_AFTER_QUOTE = 5
const STATE_TRIM_AFTER_QUOTE = 6
const STATE_RELAXED_AFTER_QUOTE = 7
const STATE_COMMENT = 8

/**
 * Incremental `O(row)`-memory RFC 4180 CSV & TSV scanner.
 *
 * Feed arbitrary `string` or `Uint8Array` chunks via {@link update} (batched)
 * or {@link updateIter} (lazy row-by-row), then call {@link finish} /
 * {@link finishIter} to flush any final row and validate end-of-stream invariants.
 *
 * @template [T=string]
 */
export class CsvScanner {
  /** @type {ResolvedParseConfig} */
  #baseCfg
  /** @type {ResolvedParseConfig} */
  #cfg
  /** @type {boolean} */
  #sepPending = false
  /** @type {string} */
  #sepBuf = ''
  /** @type {TextDecoder | undefined} */
  #decoder
  /** @type {boolean} */
  #decoderDirty = false
  /** @type {string} */
  #pendingHighSurrogate = ''
  /** @type {boolean} */
  #seenFirstChar = false
  /** @type {boolean} */
  #pendingLf = false
  /** @type {boolean} */
  #finished = false
  /** @type {number} */
  #state = STATE_ROW_START
  /** @type {any[]} */
  #rowFields = []
  /** @type {boolean[] | undefined} */
  #rowQuoted
  /** @type {string} */
  #fieldBuf = ''
  /** @type {string} */
  #trailingWsBuf = ''
  /** @type {boolean} */
  #trailingWsOverflow = false
  /** @type {number} */
  #fieldStartOffset = 0
  /** @type {number} */
  #totalBytes = 0
  /** @type {number} */
  #totalCells = 0
  /** @type {number} */
  #offset = 0
  /** @type {number} */
  #emittedRows = 0
  /** @type {number} */
  #expectedCols = -1
  /** @type {boolean} */
  #trackQuoted = false
  /** @type {boolean[] | undefined} */
  #lastRowQuoted

  /**
   * @param {CsvParseOptions<T>} [options]
   * @param {{ trackQuoted?: boolean }} [internal]
   */
  constructor(options, internal) {
    this.#baseCfg = normalizeParseOptions(options)
    this.#cfg = this.#baseCfg
    this.#sepPending = this.#baseCfg.sepDirective
    this.#trackQuoted = internal?.trackQuoted ?? false
    if (this.#trackQuoted) this.#rowQuoted = []
  }

  /**
   * Internal accessor for per-field quoted flags of the most recently yielded row.
   *
   * @internal
   * @returns {boolean[] | undefined}
   */
  _takeLastRowQuoted() {
    const flags = this.#lastRowQuoted
    this.#lastRowQuoted = undefined
    return flags
  }

  /**
   * Reset all streaming state so the scanner instance can be reused on a new stream.
   */
  reset() {
    this.#cfg = this.#baseCfg
    this.#sepPending = this.#baseCfg.sepDirective
    this.#sepBuf = ''
    this.#decoder = undefined
    this.#decoderDirty = false
    this.#pendingHighSurrogate = ''
    this.#seenFirstChar = false
    this.#pendingLf = false
    this.#finished = false
    this.#fieldStartOffset = 0
    this.#totalBytes = 0
    this.#totalCells = 0
    this.#offset = 0
    this.#emittedRows = 0
    this.#expectedCols = -1
    this.#lastRowQuoted = undefined
    this.#resetRow()
  }

  /**
   * Build a {@link CsvError} at the current scanner row/column.
   *
   * @param {import('./types.js').CsvErrorCode} code
   * @param {number} [offset]
   * @param {unknown} [cause]
   * @returns {CsvError}
   */
  #err(code, offset = this.#offset, cause = undefined) {
    return csvError(
      code,
      this.#emittedRows + 1,
      this.#rowFields.length + 1,
      offset,
      cause
    )
  }

  /**
   * Add `n` bytes to `#totalBytes` and enforce `maxBytes`.
   *
   * @param {number} n
   * @param {number} [offsetDelta]
   */
  #addBytes(n, offsetDelta = 0) {
    const maxBytes = this.#cfg.maxBytes
    if (maxBytes === Number.POSITIVE_INFINITY) return
    this.#totalBytes += n
    if (this.#totalBytes > maxBytes) {
      throw this.#err('ERR_CSV_MAX_BYTES', this.#offset + offsetDelta)
    }
  }

  /**
   * Flush pending UTF-8 bytes from `#decoder`, throwing `ERR_CSV_INVALID_UTF8` on error.
   *
   * @returns {string}
   */
  #flushDecoder() {
    if (!this.#decoderDirty || this.#decoder === undefined) return ''
    this.#decoderDirty = false
    try {
      return this.#decoder.decode()
    } catch (cause) {
      throw this.#err('ERR_CSV_INVALID_UTF8', this.#offset, cause)
    }
  }

  /**
   * Strip a single UTF-8 BOM only at logical stream offset 0.
   *
   * @param {string} text
   * @returns {string}
   */
  #stripLeadingBom(text) {
    if (!this.#seenFirstChar && text.length > 0) {
      this.#seenFirstChar = true
      if (this.#cfg.bom && text.charCodeAt(0) === 0xfeff) {
        return text.slice(1)
      }
    }
    return text
  }

  /**
   * Feed a `string` or `Uint8Array` chunk and lazily yield each completed row.
   *
   * @param {CsvInput} chunk
   * @returns {Generator<CsvRow<T>, void, undefined>}
   */
  *updateIter(chunk) {
    if (this.#finished) {
      throw new CsvError(
        'ERR_CSV_INVALID_OPTIONS',
        'CsvScanner has already finished'
      )
    }

    const cfg = this.#cfg
    /** @type {string} */
    let text

    if (typeof chunk === 'string') {
      let str = chunk
      if (this.#pendingHighSurrogate.length > 0) {
        str = this.#pendingHighSurrogate + str
        this.#pendingHighSurrogate = ''
      }

      // Hold a trailing high surrogate so split UTF-16 pairs count as 4 UTF-8 bytes.
      let heldSurrogate = false
      if (str.length > 0) {
        const last = str.charCodeAt(str.length - 1)
        if (last >= 0xd800 && last <= 0xdbff) {
          this.#pendingHighSurrogate = str.charAt(str.length - 1)
          str = str.slice(0, -1)
          heldSurrogate = true
        }
      }

      const flushed = this.#flushDecoder()
      text = flushed.length > 0 ? flushed + str : str

      if (cfg.maxBytes !== Number.POSITIVE_INFINITY) {
        if (str.length > 0) {
          const remaining = cfg.maxBytes - this.#totalBytes
          this.#addBytes(str.length > remaining ? str.length : utf8Length(str))
        }
        if (heldSurrogate && this.#totalBytes + 3 > cfg.maxBytes) {
          throw this.#err('ERR_CSV_MAX_BYTES', this.#offset + str.length)
        }
      }
    } else if (chunk instanceof Uint8Array) {
      let prefix = ''
      if (this.#pendingHighSurrogate.length > 0) {
        prefix = this.#pendingHighSurrogate
        this.#pendingHighSurrogate = ''
        this.#addBytes(3)
      }
      this.#addBytes(chunk.byteLength)

      // Always keep ignoreBOM: true so interior EF BB BF byte sequences after
      // earlier string chunks are never stripped; BOM stripping happens once at
      // logical stream offset 0 via `#stripLeadingBom`.
      if (this.#decoder === undefined) {
        this.#decoder = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        })
      }
      let decoded
      try {
        decoded = this.#decoder.decode(chunk, { stream: true })
        this.#decoderDirty = true
      } catch (cause) {
        throw this.#err('ERR_CSV_INVALID_UTF8', this.#offset, cause)
      }
      text = prefix.length > 0 ? prefix + decoded : decoded
    } else {
      throw new CsvError(
        'ERR_CSV_INVALID_OPTIONS',
        'CSV chunk must be a string or Uint8Array'
      )
    }

    text = this.#stripLeadingBom(text)
    if (text.length > 0) yield* this.#consumeOrProbeSep(text)
  }

  /**
   * Feed a `string` or `Uint8Array` chunk and return all rows completed by this chunk.
   *
   * @param {CsvInput} chunk
   * @returns {CsvRow<T>[]}
   */
  update(chunk) {
    return [...this.updateIter(chunk)]
  }

  /**
   * Lazily flush any remaining buffered row and validate final UTF-8 bytes and
   * unclosed quotes.
   *
   * @returns {Generator<CsvRow<T>, void, undefined>}
   */
  *finishIter() {
    if (this.#finished) return
    this.#finished = true

    if (this.#pendingHighSurrogate.length > 0) {
      const surr = this.#pendingHighSurrogate
      this.#pendingHighSurrogate = ''
      this.#addBytes(3)
      this.#seenFirstChar = true
      yield* this.#consumeOrProbeSep(surr)
    }

    const flushed = this.#stripLeadingBom(this.#flushDecoder())
    if (flushed.length > 0) yield* this.#consumeOrProbeSep(flushed)

    if (this.#sepPending) {
      this.#sepPending = false
      if (this.#sepBuf.length > 0) {
        const buf = this.#sepBuf
        this.#sepBuf = ''
        const match = matchSepDirective(buf, false)
        if (match !== undefined) {
          this.#cfg = applySepDirective(this.#cfg, match.delimiter)
          this.#offset += match.nextPos
          return
        }
        yield* this.#consumeIter(buf)
      }
    }

    const cfg = this.#cfg
    const state = this.#state

    if (state === STATE_ROW_START || state === STATE_COMMENT) {
      this.#state = STATE_ROW_START
      return
    }
    if (state === STATE_QUOTED) {
      if (cfg.strictQuotes) {
        throw this.#err('ERR_CSV_UNCLOSED_QUOTE', this.#fieldStartOffset)
      }
      this.#pushField(this.#fieldBuf, true)
      yield this.#finalizeCurrentRow(this.#fieldStartOffset)
      return
    }
    if (state === STATE_FIELD_START) {
      this.#pushField('', false)
      yield this.#finalizeCurrentRow(this.#offset)
      return
    }
    if (state === STATE_LEADING_WS || state === STATE_UNQUOTED) {
      if (
        this.#rowFields.length === 0 &&
        cfg.skipEmptyLines === 'greedy' &&
        (state === STATE_LEADING_WS ||
          isBlankSpan(
            this.#fieldBuf,
            0,
            this.#fieldBuf.length,
            cfg.delimCode !== 32,
            cfg.delimCode !== 9
          ))
      ) {
        this.#resetRow()
        return
      }
      this.#pushField(state === STATE_LEADING_WS ? '' : this.#fieldBuf, false)
      yield this.#finalizeCurrentRow(this.#fieldStartOffset)
      return
    }

    // STATE_AFTER_QUOTE | STATE_TRIM_AFTER_QUOTE | STATE_RELAXED_AFTER_QUOTE
    this.#pushField(this.#fieldBuf, true)
    yield this.#finalizeCurrentRow(this.#fieldStartOffset)
  }

  /**
   * Flush any remaining buffered row and return any final completed row(s).
   *
   * @returns {CsvRow<T>[]}
   */
  finish() {
    return [...this.finishIter()]
  }

  /**
   * Append `piece` to `#fieldBuf` while enforcing `maxFieldLength`.
   *
   * @param {string} piece
   */
  #appendField(piece) {
    if (this.#fieldBuf.length + piece.length > this.#cfg.maxFieldLength) {
      throw this.#err('ERR_CSV_MAX_FIELD_LENGTH', this.#fieldStartOffset)
    }
    this.#fieldBuf += piece
  }

  /**
   * Append `piece` to an unquoted field when `trim: true`, deferring
   * `maxFieldLength` on trailing whitespace in `O(maxFieldLength)` memory.
   *
   * @param {string} piece
   */
  #appendUnquotedTrimmed(piece) {
    const trimSpace = this.#cfg.trimSpace
    const trimTab = this.#cfg.trimTab
    const maxFieldLength = this.#cfg.maxFieldLength
    let nonWsEnd = piece.length
    while (nonWsEnd > 0) {
      const c = piece.charCodeAt(nonWsEnd - 1)
      if ((trimSpace && c === 32) || (trimTab && c === 9)) nonWsEnd--
      else break
    }

    if (nonWsEnd === 0) {
      if (!this.#trailingWsOverflow) {
        if (
          this.#fieldBuf.length + this.#trailingWsBuf.length + piece.length >=
          maxFieldLength
        ) {
          this.#trailingWsOverflow = true
          this.#trailingWsBuf = ''
        } else {
          this.#trailingWsBuf += piece
        }
      }
      return
    }

    if (this.#trailingWsOverflow) {
      throw this.#err('ERR_CSV_MAX_FIELD_LENGTH', this.#fieldStartOffset)
    }

    if (this.#trailingWsBuf.length > 0) {
      this.#appendField(this.#trailingWsBuf)
      this.#trailingWsBuf = ''
    }
    this.#appendField(
      nonWsEnd === piece.length ? piece : piece.slice(0, nonWsEnd)
    )

    if (nonWsEnd < piece.length) {
      if (this.#fieldBuf.length + (piece.length - nonWsEnd) >= maxFieldLength) {
        this.#trailingWsOverflow = true
        this.#trailingWsBuf = ''
      } else {
        this.#trailingWsBuf = piece.slice(nonWsEnd)
      }
    }
  }

  /**
   * Push a finished field into `#rowFields`, enforcing `maxColumns` and `maxCells`.
   *
   * @param {string} value
   * @param {boolean} quoted
   */
  #pushField(value, quoted) {
    const cfg = this.#cfg
    const col = this.#rowFields.length
    const rowNum = this.#emittedRows + 1
    if (col >= cfg.maxColumns) {
      throw csvError(
        'ERR_CSV_MAX_COLUMNS',
        rowNum,
        col + 1,
        this.#fieldStartOffset
      )
    }
    if (this.#totalCells + col + 1 > cfg.maxCells) {
      throw csvError(
        'ERR_CSV_MAX_CELLS',
        rowNum,
        col + 1,
        this.#fieldStartOffset
      )
    }
    this.#rowFields.push(
      cfg.cast === undefined
        ? value
        : cfg.cast(value, { row: rowNum, column: col, quoted })
    )
    if (this.#rowQuoted !== undefined) this.#rowQuoted.push(quoted)
    this.#fieldBuf = ''
    this.#trailingWsBuf = ''
    this.#trailingWsOverflow = false
  }

  /**
   * Commit a completed row, enforcing `maxRows`, `strictColumnCount`, and
   * updating cumulative row/cell counters.
   *
   * @param {any[]} row
   * @param {boolean[] | undefined} qFlags
   * @param {number} rowOffset
   * @returns {CsvRow<T>}
   */
  #commitRow(row, qFlags, rowOffset) {
    const cfg = this.#cfg
    const rowNum = this.#emittedRows + 1
    if (this.#emittedRows >= cfg.maxRows) {
      throw csvError('ERR_CSV_MAX_ROWS', rowNum, 1, rowOffset)
    }
    if (cfg.strictColumnCount) {
      if (this.#expectedCols === -1) this.#expectedCols = row.length
      else if (row.length !== this.#expectedCols) {
        throw csvError('ERR_CSV_COLUMN_MISMATCH', rowNum, row.length, rowOffset)
      }
    }
    this.#emittedRows++
    this.#totalCells += row.length
    this.#lastRowQuoted = qFlags
    return row
  }

  /**
   * Validate and return `#rowFields`, resetting row state for the next row.
   *
   * @param {number} rowOffset
   * @returns {CsvRow<T>}
   */
  #finalizeCurrentRow(rowOffset) {
    const row = this.#commitRow(this.#rowFields, this.#rowQuoted, rowOffset)
    this.#resetRow()
    return row
  }

  #resetRow() {
    this.#rowFields = []
    this.#rowQuoted = this.#trackQuoted ? [] : undefined
    this.#fieldBuf = ''
    this.#trailingWsBuf = ''
    this.#trailingWsOverflow = false
    this.#state = STATE_ROW_START
  }

  /**
   * Advance `pos` past `\n`, `\r\n`, or `\r` (setting `#pendingLf` on trailing `\r`).
   *
   * @param {string} text
   * @param {number} pos
   * @param {number} len
   * @returns {number}
   */
  #advanceNewline(text, pos, len) {
    if (text.charCodeAt(pos) === 13) {
      if (pos + 1 < len) {
        if (text.charCodeAt(pos + 1) === 10) return pos + 2
      } else {
        this.#pendingLf = true
      }
    }
    return pos + 1
  }

  /**
   * Probe an optional leading `sep=<char>` directive line across arbitrary
   * chunk boundaries before handing off to `#consumeIter`.
   *
   * @param {string} text
   * @returns {Generator<CsvRow<T>, void, undefined>}
   */
  *#consumeOrProbeSep(text) {
    if (!this.#sepPending) {
      yield* this.#consumeIter(text)
      return
    }

    if (this.#sepBuf.length === 0) {
      const res = probeSepPrefix(text)
      if (res === 'pending') {
        this.#sepBuf = text
        return
      }
      this.#sepPending = false
      if (res === 'none') {
        yield* this.#consumeIter(text)
        return
      }
      this.#cfg = applySepDirective(this.#cfg, res.delimiter)
      this.#offset += res.consumed
      if (res.endedWithCr) this.#pendingLf = true
      if (res.consumed < text.length) {
        yield* this.#consumeIter(text.slice(res.consumed))
      }
      return
    }

    const needed = Math.min(
      text.length,
      MAX_SEP_DIRECTIVE_LENGTH - this.#sepBuf.length
    )
    const probe = this.#sepBuf + text.slice(0, needed)
    const res = probeSepPrefix(probe)
    if (res === 'pending') {
      this.#sepBuf = probe
      return
    }
    const buffered = this.#sepBuf
    this.#sepBuf = ''
    this.#sepPending = false
    if (res === 'none') {
      yield* this.#consumeIter(buffered)
      yield* this.#consumeIter(text)
      return
    }
    const fromText = res.consumed - buffered.length
    this.#cfg = applySepDirective(this.#cfg, res.delimiter)
    this.#offset += res.consumed
    if (res.endedWithCr) this.#pendingLf = true
    if (fromText < text.length) {
      yield* this.#consumeIter(text.slice(fromText))
    }
  }

  /**
   * Core incremental generator over a decoded string chunk.
   * Uses the full-line `indexOf` fast path for complete unquoted lines.
   *
   * @param {string} text
   * @returns {Generator<CsvRow<T>, void, undefined>}
   */
  *#consumeIter(text) {
    const cfg = this.#cfg
    const delimChar = cfg.delimiter
    const delimCode = cfg.delimCode
    const quoteChar = cfg.quote
    const quoteCode = cfg.quoteCode
    const hasQuote = cfg.hasQuote
    const hasComment = cfg.hasComment
    const commentCode = cfg.commentCode
    const skipEmpty = cfg.skipEmptyLines
    const trim = cfg.trim
    const trimSpace = cfg.trimSpace
    const trimTab = cfg.trimTab
    const strictQuotes = cfg.strictQuotes
    const maxColumns = cfg.maxColumns
    const maxCells = cfg.maxCells
    const maxFieldLength = cfg.maxFieldLength
    const trackQuoted = this.#trackQuoted
    const fastSplitEligible = !trim && cfg.cast === undefined && !trackQuoted

    const len = text.length
    const baseOffset = this.#offset

    let pos = 0
    if (this.#pendingLf) {
      this.#pendingLf = false
      if (text.charCodeAt(0) === 10) pos = 1
    }

    let nextQuote = hasQuote ? text.indexOf(quoteChar, pos) : -1
    let nextDelim = text.indexOf(delimChar, pos)
    let nextNl = text.indexOf('\n', pos)
    let nextCr = text.indexOf('\r', pos)

    while (pos < len) {
      // Full-line fast path whenever at row start and a line break exists in `text`.
      if (this.#state === STATE_ROW_START) {
        if (nextNl !== -1 && nextNl < pos) nextNl = text.indexOf('\n', pos)
        if (nextCr !== -1 && nextCr < pos) nextCr = text.indexOf('\r', pos)

        if (nextNl !== -1 || nextCr !== -1) {
          let lineEnd
          let afterLine
          let endedWithCrAtEof = false

          if (nextCr !== -1 && (nextNl === -1 || nextCr < nextNl)) {
            lineEnd = nextCr
            if (nextCr + 1 === len) {
              afterLine = len
              endedWithCrAtEof = true
            } else {
              afterLine = nextCr + 1 === nextNl ? nextNl + 1 : nextCr + 1
            }
          } else {
            lineEnd = nextNl
            afterLine = nextNl + 1
          }

          if (
            (hasComment && text.charCodeAt(pos) === commentCode) ||
            (lineEnd === pos && skipEmpty !== false)
          ) {
            if (endedWithCrAtEof) this.#pendingLf = true
            pos = afterLine
            continue
          }

          if (nextQuote !== -1 && nextQuote < pos) {
            nextQuote = text.indexOf(quoteChar, pos)
          }

          if (nextQuote === -1 || nextQuote >= lineEnd) {
            if (endedWithCrAtEof) this.#pendingLf = true
            if (
              skipEmpty === 'greedy' &&
              isBlankSpan(text, pos, lineEnd, delimCode !== 32, delimCode !== 9)
            ) {
              pos = afterLine
              continue
            }

            const rowNum = this.#emittedRows + 1
            if (this.#emittedRows >= cfg.maxRows) {
              throw csvError('ERR_CSV_MAX_ROWS', rowNum, 1, baseOffset + pos)
            }
            if (nextDelim !== -1 && nextDelim < pos) {
              nextDelim = text.indexOf(delimChar, pos)
            }

            const lineLen = lineEnd - pos
            const remainingCells = maxCells - this.#totalCells
            /** @type {any[]} */
            let row
            /** @type {boolean[] | undefined} */
            let qFlags

            if (
              fastSplitEligible &&
              lineLen < maxColumns &&
              lineLen < remainingCells &&
              lineLen <= maxFieldLength
            ) {
              row =
                nextDelim === -1 || nextDelim >= lineEnd
                  ? [text.slice(pos, lineEnd)]
                  : text.slice(pos, lineEnd).split(delimChar)
            } else {
              const res = parseUnquotedLine(
                text,
                pos,
                lineEnd,
                nextDelim,
                cfg,
                rowNum,
                remainingCells,
                true,
                baseOffset,
                trackQuoted
              )
              row = res.row
              nextDelim = res.nextDelim
              qFlags = res.qFlags
            }

            const committed = this.#commitRow(row, qFlags, baseOffset + pos)
            pos = afterLine
            yield committed
            continue
          }
        }
      }

      // Incremental state machine for quoted rows and chunk-spanning partial rows.
      const state = this.#state

      if (state === STATE_ROW_START || state === STATE_FIELD_START) {
        const isRowStart = state === STATE_ROW_START
        const c = text.charCodeAt(pos)
        if (isRowStart && hasComment && c === commentCode) {
          this.#state = STATE_COMMENT
          pos++
          continue
        }
        if (c === 10 || c === 13) {
          const lineOffset = baseOffset + pos
          pos = this.#advanceNewline(text, pos, len)
          if (!isRowStart || skipEmpty === false) {
            this.#fieldStartOffset = lineOffset
            this.#pushField('', false)
            yield this.#finalizeCurrentRow(lineOffset)
          }
          continue
        }
        this.#fieldStartOffset = baseOffset + pos
        if ((trimSpace && c === 32) || (trimTab && c === 9)) {
          this.#state = STATE_LEADING_WS
          pos++
        } else if (hasQuote && c === quoteCode) {
          this.#state = STATE_QUOTED
          pos++
        } else if (c === delimCode) {
          this.#pushField('', false)
          this.#state = STATE_FIELD_START
          pos++
        } else {
          this.#state = STATE_UNQUOTED
        }
        continue
      }

      if (state === STATE_LEADING_WS) {
        while (pos < len) {
          const c = text.charCodeAt(pos)
          if ((trimSpace && c === 32) || (trimTab && c === 9)) pos++
          else break
        }
        if (pos >= len) break
        const c = text.charCodeAt(pos)
        if (hasQuote && c === quoteCode) {
          this.#state = STATE_QUOTED
          pos++
        } else if (c === delimCode) {
          this.#pushField('', false)
          this.#state = STATE_FIELD_START
          pos++
        } else if (c === 10 || c === 13) {
          pos = this.#advanceNewline(text, pos, len)
          if (this.#rowFields.length === 0 && skipEmpty === 'greedy') {
            this.#resetRow()
          } else {
            this.#pushField('', false)
            yield this.#finalizeCurrentRow(this.#fieldStartOffset)
          }
        } else {
          this.#state = STATE_UNQUOTED
        }
        continue
      }

      if (state === STATE_UNQUOTED || state === STATE_RELAXED_AFTER_QUOTE) {
        const isRelaxed = state === STATE_RELAXED_AFTER_QUOTE
        const start = pos
        let hitTerm = 0 // 0=chunk end, 1=delim, 2=newline
        while (pos < len) {
          const c = text.charCodeAt(pos)
          if (c === delimCode) {
            hitTerm = 1
            break
          }
          if (c === 10 || c === 13) {
            hitTerm = 2
            break
          }
          if (!isRelaxed && hasQuote && strictQuotes && c === quoteCode) {
            throw this.#err('ERR_CSV_UNEXPECTED_QUOTE', baseOffset + pos)
          }
          pos++
        }

        if (pos > start) {
          const piece = text.slice(start, pos)
          if (trim) this.#appendUnquotedTrimmed(piece)
          else this.#appendField(piece)
        }
        if (hitTerm === 0) break

        if (hitTerm === 1) {
          this.#pushField(this.#fieldBuf, isRelaxed)
          this.#state = STATE_FIELD_START
          pos++
          continue
        }

        pos = this.#advanceNewline(text, pos, len)
        if (
          !isRelaxed &&
          this.#rowFields.length === 0 &&
          skipEmpty === 'greedy' &&
          isBlankSpan(
            this.#fieldBuf,
            0,
            this.#fieldBuf.length,
            delimCode !== 32,
            delimCode !== 9
          )
        ) {
          this.#resetRow()
        } else {
          this.#pushField(this.#fieldBuf, isRelaxed)
          yield this.#finalizeCurrentRow(this.#fieldStartOffset)
        }
        continue
      }

      if (state === STATE_QUOTED) {
        const q = text.indexOf(quoteChar, pos)
        if (q === -1) {
          this.#appendField(text.slice(pos))
          pos = len
          break
        }
        if (q > pos) this.#appendField(text.slice(pos, q))
        pos = q + 1
        this.#state = STATE_AFTER_QUOTE
        continue
      }

      if (state === STATE_AFTER_QUOTE || state === STATE_TRIM_AFTER_QUOTE) {
        if (state === STATE_TRIM_AFTER_QUOTE) {
          while (pos < len) {
            const c = text.charCodeAt(pos)
            if ((trimSpace && c === 32) || (trimTab && c === 9)) pos++
            else break
          }
          if (pos >= len) break
        }
        const c = text.charCodeAt(pos)
        if (state === STATE_AFTER_QUOTE && c === quoteCode) {
          this.#appendField(quoteChar)
          this.#state = STATE_QUOTED
          pos++
        } else if (c === delimCode) {
          this.#pushField(this.#fieldBuf, true)
          this.#state = STATE_FIELD_START
          pos++
        } else if (c === 10 || c === 13) {
          this.#pushField(this.#fieldBuf, true)
          pos = this.#advanceNewline(text, pos, len)
          yield this.#finalizeCurrentRow(this.#fieldStartOffset)
        } else if (
          state === STATE_AFTER_QUOTE &&
          ((trimSpace && c === 32) || (trimTab && c === 9))
        ) {
          this.#state = STATE_TRIM_AFTER_QUOTE
          pos++
        } else if (strictQuotes) {
          throw this.#err('ERR_CSV_INVALID_CLOSING_QUOTE', baseOffset + pos)
        } else {
          this.#state = STATE_RELAXED_AFTER_QUOTE
        }
        continue
      }

      // STATE_COMMENT
      if (nextNl !== -1 && nextNl < pos) nextNl = text.indexOf('\n', pos)
      if (nextCr !== -1 && nextCr < pos) nextCr = text.indexOf('\r', pos)
      if (nextCr !== -1 && (nextNl === -1 || nextCr < nextNl)) {
        pos = this.#advanceNewline(text, nextCr, len)
        this.#state = STATE_ROW_START
      } else if (nextNl === -1) {
        pos = len
      } else {
        pos = nextNl + 1
        this.#state = STATE_ROW_START
      }
    }

    this.#offset += len
  }
}

/**
 * Internal helper turning streamed raw string rows into prototype-safe objects.
 */
class ObjectRowMapper {
  /** @type {ResolvedObjectConfig} */
  #cfg
  /** @type {string[] | undefined} */
  #keys
  /** @type {boolean} */
  #hasUnsafeHeader = false
  /** @type {number} */
  #dataRows = 0
  /** @type {number} */
  #totalCells = 0
  /** @type {number} */
  #headerRowOffset

  /**
   * @param {ResolvedObjectConfig} cfg
   */
  constructor(cfg) {
    this.#cfg = cfg
    this.#headerRowOffset = Array.isArray(cfg.headers) ? 1 : 2
    if (Array.isArray(cfg.headers)) {
      const prepared = prepareHeaders(cfg.headers, cfg, 1)
      this.#keys = prepared.keys
      this.#hasUnsafeHeader = prepared.hasUnsafeHeader
    }
  }

  /**
   * Convert a raw string row into a record object, or return `undefined` when
   * consumed as the header row.
   *
   * @param {string[]} row
   * @param {boolean[] | undefined} quotedFlags
   * @returns {Record<string, any> | undefined}
   */
  mapRow(row, quotedFlags) {
    const cfg = this.#cfg
    if (this.#keys === undefined) {
      const prepared = prepareHeaders(row, cfg, 1)
      this.#keys = prepared.keys
      this.#hasUnsafeHeader = prepared.hasUnsafeHeader
      return undefined
    }

    const dataRowNum = this.#dataRows + 1
    const errorRowNum = this.#dataRows + this.#headerRowOffset
    if (this.#dataRows >= cfg.maxRows) {
      throw csvError('ERR_CSV_MAX_ROWS', errorRowNum, 1, 0)
    }

    const keys = this.#keys
    const headerCount = keys.length
    if (cfg.strictColumnCount && row.length !== headerCount) {
      throw csvError('ERR_CSV_COLUMN_MISMATCH', errorRowNum, row.length, 0)
    }
    if (this.#totalCells + headerCount > cfg.maxCells) {
      throw csvError('ERR_CSV_MAX_CELLS', errorRowNum, 1, 0)
    }

    /** @type {Record<string, any>} */
    const record = cfg.nullPrototype ? Object.create(null) : {}
    const cast = cfg.cast
    const unsafe = this.#hasUnsafeHeader

    for (let i = 0; i < headerCount; i++) {
      const key = keys[i]
      const raw = i < row.length ? row[i] : ''
      const val =
        cast === undefined
          ? raw
          : cast(raw, {
              row: dataRowNum,
              column: i,
              header: key,
              quoted: quotedFlags?.[i] ?? false,
            })
      if (unsafe) setSafeProp(record, key, val)
      else record[key] = val
    }

    this.#dataRows++
    this.#totalCells += headerCount
    return record
  }
}

/**
 * Create a scanner configured for raw row extraction feeding {@link ObjectRowMapper}.
 *
 * @param {ResolvedObjectConfig} cfg
 * @returns {CsvScanner<string>}
 */
function createObjectRowScanner(cfg) {
  const scannerMaxRows =
    cfg.maxRows === Number.POSITIVE_INFINITY ||
    (cfg.headers === true && cfg.maxRows >= Number.MAX_SAFE_INTEGER)
      ? Number.POSITIVE_INFINITY
      : cfg.headers === true
        ? cfg.maxRows + 1
        : cfg.maxRows

  return new CsvScanner(
    {
      delimiter: cfg.delimiter,
      quote: cfg.hasQuote ? cfg.quote : false,
      strictQuotes: cfg.strictQuotes,
      strictColumnCount: false,
      bom: cfg.bom,
      sepDirective: cfg.sepDirective,
      skipEmptyLines: cfg.skipEmptyLines,
      trim: cfg.trim,
      comment: cfg.comment,
      maxBytes: cfg.maxBytes,
      maxRows: scannerMaxRows,
      maxColumns: cfg.maxColumns,
      maxCells: Number.POSITIVE_INFINITY,
      maxFieldLength: cfg.maxFieldLength,
    },
    { trackQuoted: cfg.cast !== undefined }
  )
}

/**
 * Normalize a synchronous source into chunks without iterating a string char-by-char.
 *
 * @param {CsvSyncSource} source
 * @returns {Iterable<CsvInput>}
 */
function iterateSyncSource(source) {
  if (typeof source === 'string' || source instanceof Uint8Array) {
    return [source]
  }
  if (
    source !== null &&
    typeof source === 'object' &&
    Symbol.iterator in source
  ) {
    return source
  }
  throw new CsvError(
    'ERR_CSV_INVALID_OPTIONS',
    'CSV sync source must be a string, Uint8Array, or Iterable'
  )
}

/**
 * Normalize an async/sync/ReadableStream source into an async iterable of chunks.
 *
 * @param {CsvAsyncSource} source
 * @returns {AsyncIterable<CsvInput>}
 */
async function* iterateAsyncSource(source) {
  if (typeof source === 'string' || source instanceof Uint8Array) {
    yield source
    return
  }
  if (source !== null && typeof source === 'object') {
    if (Symbol.asyncIterator in source) {
      for await (const chunk of /** @type {AsyncIterable<CsvInput>} */ (
        source
      )) {
        yield chunk
      }
      return
    }
    if ('getReader' in source && typeof source.getReader === 'function') {
      const reader = /** @type {ReadableStream<CsvInput>} */ (
        /** @type {unknown} */ (source)
      ).getReader()
      let completed = false
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            completed = true
            break
          }
          yield value
        }
      } finally {
        if (!completed) {
          await reader.cancel().catch(() => {
            // ignore cancel errors during cleanup
          })
        }
        reader.releaseLock()
      }
      return
    }
    if (Symbol.iterator in source) {
      for (const chunk of /** @type {Iterable<CsvInput>} */ (source)) {
        yield chunk
      }
      return
    }
  }
  throw new CsvError(
    'ERR_CSV_INVALID_OPTIONS',
    'CSV stream source must be a string, Uint8Array, Iterable, AsyncIterable, or ReadableStream'
  )
}

/**
 * Stream CSV/TSV rows synchronously with `O(row)` memory.
 *
 * @template [T=string]
 * @param {CsvSyncSource} source
 * @param {CsvParseOptions<T>} [options]
 * @returns {Generator<CsvRow<T>, void, undefined>}
 */
export function* streamRowsSync(source, options) {
  const scanner = new CsvScanner(options)
  for (const chunk of iterateSyncSource(source)) {
    yield* scanner.updateIter(chunk)
  }
  yield* scanner.finishIter()
}

/**
 * Stream CSV/TSV rows asynchronously with `O(row)` memory.
 *
 * @template [T=string]
 * @param {CsvAsyncSource} source
 * @param {CsvParseOptions<T>} [options]
 * @returns {AsyncGenerator<CsvRow<T>, void, undefined>}
 */
export async function* streamRows(source, options) {
  const scanner = new CsvScanner(options)
  for await (const chunk of iterateAsyncSource(source)) {
    for (const row of scanner.updateIter(chunk)) yield row
  }
  for (const row of scanner.finishIter()) yield row
}

/**
 * Map a raw row generator into object records via `mapper`.
 *
 * @template T
 * @param {Generator<string[], void, undefined>} iter
 * @param {CsvScanner<string>} scanner
 * @param {ObjectRowMapper} mapper
 * @param {boolean} trackQuoted
 * @returns {Generator<CsvRecord<T>, void, undefined>}
 */
function* mapRowIter(iter, scanner, mapper, trackQuoted) {
  for (const row of iter) {
    const rec = mapper.mapRow(
      row,
      trackQuoted ? scanner._takeLastRowQuoted() : undefined
    )
    if (rec !== undefined) yield rec
  }
}

/**
 * Stream CSV/TSV header-keyed record objects synchronously with `O(row)` memory.
 *
 * @template [T=string]
 * @param {CsvSyncSource} source
 * @param {CsvParseObjectsOptions<T>} [options]
 * @returns {Generator<CsvRecord<T>, void, undefined>}
 */
export function* streamObjectsSync(source, options) {
  const cfg = normalizeObjectOptions(options)
  const mapper = new ObjectRowMapper(cfg)
  const scanner = createObjectRowScanner(cfg)
  const trackQuoted = cfg.cast !== undefined

  for (const chunk of iterateSyncSource(source)) {
    yield* mapRowIter(scanner.updateIter(chunk), scanner, mapper, trackQuoted)
  }
  yield* mapRowIter(scanner.finishIter(), scanner, mapper, trackQuoted)
}

/**
 * Stream CSV/TSV header-keyed record objects asynchronously with `O(row)` memory.
 *
 * @template [T=string]
 * @param {CsvAsyncSource} source
 * @param {CsvParseObjectsOptions<T>} [options]
 * @returns {AsyncGenerator<CsvRecord<T>, void, undefined>}
 */
export async function* streamObjects(source, options) {
  const cfg = normalizeObjectOptions(options)
  const mapper = new ObjectRowMapper(cfg)
  const scanner = createObjectRowScanner(cfg)
  const trackQuoted = cfg.cast !== undefined

  for await (const chunk of iterateAsyncSource(source)) {
    for (const rec of mapRowIter(
      scanner.updateIter(chunk),
      scanner,
      mapper,
      trackQuoted
    )) {
      yield rec
    }
  }
  for (const rec of mapRowIter(
    scanner.finishIter(),
    scanner,
    mapper,
    trackQuoted
  )) {
    yield rec
  }
}

/**
 * Build a backpressure-aware `{ readable, writable }` `TransformStream`-compatible
 * pair that steps each chunk's lazy generator strictly one row per downstream `pull()`.
 *
 * @template O
 * @param {CsvScanner<any>} scanner
 * @param {ObjectRowMapper | undefined} mapper
 * @param {boolean} trackQuoted
 * @returns {TransformStream<CsvInput, O>}
 */
function createLazyParseTransform(scanner, mapper, trackQuoted) {
  /** @type {Generator<any, void, undefined> | undefined} */
  let activeIter
  /** @type {(() => void) | undefined} */
  let resolveWrite
  /** @type {((err: unknown) => void) | undefined} */
  let rejectWrite
  /** @type {ReadableStreamDefaultController<O> | undefined} */
  let readableController
  /** @type {WritableStreamDefaultController | undefined} */
  let writableController
  /** @type {(() => void) | undefined} */
  let pullResolve
  let pullPending = false
  let closing = false
  let finished = false
  let cancelled = false
  /** @type {unknown} */
  let cancelReason

  function resolvePull() {
    pullPending = false
    const pr = pullResolve
    pullResolve = undefined
    pr?.()
  }

  /** @param {unknown} err */
  function failStream(err) {
    activeIter?.return()
    activeIter = undefined
    finished = true
    const rej = rejectWrite
    resolveWrite = undefined
    rejectWrite = undefined
    resolvePull()
    readableController?.error(err)
    rej?.(err)
  }

  function stepPull() {
    if (cancelled || finished || readableController === undefined) return
    while (activeIter !== undefined) {
      let next
      try {
        next = activeIter.next()
      } catch (err) {
        failStream(err)
        return
      }
      if (next.done) {
        activeIter = undefined
        const res = resolveWrite
        resolveWrite = undefined
        rejectWrite = undefined
        if (closing) {
          finished = true
          readableController.close()
          resolvePull()
        }
        res?.()
        return
      }
      if (mapper === undefined) {
        readableController.enqueue(/** @type {O} */ (next.value))
      } else {
        let rec
        try {
          rec = mapper.mapRow(
            next.value,
            trackQuoted ? scanner._takeLastRowQuoted() : undefined
          )
        } catch (err) {
          failStream(err)
          return
        }
        if (rec === undefined) continue
        readableController.enqueue(/** @type {O} */ (rec))
      }
      resolvePull()
      return
    }
  }

  /**
   * @param {Generator<any, void, undefined>} iter
   * @returns {Promise<void>}
   */
  function runIter(iter) {
    activeIter = iter
    return new Promise((resolve, reject) => {
      resolveWrite = resolve
      rejectWrite = reject
      if (pullPending) stepPull()
    })
  }

  /** @type {ReadableStream<O>} */
  const readable = new ReadableStream(
    {
      start(controller) {
        readableController = controller
      },
      pull(controller) {
        readableController = controller
        if (finished || cancelled) return
        pullPending = true
        if (activeIter !== undefined) {
          stepPull()
          if (!pullPending) return
        }
        return new Promise((resolve) => {
          pullResolve = resolve
        })
      },
      cancel(reason) {
        cancelled = true
        cancelReason = reason ?? new Error('CSV parse stream cancelled')
        activeIter?.return()
        activeIter = undefined
        resolvePull()
        const rej = rejectWrite
        resolveWrite = undefined
        rejectWrite = undefined
        rej?.(cancelReason)
        writableController?.error(cancelReason)
      },
    },
    new CountQueuingStrategy({ highWaterMark: 0 })
  )

  /** @type {WritableStream<CsvInput>} */
  const writable = new WritableStream({
    start(controller) {
      writableController = controller
    },
    write(chunk) {
      if (cancelled) return Promise.reject(cancelReason)
      return runIter(scanner.updateIter(chunk))
    },
    close() {
      if (cancelled) return
      closing = true
      return runIter(scanner.finishIter())
    },
    abort(reason) {
      activeIter?.return()
      activeIter = undefined
      finished = true
      resolvePull()
      readableController?.error(reason)
    },
  })

  return { readable, writable }
}

/**
 * Create a Web `TransformStream`-compatible pair that lazily parses
 * `string | Uint8Array` chunks into CSV row arrays (default) or header-keyed
 * objects (`{ objects: true }`), honoring downstream backpressure one row at a time.
 *
 * @template [T=string]
 * @overload
 * @param {CsvParseStreamOptions<T> & { objects: true }} options
 * @returns {TransformStream<CsvInput, CsvRecord<T>>}
 */
/**
 * @template [T=string]
 * @overload
 * @param {CsvParseStreamOptions<T> & { objects?: false }} [options]
 * @returns {TransformStream<CsvInput, CsvRow<T>>}
 */
/**
 * @template [T=string]
 * @param {CsvParseStreamOptions<T>} [options]
 * @returns {TransformStream<CsvInput, CsvRow<T> | CsvRecord<T>>}
 */
export function createCsvParseStream(options) {
  if (options?.objects) {
    const cfg = normalizeObjectOptions(options)
    return createLazyParseTransform(
      createObjectRowScanner(cfg),
      new ObjectRowMapper(cfg),
      cfg.cast !== undefined
    )
  }
  return createLazyParseTransform(new CsvScanner(options), undefined, false)
}

/**
 * Create a Web `TransformStream` that incrementally serializes array rows or
 * record objects into CSV/TSV strings (default) or UTF-8 `Uint8Array` chunks
 * (`{ output: 'bytes' }`).
 *
 * @overload
 * @param {CsvStringifyStreamOptions & { output: 'bytes' }} options
 * @returns {TransformStream<readonly unknown[] | Record<string, unknown>, Uint8Array>}
 */
/**
 * @overload
 * @param {CsvStringifyStreamOptions & { output?: 'string' }} [options]
 * @returns {TransformStream<readonly unknown[] | Record<string, unknown>, string>}
 */
/**
 * @param {CsvStringifyStreamOptions} [options]
 * @returns {TransformStream<readonly unknown[] | Record<string, unknown>, string | Uint8Array>}
 */
export function createCsvStringifyStream(options) {
  const outputMode = options?.output ?? 'string'
  if (outputMode !== 'string' && outputMode !== 'bytes') {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      'output must be "string" or "bytes"'
    )
  }

  /** @type {ResolvedStringifyConfig} */
  const cfg = normalizeStringifyOptions(options, false)
  const explicitHeader = options?.header
  const asBytes = outputMode === 'bytes'

  /** @type {readonly string[] | undefined} */
  let columns = cfg.columns
  let headerWritten = false
  let bomWritten = false
  let wroteAnyRow = false
  let dataRow = 0

  /** @param {string} str */
  const emitChunk = (str) => (asBytes ? encodeUtf8(str) : str)

  /**
   * @param {string} line
   * @returns {string}
   */
  const pushLine = (line) => {
    let chunk = ''
    if (cfg.bom && !bomWritten) {
      chunk += '\uFEFF'
      bomWritten = true
    }
    if (wroteAnyRow) chunk += cfg.newline
    wroteAnyRow = true
    return chunk + line
  }

  return new TransformStream({
    transform(row, controller) {
      const isArr = Array.isArray(row)
      if (!isArr && (row === null || typeof row !== 'object')) {
        throw new CsvError(
          'ERR_CSV_SERIALIZATION_ERROR',
          'Each streamed CSV entry must be an array or object'
        )
      }

      let chunk = ''
      if (!isArr && columns === undefined) columns = Object.keys(row)
      const wantHeader = isArr ? cfg.header : (explicitHeader ?? true)
      if (!headerWritten && wantHeader && columns !== undefined) {
        chunk += pushLine(
          formatRowLine(columns, cfg, -1, columns, true, !wroteAnyRow)
        )
        headerWritten = true
      }

      const dataLine = isArr
        ? formatRowLine(row, cfg, dataRow, columns, false, !wroteAnyRow)
        : formatObjectLine(
            /** @type {Record<string, unknown>} */ (row),
            /** @type {readonly string[]} */ (columns),
            cfg,
            dataRow,
            !wroteAnyRow
          )
      chunk += pushLine(dataLine)
      dataRow++
      controller.enqueue(emitChunk(chunk))
    },
    flush(controller) {
      let tail = ''
      if (
        !headerWritten &&
        columns !== undefined &&
        (explicitHeader ?? false)
      ) {
        tail += pushLine(
          formatRowLine(columns, cfg, -1, columns, true, !wroteAnyRow)
        )
        headerWritten = true
      }
      if (wroteAnyRow && cfg.trailingNewline) tail += cfg.newline
      if (tail.length > 0) controller.enqueue(emitChunk(tail))
    },
  })
}
