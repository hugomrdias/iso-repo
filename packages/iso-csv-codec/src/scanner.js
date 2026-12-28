/**
 * Incremental `O(row)`-memory CSV/TSV streaming scanner, sync/async iterables,
 * and Web `TransformStream` codecs.
 *
 * Handles arbitrary `string` or `Uint8Array` chunk boundaries (including
 * split multi-byte UTF-8 sequences, split UTF-16 surrogate pairs, split UTF-8
 * BOMs, split `\r\n` pairs, and split `""` escaped quotes) with zero
 * Node-specific stream dependencies.
 *
 * @module
 */

import { CsvError } from './errors.js'
import {
  normalizeObjectOptions,
  normalizeParseOptions,
  normalizeStringifyOptions,
  prepareHeaders,
  setSafeProp,
} from './options.js'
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
 * Check whether `str` contains only ASCII spaces (and tabs when `trimTab`).
 *
 * @param {string} str
 * @param {boolean} trimTab
 * @returns {boolean}
 */
function isBlankString(str, trimTab) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c !== 32 && !(trimTab && c === 9)) return false
  }
  return true
}

/**
 * Check whether `[start, end)` in `str` contains only trimmable ASCII whitespace.
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @param {boolean} trimTab
 * @returns {boolean}
 */
function isBlankSlice(str, start, end, trimTab) {
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i)
    if (c !== 32 && !(trimTab && c === 9)) return false
  }
  return true
}

/**
 * Slice `[start, end)` with optional ASCII trimming.
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @param {boolean} trimTab
 * @returns {string}
 */
function sliceTrimmed(str, start, end, trimTab) {
  let s = start
  let e = end
  while (s < e) {
    const c = str.charCodeAt(s)
    if (c === 32 || (trimTab && c === 9)) s++
    else break
  }
  while (e > s) {
    const c = str.charCodeAt(e - 1)
    if (c === 32 || (trimTab && c === 9)) e--
    else break
  }
  return str.slice(s, e)
}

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
  #cfg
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
    this.#cfg = normalizeParseOptions(options)
    this.#trackQuoted = internal?.trackQuoted ?? false
    if (this.#trackQuoted) {
      this.#rowQuoted = []
    }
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
    this.#decoder = undefined
    this.#decoderDirty = false
    this.#pendingHighSurrogate = ''
    this.#seenFirstChar = false
    this.#pendingLf = false
    this.#finished = false
    this.#state = STATE_ROW_START
    this.#rowFields = []
    this.#rowQuoted = this.#trackQuoted ? [] : undefined
    this.#fieldBuf = ''
    this.#trailingWsBuf = ''
    this.#trailingWsOverflow = false
    this.#fieldStartOffset = 0
    this.#totalBytes = 0
    this.#totalCells = 0
    this.#offset = 0
    this.#emittedRows = 0
    this.#expectedCols = -1
    this.#lastRowQuoted = undefined
  }

  /**
   * Feed a `string` or `Uint8Array` chunk and lazily yield each completed row
   * one-by-one without materializing all rows in the chunk upfront.
   *
   * @param {CsvInput} chunk
   * @returns {Generator<CsvRow<T>, void, undefined>}
   */
  *updateIter(chunk) {
    if (this.#finished) {
      throw new CsvError('invalid-options', 'CsvScanner has already finished')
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

      // Hold a trailing high surrogate so split UTF-16 pairs count as 4 UTF-8
      // bytes and stay intact across string chunk boundaries.
      let heldSurrogate = false
      if (str.length > 0) {
        const last = str.charCodeAt(str.length - 1)
        if (last >= 0xd800 && last <= 0xdbff) {
          this.#pendingHighSurrogate = str.charAt(str.length - 1)
          str = str.slice(0, -1)
          heldSurrogate = true
        }
      }

      if (this.#decoderDirty && this.#decoder !== undefined) {
        let flushed
        try {
          flushed = this.#decoder.decode()
        } catch (cause) {
          throw new CsvError('invalid-utf8', 'CSV input is not valid UTF-8', {
            row: this.#emittedRows + 1,
            column: this.#rowFields.length + 1,
            offset: this.#offset,
            cause,
          })
        }
        this.#decoderDirty = false
        text = flushed + str
      } else {
        text = str
      }

      if (cfg.maxBytes !== Number.POSITIVE_INFINITY) {
        if (str.length > 0) {
          const addedBytes =
            str.length > cfg.maxBytes - this.#totalBytes
              ? str.length
              : utf8Length(str)
          this.#totalBytes += addedBytes
          if (this.#totalBytes > cfg.maxBytes) {
            throw new CsvError(
              'max-bytes',
              'CSV input exceeds maximum byte length',
              {
                row: this.#emittedRows + 1,
                column: this.#rowFields.length + 1,
                offset: this.#offset,
              }
            )
          }
        }
        if (heldSurrogate && this.#totalBytes + 3 > cfg.maxBytes) {
          throw new CsvError(
            'max-bytes',
            'CSV input exceeds maximum byte length',
            {
              row: this.#emittedRows + 1,
              column: this.#rowFields.length + 1,
              offset: this.#offset + str.length,
            }
          )
        }
      }
    } else if (chunk instanceof Uint8Array) {
      let prefix = ''
      if (this.#pendingHighSurrogate.length > 0) {
        prefix = this.#pendingHighSurrogate
        this.#pendingHighSurrogate = ''
        if (cfg.maxBytes !== Number.POSITIVE_INFINITY) {
          this.#totalBytes += 3
          if (this.#totalBytes > cfg.maxBytes) {
            throw new CsvError(
              'max-bytes',
              'CSV input exceeds maximum byte length',
              {
                row: this.#emittedRows + 1,
                column: this.#rowFields.length + 1,
                offset: this.#offset,
              }
            )
          }
        }
      }

      if (cfg.maxBytes !== Number.POSITIVE_INFINITY) {
        this.#totalBytes += chunk.byteLength
        if (this.#totalBytes > cfg.maxBytes) {
          throw new CsvError(
            'max-bytes',
            'CSV input exceeds maximum byte length',
            {
              row: this.#emittedRows + 1,
              column: this.#rowFields.length + 1,
              offset: this.#offset,
            }
          )
        }
      }

      // Always keep ignoreBOM: true so interior EF BB BF byte sequences after
      // earlier string chunks are never stripped; BOM stripping happens once at
      // logical stream offset 0 below.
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
        throw new CsvError('invalid-utf8', 'CSV input is not valid UTF-8', {
          row: this.#emittedRows + 1,
          column: this.#rowFields.length + 1,
          offset: this.#offset,
          cause,
        })
      }
      text = prefix.length > 0 ? prefix + decoded : decoded
    } else {
      throw new CsvError(
        'invalid-options',
        'CSV chunk must be a string or Uint8Array'
      )
    }

    if (!this.#seenFirstChar && text.length > 0) {
      this.#seenFirstChar = true
      if (cfg.bom && text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1)
      }
    }

    if (text.length === 0) return
    yield* this.#consumeIter(text)
  }

  /**
   * Feed a `string` or `Uint8Array` chunk and return all rows completed by this chunk.
   *
   * @param {CsvInput} chunk
   * @returns {CsvRow<T>[]}
   */
  update(chunk) {
    /** @type {CsvRow<T>[]} */
    const out = []
    for (const row of this.updateIter(chunk)) {
      out.push(row)
    }
    return out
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

    const cfg = this.#cfg

    if (this.#pendingHighSurrogate.length > 0) {
      const surr = this.#pendingHighSurrogate
      this.#pendingHighSurrogate = ''
      if (cfg.maxBytes !== Number.POSITIVE_INFINITY) {
        this.#totalBytes += 3
        if (this.#totalBytes > cfg.maxBytes) {
          throw new CsvError(
            'max-bytes',
            'CSV input exceeds maximum byte length',
            {
              row: this.#emittedRows + 1,
              column: this.#rowFields.length + 1,
              offset: this.#offset,
            }
          )
        }
      }
      if (!this.#seenFirstChar) this.#seenFirstChar = true
      yield* this.#consumeIter(surr)
    }

    if (this.#decoderDirty && this.#decoder !== undefined) {
      let flushed
      try {
        flushed = this.#decoder.decode()
      } catch (cause) {
        throw new CsvError('invalid-utf8', 'CSV input is not valid UTF-8', {
          row: this.#emittedRows + 1,
          column: this.#rowFields.length + 1,
          offset: this.#offset,
          cause,
        })
      }
      this.#decoderDirty = false
      if (flushed.length > 0) {
        if (!this.#seenFirstChar) {
          this.#seenFirstChar = true
          if (cfg.bom && flushed.charCodeAt(0) === 0xfeff) {
            flushed = flushed.slice(1)
          }
        }
        if (flushed.length > 0) {
          yield* this.#consumeIter(flushed)
        }
      }
    }

    const state = this.#state

    if (state === STATE_ROW_START || state === STATE_COMMENT) {
      this.#state = STATE_ROW_START
      return
    }

    if (state === STATE_QUOTED) {
      if (cfg.strictQuotes) {
        throw new CsvError('unclosed-quote', 'Unclosed quoted CSV field', {
          row: this.#emittedRows + 1,
          column: this.#rowFields.length + 1,
          offset: this.#fieldStartOffset,
        })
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

    if (state === STATE_LEADING_WS) {
      if (this.#rowFields.length === 0 && cfg.skipEmptyLines === 'greedy') {
        this.#resetRow()
        return
      }
      this.#pushField('', false)
      yield this.#finalizeCurrentRow(this.#fieldStartOffset)
      return
    }

    if (state === STATE_UNQUOTED) {
      if (
        this.#rowFields.length === 0 &&
        cfg.skipEmptyLines === 'greedy' &&
        isBlankString(this.#fieldBuf, cfg.delimCode !== 9)
      ) {
        this.#resetRow()
        return
      }
      this.#pushField(this.#fieldBuf, false)
      yield this.#finalizeCurrentRow(this.#fieldStartOffset)
      return
    }

    if (
      state === STATE_AFTER_QUOTE ||
      state === STATE_TRIM_AFTER_QUOTE ||
      state === STATE_RELAXED_AFTER_QUOTE
    ) {
      this.#pushField(this.#fieldBuf, true)
      yield this.#finalizeCurrentRow(this.#fieldStartOffset)
    }
  }

  /**
   * Flush any remaining buffered row, validate final UTF-8 bytes and unclosed
   * quotes, and return any final completed row(s).
   *
   * @returns {CsvRow<T>[]}
   */
  finish() {
    /** @type {CsvRow<T>[]} */
    const out = []
    for (const row of this.finishIter()) {
      out.push(row)
    }
    return out
  }

  /**
   * Append `piece` to `#fieldBuf` while enforcing `maxFieldLength`.
   *
   * @param {string} piece
   */
  #appendField(piece) {
    if (this.#fieldBuf.length + piece.length > this.#cfg.maxFieldLength) {
      throw new CsvError(
        'max-field-length',
        'CSV field exceeds maximum length',
        {
          row: this.#emittedRows + 1,
          column: this.#rowFields.length + 1,
          offset: this.#fieldStartOffset,
        }
      )
    }
    this.#fieldBuf += piece
  }

  /**
   * Append `piece` to an unquoted field when `trim: true`, deferring
   * `maxFieldLength` validation for trailing trimmable whitespace until a
   * subsequent non-whitespace character proves it is interior whitespace,
   * while bounding buffered whitespace to `O(maxFieldLength)`.
   *
   * @param {string} piece
   */
  #appendUnquotedTrimmed(piece) {
    const trimTab = this.#cfg.trimTab
    const maxFieldLength = this.#cfg.maxFieldLength
    let nonWsEnd = piece.length
    while (nonWsEnd > 0) {
      const c = piece.charCodeAt(nonWsEnd - 1)
      if (c === 32 || (trimTab && c === 9)) nonWsEnd--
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
      throw new CsvError(
        'max-field-length',
        'CSV field exceeds maximum length',
        {
          row: this.#emittedRows + 1,
          column: this.#rowFields.length + 1,
          offset: this.#fieldStartOffset,
        }
      )
    }

    if (this.#trailingWsBuf.length > 0) {
      this.#appendField(this.#trailingWsBuf)
      this.#trailingWsBuf = ''
    }
    this.#appendField(
      nonWsEnd === piece.length ? piece : piece.slice(0, nonWsEnd)
    )

    if (nonWsEnd < piece.length) {
      const wsLen = piece.length - nonWsEnd
      if (this.#fieldBuf.length + wsLen >= maxFieldLength) {
        this.#trailingWsOverflow = true
        this.#trailingWsBuf = ''
      } else {
        this.#trailingWsBuf = piece.slice(nonWsEnd)
      }
    }
  }

  /**
   * Push a finished field into `#rowFields`, enforcing `maxColumns`, `maxCells`,
   * and optional `cast`.
   *
   * @param {string} value
   * @param {boolean} quoted
   */
  #pushField(value, quoted) {
    const cfg = this.#cfg
    const col = this.#rowFields.length
    if (col >= cfg.maxColumns) {
      throw new CsvError(
        'max-columns',
        'CSV row exceeds maximum column count',
        {
          row: this.#emittedRows + 1,
          column: col + 1,
          offset: this.#fieldStartOffset,
        }
      )
    }
    if (this.#totalCells + col + 1 > cfg.maxCells) {
      throw new CsvError('max-cells', 'CSV input exceeds maximum cell count', {
        row: this.#emittedRows + 1,
        column: col + 1,
        offset: this.#fieldStartOffset,
      })
    }
    const rowNum = this.#emittedRows + 1
    this.#rowFields.push(
      cfg.cast === undefined
        ? value
        : cfg.cast(value, { row: rowNum, column: col, quoted })
    )
    if (this.#rowQuoted !== undefined) {
      this.#rowQuoted.push(quoted)
    }
    this.#fieldBuf = ''
    this.#trailingWsBuf = ''
    this.#trailingWsOverflow = false
  }

  /**
   * Validate and return `#rowFields`, resetting row state for the next row.
   *
   * @param {number} rowOffset
   * @returns {CsvRow<T>}
   */
  #finalizeCurrentRow(rowOffset) {
    const cfg = this.#cfg
    const rowNum = this.#emittedRows + 1
    if (this.#emittedRows >= cfg.maxRows) {
      throw new CsvError('max-rows', 'CSV input exceeds maximum row count', {
        row: rowNum,
        column: 1,
        offset: rowOffset,
      })
    }
    const row = this.#rowFields
    if (cfg.strictColumnCount) {
      if (this.#expectedCols === -1) this.#expectedCols = row.length
      else if (row.length !== this.#expectedCols) {
        throw new CsvError(
          'column-mismatch',
          'CSV row column count does not match expected column count',
          { row: rowNum, column: row.length, offset: rowOffset }
        )
      }
    }
    this.#emittedRows++
    this.#totalCells += row.length
    this.#lastRowQuoted = this.#rowQuoted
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
   * Core incremental generator over a decoded string chunk.
   * Uses the full-line `indexOf` fast path (with monotonic `nextDelim`) for
   * complete unquoted lines.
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
    const trimTab = cfg.trimTab
    const strictQuotes = cfg.strictQuotes
    const strictCols = cfg.strictColumnCount
    const maxRows = cfg.maxRows
    const maxColumns = cfg.maxColumns
    const maxCells = cfg.maxCells
    const maxFieldLength = cfg.maxFieldLength
    const cast = cfg.cast
    const trackQuoted = this.#trackQuoted
    const fastSplitEligible = !trim && cast === undefined && !trackQuoted

    const len = text.length
    const baseOffset = this.#offset

    let pos = 0
    if (this.#pendingLf) {
      this.#pendingLf = false
      if (text.charCodeAt(0) === 10) {
        pos = 1
      }
    }

    let nextQuote = hasQuote ? text.indexOf(quoteChar, pos) : -1
    let nextDelim = text.indexOf(delimChar, pos)
    let nextNl = text.indexOf('\n', pos)
    let nextCr = text.indexOf('\r', pos)

    while (pos < len) {
      // Full-line fast path whenever we're at the start of a row and a line break exists in `text`.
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

          if (hasComment && text.charCodeAt(pos) === commentCode) {
            if (endedWithCrAtEof) this.#pendingLf = true
            pos = afterLine
            continue
          }

          if (lineEnd === pos) {
            if (endedWithCrAtEof) this.#pendingLf = true
            if (skipEmpty !== false) {
              pos = afterLine
              continue
            }
            const rowNum = this.#emittedRows + 1
            if (this.#emittedRows >= maxRows) {
              throw new CsvError(
                'max-rows',
                'CSV input exceeds maximum row count',
                { row: rowNum, column: 1, offset: baseOffset + pos }
              )
            }
            if (this.#totalCells + 1 > maxCells) {
              throw new CsvError(
                'max-cells',
                'CSV input exceeds maximum cell count',
                { row: rowNum, column: 1, offset: baseOffset + pos }
              )
            }
            if (strictCols) {
              if (this.#expectedCols === -1) this.#expectedCols = 1
              else if (this.#expectedCols !== 1) {
                throw new CsvError(
                  'column-mismatch',
                  'CSV row column count does not match expected column count',
                  { row: rowNum, column: 1, offset: baseOffset + pos }
                )
              }
            }
            const emptyVal =
              cast === undefined
                ? /** @type {T} */ ('')
                : cast('', { row: rowNum, column: 0, quoted: false })
            this.#emittedRows++
            this.#totalCells += 1
            this.#lastRowQuoted = trackQuoted ? [false] : undefined
            pos = afterLine
            yield [emptyVal]
            continue
          }

          if (nextQuote !== -1 && nextQuote < pos) {
            nextQuote = text.indexOf(quoteChar, pos)
          }

          if (nextQuote === -1 || nextQuote >= lineEnd) {
            if (endedWithCrAtEof) this.#pendingLf = true
            if (
              skipEmpty === 'greedy' &&
              isBlankSlice(text, pos, lineEnd, delimCode !== 9)
            ) {
              pos = afterLine
              continue
            }

            const rowNum = this.#emittedRows + 1
            if (this.#emittedRows >= maxRows) {
              throw new CsvError(
                'max-rows',
                'CSV input exceeds maximum row count',
                { row: rowNum, column: 1, offset: baseOffset + pos }
              )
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
              row = []
              if (trackQuoted) qFlags = []
              const checkLen = lineLen > maxFieldLength
              let p = pos
              let col = 0
              while (true) {
                if (col >= maxColumns) {
                  throw new CsvError(
                    'max-columns',
                    'CSV row exceeds maximum column count',
                    {
                      row: rowNum,
                      column: col + 1,
                      offset: baseOffset + p,
                    }
                  )
                }
                if (col >= remainingCells) {
                  throw new CsvError(
                    'max-cells',
                    'CSV input exceeds maximum cell count',
                    {
                      row: rowNum,
                      column: col + 1,
                      offset: baseOffset + p,
                    }
                  )
                }
                if (nextDelim !== -1 && nextDelim < p) {
                  nextDelim = text.indexOf(delimChar, p)
                }
                const end =
                  nextDelim === -1 || nextDelim >= lineEnd ? lineEnd : nextDelim
                const raw = trim
                  ? sliceTrimmed(text, p, end, trimTab)
                  : text.slice(p, end)
                if (checkLen && raw.length > maxFieldLength) {
                  throw new CsvError(
                    'max-field-length',
                    'CSV field exceeds maximum length',
                    {
                      row: rowNum,
                      column: col + 1,
                      offset: baseOffset + p,
                    }
                  )
                }
                row.push(
                  cast === undefined
                    ? raw
                    : cast(raw, { row: rowNum, column: col, quoted: false })
                )
                if (qFlags !== undefined) qFlags.push(false)
                col++
                if (nextDelim === -1 || nextDelim >= lineEnd) break
                p = nextDelim + 1
              }
            }

            if (strictCols) {
              if (this.#expectedCols === -1) this.#expectedCols = row.length
              else if (row.length !== this.#expectedCols) {
                throw new CsvError(
                  'column-mismatch',
                  'CSV row column count does not match expected column count',
                  {
                    row: rowNum,
                    column: row.length,
                    offset: baseOffset + pos,
                  }
                )
              }
            }

            this.#emittedRows++
            this.#totalCells += row.length
            this.#lastRowQuoted = qFlags
            pos = afterLine
            yield row
            continue
          }
        }
      }

      // Incremental state machine for quoted rows and chunk-spanning partial rows.
      const state = this.#state

      if (state === STATE_ROW_START) {
        const c = text.charCodeAt(pos)
        if (hasComment && c === commentCode) {
          this.#state = STATE_COMMENT
          pos++
          continue
        }
        if (c === 10 || c === 13) {
          if (c === 13) {
            if (pos + 1 < len) {
              if (text.charCodeAt(pos + 1) === 10) pos++
            } else {
              this.#pendingLf = true
            }
          }
          pos++
          if (skipEmpty === false) {
            this.#fieldStartOffset = baseOffset + pos - 1
            this.#pushField('', false)
            yield this.#finalizeCurrentRow(this.#fieldStartOffset)
          }
          continue
        }
        this.#fieldStartOffset = baseOffset + pos
        if (trim && (c === 32 || (trimTab && c === 9))) {
          this.#state = STATE_LEADING_WS
          pos++
          continue
        }
        if (hasQuote && c === quoteCode) {
          this.#state = STATE_QUOTED
          pos++
          continue
        }
        if (c === delimCode) {
          this.#pushField('', false)
          this.#state = STATE_FIELD_START
          pos++
          continue
        }
        this.#state = STATE_UNQUOTED
        continue
      }

      if (state === STATE_FIELD_START) {
        const c = text.charCodeAt(pos)
        this.#fieldStartOffset = baseOffset + pos
        if (trim && (c === 32 || (trimTab && c === 9))) {
          this.#state = STATE_LEADING_WS
          pos++
          continue
        }
        if (hasQuote && c === quoteCode) {
          this.#state = STATE_QUOTED
          pos++
          continue
        }
        if (c === delimCode) {
          this.#pushField('', false)
          pos++
          continue
        }
        if (c === 10 || c === 13) {
          this.#pushField('', false)
          if (c === 13) {
            if (pos + 1 < len) {
              if (text.charCodeAt(pos + 1) === 10) pos++
            } else {
              this.#pendingLf = true
            }
          }
          pos++
          yield this.#finalizeCurrentRow(this.#fieldStartOffset)
          continue
        }
        this.#state = STATE_UNQUOTED
        continue
      }

      if (state === STATE_LEADING_WS) {
        while (pos < len) {
          const c = text.charCodeAt(pos)
          if (c === 32 || (trimTab && c === 9)) {
            pos++
          } else {
            break
          }
        }
        if (pos >= len) break
        const c = text.charCodeAt(pos)
        if (hasQuote && c === quoteCode) {
          this.#state = STATE_QUOTED
          pos++
          continue
        }
        if (c === delimCode) {
          this.#pushField('', false)
          this.#state = STATE_FIELD_START
          pos++
          continue
        }
        if (c === 10 || c === 13) {
          if (c === 13) {
            if (pos + 1 < len) {
              if (text.charCodeAt(pos + 1) === 10) pos++
            } else {
              this.#pendingLf = true
            }
          }
          pos++
          if (this.#rowFields.length === 0 && skipEmpty === 'greedy') {
            this.#resetRow()
          } else {
            this.#pushField('', false)
            yield this.#finalizeCurrentRow(this.#fieldStartOffset)
          }
          continue
        }
        this.#state = STATE_UNQUOTED
        continue
      }

      if (state === STATE_UNQUOTED) {
        const start = pos
        let hitTerm = 0 // 0=chunk end, 1=delim, 2=LF, 3=CR
        while (pos < len) {
          const c = text.charCodeAt(pos)
          if (c === delimCode) {
            hitTerm = 1
            break
          }
          if (c === 10) {
            hitTerm = 2
            break
          }
          if (c === 13) {
            hitTerm = 3
            break
          }
          if (hasQuote && strictQuotes && c === quoteCode) {
            throw new CsvError(
              'unexpected-quote',
              'Unexpected quote character inside unquoted CSV field',
              {
                row: this.#emittedRows + 1,
                column: this.#rowFields.length + 1,
                offset: baseOffset + pos,
              }
            )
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
          this.#pushField(this.#fieldBuf, false)
          this.#state = STATE_FIELD_START
          pos++
          continue
        }

        // Row terminated by LF or CR
        if (hitTerm === 3) {
          if (pos + 1 < len) {
            if (text.charCodeAt(pos + 1) === 10) pos++
          } else {
            this.#pendingLf = true
          }
        }
        pos++
        if (
          this.#rowFields.length === 0 &&
          skipEmpty === 'greedy' &&
          isBlankString(this.#fieldBuf, delimCode !== 9)
        ) {
          this.#resetRow()
        } else {
          this.#pushField(this.#fieldBuf, false)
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
        if (q > pos) {
          this.#appendField(text.slice(pos, q))
        }
        pos = q + 1
        this.#state = STATE_AFTER_QUOTE
        continue
      }

      if (state === STATE_AFTER_QUOTE) {
        const c = text.charCodeAt(pos)
        if (c === quoteCode) {
          this.#appendField(quoteChar)
          this.#state = STATE_QUOTED
          pos++
          continue
        }
        if (c === delimCode) {
          this.#pushField(this.#fieldBuf, true)
          this.#state = STATE_FIELD_START
          pos++
          continue
        }
        if (c === 10 || c === 13) {
          this.#pushField(this.#fieldBuf, true)
          if (c === 13) {
            if (pos + 1 < len) {
              if (text.charCodeAt(pos + 1) === 10) pos++
            } else {
              this.#pendingLf = true
            }
          }
          pos++
          yield this.#finalizeCurrentRow(this.#fieldStartOffset)
          continue
        }
        if (trim && (c === 32 || (trimTab && c === 9))) {
          this.#state = STATE_TRIM_AFTER_QUOTE
          pos++
          continue
        }
        if (strictQuotes) {
          throw new CsvError(
            'invalid-closing-quote',
            'Unexpected character after closing quote in CSV field',
            {
              row: this.#emittedRows + 1,
              column: this.#rowFields.length + 1,
              offset: baseOffset + pos,
            }
          )
        }
        this.#state = STATE_RELAXED_AFTER_QUOTE
        continue
      }

      if (state === STATE_TRIM_AFTER_QUOTE) {
        while (pos < len) {
          const c = text.charCodeAt(pos)
          if (c === 32 || (trimTab && c === 9)) pos++
          else break
        }
        if (pos >= len) break
        const c = text.charCodeAt(pos)
        if (c === delimCode) {
          this.#pushField(this.#fieldBuf, true)
          this.#state = STATE_FIELD_START
          pos++
          continue
        }
        if (c === 10 || c === 13) {
          this.#pushField(this.#fieldBuf, true)
          if (c === 13) {
            if (pos + 1 < len) {
              if (text.charCodeAt(pos + 1) === 10) pos++
            } else {
              this.#pendingLf = true
            }
          }
          pos++
          yield this.#finalizeCurrentRow(this.#fieldStartOffset)
          continue
        }
        if (strictQuotes) {
          throw new CsvError(
            'invalid-closing-quote',
            'Unexpected character after closing quote in CSV field',
            {
              row: this.#emittedRows + 1,
              column: this.#rowFields.length + 1,
              offset: baseOffset + pos,
            }
          )
        }
        this.#state = STATE_RELAXED_AFTER_QUOTE
        continue
      }

      if (state === STATE_RELAXED_AFTER_QUOTE) {
        const start = pos
        let hitTerm = 0
        while (pos < len) {
          const c = text.charCodeAt(pos)
          if (c === delimCode) {
            hitTerm = 1
            break
          }
          if (c === 10) {
            hitTerm = 2
            break
          }
          if (c === 13) {
            hitTerm = 3
            break
          }
          pos++
        }
        if (pos > start) {
          const piece = text.slice(start, pos)
          if (trim) this.#appendUnquotedTrimmed(piece)
          else this.#appendField(piece)
        }
        if (hitTerm === 0) break
        this.#pushField(this.#fieldBuf, true)
        if (hitTerm === 1) {
          this.#state = STATE_FIELD_START
          pos++
          continue
        }
        if (hitTerm === 3) {
          if (pos + 1 < len) {
            if (text.charCodeAt(pos + 1) === 10) pos++
          } else {
            this.#pendingLf = true
          }
        }
        pos++
        yield this.#finalizeCurrentRow(this.#fieldStartOffset)
        continue
      }

      if (state === STATE_COMMENT) {
        if (nextNl !== -1 && nextNl < pos) nextNl = text.indexOf('\n', pos)
        if (nextCr !== -1 && nextCr < pos) nextCr = text.indexOf('\r', pos)
        if (nextCr !== -1 && (nextNl === -1 || nextCr < nextNl)) {
          if (nextCr + 1 === len) {
            this.#pendingLf = true
            pos = len
          } else {
            pos = nextCr + 1 === nextNl ? nextNl + 1 : nextCr + 1
          }
          this.#state = STATE_ROW_START
        } else if (nextNl === -1) {
          pos = len
        } else {
          pos = nextNl + 1
          this.#state = STATE_ROW_START
        }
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
   * Convert a raw string row (and optional quoted flags) into a record object,
   * or return `undefined` when this row was consumed as the header row.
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
      throw new CsvError('max-rows', 'CSV input exceeds maximum row count', {
        row: errorRowNum,
        column: 1,
        offset: 0,
      })
    }

    const keys = this.#keys
    const headerCount = keys.length
    if (cfg.strictColumnCount && row.length !== headerCount) {
      throw new CsvError(
        'column-mismatch',
        'CSV row column count does not match header column count',
        { row: errorRowNum, column: row.length, offset: 0 }
      )
    }

    if (this.#totalCells + headerCount > cfg.maxCells) {
      throw new CsvError('max-cells', 'CSV input exceeds maximum cell count', {
        row: errorRowNum,
        column: 1,
        offset: 0,
      })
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
  if (
    source !== null &&
    typeof source === 'object' &&
    Symbol.asyncIterator in source
  ) {
    for await (const chunk of /** @type {AsyncIterable<CsvInput>} */ (source)) {
      yield chunk
    }
    return
  }
  if (
    source !== null &&
    typeof source === 'object' &&
    'getReader' in source &&
    typeof source.getReader === 'function'
  ) {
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
  if (
    source !== null &&
    typeof source === 'object' &&
    Symbol.iterator in source
  ) {
    for (const chunk of /** @type {Iterable<CsvInput>} */ (source)) {
      yield chunk
    }
    return
  }
  throw new CsvError(
    'invalid-options',
    'CSV stream source must be a string, Uint8Array, Iterable, AsyncIterable, or ReadableStream'
  )
}

/**
 * Stream CSV/TSV rows synchronously with `O(row)` memory from a string,
 * `Uint8Array`, or synchronous iterable of chunks.
 *
 * @template [T=string]
 * @param {CsvSyncSource} source
 * @param {CsvParseOptions<T>} [options]
 * @returns {Generator<CsvRow<T>, void, undefined>}
 */
export function* streamRowsSync(source, options) {
  const scanner = new CsvScanner(options)
  if (typeof source === 'string' || source instanceof Uint8Array) {
    yield* scanner.updateIter(source)
  } else if (
    source !== null &&
    typeof source === 'object' &&
    Symbol.iterator in source
  ) {
    for (const chunk of source) {
      yield* scanner.updateIter(chunk)
    }
  } else {
    throw new CsvError(
      'invalid-options',
      'CSV sync source must be a string, Uint8Array, or Iterable'
    )
  }
  yield* scanner.finishIter()
}

/**
 * Stream CSV/TSV rows asynchronously with `O(row)` memory from an
 * `AsyncIterable`, `Iterable`, `ReadableStream`, `string`, or `Uint8Array`.
 *
 * @template [T=string]
 * @param {CsvAsyncSource} source
 * @param {CsvParseOptions<T>} [options]
 * @returns {AsyncGenerator<CsvRow<T>, void, undefined>}
 */
export async function* streamRows(source, options) {
  const scanner = new CsvScanner(options)
  for await (const chunk of iterateAsyncSource(source)) {
    for (const row of scanner.updateIter(chunk)) {
      yield row
    }
  }
  for (const row of scanner.finishIter()) {
    yield row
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

  if (typeof source === 'string' || source instanceof Uint8Array) {
    for (const row of scanner.updateIter(source)) {
      const rec = mapper.mapRow(
        row,
        trackQuoted ? scanner._takeLastRowQuoted() : undefined
      )
      if (rec !== undefined) yield rec
    }
  } else if (
    source !== null &&
    typeof source === 'object' &&
    Symbol.iterator in source
  ) {
    for (const chunk of source) {
      for (const row of scanner.updateIter(chunk)) {
        const rec = mapper.mapRow(
          row,
          trackQuoted ? scanner._takeLastRowQuoted() : undefined
        )
        if (rec !== undefined) yield rec
      }
    }
  } else {
    throw new CsvError(
      'invalid-options',
      'CSV sync source must be a string, Uint8Array, or Iterable'
    )
  }

  for (const row of scanner.finishIter()) {
    const rec = mapper.mapRow(
      row,
      trackQuoted ? scanner._takeLastRowQuoted() : undefined
    )
    if (rec !== undefined) yield rec
  }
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
    for (const row of scanner.updateIter(chunk)) {
      const rec = mapper.mapRow(
        row,
        trackQuoted ? scanner._takeLastRowQuoted() : undefined
      )
      if (rec !== undefined) yield rec
    }
  }

  for (const row of scanner.finishIter()) {
    const rec = mapper.mapRow(
      row,
      trackQuoted ? scanner._takeLastRowQuoted() : undefined
    )
    if (rec !== undefined) yield rec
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

  function stepPull() {
    if (cancelled || finished || readableController === undefined) return
    while (activeIter !== undefined) {
      let next
      try {
        next = activeIter.next()
      } catch (err) {
        activeIter = undefined
        finished = true
        const rej = rejectWrite
        resolveWrite = undefined
        rejectWrite = undefined
        resolvePull()
        readableController.error(err)
        rej?.(err)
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

      if (mapper !== undefined) {
        let rec
        try {
          rec = mapper.mapRow(
            next.value,
            trackQuoted ? scanner._takeLastRowQuoted() : undefined
          )
        } catch (err) {
          activeIter?.return()
          activeIter = undefined
          finished = true
          const rej = rejectWrite
          resolveWrite = undefined
          rejectWrite = undefined
          resolvePull()
          readableController.error(err)
          rej?.(err)
          return
        }
        if (rec === undefined) {
          continue
        }
        readableController.enqueue(/** @type {O} */ (rec))
        resolvePull()
        return
      }

      readableController.enqueue(/** @type {O} */ (next.value))
      resolvePull()
      return
    }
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
      activeIter = scanner.updateIter(chunk)
      return new Promise((resolve, reject) => {
        resolveWrite = resolve
        rejectWrite = reject
        if (pullPending) {
          stepPull()
        }
      })
    },
    close() {
      if (cancelled) return
      closing = true
      activeIter = scanner.finishIter()
      return new Promise((resolve, reject) => {
        resolveWrite = resolve
        rejectWrite = reject
        if (pullPending) {
          stepPull()
        }
      })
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
    const mapper = new ObjectRowMapper(cfg)
    const scanner = createObjectRowScanner(cfg)
    const trackQuoted = cfg.cast !== undefined
    return createLazyParseTransform(scanner, mapper, trackQuoted)
  }

  const scanner = new CsvScanner(options)
  return createLazyParseTransform(scanner, undefined, false)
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
    throw new CsvError('invalid-options', 'output must be "string" or "bytes"')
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

  /**
   * @param {string} str
   * @returns {string | Uint8Array}
   */
  const emitChunk = (str) => (asBytes ? encodeUtf8(str) : str)

  return new TransformStream({
    transform(row, controller) {
      let chunk = ''
      if (cfg.bom && !bomWritten) {
        chunk += '\uFEFF'
        bomWritten = true
      }

      if (Array.isArray(row)) {
        if (!headerWritten && cfg.header && columns !== undefined) {
          if (wroteAnyRow) chunk += cfg.newline
          chunk += formatRowLine(columns, cfg, -1, columns, true, !wroteAnyRow)
          headerWritten = true
          wroteAnyRow = true
        }
        if (wroteAnyRow) chunk += cfg.newline
        chunk += formatRowLine(row, cfg, dataRow, columns, false, !wroteAnyRow)
        wroteAnyRow = true
        dataRow++
        controller.enqueue(emitChunk(chunk))
        return
      }

      if (row !== null && typeof row === 'object') {
        const shouldHeader = explicitHeader ?? true
        if (columns === undefined) {
          columns = Object.keys(row)
        }
        if (!headerWritten && shouldHeader) {
          if (wroteAnyRow) chunk += cfg.newline
          chunk += formatRowLine(columns, cfg, -1, columns, true, !wroteAnyRow)
          headerWritten = true
          wroteAnyRow = true
        }
        if (wroteAnyRow) chunk += cfg.newline
        chunk += formatObjectLine(
          /** @type {Record<string, unknown>} */ (row),
          columns,
          cfg,
          dataRow,
          !wroteAnyRow
        )
        wroteAnyRow = true
        dataRow++
        controller.enqueue(emitChunk(chunk))
        return
      }

      throw new CsvError(
        'serialization-error',
        'Each streamed CSV entry must be an array or object'
      )
    },
    flush(controller) {
      let tail = ''
      if (
        !headerWritten &&
        columns !== undefined &&
        (explicitHeader ?? false)
      ) {
        if (cfg.bom && !bomWritten) {
          tail += '\uFEFF'
          bomWritten = true
        }
        if (wroteAnyRow) tail += cfg.newline
        tail += formatRowLine(columns, cfg, -1, columns, true, !wroteAnyRow)
        headerWritten = true
        wroteAnyRow = true
      }
      if (wroteAnyRow && cfg.trailingNewline) {
        tail += cfg.newline
      }
      if (tail.length > 0) {
        controller.enqueue(emitChunk(tail))
      }
    },
  })
}
