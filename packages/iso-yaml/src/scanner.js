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

    // YAML 1.2 §9.1.4 forbids column-0 `---` or `...` markers inside quoted
    // scalars, flow collections, and block scalars, so every column-0 marker
    // is a document boundary (malformed unclosed docs still fail in `parse()`).
    if (marker === 1 /* --- */) {
      this.#inBlockScalar = false
      this.#blockScalarIndent = -1
      this.#flowDepth = 0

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
      this.#inBlockScalar = false
      this.#blockScalarIndent = -1
      this.#flowDepth = 0
      if (this.#hasContent || this.#hasExplicitStart) {
        this.#appendLine(line, nl)
        this.#emitCurrentDoc(emitted)
      }
      return
    }

    // Directives at column 0 before `---`
    if (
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
      if (line.trim().length === 0) {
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
   * Track flow nesting depth (for `maxDepth` DoS protection) and block scalar
   * headers (`|` / `>`), ignoring indicator chars inside plain text or quotes.
   *
   * @param {string} line
   * @param {number} lineIndent
   */
  #scanLineSyntax(line, lineIndent) {
    const len = line.length
    let atValueStart = true
    let inSingle = false
    let inDouble = false

    for (let i = 0; i < len; i++) {
      const c = line.charCodeAt(i)
      if (inSingle) {
        if (c === 0x27) {
          if (i + 1 < len && line.charCodeAt(i + 1) === 0x27) i++
          else inSingle = false
        }
        continue
      }
      if (inDouble) {
        if (c === 0x5c) i++
        else if (c === 0x22) inDouble = false
        continue
      }

      if (c === 0x20 || c === 0x09) continue

      if (c === 0x23 /* # */) {
        if (
          i === 0 ||
          line.charCodeAt(i - 1) === 0x20 ||
          line.charCodeAt(i - 1) === 0x09
        ) {
          break
        }
      }

      if (atValueStart && c === 0x27 /* ' */) {
        inSingle = true
        atValueStart = false
        continue
      }
      if (atValueStart && c === 0x22 /* " */) {
        inDouble = true
        atValueStart = false
        continue
      }

      if ((atValueStart || this.#flowDepth > 0) && (c === 0x5b || c === 0x7b)) {
        this.#flowDepth++
        if (this.#flowDepth > this.#maxDepth) {
          throw new YamlError(
            'max-depth',
            `YAML nesting exceeds maxDepth (${this.#maxDepth})`
          )
        }
        atValueStart = true
        continue
      }

      if (this.#flowDepth > 0 && (c === 0x5d || c === 0x7d)) {
        this.#flowDepth--
        atValueStart = false
        continue
      }

      if (this.#flowDepth > 0 && c === 0x2c /* , */) {
        atValueStart = true
        continue
      }

      if (
        this.#flowDepth === 0 &&
        atValueStart &&
        (c === 0x7c /* | */ || c === 0x3e) /* > */
      ) {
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

      if (
        (c === 0x3a || (atValueStart && (c === 0x2d || c === 0x3f))) &&
        (i + 1 >= len ||
          line.charCodeAt(i + 1) === 0x20 ||
          line.charCodeAt(i + 1) === 0x09)
      ) {
        atValueStart = true
        continue
      }

      atValueStart = false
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
    let flowDepth = 0

    while (pos < len) {
      const lineStart = pos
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

      // Column-0 `---` or `...` always delimits documents per YAML 1.2 §9.1.4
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

      if (marker === 1) {
        if (hasContent || hasExplicitStart) return lineStart
        hasExplicitStart = true
        flowDepth = 0
        if (nextPos - offset > maxBytes) {
          throw new YamlError(
            'max-bytes',
            `Document exceeds maximum byte length (${maxBytes})`
          )
        }
        pos = nextPos
        continue
      }
      if (marker === 2) {
        if (hasContent || hasExplicitStart) {
          if (nextPos - offset > maxBytes) {
            throw new YamlError(
              'max-bytes',
              `Document exceeds maximum byte length (${maxBytes})`
            )
          }
          return nextPos
        }
        pos = nextPos
        continue
      }

      if (nextPos - offset > maxBytes) {
        throw new YamlError(
          'max-bytes',
          `Document exceeds maximum byte length (${maxBytes})`
        )
      }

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
        let atValueStart = true
        let inSingle = false
        let inDouble = false
        for (let i = firstNonWs; i < lineEnd; i++) {
          const b = input[i]
          if (inSingle) {
            if (b === 0x27) {
              if (i + 1 < lineEnd && input[i + 1] === 0x27) i++
              else inSingle = false
            }
          } else if (inDouble) {
            if (b === 0x5c) i++
            else if (b === 0x22) inDouble = false
          } else if (b === 0x20 || b === 0x09) {
            // preserve atValueStart across horizontal whitespace
          } else if (
            b === 0x23 &&
            i > lineStart &&
            (input[i - 1] === 0x20 || input[i - 1] === 0x09)
          ) {
            break
          } else if (atValueStart && b === 0x27) {
            inSingle = true
            atValueStart = false
          } else if (atValueStart && b === 0x22) {
            inDouble = true
            atValueStart = false
          } else if (
            (atValueStart || flowDepth > 0) &&
            (b === 0x5b || b === 0x7b)
          ) {
            flowDepth++
            if (flowDepth > maxDepth) {
              throw new YamlError(
                'max-depth',
                `YAML nesting exceeds maxDepth (${maxDepth})`
              )
            }
            atValueStart = true
          } else if (flowDepth > 0 && (b === 0x5d || b === 0x7d)) {
            flowDepth--
            atValueStart = false
          } else if (flowDepth > 0 && b === 0x2c) {
            atValueStart = true
          } else if (
            (b === 0x3a || (atValueStart && (b === 0x2d || b === 0x3f))) &&
            (i + 1 >= lineEnd || input[i + 1] === 0x20 || input[i + 1] === 0x09)
          ) {
            atValueStart = true
          } else {
            atValueStart = false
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
  let flowDepth = 0
  let docBytes = 0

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
    if (marker === 1) {
      if (hasContent || hasExplicitStart) return lineStart
      hasExplicitStart = true
      flowDepth = 0
      if (maxBytes !== Number.POSITIVE_INFINITY) {
        docBytes += utf8ByteLength(input.slice(lineStart, nextPos))
        if (docBytes > maxBytes) {
          throw new YamlError(
            'max-bytes',
            `Document exceeds maximum byte length (${maxBytes})`
          )
        }
      }
      pos = nextPos
      continue
    }
    if (marker === 2) {
      if (hasContent || hasExplicitStart) {
        if (maxBytes !== Number.POSITIVE_INFINITY) {
          docBytes += utf8ByteLength(input.slice(lineStart, nextPos))
          if (docBytes > maxBytes) {
            throw new YamlError(
              'max-bytes',
              `Document exceeds maximum byte length (${maxBytes})`
            )
          }
        }
        return nextPos
      }
      pos = nextPos
      continue
    }

    if (maxBytes !== Number.POSITIVE_INFINITY) {
      docBytes += utf8ByteLength(input.slice(lineStart, nextPos))
      if (docBytes > maxBytes) {
        throw new YamlError(
          'max-bytes',
          `Document exceeds maximum byte length (${maxBytes})`
        )
      }
    }

    if (!isBlankOrCommentLine(line)) {
      if (line.charCodeAt(0) === 0x25 && !hasContent && !hasExplicitStart) {
        pos = nextPos
        continue
      }
      hasContent = true
      let atValueStart = true
      let inSingle = false
      let inDouble = false
      for (let i = 0; i < line.length; i++) {
        const c = line.charCodeAt(i)
        if (inSingle) {
          if (c === 0x27) {
            if (i + 1 < line.length && line.charCodeAt(i + 1) === 0x27) i++
            else inSingle = false
          }
        } else if (inDouble) {
          if (c === 0x5c) i++
          else if (c === 0x22) inDouble = false
        } else if (c === 0x20 || c === 0x09) {
          // preserve atValueStart across horizontal whitespace
        } else if (
          c === 0x23 &&
          i > 0 &&
          (line.charCodeAt(i - 1) === 0x20 || line.charCodeAt(i - 1) === 0x09)
        ) {
          break
        } else if (atValueStart && c === 0x27) {
          inSingle = true
          atValueStart = false
        } else if (atValueStart && c === 0x22) {
          inDouble = true
          atValueStart = false
        } else if (
          (atValueStart || flowDepth > 0) &&
          (c === 0x5b || c === 0x7b)
        ) {
          flowDepth++
          if (flowDepth > maxDepth) {
            throw new YamlError(
              'max-depth',
              `YAML nesting exceeds maxDepth (${maxDepth})`
            )
          }
          atValueStart = true
        } else if (flowDepth > 0 && (c === 0x5d || c === 0x7d)) {
          flowDepth--
          atValueStart = false
        } else if (flowDepth > 0 && c === 0x2c) {
          atValueStart = true
        } else if (
          (c === 0x3a || (atValueStart && (c === 0x2d || c === 0x3f))) &&
          (i + 1 >= line.length ||
            line.charCodeAt(i + 1) === 0x20 ||
            line.charCodeAt(i + 1) === 0x09)
        ) {
          atValueStart = true
        } else {
          atValueStart = false
        }
      }
    }
    pos = nextPos
  }
  return len
}

export { YamlError } from './errors.js'
