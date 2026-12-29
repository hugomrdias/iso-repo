/**
 * Incremental streaming SAX scanner, synchronous pull iterator, and
 * O(depth + 1-element) streaming subtree-to-object extractor (`iso-xml-codec/scanner`).
 *
 * Accepts arbitrary `string` or `Uint8Array` chunks split at any byte or
 * character boundary while preserving exact global line/column/offset errors.
 *
 * @module
 */

import { normalizeLineEndings, trimXmlWhitespace } from './chars.js'
import {
  createRecord,
  isAllXmlWhitespace,
  isXmlDeclStart,
  readElementText,
  resolveInputConfig,
  scanCloseTag,
  scanName,
  scanPI,
  scanTagAttributes,
  scanXmlDecl,
  setSafeProp,
  skipDoctype,
  stripPrefix,
  validateAndPushNamespaceScope,
  validateXmlChars,
} from './core.js'
import { advanceLocationCursor, XmlError, xmlErrorAt } from './errors.js'
import {
  attachChildValue,
  resolveObjectConfig,
  setObjectAttribute,
} from './parse-object.js'
import { utf8Length } from './utf8.js'

/**
 * @import {
 *   ElementMatch,
 *   StreamedElement,
 *   StreamElementsOptions,
 *   XmlEvent,
 *   XmlInputOptions,
 *   XmlScannerHandlers,
 * } from './types.js'
 * @import { EntityBudget, ResolvedInputConfig } from './core.js'
 */

const MODE_DATA = 0
const MODE_COMMENT = 1
const MODE_CDATA = 2

/**
 * Advance a global stream location `{ offset, line, column }` across
 * `buf[0..relEnd)` without treating `base.offset` as an index into `buf`.
 *
 * @param {string} buf
 * @param {number} relEnd
 * @param {{ offset: number, line: number, column: number }} base
 * @returns {{ offset: number, line: number, column: number }}
 */
function advanceStreamLoc(buf, relEnd, base) {
  const local = advanceLocationCursor(buf, relEnd, {
    offset: 0,
    line: base.line,
    column: base.column,
  })
  return {
    offset: base.offset + local.offset,
    line: local.line,
    column: local.column,
  }
}

/**
 * Resumable scan for the closing `>` of a `<!DOCTYPE ...>` declaration,
 * respecting quoted strings, internal `[...]` subsets, and subset comments/PIs.
 *
 * @param {string} buf
 * @param {number} basePos
 * @param {{ relPos: number, inSubset: boolean, quote: number, subMode: number }} state
 * @returns {number} Index of closing `>`, or `-1` if incomplete.
 */
function findDoctypeEndResumable(buf, basePos, state) {
  const len = buf.length
  let i = basePos + state.relPos
  while (i < len) {
    if (state.subMode === 1) {
      const end = buf.indexOf('-->', i)
      if (end === -1) {
        state.relPos = Math.max(i, len - 2) - basePos
        return -1
      }
      i = end + 3
      state.subMode = 0
      continue
    }
    if (state.subMode === 2) {
      const end = buf.indexOf('?>', i)
      if (end === -1) {
        state.relPos = Math.max(i, len - 1) - basePos
        return -1
      }
      i = end + 2
      state.subMode = 0
      continue
    }
    const c = buf.charCodeAt(i)
    if (state.quote !== 0) {
      if (c === state.quote) state.quote = 0
      i++
      continue
    }
    if (c === 34 || c === 39) {
      state.quote = c
      i++
      continue
    }
    if (state.inSubset) {
      if (c === 93) {
        state.inSubset = false
      } else if (c === 60) {
        if (buf.startsWith('<!--', i)) {
          state.subMode = 1
          i += 4
          continue
        }
        if (buf.startsWith('<?', i)) {
          state.subMode = 2
          i += 2
          continue
        }
        if (
          len - i < 4 &&
          ('<!--'.startsWith(buf.slice(i)) || buf.slice(i) === '<')
        ) {
          state.relPos = i - basePos
          return -1
        }
      }
    } else if (c === 91) {
      state.inSubset = true
    } else if (c === 62) {
      return i
    }
    i++
  }
  state.relPos = i - basePos
  return -1
}

/**
 * Compute trailing characters to hold back inside streaming comment/CDATA
 * bodies so split delimiters (`-->`, `]]>`, `\r\n`, surrogate pairs) never break.
 *
 * @param {string} buf
 * @param {number} pos
 * @param {number} len
 * @param {number} delimCode - 45 (`-`) for comments or 93 (`]`) for CDATA
 * @returns {number} Safe exclusive flush end
 */
function safeDelimFlushEnd(buf, pos, len, delimCode) {
  const tail = buf.charCodeAt(len - 1)
  if (tail === delimCode) {
    return (
      len - (len - pos >= 2 && buf.charCodeAt(len - 2) === delimCode ? 2 : 1)
    )
  }
  if (tail === 13 || (tail >= 0xd800 && tail <= 0xdbff)) return len - 1
  return len
}

/**
 * Resumable scan for the closing `>` of a start tag while respecting quotes.
 *
 * @param {string} buf
 * @param {number} startPos
 * @param {{ quote: number }} scanState
 * @returns {number}
 */
function findTagEndResumable(buf, startPos, scanState) {
  const len = buf.length
  let quote = scanState.quote
  for (let i = startPos; i < len; i++) {
    const c = buf.charCodeAt(i)
    if (quote !== 0) {
      if (c === quote) quote = 0
      else if (c === 60) {
        scanState.quote = 0
        return len - 1
      }
    } else if (c === 34 || c === 39) {
      quote = c
    } else if (c === 62) {
      scanState.quote = 0
      return i
    }
  }
  scanState.quote = quote
  return -1
}

/**
 * Compute a safe prefix length of `buf[start..len)` that can be flushed as
 * text without splitting an entity, `]]>`, `\r\n`, or UTF-16 surrogate pair.
 *
 * @param {string} buf
 * @param {number} start
 * @param {number} len
 * @returns {number}
 */
function safeTextFlushEnd(buf, start, len) {
  let safeEnd = len
  const lastAmp = buf.lastIndexOf('&', len - 1)
  if (lastAmp >= start && buf.indexOf(';', lastAmp + 1) === -1) {
    safeEnd = lastAmp
  }
  if (safeEnd <= start) return start
  const last = buf.charCodeAt(safeEnd - 1)
  if ((last >= 0xd800 && last <= 0xdbff) || last === 13) safeEnd--
  if (safeEnd <= start) return start
  if (buf.charCodeAt(safeEnd - 1) === 93) {
    safeEnd--
    if (safeEnd > start && buf.charCodeAt(safeEnd - 1) === 93) safeEnd--
  }
  return safeEnd
}

/**
 * Stateful, incremental, O(depth)-memory streaming XML 1.0 SAX scanner.
 */
export class XmlScanner {
  /** @type {XmlScannerHandlers} */
  #handlers
  /** @type {ResolvedInputConfig} */
  #cfg
  /** @type {EntityBudget} */
  #budget = { expansions: 0, expandedChars: 0 }

  /** @type {string[]} */
  #stack = []
  /** @type {Map<string, string>[]} */
  #nsStack = []
  /** @type {string} */
  #pending = ''
  /** @type {number} */
  #mode = MODE_DATA
  /** @type {number} */
  #tagScanPos = 0
  /** @type {{ quote: number }} */
  #tagScanState = { quote: 0 }
  /** @type {{ relPos: number, inSubset: boolean, quote: number, subMode: number }} */
  #doctypeScanState = { relPos: 9, inSubset: false, quote: 0, subMode: 0 }
  /** @type {boolean} */
  #cdataEmitted = false
  /** @type {string} */
  #commentBuf = ''

  /** @type {boolean} */
  #atDocStart = true
  /** @type {boolean} */
  #seenRoot = false
  /** @type {boolean} */
  #seenDoctype = false
  /** @type {boolean} */
  #ended = false
  /** @type {number} */
  #totalBytes = 0
  /** @type {number} */
  #nodeCount = 0
  /** @type {{ offset: number, line: number, column: number }} */
  #baseLoc = { offset: 0, line: 1, column: 1 }

  /** @type {TextDecoder | undefined} */
  #decoder
  /** @type {Uint8Array | undefined} */
  #bomProbe
  /** @type {number} */
  #inputKind = 0 // 0=unset, 1=string, 2=bytes

  /**
   * @param {XmlScannerHandlers} handlers
   * @param {XmlInputOptions} [options]
   */
  constructor(handlers, options) {
    this.#handlers = handlers
    this.#cfg = resolveInputConfig(options)
  }

  /** Total UTF-8/input bytes processed so far. */
  get totalBytes() {
    return this.#totalBytes
  }

  /** Current open element nesting depth. */
  get depth() {
    return this.#stack.length
  }

  /** Reset scanner state to process a new XML document. */
  reset() {
    this.#budget = { expansions: 0, expandedChars: 0 }
    this.#stack = []
    this.#nsStack = []
    this.#pending = ''
    this.#mode = MODE_DATA
    this.#tagScanPos = 0
    this.#tagScanState = { quote: 0 }
    this.#doctypeScanState = {
      relPos: 9,
      inSubset: false,
      quote: 0,
      subMode: 0,
    }
    this.#cdataEmitted = false
    this.#commentBuf = ''
    this.#atDocStart = true
    this.#seenRoot = false
    this.#seenDoctype = false
    this.#ended = false
    this.#totalBytes = 0
    this.#nodeCount = 0
    this.#baseLoc = { offset: 0, line: 1, column: 1 }
    this.#decoder = undefined
    this.#bomProbe = undefined
    this.#inputKind = 0
  }

  /**
   * @param {string} buf
   * @param {number} offset
   */
  #bumpNodes(buf, offset) {
    this.#nodeCount++
    if (this.#nodeCount > this.#cfg.maxNodes) {
      throw xmlErrorAt(
        'ERR_XML_MAX_NODES',
        'XML document exceeds maximum node count',
        buf,
        offset
      )
    }
  }

  /**
   * @param {Uint8Array} chunk
   * @param {boolean} isFinal
   * @returns {string}
   */
  #decodeBytes(chunk, isFinal) {
    if (this.#decoder === undefined) {
      let data = chunk
      if (this.#bomProbe !== undefined) {
        data = new Uint8Array(this.#bomProbe.length + chunk.length)
        data.set(this.#bomProbe, 0)
        data.set(chunk, this.#bomProbe.length)
        this.#bomProbe = undefined
      }
      if (!isFinal && data.length < 2) {
        this.#bomProbe = new Uint8Array(data)
        return ''
      }
      let enc = 'utf-8'
      if (data.length >= 2) {
        if (data[0] === 0xfe && data[1] === 0xff) enc = 'utf-16be'
        else if (data[0] === 0xff && data[1] === 0xfe) enc = 'utf-16le'
      }
      this.#decoder = new TextDecoder(enc, { fatal: true, ignoreBOM: false })
      try {
        return this.#decoder.decode(data, { stream: !isFinal })
      } catch (cause) {
        throw new XmlError(
          enc === 'utf-8' ? 'ERR_XML_INVALID_UTF8' : 'ERR_XML_INVALID_ENCODING',
          enc === 'utf-8'
            ? 'XML input is not valid UTF-8'
            : `Invalid ${enc.toUpperCase()} XML input`,
          { ...this.#baseLoc, cause }
        )
      }
    }
    try {
      return this.#decoder.decode(chunk, { stream: !isFinal })
    } catch (cause) {
      throw new XmlError(
        'ERR_XML_INVALID_UTF8',
        'XML input is not valid UTF-8',
        {
          ...this.#baseLoc,
          cause,
        }
      )
    }
  }

  /**
   * Feed a `string` or `Uint8Array` chunk into the scanner.
   *
   * @param {string | Uint8Array} chunk
   */
  write(chunk) {
    if (this.#ended) {
      throw new XmlError(
        'ERR_XML_UNEXPECTED_CONTENT',
        'Cannot write to XmlScanner after end()',
        this.#baseLoc
      )
    }

    /** @type {string} */
    let str
    if (typeof chunk === 'string') {
      if (this.#inputKind === 2) {
        throw new XmlError(
          'ERR_XML_INVALID_OPTIONS',
          'Cannot mix string and Uint8Array chunks in the same XmlScanner stream'
        )
      }
      this.#inputKind = 1
      if (chunk.length === 0) return
      if (this.#cfg.maxBytes !== Number.POSITIVE_INFINITY) {
        this.#totalBytes += utf8Length(chunk)
        if (this.#totalBytes > this.#cfg.maxBytes) {
          throw new XmlError(
            'ERR_XML_MAX_BYTES',
            'XML input exceeds maximum byte length',
            this.#baseLoc
          )
        }
      }
      str =
        this.#atDocStart &&
        this.#pending.length === 0 &&
        chunk.charCodeAt(0) === 0xfeff
          ? chunk.slice(1)
          : chunk
      if (str.length === 0) return
    } else if (chunk instanceof Uint8Array) {
      if (this.#inputKind === 1) {
        throw new XmlError(
          'ERR_XML_INVALID_OPTIONS',
          'Cannot mix string and Uint8Array chunks in the same XmlScanner stream'
        )
      }
      this.#inputKind = 2
      if (chunk.byteLength === 0) return
      this.#totalBytes += chunk.byteLength
      if (this.#totalBytes > this.#cfg.maxBytes) {
        throw new XmlError(
          'ERR_XML_MAX_BYTES',
          'XML input exceeds maximum byte length',
          this.#baseLoc
        )
      }
      str = this.#decodeBytes(chunk, false)
      if (str.length === 0) return
    } else {
      throw new XmlError(
        'ERR_XML_INVALID_OPTIONS',
        'XML chunk must be a string or Uint8Array'
      )
    }

    const buf = this.#pending.length === 0 ? str : this.#pending + str
    this.#pending = ''
    this.#process(buf, false)
  }

  /**
   * Finalize the stream and assert document well-formedness.
   */
  end() {
    if (this.#ended) return
    this.#ended = true

    const tail =
      this.#inputKind === 2 ? this.#decodeBytes(new Uint8Array(0), true) : ''
    const buf = this.#pending.length === 0 ? tail : this.#pending + tail
    this.#pending = ''
    if (buf.length > 0) this.#process(buf, true)

    if (this.#mode === MODE_COMMENT) {
      throw new XmlError(
        'ERR_XML_INVALID_COMMENT',
        'Unterminated XML comment',
        this.#baseLoc
      )
    }
    if (this.#mode === MODE_CDATA) {
      throw new XmlError(
        'ERR_XML_INVALID_CDATA',
        'Unterminated CDATA section',
        this.#baseLoc
      )
    }
    if (this.#stack.length > 0) {
      throw new XmlError(
        'ERR_XML_UNCLOSED_TAG',
        'Unclosed XML element',
        this.#baseLoc
      )
    }
    if (!this.#seenRoot) {
      throw new XmlError(
        'ERR_XML_MISSING_ROOT',
        'XML document has no root element',
        this.#baseLoc
      )
    }
  }

  /**
   * Run `#processInner` and translate buffer-relative `XmlError` coordinates
   * into global stream coordinates when prior chunks were already consumed.
   *
   * @param {string} buf
   * @param {boolean} eof
   */
  #process(buf, eof) {
    try {
      this.#processInner(buf, eof)
    } catch (err) {
      if (XmlError.is(err) && this.#baseLoc.offset > 0) {
        const globalLoc = advanceStreamLoc(buf, err.offset, this.#baseLoc)
        throw new XmlError(err.code, err.message, {
          ...globalLoc,
          cause: err.cause,
        })
      }
      throw err
    }
  }

  /**
   * @param {string} buf
   * @param {boolean} eof
   */
  #processInner(buf, eof) {
    const cfg = this.#cfg
    const handlers = this.#handlers
    const len = buf.length
    let pos = 0

    if (this.#atDocStart) {
      if (len === 0) return
      if (
        !eof &&
        len < 6 &&
        '<?xml'.startsWith(buf.slice(0, Math.min(len, 5)))
      ) {
        this.#pending = buf
        return
      }
      this.#atDocStart = false
      if (isXmlDeclStart(buf, len)) {
        const endDecl = buf.indexOf('?>', Math.max(5, this.#tagScanPos))
        if (endDecl === -1) {
          if (eof) {
            throw xmlErrorAt(
              'ERR_XML_INVALID_XML_DECL',
              'Unterminated XML declaration',
              buf,
              0
            )
          }
          this.#tagScanPos = Math.max(5, len - 1)
          this.#atDocStart = true
          this.#pending = buf
          return
        }
        this.#tagScanPos = 0
        const res = scanXmlDecl(buf, len)
        handlers.onXmlDecl?.(res.decl)
        pos = res.nextPos
      }
    }

    while (pos < len) {
      // --- Streaming COMMENT ---
      if (this.#mode === MODE_COMMENT) {
        const end = buf.indexOf('-->', pos)
        if (end !== -1) {
          const dd = buf.indexOf('--', pos)
          if (dd !== -1 && dd < end) {
            throw xmlErrorAt(
              'ERR_XML_INVALID_COMMENT',
              'Double hyphen "--" is not permitted inside an XML comment',
              buf,
              dd
            )
          }
          if (cfg.strictChars) validateXmlChars(buf, pos, end)
          if (handlers.onComment !== undefined) {
            handlers.onComment(
              this.#commentBuf + normalizeLineEndings(buf.slice(pos, end))
            )
            this.#commentBuf = ''
          }
          this.#mode = MODE_DATA
          pos = end + 3
          continue
        }
        const dd = buf.indexOf('--', pos)
        if (dd !== -1 && dd + 2 < len) {
          throw xmlErrorAt(
            'ERR_XML_INVALID_COMMENT',
            'Double hyphen "--" is not permitted inside an XML comment',
            buf,
            dd
          )
        }
        if (eof) {
          throw xmlErrorAt(
            'ERR_XML_INVALID_COMMENT',
            'Unterminated XML comment',
            buf,
            pos
          )
        }
        const flushEnd = safeDelimFlushEnd(buf, pos, len, 45)
        if (flushEnd > pos) {
          if (cfg.strictChars) validateXmlChars(buf, pos, flushEnd)
          if (handlers.onComment !== undefined) {
            this.#commentBuf += normalizeLineEndings(buf.slice(pos, flushEnd))
          }
          pos = flushEnd
        }
        break
      }

      // --- Streaming CDATA ---
      if (this.#mode === MODE_CDATA) {
        const end = buf.indexOf(']]>', pos)
        if (end !== -1) {
          if (cfg.strictChars) validateXmlChars(buf, pos, end)
          if (handlers.onCdata !== undefined) {
            const val = normalizeLineEndings(buf.slice(pos, end))
            if (val.length > 0 || !this.#cdataEmitted) handlers.onCdata(val)
          }
          this.#cdataEmitted = false
          this.#mode = MODE_DATA
          pos = end + 3
          continue
        }
        if (eof) {
          throw xmlErrorAt(
            'ERR_XML_INVALID_CDATA',
            'Unterminated CDATA section',
            buf,
            pos
          )
        }
        const flushEnd = safeDelimFlushEnd(buf, pos, len, 93)
        if (flushEnd > pos) {
          if (cfg.strictChars) validateXmlChars(buf, pos, flushEnd)
          if (handlers.onCdata !== undefined) {
            handlers.onCdata(normalizeLineEndings(buf.slice(pos, flushEnd)))
            this.#cdataEmitted = true
          }
          pos = flushEnd
        }
        break
      }

      // --- MODE_DATA: bulk-skip text to next '<' ---
      const lt = buf.indexOf('<', pos)
      if (lt === -1) {
        if (this.#stack.length === 0) {
          if (!isAllXmlWhitespace(buf, pos, len)) {
            throw xmlErrorAt(
              'ERR_XML_UNEXPECTED_CONTENT',
              'Unexpected character data outside root element',
              buf,
              pos
            )
          }
          pos = len
          break
        }
        const flushEnd = eof ? len : safeTextFlushEnd(buf, pos, len)
        if (flushEnd > pos) {
          const text = readElementText(buf, pos, flushEnd, cfg, this.#budget)
          if (text.length > 0) handlers.onText?.(text)
          pos = flushEnd
        }
        break
      }

      if (lt > pos) {
        if (this.#stack.length === 0) {
          if (!isAllXmlWhitespace(buf, pos, lt)) {
            throw xmlErrorAt(
              'ERR_XML_UNEXPECTED_CONTENT',
              'Unexpected character data outside root element',
              buf,
              pos
            )
          }
        } else if (
          !(handlers.onText === undefined && isAllXmlWhitespace(buf, pos, lt))
        ) {
          const text = readElementText(buf, pos, lt, cfg, this.#budget)
          if (text.length > 0) handlers.onText?.(text)
        }
        pos = lt
      }

      if (pos + 1 >= len) {
        if (eof) {
          throw xmlErrorAt(
            'ERR_XML_UNEXPECTED_EOF',
            'Unexpected end of XML input',
            buf,
            pos
          )
        }
        break
      }
      const c1 = buf.charCodeAt(pos + 1)

      // 1. Closing tag
      if (c1 === 47) {
        const gt = buf.indexOf('>', pos + Math.max(2, this.#tagScanPos))
        if (gt === -1) {
          if (eof) {
            throw xmlErrorAt(
              'ERR_XML_UNCLOSED_TAG',
              'Unterminated closing tag',
              buf,
              pos
            )
          }
          this.#tagScanPos = len - pos
          break
        }
        this.#tagScanPos = 0
        if (this.#stack.length === 0) {
          throw xmlErrorAt(
            'ERR_XML_UNEXPECTED_CLOSE_TAG',
            'Unexpected closing tag',
            buf,
            pos
          )
        }
        const expected = this.#stack[this.#stack.length - 1]
        pos = scanCloseTag(buf, pos, gt + 1, expected)
        this.#stack.pop()
        if (cfg.namespaces) this.#nsStack.pop()
        handlers.onCloseTag?.(expected)
        continue
      }

      // 2. Comment / CDATA / DOCTYPE / ENTITY
      if (c1 === 33) {
        const rem = len - pos
        if (rem >= 4 && buf.startsWith('<!--', pos)) {
          this.#bumpNodes(buf, pos)
          this.#commentBuf = ''
          this.#mode = MODE_COMMENT
          pos += 4
          continue
        }
        if (!eof && rem < 4 && '<!--'.startsWith(buf.slice(pos))) break

        if (rem >= 9 && buf.startsWith('<![CDATA[', pos)) {
          if (this.#stack.length === 0) {
            throw xmlErrorAt(
              'ERR_XML_INVALID_CDATA',
              'CDATA section is not permitted outside root element',
              buf,
              pos
            )
          }
          this.#bumpNodes(buf, pos)
          this.#cdataEmitted = false
          this.#mode = MODE_CDATA
          pos += 9
          continue
        }
        if (!eof && rem < 9 && '<![CDATA['.startsWith(buf.slice(pos))) break

        if (rem >= 9 && buf.startsWith('<!DOCTYPE', pos)) {
          if (!cfg.allowDoctype) {
            throw xmlErrorAt(
              'ERR_XML_DOCTYPE_DISALLOWED',
              'DOCTYPE declarations are not allowed',
              buf,
              pos
            )
          }
          if (this.#stack.length > 0 || this.#seenDoctype || this.#seenRoot) {
            throw xmlErrorAt(
              'ERR_XML_UNEXPECTED_CONTENT',
              'Unexpected DOCTYPE declaration',
              buf,
              pos
            )
          }
          const dtEnd = findDoctypeEndResumable(
            buf,
            pos,
            this.#doctypeScanState
          )
          if (dtEnd === -1) {
            if (eof) {
              skipDoctype(
                buf,
                pos,
                len,
                true,
                this.#seenDoctype,
                this.#seenRoot,
                cfg.strictChars
              )
            }
            break
          }
          this.#doctypeScanState = {
            relPos: 9,
            inSubset: false,
            quote: 0,
            subMode: 0,
          }
          pos = skipDoctype(
            buf,
            pos,
            dtEnd + 1,
            true,
            this.#seenDoctype,
            this.#seenRoot,
            cfg.strictChars
          )
          this.#seenDoctype = true
          continue
        }
        if (!eof && rem < 9 && '<!DOCTYPE'.startsWith(buf.slice(pos))) break

        if (rem >= 8 && buf.startsWith('<!ENTITY', pos)) {
          throw xmlErrorAt(
            'ERR_XML_DOCTYPE_DISALLOWED',
            'ENTITY declarations are not allowed',
            buf,
            pos
          )
        }
        if (!eof && rem < 8 && '<!ENTITY'.startsWith(buf.slice(pos))) break

        throw xmlErrorAt(
          'ERR_XML_UNEXPECTED_CONTENT',
          'Invalid markup declaration',
          buf,
          pos
        )
      }

      // 3. Processing instruction
      if (c1 === 63) {
        const piEnd = buf.indexOf('?>', pos + Math.max(2, this.#tagScanPos))
        if (piEnd === -1) {
          if (eof) {
            throw xmlErrorAt(
              'ERR_XML_INVALID_PI',
              'Unterminated processing instruction',
              buf,
              pos
            )
          }
          this.#tagScanPos = Math.max(2, len - pos - 1)
          break
        }
        this.#tagScanPos = 0
        const res = scanPI(
          buf,
          pos + 2,
          piEnd + 2,
          cfg.strictChars,
          handlers.onProcessingInstruction !== undefined
        )
        this.#bumpNodes(buf, pos)
        handlers.onProcessingInstruction?.(res.target, res.value)
        pos = res.nextPos
        continue
      }

      // 4. Opening or self-closing tag
      const nameStart = pos + 1
      let nameEnd = nameStart
      let gt = -1
      let fastSimple = false
      if (this.#tagScanPos === 0) {
        nameEnd = scanName(buf, nameStart, len)
        if (nameEnd > nameStart && nameEnd < len) {
          const ch = buf.charCodeAt(nameEnd)
          if (ch === 62) {
            gt = nameEnd
            fastSimple = true
          } else if (
            ch === 47 &&
            nameEnd + 1 < len &&
            buf.charCodeAt(nameEnd + 1) === 62
          ) {
            gt = nameEnd + 1
            fastSimple = true
          }
        }
      }
      if (!fastSimple) {
        gt = findTagEndResumable(
          buf,
          pos + Math.max(1, this.#tagScanPos),
          this.#tagScanState
        )
        if (gt === -1) {
          if (eof) {
            throw xmlErrorAt(
              'ERR_XML_UNCLOSED_TAG',
              'Unterminated start tag',
              buf,
              pos
            )
          }
          this.#tagScanPos = len - pos
          break
        }
        this.#tagScanPos = 0
        this.#tagScanState.quote = 0
        nameEnd = scanName(buf, nameStart, gt + 1)
      }

      if (this.#stack.length === 0 && this.#seenRoot) {
        throw xmlErrorAt(
          'ERR_XML_MULTIPLE_ROOTS',
          'XML document must not contain multiple root elements',
          buf,
          pos
        )
      }
      if (nameEnd === nameStart) {
        throw xmlErrorAt(
          'ERR_XML_INVALID_NAME',
          'Invalid element tag name',
          buf,
          nameStart
        )
      }
      const name = buf.slice(nameStart, nameEnd)
      this.#bumpNodes(buf, pos)

      const { attributes, selfClosing, nextPos } = fastSimple
        ? {
            attributes: createRecord(false),
            selfClosing: buf.charCodeAt(nameEnd) === 47,
            nextPos: gt + 1,
          }
        : scanTagAttributes(buf, pos, nameEnd, gt + 1, cfg, this.#budget, false)

      if (cfg.namespaces) {
        validateAndPushNamespaceScope(name, attributes, this.#nsStack, buf, pos)
        if (selfClosing) this.#nsStack.pop()
      }
      if (this.#stack.length + 1 > cfg.maxDepth) {
        throw xmlErrorAt(
          'ERR_XML_MAX_DEPTH',
          'XML nesting exceeds maximum depth',
          buf,
          pos
        )
      }
      if (this.#stack.length === 0) this.#seenRoot = true
      if (!selfClosing) this.#stack.push(name)

      handlers.onOpenTag?.(name, attributes, selfClosing)
      if (selfClosing) handlers.onCloseTag?.(name)
      pos = nextPos
    }

    if (pos > 0) this.#baseLoc = advanceStreamLoc(buf, pos, this.#baseLoc)
    if (pos < len) this.#pending = buf.slice(pos)
  }
}

/**
 * Synchronously scan an XML document (`string` or `Uint8Array`) invoking SAX
 * callbacks with zero intermediate DOM allocation.
 *
 * @param {string | Uint8Array} input
 * @param {XmlScannerHandlers} handlers
 * @param {XmlInputOptions} [options]
 */
export function scanXml(input, handlers, options) {
  const scanner = new XmlScanner(handlers, options)
  scanner.write(input)
  scanner.end()
}

/**
 * Synchronously pull XML events from a `string | Uint8Array` or chunk iterable.
 *
 * @param {string | Uint8Array | Iterable<string | Uint8Array>} input
 * @param {XmlInputOptions} [options]
 * @returns {Generator<XmlEvent, void, void>}
 */
export function* pullXml(input, options) {
  /** @type {XmlEvent[]} */
  const queue = []
  const scanner = new XmlScanner(
    {
      onXmlDecl: (declaration) => queue.push({ type: 'xmldecl', declaration }),
      onOpenTag: (name, attributes, selfClosing) =>
        queue.push({ type: 'open', name, attributes, selfClosing }),
      onCloseTag: (name) => queue.push({ type: 'close', name }),
      onText: (value) => queue.push({ type: 'text', value }),
      onCdata: (value) => queue.push({ type: 'cdata', value }),
      onComment: (value) => queue.push({ type: 'comment', value }),
      onProcessingInstruction: (target, value) =>
        queue.push({ type: 'pi', target, value }),
    },
    options
  )

  if (typeof input === 'string' || input instanceof Uint8Array) {
    scanner.write(input)
    scanner.end()
    yield* queue
    return
  }

  for (const chunk of input) {
    scanner.write(chunk)
    if (queue.length > 0) {
      yield* queue
      queue.length = 0
    }
  }
  scanner.end()
  yield* queue
}

/**
 * @param {ElementMatch} match
 * @returns {(path: readonly string[], name: string) => boolean}
 */
function compileElementMatcher(match) {
  if (typeof match === 'function') return match
  if (typeof match === 'string') return (_path, name) => name === match
  if (Array.isArray(match)) {
    const n = match.length
    return (path) => {
      if (path.length !== n) return false
      for (let i = 0; i < n; i++) {
        if (path[i] !== match[i]) return false
      }
      return true
    }
  }
  throw new XmlError(
    'ERR_XML_INVALID_OPTIONS',
    'match must be a tag name string, path array, or predicate function'
  )
}

/**
 * @param {StreamElementsOptions} options
 * @param {StreamedElement[]} ready
 * @returns {XmlScanner}
 */
function createElementStreamScanner(options, ready) {
  const cfg = resolveObjectConfig(options)
  const matcher = compileElementMatcher(options.match)
  const {
    stripNamespacePrefix: stripNs,
    ignoreNamespaceDeclarations: ignoreNsDecls,
    attributePrefix: attrPrefix,
    textKey,
    trimText,
    trimAttributes: trimAttrs,
    repeatingSet,
    repeatingFn,
    nullPrototype: nullProto,
  } = cfg

  /** @type {string[]} */
  const path = []
  let captureStartDepth = 0
  /** @type {string[]} */
  const capNameStack = []
  /** @type {(Record<string, any> | undefined)[]} */
  const capObjStack = []
  /** @type {string[]} */
  const capTextStack = []

  return new XmlScanner(
    {
      onOpenTag(rawName, attributes) {
        const outName = stripNs ? stripPrefix(rawName) : rawName
        path.push(outName)
        const depth = path.length

        if (depth === 1 && cfg.onRoot !== undefined) {
          /** @type {Record<string, string>} */
          const namespaces = {}
          /** @type {Record<string, string>} */
          const rootAttrs = {}
          for (const k of Object.keys(attributes)) {
            const v = attributes[k]
            if (k === 'xmlns') namespaces[''] = v
            else if (k.startsWith('xmlns:'))
              setSafeProp(namespaces, k.slice(6), v)
            else setSafeProp(rootAttrs, k, trimAttrs ? trimXmlWhitespace(v) : v)
          }
          cfg.onRoot({
            name: rawName,
            localName: stripPrefix(rawName),
            attributes: rootAttrs,
            namespaces,
          })
        }

        if (captureStartDepth === 0 && matcher(path, outName)) {
          captureStartDepth = depth
        }
        if (captureStartDepth > 0) {
          /** @type {Record<string, any> | undefined} */
          let elemObj
          /** @type {Map<string, string> | undefined} */
          let strippedSources
          for (const k of Object.keys(attributes)) {
            if (ignoreNsDecls && (k === 'xmlns' || k.startsWith('xmlns:'))) {
              continue
            }
            if (elemObj === undefined) elemObj = createRecord(nullProto)
            const v = attributes[k]
            strippedSources = setObjectAttribute(
              elemObj,
              k,
              trimAttrs ? trimXmlWhitespace(v) : v,
              attrPrefix,
              stripNs,
              strippedSources
            )
          }
          capNameStack.push(outName)
          capObjStack.push(elemObj)
          capTextStack.push('')
        }
      },

      onText(text) {
        if (captureStartDepth === 0) return
        const top = capTextStack.length - 1
        if (
          trimText &&
          capTextStack[top].length === 0 &&
          isAllXmlWhitespace(text, 0, text.length)
        ) {
          return
        }
        capTextStack[top] =
          capTextStack[top].length === 0 ? text : capTextStack[top] + text
      },

      onCdata(value) {
        if (captureStartDepth === 0) return
        const top = capTextStack.length - 1
        capTextStack[top] =
          capTextStack[top].length === 0 ? value : capTextStack[top] + value
      },

      onCloseTag() {
        const depth = path.length
        if (captureStartDepth > 0) {
          const top = capNameStack.length - 1
          const elemKey = capNameStack[top]
          const elemObj = capObjStack[top]
          const rawText = capTextStack[top]
          const finalText = trimText ? trimXmlWhitespace(rawText) : rawText
          /** @type {Record<string, any> | string} */
          let elemValue
          if (elemObj === undefined) {
            elemValue = finalText
          } else {
            if (finalText.length > 0) setSafeProp(elemObj, textKey, finalText)
            elemValue = elemObj
          }

          capNameStack.pop()
          capObjStack.pop()
          capTextStack.pop()

          if (depth === captureStartDepth) {
            ready.push({ name: elemKey, path: path.slice(), value: elemValue })
            captureStartDepth = 0
          } else {
            const parentIdx = capObjStack.length - 1
            let parentObj = capObjStack[parentIdx]
            if (parentObj === undefined) {
              parentObj = createRecord(nullProto)
              capObjStack[parentIdx] = parentObj
            }
            const isRepeating = Boolean(
              repeatingSet?.has(elemKey) || repeatingFn?.(elemKey, path)
            )
            attachChildValue(parentObj, elemKey, elemValue, isRepeating)
          }
        }
        path.pop()
      },
    },
    options
  )
}

/**
 * Synchronously stream matched XML elements as direct plain objects in
 * O(depth + single matched element) memory.
 *
 * @param {string | Uint8Array | Iterable<string | Uint8Array>} source
 * @param {StreamElementsOptions} options
 * @returns {Generator<StreamedElement, void, void>}
 */
export function* streamElementsSync(source, options) {
  /** @type {StreamedElement[]} */
  const ready = []
  const scanner = createElementStreamScanner(options, ready)

  if (typeof source === 'string' || source instanceof Uint8Array) {
    scanner.write(source)
    scanner.end()
    yield* ready
    return
  }

  for (const chunk of source) {
    scanner.write(chunk)
    if (ready.length > 0) {
      yield* ready
      ready.length = 0
    }
  }
  scanner.end()
  yield* ready
}

/**
 * Asynchronously stream matched XML elements from an `AsyncIterable`,
 * `ReadableStream`, or sync `Iterable` of `string | Uint8Array` chunks in
 * O(depth + single matched element) memory.
 *
 * @param {AsyncIterable<string | Uint8Array> | ReadableStream<Uint8Array | string> | Iterable<string | Uint8Array>} source
 * @param {StreamElementsOptions} options
 * @returns {AsyncGenerator<StreamedElement, void, void>}
 */
export async function* streamElements(source, options) {
  /** @type {StreamedElement[]} */
  const ready = []
  const scanner = createElementStreamScanner(options, ready)

  if (
    typeof source === 'object' &&
    source !== null &&
    'getReader' in source &&
    !(Symbol.asyncIterator in source)
  ) {
    const reader = /** @type {ReadableStream<Uint8Array | string>} */ (
      source
    ).getReader()
    let completed = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          completed = true
          break
        }
        scanner.write(value)
        if (ready.length > 0) {
          yield* ready
          ready.length = 0
        }
      }
    } finally {
      if (!completed) {
        try {
          await reader.cancel()
        } catch {
          // Ignore cancellation errors on already-errored streams.
        }
      }
      reader.releaseLock()
    }
  } else if (
    typeof source === 'object' &&
    source !== null &&
    Symbol.asyncIterator in source
  ) {
    for await (const chunk of /** @type {AsyncIterable<string | Uint8Array>} */ (
      source
    )) {
      scanner.write(chunk)
      if (ready.length > 0) {
        yield* ready
        ready.length = 0
      }
    }
  } else {
    for (const chunk of /** @type {Iterable<string | Uint8Array>} */ (source)) {
      scanner.write(chunk)
      if (ready.length > 0) {
        yield* ready
        ready.length = 0
      }
    }
  }

  scanner.end()
  yield* ready
}
