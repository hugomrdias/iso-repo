/**
 * Shared low-level CSV scanning primitives used by both `parse.js` and `scanner.js`.
 *
 * @module
 */

import { csvError } from './errors.js'

/**
 * @import { ResolvedParseConfig } from './options.js'
 */

/**
 * Check whether `[start, end)` in `str` contains only trimmable ASCII whitespace.
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @param {boolean} trimSpace
 * @param {boolean} trimTab
 * @returns {boolean}
 */
export function isBlankSpan(str, start, end, trimSpace, trimTab) {
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i)
    if (!(trimSpace && c === 32) && !(trimTab && c === 9)) return false
  }
  return true
}

/**
 * Slice `[start, end)` with ASCII space (and optional tab) trimming.
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @param {boolean} trimSpace
 * @param {boolean} trimTab
 * @returns {string}
 */
export function sliceTrimmed(str, start, end, trimSpace, trimTab) {
  let s = start
  let e = end
  while (s < e) {
    const c = str.charCodeAt(s)
    if ((trimSpace && c === 32) || (trimTab && c === 9)) s++
    else break
  }
  while (e > s) {
    const c = str.charCodeAt(e - 1)
    if ((trimSpace && c === 32) || (trimTab && c === 9)) e--
    else break
  }
  return str.slice(s, e)
}

/**
 * Parse an unquoted line `[pos, lineEnd)` into an array with full bounds,
 * optional trimming, optional casting, optional quoted-flag tracking, and
 * monotonic `nextDelim` lookahead.
 *
 * @param {string} src
 * @param {number} pos
 * @param {number} lineEnd
 * @param {number} nextDelim
 * @param {ResolvedParseConfig} cfg
 * @param {number} rowNum
 * @param {number} remainingCells
 * @param {boolean} applyCast
 * @param {number} baseOffset
 * @param {boolean} trackQuoted
 * @returns {{ row: any[], nextDelim: number, qFlags: boolean[] | undefined }}
 */
export function parseUnquotedLine(
  src,
  pos,
  lineEnd,
  nextDelim,
  cfg,
  rowNum,
  remainingCells,
  applyCast,
  baseOffset,
  trackQuoted
) {
  const delimChar = cfg.delimiter
  const maxColumns = cfg.maxColumns
  const maxFieldLength = cfg.maxFieldLength
  const trim = cfg.trim
  const trimSpace = cfg.trimSpace
  const trimTab = cfg.trimTab
  const cast = applyCast ? cfg.cast : undefined
  const checkLen = lineEnd - pos > maxFieldLength

  /** @type {any[]} */
  const row = []
  /** @type {boolean[] | undefined} */
  const qFlags = trackQuoted ? [] : undefined
  let p = pos
  let col = 0
  let delim = nextDelim

  while (true) {
    if (col >= maxColumns) {
      throw csvError('ERR_CSV_MAX_COLUMNS', rowNum, col + 1, baseOffset + p)
    }
    if (col >= remainingCells) {
      throw csvError('ERR_CSV_MAX_CELLS', rowNum, col + 1, baseOffset + p)
    }
    if (delim !== -1 && delim < p) {
      delim = src.indexOf(delimChar, p)
    }
    const end = delim === -1 || delim >= lineEnd ? lineEnd : delim
    const raw = trim
      ? sliceTrimmed(src, p, end, trimSpace, trimTab)
      : src.slice(p, end)
    if (checkLen && raw.length > maxFieldLength) {
      throw csvError(
        'ERR_CSV_MAX_FIELD_LENGTH',
        rowNum,
        col + 1,
        baseOffset + p
      )
    }
    row.push(
      cast === undefined
        ? raw
        : cast(raw, { row: rowNum, column: col, quoted: false })
    )
    if (qFlags !== undefined) qFlags.push(false)
    col++
    if (delim === -1 || delim >= lineEnd) break
    p = delim + 1
  }

  return { row, nextDelim: delim, qFlags }
}
