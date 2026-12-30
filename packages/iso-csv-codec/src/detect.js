/**
 * Bounded, quote-aware heuristic CSV delimiter detection.
 *
 * @module
 */

import { CsvError, csvError } from './errors.js'
import { validateLimit } from './options.js'
import { matchSepDirective } from './sep.js'

/**
 * @import { CsvDetectDelimiterOptions, CsvInput } from './types.js'
 */

/**
 * Default ordered candidate delimiters evaluated by {@link detectDelimiter}.
 * Places `','` last so European decimal commas (e.g. `1,50`) do not win ties.
 *
 * @type {readonly string[]}
 */
export const DEFAULT_DETECT_CANDIDATES = /* @__PURE__ */ Object.freeze([
  ';',
  '\t',
  '|',
  ',',
])

export const DEFAULT_DETECT_MAX_BYTES = 32 * 1024
export const DEFAULT_DETECT_MAX_LINES = 20

const utf8StripBomDecoder = /* @__PURE__ */ new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: false,
})
const utf8KeepBomDecoder = /* @__PURE__ */ new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
})

/**
 * Validate a single non-surrogate BMP character that cannot be `\r` or `\n`.
 *
 * @param {unknown} value
 * @param {string} name
 * @returns {number}
 */
function assertSingleNonNewlineChar(value, name) {
  if (typeof value !== 'string' || value.length !== 1) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      `${name} must be a single character`
    )
  }
  const code = value.charCodeAt(0)
  if (code === 10 || code === 13) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      `${name} conflicts with delimiter, quote, or newline`
    )
  }
  if (code >= 0xd800 && code <= 0xdfff) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      `${name} must not be a UTF-16 surrogate`
    )
  }
  return code
}

/**
 * Decode a bounded prefix of `sample` without decoding the full buffer or
 * failing on a UTF-8 multi-byte sequence / UTF-16 surrogate pair cut at `maxBytes`.
 *
 * @param {CsvInput} sample
 * @param {number} maxBytes
 * @param {boolean} stripBom
 * @returns {{ text: string, truncated: boolean }}
 */
function decodeSamplePrefix(sample, maxBytes, stripBom) {
  if (typeof sample === 'string') {
    let truncated = false
    let end = sample.length
    if (end > maxBytes) {
      end = maxBytes
      if (end > 0) {
        const last = sample.charCodeAt(end - 1)
        if (last >= 0xd800 && last <= 0xdbff) end--
      }
      truncated = true
    }
    const start = stripBom && end > 0 && sample.charCodeAt(0) === 0xfeff ? 1 : 0
    return {
      text:
        start === 0 && end === sample.length
          ? sample
          : sample.slice(start, end),
      truncated,
    }
  }

  if (!(sample instanceof Uint8Array)) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      'CSV sample must be a string or Uint8Array'
    )
  }

  if (sample.byteLength <= maxBytes) {
    try {
      const text = (stripBom ? utf8StripBomDecoder : utf8KeepBomDecoder).decode(
        sample
      )
      return { text, truncated: false }
    } catch (cause) {
      throw csvError('ERR_CSV_INVALID_UTF8', 1, 1, 0, cause)
    }
  }

  const slice = sample.subarray(0, maxBytes)
  const decoder = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: !stripBom,
  })
  try {
    return {
      text: decoder.decode(slice, { stream: true }),
      truncated: true,
    }
  } catch (cause) {
    throw csvError('ERR_CSV_INVALID_UTF8', 1, 1, 0, cause)
  }
}

/**
 * Heuristically detect the field delimiter from a bounded prefix of a CSV sample.
 *
 * - Accepts `string` or `Uint8Array`, decoding at most `maxBytes` (default `32 KiB`)
 *   and handling partial trailing UTF-8 multi-byte sequences cleanly.
 * - Strips an optional leading UTF-8 BOM when `bom` is `true` (default).
 * - When `sepDirective` is `true` (default), recognizes a leading Excel
 *   `sep=<char>` directive line and returns its declared delimiter immediately.
 * - Ignores delimiters and newlines inside RFC 4180 quoted fields (including
 *   `""` escaped quotes and multiline quoted values).
 * - Scores each candidate by the number of sampled rows sharing its most
 *   frequent column width `> 1`, breaking ties by total multi-column rows and
 *   then by `candidates` order (default `[';', '\t', '|', ',']`).
 * - Returns `fallback` (default `','`) when input is empty, single-column, or
 *   ambiguous.
 *
 * @param {CsvInput} sample
 * @param {CsvDetectDelimiterOptions} [options]
 * @returns {string}
 */
export function detectDelimiter(sample, options) {
  const fallback = options?.fallback ?? ','
  assertSingleNonNewlineChar(fallback, 'fallback')

  let quoteCode = 34
  let hasQuote = true
  const optQuote = options?.quote
  if (optQuote === false || optQuote === '') {
    hasQuote = false
    quoteCode = -1
  } else if (optQuote !== undefined) {
    quoteCode = assertSingleNonNewlineChar(optQuote, 'quote')
  }

  const rawCandidates = options?.candidates ?? DEFAULT_DETECT_CANDIDATES
  if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      'candidates must be a non-empty array'
    )
  }

  /** @type {string[]} */
  const candidates = []
  /** @type {number[]} */
  const candidateCodes = []
  /** @type {Set<number>} */
  const seenCodes = new Set()
  for (let i = 0; i < rawCandidates.length; i++) {
    const code = assertSingleNonNewlineChar(rawCandidates[i], 'candidates')
    if (hasQuote && code === quoteCode) {
      throw new CsvError(
        'ERR_CSV_INVALID_OPTIONS',
        'candidates conflicts with delimiter, quote, or newline'
      )
    }
    if (!seenCodes.has(code)) {
      seenCodes.add(code)
      candidates.push(rawCandidates[i])
      candidateCodes.push(code)
    }
  }

  const maxBytes = validateLimit(
    options?.maxBytes,
    DEFAULT_DETECT_MAX_BYTES,
    'maxBytes'
  )
  const maxLines = validateLimit(
    options?.maxLines,
    DEFAULT_DETECT_MAX_LINES,
    'maxLines'
  )
  const stripBom = options?.bom ?? true
  const sepDirective = options?.sepDirective ?? true

  const { text, truncated } = decodeSamplePrefix(sample, maxBytes, stripBom)
  const len = text.length
  if (len === 0) return fallback

  if (sepDirective) {
    const sep = matchSepDirective(text, truncated)
    if (sep !== undefined) return sep.delimiter
  }

  const numCandidates = candidateCodes.length
  const rowCounts = new Int32Array(numCandidates)
  /** @type {Map<number, number>[]} */
  const widthFreqs = Array.from({ length: numCandidates }, () => new Map())
  const multiColRows = new Int32Array(numCandidates)

  let inQuote = false
  let canOpenQuote = true
  let lineHasContent = false
  let sampledRows = 0

  const commitRow = () => {
    for (let k = 0; k < numCandidates; k++) {
      const count = rowCounts[k]
      if (count > 0) {
        const freq = widthFreqs[k]
        freq.set(count, (freq.get(count) ?? 0) + 1)
        multiColRows[k]++
        rowCounts[k] = 0
      }
    }
    sampledRows++
  }

  for (let i = 0; i < len && sampledRows < maxLines; i++) {
    const c = text.charCodeAt(i)

    if (inQuote) {
      if (c === quoteCode) {
        if (i + 1 < len && text.charCodeAt(i + 1) === quoteCode) {
          i++
        } else {
          inQuote = false
          canOpenQuote = false
        }
      }
      continue
    }

    if (c === 10 || c === 13) {
      if (c === 13 && i + 1 < len && text.charCodeAt(i + 1) === 10) i++
      if (lineHasContent) {
        commitRow()
        lineHasContent = false
      }
      canOpenQuote = true
      continue
    }

    lineHasContent = true

    if (hasQuote && c === quoteCode && canOpenQuote) {
      inQuote = true
      canOpenQuote = false
      continue
    }

    let matchedCandidate = false
    for (let k = 0; k < numCandidates; k++) {
      if (c === candidateCodes[k]) {
        rowCounts[k]++
        canOpenQuote = true
        matchedCandidate = true
        break
      }
    }

    if (!matchedCandidate && c !== 32 && c !== 9) {
      canOpenQuote = false
    }
  }

  // Commit the final unterminated row when complete and unquoted, or when
  // truncation occurred before the first newline (wide-header fallback).
  if (
    lineHasContent &&
    sampledRows < maxLines &&
    ((!truncated && !inQuote) || (truncated && sampledRows === 0))
  ) {
    commitRow()
  }

  let bestIdx = -1
  let bestModeCount = 0
  let bestMultiCol = 0

  for (let k = 0; k < numCandidates; k++) {
    let modeCount = 0
    for (const freq of widthFreqs[k].values()) {
      if (freq > modeCount) modeCount = freq
    }
    if (
      modeCount > bestModeCount ||
      (modeCount === bestModeCount &&
        modeCount > 0 &&
        multiColRows[k] > bestMultiCol)
    ) {
      bestModeCount = modeCount
      bestMultiCol = multiColRows[k]
      bestIdx = k
    }
  }

  return bestIdx === -1 ? fallback : candidates[bestIdx]
}
