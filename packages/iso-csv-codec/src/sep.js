/**
 * Opt-in Excel `sep=<char>` directive matching, streaming prefix probing,
 * and resolved parser config updates.
 *
 * @module
 */

import { CsvError } from './errors.js'

/**
 * @import { ResolvedParseConfig } from './options.js'
 */

/**
 * Maximum UTF-16 length of a valid `sep=<char>` directive line including
 * surrounding RFC 4180 quotes and a `\r\n` terminator (`"sep="""\r\n`).
 */
export const MAX_SEP_DIRECTIVE_LENGTH = 10

/**
 * Check whether `src` begins with a valid Excel `sep=<char>` directive line
 * (`sep=<char>`, `"sep=<char>"`, or `"sep="""`, case-insensitive `sep=`)
 * terminated by `\r\n`, `\r`, `\n`, or (when `!truncated`) end-of-string.
 *
 * Rejects `\r`, `\n`, and UTF-16 surrogates as declared delimiters, as well as
 * mismatched quotes or multi-character values.
 *
 * @param {string} src
 * @param {boolean} [truncated]
 * @returns {{ delimiter: string, nextPos: number } | undefined}
 */
export function matchSepDirective(src, truncated = false) {
  const len = src.length
  if (len < 5) return undefined

  const quoted = src.charCodeAt(0) === 34
  const p = quoted ? 1 : 0
  if (len < p + 5) return undefined

  const c0 = src.charCodeAt(p)
  const c1 = src.charCodeAt(p + 1)
  const c2 = src.charCodeAt(p + 2)
  if (
    (c0 !== 115 && c0 !== 83) ||
    (c1 !== 101 && c1 !== 69) ||
    (c2 !== 112 && c2 !== 80) ||
    src.charCodeAt(p + 3) !== 61
  ) {
    return undefined
  }

  const delimCode = src.charCodeAt(p + 4)
  if (
    delimCode === 10 ||
    delimCode === 13 ||
    (delimCode >= 0xd800 && delimCode <= 0xdfff)
  ) {
    return undefined
  }

  let after = p + 5
  if (quoted) {
    if (delimCode === 34) {
      if (len < 8 || src.charCodeAt(6) !== 34 || src.charCodeAt(7) !== 34) {
        return undefined
      }
      after = 8
    } else {
      if (len < 7 || src.charCodeAt(6) !== 34) return undefined
      after = 7
    }
  }

  if (after === len) {
    if (truncated) return undefined
    return { delimiter: src.charAt(p + 4), nextPos: len }
  }

  const term = src.charCodeAt(after)
  if (term === 10) {
    return { delimiter: src.charAt(p + 4), nextPos: after + 1 }
  }
  if (term === 13) {
    const nextPos =
      after + 1 < len && src.charCodeAt(after + 1) === 10
        ? after + 2
        : after + 1
    return { delimiter: src.charAt(p + 4), nextPos }
  }

  return undefined
}

/**
 * Incrementally probe a leading prefix buffer (after BOM stripping) to decide
 * whether it matches a complete `sep=<char>` directive line, cannot match, or
 * needs more characters.
 *
 * @param {string} buf
 * @returns {'pending' | 'none' | { delimiter: string, consumed: number, endedWithCr: boolean }}
 */
export function probeSepPrefix(buf) {
  const len = buf.length
  if (len === 0) return 'pending'

  const c0 = buf.charCodeAt(0)
  const quoted = c0 === 34
  if (!quoted && c0 !== 115 && c0 !== 83) return 'none'

  const p = quoted ? 1 : 0
  if (len > p && buf.charCodeAt(p) !== 115 && buf.charCodeAt(p) !== 83) {
    return 'none'
  }
  if (
    len > p + 1 &&
    buf.charCodeAt(p + 1) !== 101 &&
    buf.charCodeAt(p + 1) !== 69
  ) {
    return 'none'
  }
  if (
    len > p + 2 &&
    buf.charCodeAt(p + 2) !== 112 &&
    buf.charCodeAt(p + 2) !== 80
  ) {
    return 'none'
  }
  if (len > p + 3 && buf.charCodeAt(p + 3) !== 61) return 'none'
  if (len <= p + 4) return 'pending'

  const delimCode = buf.charCodeAt(p + 4)
  if (
    delimCode === 10 ||
    delimCode === 13 ||
    (delimCode >= 0xd800 && delimCode <= 0xdfff)
  ) {
    return 'none'
  }

  let after = p + 5
  if (quoted) {
    if (delimCode === 34) {
      if (len > 6 && buf.charCodeAt(6) !== 34) return 'none'
      if (len > 7 && buf.charCodeAt(7) !== 34) return 'none'
      after = 8
    } else {
      if (len > 6 && buf.charCodeAt(6) !== 34) return 'none'
      after = 7
    }
  }

  if (len <= after) return 'pending'

  const term = buf.charCodeAt(after)
  if (term === 10) {
    return {
      delimiter: buf.charAt(p + 4),
      consumed: after + 1,
      endedWithCr: false,
    }
  }
  if (term === 13) {
    if (after + 1 < len) {
      const consumed = buf.charCodeAt(after + 1) === 10 ? after + 2 : after + 1
      return {
        delimiter: buf.charAt(p + 4),
        consumed,
        endedWithCr: false,
      }
    }
    return {
      delimiter: buf.charAt(p + 4),
      consumed: after + 1,
      endedWithCr: true,
    }
  }

  return 'none'
}

/**
 * Derive a new resolved parse config with a `sep=` directive delimiter applied.
 * Disables quoting when the declared delimiter matches the active quote
 * character, updates `trimSpace` / `trimTab`, and rejects conflicts with `comment`.
 *
 * @template {ResolvedParseConfig} C
 * @param {C} cfg
 * @param {string} delimiter
 * @returns {C}
 */
export function applySepDirective(cfg, delimiter) {
  const delimCode = delimiter.charCodeAt(0)
  if (cfg.hasComment && delimCode === cfg.commentCode) {
    throw new CsvError(
      'ERR_CSV_INVALID_OPTIONS',
      'comment conflicts with delimiter, quote, or newline'
    )
  }
  const disableQuote = cfg.hasQuote && delimCode === cfg.quoteCode
  return {
    ...cfg,
    delimiter,
    delimCode,
    quote: disableQuote ? '' : cfg.quote,
    quoteCode: disableQuote ? -1 : cfg.quoteCode,
    hasQuote: disableQuote ? false : cfg.hasQuote,
    trimSpace: cfg.trim && delimCode !== 32,
    trimTab: cfg.trim && delimCode !== 9,
  }
}
