/**
 * Incremental, zero-decode streaming YAML 1.2 multi-document boundary scanner.
 *
 * Splits large YAML streams (Kubernetes manifests, Helm bundles, CI/OpenAPI
 * streams) into individual documents across arbitrary `Uint8Array` or `string`
 * chunks without decoding JS objects or keeping the entire stream in memory.
 *
 * Properly tracks quoted strings, comments, flow nesting depth, directives,
 * and line starts so `---` or `...` inside strings or indented block scalars
 * never trigger false document splits.
 *
 * @module
 */

import { YamlError } from './errors.js'
import { utf8ByteLength } from './utf8.js'

/**
 * @import { ScannerOptions } from './types.js'
 */

const QUOTE_NONE = 0
const QUOTE_SINGLE = 1
const QUOTE_DOUBLE = 2

/**
 * Check whether `line` (without trailing `\r`/`\n`) is a column-0 YAML
 * document marker (`---` or `...` followed by whitespace or end-of-line).
 *
 * @param {string} line
 * @returns {1 | 2 | 0} `1` for `---`, `2` for `...`, `0` otherwise
 */
function lineDocMarker(line) {
  if (line.length < 3) return 0
  const c0 = line.charCodeAt(0)
  if (c0 === 0x2d) {
    if (line.charCodeAt(1) === 0x2d && line.charCodeAt(2) === 0x2d) {
      if (line.length === 3) return 1
      const c3 = line.charCodeAt(3)
      if (c3 === 0x20 || c3 === 0x09) return 1
    }
  } else if (c0 === 0x2e) {
    if (line.charCodeAt(1) === 0x2e && line.charCodeAt(2) === 0x2e) {
      if (line.length === 3) return 2
      const c3 = line.charCodeAt(3)
      if (c3 === 0x20 || c3 === 0x09) return 2
    }
  }
  return 0
}

/**
 * Check whether `line` contains only horizontal whitespace and/or a `#` comment.
 *
 * @param {string} line
 * @returns {boolean}
 */
function isBlankOrCommentLine(line) {
  let i = 0
  const len = line.length
  while (i < len) {
    const c = line.charCodeAt(i)
    if (c === 0x20 || c === 0x09) i++
    else break
  }
  return i >= len || line.charCodeAt(i) === 0x23 /* # */
}

/**
 * Stateful, incremental streaming YAML multi-document boundary scanner.
 *
 * Push incoming `string` or `Uint8Array` chunks via {@link update} to receive
 * completed document strings as soon as each boundary (`---` / `...`) arrives;
 * call {@link finish} at EOF to flush the final document.
 */
export class YamlScanner {
  /** @type {number} */
  #maxDepth
  /** @type {number} */
  #maxBytes
  /** @type {number} */
  #maxDocuments
  /** @type {TextDecoder} */
  #decoder

  /** @type {string} */
  #lineCarry = ''
  /** @type {boolean} */
  #pendingCr = false
  /** @type {string[]} */
  #docLines = []
  /** @type {number} */
  #docBytes = 0
  /** @type {boolean} */
  #hasContent = false
  /** @type {boolean} */
  #hasDirectives = false
  /** @type {boolean} */
  #hasExplicitStart = false
  /** @type {number} */
  #documentCount = 0
  /** @type {number} */
  #quoteState = QUOTE_NONE
  /** @type {number} */
  #flowDepth = 0
  /** @type {boolean} */
  #inBlockScalar = false
  /** @type {number} */
  #blockScalarIndent = -1
  /** @type {boolean} */
  #finished = false
  /** @type {boolean} */
  #strippedBom = false

  /**
   * @param {ScannerOptions} [options]
   */
  constructor(options) {
    this.#maxDepth = options?.maxDepth ?? 128
    this.#maxBytes = options?.maxBytes ?? Number.POSITIVE_INFINITY
    this.#maxDocuments = options?.maxDocuments ?? 1024
    const fatal = options?.rejectInvalidUtf8 ?? true
    this.#decoder = new TextDecoder('utf-8', { fatal, ignoreBOM: true })
  }

  /** Number of complete documents emitted so far. */
  get documentCount() {
    return this.#documentCount
  }

  /** Approximate UTF-8 byte count buffered for the current in-progress document. */
  get bufferedBytes() {
    return this.#docBytes + utf8ByteLength(this.#lineCarry)
  }

  /** Reset scanner state to process a new stream. */
  reset() {
    this.#lineCarry = ''
    this.#pendingCr = false
    this.#docLines = []
    this.#docBytes = 0
    this.#hasContent = false
    this.#hasDirectives = false
    this.#hasExplicitStart = false
    this.#documentCount = 0
    this.#quoteState = QUOTE_NONE
    this.#flowDepth = 0
    this.#inBlockScalar = false
    this.#blockScalarIndent = -1
    this.#finished = false
    this.#strippedBom = false
  }

  /**
   * Push a chunk into the scanner and return any completed YAML documents.
   *
   * @param {string | Uint8Array} chunk
   * @returns {string[]}
   */
  update(chunk) {
    if (this.#finished) {
      throw new YamlError(
        'syntax',
        'Cannot call update() after finish() without reset()'
      )
    }

    let text
    if (typeof chunk === 'string') {
      text = chunk
    } else if (chunk instanceof Uint8Array) {
      try {
        text = this.#decoder.decode(chunk, { stream: true })
      } catch {
        throw new YamlError('invalid-utf8', 'Invalid UTF-8 byte sequence')
      }
    } else {
      throw new YamlError(
        'unsupported-type',
        'Scanner chunk must be a string or Uint8Array'
      )
    }

    if (!this.#strippedBom && text.length > 0) {
      this.#strippedBom = true
      if (text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1)
      }
    }

    /** @type {string[]} */
    const emitted = []
    this.#consumeText(text, emitted)
    return emitted
  }

  /**
   * Signal end-of-stream and flush any remaining buffered document.
   *
   * @returns {string[]}
   */
  finish() {
    if (this.#finished) return []
    this.#finished = true

    /** @type {string[]} */
    const emitted = []
    let tail = ''
    try {
      tail = this.#decoder.decode()
    } catch {
      throw new YamlError('invalid-utf8', 'Invalid UTF-8 byte sequence at EOF')
    }
    if (tail.length > 0) {
      this.#consumeText(tail, emitted)
    }
    if (this.#lineCarry.length > 0) {
      this.#processLine(this.#lineCarry, '', emitted)
      this.#lineCarry = ''
    }
    if (this.#hasContent || this.#hasExplicitStart) {
      this.#emitCurrentDoc(emitted)
    }
    return emitted
  }

  /**
   * @param {string} text
   * @param {string[]} emitted
   */
  #consumeText(text, emitted) {
    let i = 0
    const len = text.length

    if (this.#pendingCr) {
      this.#pendingCr = false
      if (len > 0 && text.charCodeAt(0) === 0x0a) {
        i = 1
      }
    }

    let segStart = i
    while (i < len) {
      const c = text.charCodeAt(i)
      if (c === 0x0a || c === 0x0d) {
        const line =
          this.#lineCarry.length > 0
            ? this.#lineCarry + text.slice(segStart, i)
            : text.slice(segStart, i)
        this.#lineCarry = ''
        let nl = '\n'
        if (c === 0x0d) {
          if (i + 1 < len) {
            if (text.charCodeAt(i + 1) === 0x0a) {
              nl = '\r\n'
              i++
            } else {
              nl = '\r'
            }
          } else {
            nl = '\r'
            this.#pendingCr = true
          }
        }
        this.#processLine(line, nl, emitted)
        i++
        segStart = i
        continue
      }
      i++
    }

    if (segStart < len) {
      this.#lineCarry += text.slice(segStart)
      if (
        this.#maxBytes !== Number.POSITIVE_INFINITY &&
        this.#docBytes + utf8ByteLength(this.#lineCarry) > this.#maxBytes
      ) {
        throw new YamlError(
          'max-bytes',
          `Document exceeds maximum byte length (${this.#maxBytes})`
        )
      }
    }
  }

  /**
   * @param {string} line
   * @param {string} nl
   * @param {string[]} emitted
   */
  #processLine(line, nl, emitted) {
    // Strip BOM between documents
    if (
      line.length > 0 &&
      line.charCodeAt(0) === 0xfeff &&
      !this.#hasContent &&
      !this.#hasExplicitStart
    ) {
      line = line.slice(1)
    }

    const marker = lineDocMarker(line)

    // In YAML 1.2, column-0 `---` or `...` ends any block scalar and delimits documents
    if (marker === 1 /* --- */) {
      if (this.#quoteState !== QUOTE_NONE || this.#flowDepth > 0) {
        throw new YamlError(
          'syntax',
          'Unexpected --- document marker inside quoted string or flow collection'
        )
      }
      this.#inBlockScalar = false
      this.#blockScalarIndent = -1

      // If previous document already had content or an explicit `---`, emit it first
      if (this.#hasContent || this.#hasExplicitStart) {
        this.#emitCurrentDoc(emitted)
      }
      this.#appendLine(line, nl)
      this.#hasExplicitStart = true
      this.#hasDirectives = false
      // Content after `---` on the same line (e.g. `--- foo` or `--- |`)
      const rest = line.slice(3)
      if (!isBlankOrCommentLine(rest)) {
        this.#hasContent = true
        this.#scanLineSyntax(rest, 0)
      }
      return
    }

    if (marker === 2 /* ... */) {
      if (this.#quoteState !== QUOTE_NONE || this.#flowDepth > 0) {
        throw new YamlError(
          'syntax',
          'Unexpected ... document marker inside quoted string or flow collection'
        )
      }
      this.#inBlockScalar = false
      this.#blockScalarIndent = -1
      if (this.#hasContent || this.#hasExplicitStart) {
        this.#appendLine(line, nl)
        this.#emitCurrentDoc(emitted)
      }
      return
    }

    // Directives at column 0 before `---`
    if (
      this.#quoteState === QUOTE_NONE &&
      this.#flowDepth === 0 &&
      !this.#inBlockScalar &&
      line.length > 0 &&
      line.charCodeAt(0) === 0x25 /* % */
    ) {
      if (this.#hasContent || this.#hasExplicitStart) {
        this.#emitCurrentDoc(emitted)
      }
      this.#hasDirectives = true
      this.#appendLine(line, nl)
      return
    }

    // Check if inside an indented block scalar
    if (this.#inBlockScalar) {
      if (isBlankOrCommentLine(line) && line.trim().length === 0) {
        this.#appendLine(line, nl)
        return
      }
      let spaces = 0
      while (spaces < line.length && line.charCodeAt(spaces) === 0x20) spaces++
      if (this.#blockScalarIndent < 0) {
        if (spaces > 0) {
          this.#blockScalarIndent = spaces
          this.#appendLine(line, nl)
          return
        }
        this.#inBlockScalar = false
      } else if (spaces >= this.#blockScalarIndent) {
        this.#appendLine(line, nl)
        return
      } else {
        this.#inBlockScalar = false
        this.#blockScalarIndent = -1
      }
    }

    // Blank / comment lines before any document content
    if (
      !this.#hasContent &&
      !this.#hasExplicitStart &&
      !this.#hasDirectives &&
      isBlankOrCommentLine(line)
    ) {
      return
    }

    this.#appendLine(line, nl)
    if (!isBlankOrCommentLine(line)) {
      this.#hasContent = true
      let spaces = 0
      while (spaces < line.length && line.charCodeAt(spaces) === 0x20) spaces++
      this.#scanLineSyntax(line, spaces)
    }
  }

  /**
   * Track quote state, flow depth, and block scalar headers (`|` / `>`).
   *
   * @param {string} line
   * @param {number} lineIndent
   */
  #scanLineSyntax(line, lineIndent) {
    const len = line.length
    for (let i = 0; i < len; i++) {
      const c = line.charCodeAt(i)
      if (this.#quoteState === QUOTE_SINGLE) {
        if (c === 0x27) {
          if (i + 1 < len && line.charCodeAt(i + 1) === 0x27) {
            i++
          } else {
            this.#quoteState = QUOTE_NONE
          }
        }
        continue
      }
      if (this.#quoteState === QUOTE_DOUBLE) {
        if (c === 0x5c) {
          i++ // skip escaped char
        } else if (c === 0x22) {
          this.#quoteState = QUOTE_NONE
        }
        continue
      }

      // Unquoted context
      if (c === 0x23 /* # */) {
        if (
          i === 0 ||
          line.charCodeAt(i - 1) === 0x20 ||
          line.charCodeAt(i - 1) === 0x09
        ) {
          break // rest of line is comment
        }
      } else if (c === 0x27 /* ' */) {
        if (
          i === 0 ||
          line.charCodeAt(i - 1) === 0x20 ||
          line.charCodeAt(i - 1) === 0x09 ||
          line.charCodeAt(i - 1) === 0x5b ||
          line.charCodeAt(i - 1) === 0x7b ||
          line.charCodeAt(i - 1) === 0x2c ||
          line.charCodeAt(i - 1) === 0x3a
        ) {
          this.#quoteState = QUOTE_SINGLE
        }
      } else if (c === 0x22 /* " */) {
        if (
          i === 0 ||
          line.charCodeAt(i - 1) === 0x20 ||
          line.charCodeAt(i - 1) === 0x09 ||
          line.charCodeAt(i - 1) === 0x5b ||
          line.charCodeAt(i - 1) === 0x7b ||
          line.charCodeAt(i - 1) === 0x2c ||
          line.charCodeAt(i - 1) === 0x3a
        ) {
          this.#quoteState = QUOTE_DOUBLE
        }
      } else if (c === 0x5b || c === 0x7b) {
        this.#flowDepth++
        if (this.#flowDepth > this.#maxDepth) {
          throw new YamlError(
            'max-depth',
            `YAML nesting exceeds maxDepth (${this.#maxDepth})`
          )
        }
      } else if (c === 0x5d || c === 0x7d) {
        if (this.#flowDepth > 0) this.#flowDepth--
      } else if (
        this.#flowDepth === 0 &&
        (c === 0x7c /* | */ || c === 0x3e) /* > */ &&
        (i === 0 ||
          line.charCodeAt(i - 1) === 0x20 ||
          line.charCodeAt(i - 1) === 0x09)
      ) {
        // Check if rest of line is a valid block scalar header
        let j = i + 1
        while (j < len) {
          const hc = line.charCodeAt(j)
          if (hc === 0x2d || hc === 0x2b || (hc >= 0x31 && hc <= 0x39)) j++
          else break
        }
        if (j >= len || isBlankOrCommentLine(line.slice(j))) {
          this.#inBlockScalar = true
          this.#blockScalarIndent = lineIndent > 0 ? lineIndent + 1 : -1
          break
        }
      }
    }
  }

  /**
   * @param {string} line
   * @param {string} nl
   */
  #appendLine(line, nl) {
    const chunk = nl.length > 0 ? `${line}${nl}` : line
    if (this.#maxBytes !== Number.POSITIVE_INFINITY) {
      this.#docBytes += utf8ByteLength(chunk)
      if (this.#docBytes > this.#maxBytes) {
        throw new YamlError(
          'max-bytes',
          `Document exceeds maximum byte length (${this.#maxBytes})`
        )
      }
    }
    this.#docLines.push(chunk)
  }

  /**
   * @param {string[]} emitted
   */
  #emitCurrentDoc(emitted) {
    if (this.#documentCount >= this.#maxDocuments) {
      throw new YamlError(
        'max-documents',
        `YAML stream exceeds maxDocuments (${this.#maxDocuments})`
      )
    }
    this.#documentCount++
    emitted.push(this.#docLines.join(''))
    this.#docLines = []
    this.#docBytes = 0
    this.#hasContent = false
    this.#hasDirectives = false
    this.#hasExplicitStart = false
    this.#quoteState = QUOTE_NONE
    this.#flowDepth = 0
    this.#inBlockScalar = false
    this.#blockScalarIndent = -1
  }
}

/**
 * Scan synchronously from `offset` and return the exclusive end offset of the
 * first YAML document in `input` (code-unit offset for `string`, byte offset
 * for `Uint8Array`).
 *
 * Returns `input.length` if the document extends to the end of `input`.
 *
 * @param {string | Uint8Array} input
 * @param {number} [offset=0]
 * @param {ScannerOptions} [options]
 * @returns {number}
 */
export function scanDocumentEnd(input, offset = 0, options = undefined) {
  const maxBytes = options?.maxBytes ?? Number.POSITIVE_INFINITY
  const maxDepth = options?.maxDepth ?? 128

  if (input instanceof Uint8Array) {
    const len = input.byteLength
    if (offset >= len) return len
    let pos = offset
    let hasContent = false
    let hasExplicitStart = false
    let quote = QUOTE_NONE
    let flowDepth = 0

    while (pos < len) {
      if (pos - offset > maxBytes) {
        throw new YamlError(
          'max-bytes',
          `Document exceeds maximum byte length (${maxBytes})`
        )
      }
      const lineStart = pos
      // Find line end
      let lineEnd = pos
      while (
        lineEnd < len &&
        input[lineEnd] !== 0x0a &&
        input[lineEnd] !== 0x0d
      ) {
        lineEnd++
      }
      let nextPos = lineEnd
      if (nextPos < len) {
        if (
          input[nextPos] === 0x0d &&
          nextPos + 1 < len &&
          input[nextPos + 1] === 0x0a
        ) {
          nextPos += 2
        } else {
          nextPos += 1
        }
      }

      // Check col-0 marker (`---` or `...`)
      const lineLen = lineEnd - lineStart
      let marker = 0
      if (lineLen >= 3) {
        const b0 = input[lineStart]
        const b1 = input[lineStart + 1]
        const b2 = input[lineStart + 2]
        const okAfter =
          lineLen === 3 ||
          input[lineStart + 3] === 0x20 ||
          input[lineStart + 3] === 0x09
        if (okAfter) {
          if (b0 === 0x2d && b1 === 0x2d && b2 === 0x2d) marker = 1
          else if (b0 === 0x2e && b1 === 0x2e && b2 === 0x2e) marker = 2
        }
      }

      if (marker === 1 && quote === QUOTE_NONE && flowDepth === 0) {
        if (hasContent || hasExplicitStart) {
          return lineStart
        }
        hasExplicitStart = true
        pos = nextPos
        continue
      }
      if (marker === 2 && quote === QUOTE_NONE && flowDepth === 0) {
        if (hasContent || hasExplicitStart) {
          return nextPos
        }
        pos = nextPos
        continue
      }

      // Check blank/comment and update quote/flow state
      let firstNonWs = lineStart
      while (
        firstNonWs < lineEnd &&
        (input[firstNonWs] === 0x20 || input[firstNonWs] === 0x09)
      ) {
        firstNonWs++
      }
      if (firstNonWs < lineEnd && input[firstNonWs] !== 0x23) {
        if (
          firstNonWs === lineStart &&
          input[firstNonWs] === 0x25 &&
          !hasContent &&
          !hasExplicitStart
        ) {
          pos = nextPos
          continue
        }
        hasContent = true
        for (let i = firstNonWs; i < lineEnd; i++) {
          const b = input[i]
          if (quote === QUOTE_SINGLE) {
            if (b === 0x27) {
              if (i + 1 < lineEnd && input[i + 1] === 0x27) i++
              else quote = QUOTE_NONE
            }
          } else if (quote === QUOTE_DOUBLE) {
            if (b === 0x5c) i++
            else if (b === 0x22) quote = QUOTE_NONE
          } else if (
            b === 0x23 &&
            i > lineStart &&
            (input[i - 1] === 0x20 || input[i - 1] === 0x09)
          ) {
            break
          } else if (b === 0x27) {
            quote = QUOTE_SINGLE
          } else if (b === 0x22) {
            quote = QUOTE_DOUBLE
          } else if (b === 0x5b || b === 0x7b) {
            flowDepth++
            if (flowDepth > maxDepth) {
              throw new YamlError(
                'max-depth',
                `YAML nesting exceeds maxDepth (${maxDepth})`
              )
            }
          } else if (b === 0x5d || b === 0x7d) {
            if (flowDepth > 0) flowDepth--
          }
        }
      }

      pos = nextPos
    }
    return len
  }

  // String path
  const len = input.length
  if (offset >= len) return len
  let pos = offset
  let hasContent = false
  let hasExplicitStart = false
  let quote = QUOTE_NONE
  let flowDepth = 0

  while (pos < len) {
    const lineStart = pos
    let lineEnd = pos
    while (lineEnd < len) {
      const c = input.charCodeAt(lineEnd)
      if (c === 0x0a || c === 0x0d) break
      lineEnd++
    }
    let nextPos = lineEnd
    if (nextPos < len) {
      if (
        input.charCodeAt(nextPos) === 0x0d &&
        nextPos + 1 < len &&
        input.charCodeAt(nextPos + 1) === 0x0a
      ) {
        nextPos += 2
      } else {
        nextPos += 1
      }
    }

    const line = input.slice(lineStart, lineEnd)
    const marker = lineDocMarker(line)
    if (marker === 1 && quote === QUOTE_NONE && flowDepth === 0) {
      if (hasContent || hasExplicitStart) return lineStart
      hasExplicitStart = true
      pos = nextPos
      continue
    }
    if (marker === 2 && quote === QUOTE_NONE && flowDepth === 0) {
      if (hasContent || hasExplicitStart) return nextPos
      pos = nextPos
      continue
    }

    if (!isBlankOrCommentLine(line)) {
      if (line.charCodeAt(0) === 0x25 && !hasContent && !hasExplicitStart) {
        pos = nextPos
        continue
      }
      hasContent = true
      for (let i = 0; i < line.length; i++) {
        const c = line.charCodeAt(i)
        if (quote === QUOTE_SINGLE) {
          if (c === 0x27) {
            if (i + 1 < line.length && line.charCodeAt(i + 1) === 0x27) i++
            else quote = QUOTE_NONE
          }
        } else if (quote === QUOTE_DOUBLE) {
          if (c === 0x5c) i++
          else if (c === 0x22) quote = QUOTE_NONE
        } else if (
          c === 0x23 &&
          i > 0 &&
          (line.charCodeAt(i - 1) === 0x20 || line.charCodeAt(i - 1) === 0x09)
        ) {
          break
        } else if (c === 0x27) {
          quote = QUOTE_SINGLE
        } else if (c === 0x22) {
          quote = QUOTE_DOUBLE
        } else if (c === 0x5b || c === 0x7b) {
          flowDepth++
          if (flowDepth > maxDepth) {
            throw new YamlError(
              'max-depth',
              `YAML nesting exceeds maxDepth (${maxDepth})`
            )
          }
        } else if (c === 0x5d || c === 0x7d) {
          if (flowDepth > 0) flowDepth--
        }
      }
    }
    pos = nextPos
  }
  return len
}

export { YamlError } from './errors.js'
