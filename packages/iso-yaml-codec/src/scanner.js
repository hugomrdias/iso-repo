/**
 * Incremental, zero-decode streaming YAML 1.2 multi-document boundary scanner.
 *
 * Splits large YAML streams (Kubernetes manifests, Helm bundles, CI/OpenAPI
 * streams) into individual documents across arbitrary `Uint8Array` or `string`
 * chunks without decoding JS objects or keeping the entire stream in memory.
 *
 * Follows YAML 1.2 §9.1.4: column-0 `---` and `...` markers cannot appear
 * inside quoted scalars, flow collections, or block scalars, so every column-0
 * marker cleanly delimits documents while indented markers inside block
 * scalars are preserved verbatim.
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
  if (
    line.length > 3 &&
    line.charCodeAt(3) !== 0x20 &&
    line.charCodeAt(3) !== 0x09
  ) {
    return 0
  }
  if (
    c0 === 0x2d &&
    line.charCodeAt(1) === 0x2d &&
    line.charCodeAt(2) === 0x2d
  ) {
    return 1
  }
  if (
    c0 === 0x2e &&
    line.charCodeAt(1) === 0x2e &&
    line.charCodeAt(2) === 0x2e
  ) {
    return 2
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
  return i >= len || line.charCodeAt(i) === 0x23
}

/**
 * Shared single-line syntax scanner for both `YamlScanner` and `scanDocumentEnd`.
 * Updates `flowDepth` (enforcing `maxDepth` on flow collections) and detects
 * block scalar headers (`|` / `>`), ignoring indicator chars inside plain text
 * or quoted strings.
 *
 * @param {string | Uint8Array} buf
 * @param {number} start
 * @param {number} end
 * @param {number} flowDepth
 * @param {number} maxDepth
 * @returns {{ flowDepth: number, startsBlockScalar: boolean }}
 */
function scanLineFlow(buf, start, end, flowDepth, maxDepth) {
  const isBytes = buf instanceof Uint8Array
  let atValueStart = true
  let inSingle = false
  let inDouble = false
  let startsBlockScalar = false

  for (let i = start; i < end; i++) {
    const c = isBytes ? buf[i] : buf.charCodeAt(i)
    if (inSingle) {
      if (c === 0x27) {
        const next =
          i + 1 < end ? (isBytes ? buf[i + 1] : buf.charCodeAt(i + 1)) : -1
        if (next === 0x27) i++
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

    if (c === 0x23) {
      const prev =
        i > start ? (isBytes ? buf[i - 1] : buf.charCodeAt(i - 1)) : 0x20
      if (prev === 0x20 || prev === 0x09) break
    }
    if (atValueStart && c === 0x27) {
      inSingle = true
      atValueStart = false
      continue
    }
    if (atValueStart && c === 0x22) {
      inDouble = true
      atValueStart = false
      continue
    }
    if ((atValueStart || flowDepth > 0) && (c === 0x5b || c === 0x7b)) {
      flowDepth++
      if (flowDepth > maxDepth) {
        throw new YamlError(
          'ERR_YAML_MAX_DEPTH',
          `YAML nesting exceeds maxDepth (${maxDepth})`
        )
      }
      atValueStart = true
      continue
    }
    if (flowDepth > 0 && (c === 0x5d || c === 0x7d)) {
      flowDepth--
      atValueStart = false
      continue
    }
    if (flowDepth > 0 && c === 0x2c) {
      atValueStart = true
      continue
    }
    if (flowDepth === 0 && atValueStart && (c === 0x7c || c === 0x3e)) {
      let j = i + 1
      while (j < end) {
        const hc = isBytes ? buf[j] : buf.charCodeAt(j)
        if (hc === 0x2d || hc === 0x2b || (hc >= 0x31 && hc <= 0x39)) j++
        else break
      }
      // Rest of line after block scalar header must be blank or comment
      let tail = j
      while (tail < end) {
        const tc = isBytes ? buf[tail] : buf.charCodeAt(tail)
        if (tc === 0x20 || tc === 0x09) tail++
        else break
      }
      if (
        tail >= end ||
        (isBytes ? buf[tail] : buf.charCodeAt(tail)) === 0x23
      ) {
        startsBlockScalar = true
        break
      }
    }
    if (c === 0x3a || (atValueStart && (c === 0x2d || c === 0x3f))) {
      const next =
        i + 1 < end ? (isBytes ? buf[i + 1] : buf.charCodeAt(i + 1)) : 0x20
      if (next === 0x20 || next === 0x09) {
        atValueStart = true
        continue
      }
    }
    atValueStart = false
  }

  return { flowDepth, startsBlockScalar }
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
        'ERR_YAML_SYNTAX',
        'Cannot call update() after finish() without reset()'
      )
    }

    let text
    if (typeof chunk === 'string') {
      text = chunk
    } else if (chunk instanceof Uint8Array) {
      try {
        text = this.#decoder.decode(chunk, { stream: true })
      } catch (cause) {
        throw new YamlError(
          'ERR_YAML_INVALID_UTF8',
          'Invalid UTF-8 byte sequence',
          { cause }
        )
      }
    } else {
      throw new YamlError(
        'ERR_YAML_UNSUPPORTED_TYPE',
        'Scanner chunk must be a string or Uint8Array'
      )
    }

    if (!this.#strippedBom && text.length > 0) {
      this.#strippedBom = true
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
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
    } catch (cause) {
      throw new YamlError(
        'ERR_YAML_INVALID_UTF8',
        'Invalid UTF-8 byte sequence at EOF',
        { cause }
      )
    }
    if (tail.length > 0) this.#consumeText(tail, emitted)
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
      if (len > 0 && text.charCodeAt(0) === 0x0a) i = 1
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
          if (i + 1 < len && text.charCodeAt(i + 1) === 0x0a) {
            nl = '\r\n'
            i++
          } else {
            nl = '\r'
            if (i + 1 >= len) this.#pendingCr = true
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
          'ERR_YAML_MAX_BYTES',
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
    if (
      line.length > 0 &&
      line.charCodeAt(0) === 0xfeff &&
      !this.#hasContent &&
      !this.#hasExplicitStart
    ) {
      line = line.slice(1)
    }

    const marker = lineDocMarker(line)
    if (marker === 1 /* --- */) {
      this.#inBlockScalar = false
      this.#blockScalarIndent = -1
      this.#flowDepth = 0
      if (this.#hasContent || this.#hasExplicitStart) {
        this.#emitCurrentDoc(emitted)
      }
      this.#appendLine(line, nl)
      this.#hasExplicitStart = true
      this.#hasDirectives = false
      if (!isBlankOrCommentLine(line.slice(3))) {
        this.#hasContent = true
        this.#scanSyntax(line, 3, 0)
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

    if (this.#inBlockScalar) {
      if (line.trim().length === 0) {
        this.#appendLine(line, nl)
        return
      }
      let spaces = 0
      while (spaces < line.length && line.charCodeAt(spaces) === 0x20) spaces++
      if (this.#blockScalarIndent < 0 && spaces > 0) {
        this.#blockScalarIndent = spaces
        this.#appendLine(line, nl)
        return
      }
      if (this.#blockScalarIndent >= 0 && spaces >= this.#blockScalarIndent) {
        this.#appendLine(line, nl)
        return
      }
      this.#inBlockScalar = false
      this.#blockScalarIndent = -1
    }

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
      this.#scanSyntax(line, spaces, spaces)
    }
  }

  /**
   * @param {string} line
   * @param {number} start
   * @param {number} lineIndent
   */
  #scanSyntax(line, start, lineIndent) {
    const res = scanLineFlow(
      line,
      start,
      line.length,
      this.#flowDepth,
      this.#maxDepth
    )
    this.#flowDepth = res.flowDepth
    if (res.startsBlockScalar) {
      this.#inBlockScalar = true
      this.#blockScalarIndent = lineIndent > 0 ? lineIndent + 1 : -1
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
          'ERR_YAML_MAX_BYTES',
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
        'ERR_YAML_MAX_DOCUMENTS',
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
  const isBytes = input instanceof Uint8Array
  const len = isBytes ? input.byteLength : input.length
  if (offset >= len) return len

  let pos = offset
  let hasContent = false
  let hasExplicitStart = false
  let flowDepth = 0
  let inBlockScalar = false
  let blockIndent = -1
  let docBytes = 0

  while (pos < len) {
    const lineStart = pos
    let lineEnd = pos
    while (lineEnd < len) {
      const c = isBytes ? input[lineEnd] : input.charCodeAt(lineEnd)
      if (c === 0x0a || c === 0x0d) break
      lineEnd++
    }
    let nextPos = lineEnd
    if (nextPos < len) {
      const c = isBytes ? input[nextPos] : input.charCodeAt(nextPos)
      if (
        c === 0x0d &&
        nextPos + 1 < len &&
        (isBytes ? input[nextPos + 1] : input.charCodeAt(nextPos + 1)) === 0x0a
      ) {
        nextPos += 2
      } else {
        nextPos += 1
      }
    }

    // Check column-0 `---` or `...` marker
    const lineLen = lineEnd - lineStart
    let marker = 0
    if (lineLen >= 3) {
      const b0 = isBytes ? input[lineStart] : input.charCodeAt(lineStart)
      const b1 = isBytes
        ? input[lineStart + 1]
        : input.charCodeAt(lineStart + 1)
      const b2 = isBytes
        ? input[lineStart + 2]
        : input.charCodeAt(lineStart + 2)
      const b3 =
        lineLen === 3
          ? 0x20
          : isBytes
            ? input[lineStart + 3]
            : input.charCodeAt(lineStart + 3)
      if (b3 === 0x20 || b3 === 0x09) {
        if (b0 === 0x2d && b1 === 0x2d && b2 === 0x2d) marker = 1
        else if (b0 === 0x2e && b1 === 0x2e && b2 === 0x2e) marker = 2
      }
    }

    if (marker === 1) {
      if (hasContent || hasExplicitStart) return lineStart
      hasExplicitStart = true
      inBlockScalar = false
      blockIndent = -1
      flowDepth = 0
    }

    if (maxBytes !== Number.POSITIVE_INFINITY) {
      docBytes += isBytes
        ? nextPos - lineStart
        : utf8ByteLength(input.slice(lineStart, nextPos))
      if (docBytes > maxBytes) {
        throw new YamlError(
          'ERR_YAML_MAX_BYTES',
          `Document exceeds maximum byte length (${maxBytes})`
        )
      }
    }

    if (marker === 1) {
      pos = nextPos
      continue
    }
    if (marker === 2) {
      if (hasContent || hasExplicitStart) return nextPos
      pos = nextPos
      continue
    }

    // Count leading spaces & check blank/comment
    let p = lineStart
    let spaces = 0
    while (p < lineEnd) {
      const c = isBytes ? input[p] : input.charCodeAt(p)
      if (c === 0x20) {
        p++
        spaces++
      } else if (c === 0x09) {
        p++
      } else {
        break
      }
    }

    if (inBlockScalar) {
      if (p >= lineEnd) {
        pos = nextPos
        continue
      }
      if (blockIndent < 0 && spaces > 0) {
        blockIndent = spaces
        pos = nextPos
        continue
      }
      if (blockIndent >= 0 && spaces >= blockIndent) {
        pos = nextPos
        continue
      }
      inBlockScalar = false
      blockIndent = -1
    }

    if (p < lineEnd && (isBytes ? input[p] : input.charCodeAt(p)) !== 0x23) {
      if (
        p === lineStart &&
        (isBytes ? input[p] : input.charCodeAt(p)) === 0x25 &&
        !hasContent &&
        !hasExplicitStart
      ) {
        pos = nextPos
        continue
      }
      hasContent = true
      const res = scanLineFlow(input, p, lineEnd, flowDepth, maxDepth)
      flowDepth = res.flowDepth
      if (res.startsBlockScalar) {
        inBlockScalar = true
        blockIndent = spaces > 0 ? spaces + 1 : -1
      }
    }

    pos = nextPos
  }
  return len
}

export { YamlError } from './errors.js'
