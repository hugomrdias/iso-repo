/**
 * Incremental streaming SAX scanner, synchronous pull iterator, and
 * O(depth + 1-element) streaming subtree-to-object extractor (`iso-xml/scanner`).
 *
 * Accepts arbitrary `string` or `Uint8Array` chunks split at any byte or
 * character boundary (mid-UTF-8, mid-BOM, mid-tag, mid-entity, mid-CDATA,
 * mid-CRLF) while preserving exact line/column/offset error reporting.
 *
 * @module
 */

import {
  ASCII_FLAGS,
  FLAG_WS,
  isXmlWhitespace,
  normalizeLineEndings,
  trimXmlWhitespace,
} from './chars.js'
import {
  createRecord,
  isAllXmlWhitespace,
  readAttributeValue,
  readElementText,
  resolveInputConfig,
  scanName,
  scanXmlDecl,
  setSafeProp,
  skipWs,
  stripPrefix,
  validateAndPushNamespaceScope,
  validateXmlChars,
} from './core.js'
import { XmlError } from './errors.js'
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
 *   XmlErrorCode,
 *   XmlEvent,
 *   XmlInputOptions,
 *   XmlScannerHandlers,
 * } from './types.js'
 * @import { EntityBudget, ResolvedInputConfig } from './core.js'
 */

const MODE_DATA = 0
const MODE_COMMENT = 1
const MODE_CDATA = 2
const MODE_DOCTYPE = 3

/**
 * Advance line/column counters across `str[start..end)`.
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @param {{ offset: number, line: number, column: number }} loc
 */
function advanceLocation(str, start, end, loc) {
  let line = loc.line
  let col = loc.column
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i)
    if (c === 10) {
      line++
      col = 1
    } else if (c === 13) {
      line++
      col = 1
      if (i + 1 < end && str.charCodeAt(i + 1) === 10) {
        i++
      }
    } else {
      col++
    }
  }
  loc.offset += end - start
  loc.line = line
  loc.column = col
}

/**
 * Compute location at `relOffset` inside `buf` given base location `base`.
 *
 * @param {string} buf
 * @param {number} relOffset
 * @param {{ offset: number, line: number, column: number }} base
 * @returns {{ offset: number, line: number, column: number }}
 */
function locAt(buf, relOffset, base) {
  const loc = { offset: base.offset, line: base.line, column: base.column }
  advanceLocation(buf, 0, Math.min(relOffset, buf.length), loc)
  return loc
}

/**
 * Resumable scan for the closing `>` of a start tag while respecting quoted
 * attribute values. Updates `scanState` so incomplete tags spanning many chunks
 * are scanned in O(n) total time rather than O(n^2).
 *
 * @param {string} buf
 * @param {number} startPos
 * @param {{ quote: number }} scanState
 * @returns {number} Index of `>`, or `-1` if incomplete.
 */
function findTagEndResumable(buf, startPos, scanState) {
  const len = buf.length
  let quote = scanState.quote
  for (let i = startPos; i < len; i++) {
    const c = buf.charCodeAt(i)
    if (quote !== 0) {
      if (c === quote) quote = 0
      else if (c === 60) {
        // '<' inside attribute value — let the tag parser report the error immediately.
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
 * element text without splitting an entity, `]]>`, `\r\n`, or surrogate pair.
 *
 * @param {string} buf
 * @param {number} start
 * @param {number} len
 * @returns {number}
 */
function safeTextFlushEnd(buf, start, len) {
  let safeEnd = len
  // Hold back an incomplete '&...' entity near the tail.
  const lastAmp = buf.lastIndexOf('&', len - 1)
  if (lastAmp >= start) {
    const semi = buf.indexOf(';', lastAmp + 1)
    if (semi === -1) {
      safeEnd = lastAmp
    }
  }
  if (safeEnd <= start) return start
  // Hold back trailing high surrogate (UTF-16 pair split across string chunks).
  const lastChar = buf.charCodeAt(safeEnd - 1)
  if (lastChar >= 0xd800 && lastChar <= 0xdbff) {
    safeEnd--
  }
  if (safeEnd <= start) return start
  // Hold back trailing '\r' in case '\n' starts the next chunk.
  if (buf.charCodeAt(safeEnd - 1) === 13) {
    safeEnd--
  }
  if (safeEnd <= start) return start
  // Hold back trailing ']' or ']]' in case ']>' or '>' completes ']]>' in next chunk.
  if (buf.charCodeAt(safeEnd - 1) === 93) {
    safeEnd--
    if (safeEnd > start && buf.charCodeAt(safeEnd - 1) === 93) {
      safeEnd--
    }
  }
  return safeEnd
}

/**
 * Stateful, incremental, O(depth)-memory streaming XML 1.0 SAX scanner.
 *
 * Push `string` or `Uint8Array` chunks via {@link write} and finalize with
 * {@link end}. Enforces `maxBytes`, `maxDepth`, `maxNodes`, `maxAttributes`,
 * XXE/DOCTYPE rejection, strict UTF-8, and XML 1.0 well-formedness in a
 * single pass.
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
  /** @type {boolean} */
  #doctypeInSubset = false
  /** @type {number} */
  #doctypeQuote = 0
  /** @type {number} */
  #doctypeStage = 0 // 0=need WS, 1=need name, 2=body/subset
  /** @type {number} */
  #doctypeSubMode = 0 // 0=normal, 1=comment, 2=pi
  /** @type {number} */
  #tagScanPos = 0
  /** @type {{ quote: number }} */
  #tagScanState = { quote: 0 }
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

  // Streaming byte decoder state (for Uint8Array chunks).
  /** @type {TextDecoder | undefined} */
  #decoder
  /** @type {Uint8Array | undefined} */
  #bomProbe
  /** @type {boolean} */
  #byteMode = false
  /** @type {boolean} */
  #stringMode = false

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
    this.#doctypeInSubset = false
    this.#doctypeQuote = 0
    this.#doctypeStage = 0
    this.#doctypeSubMode = 0
    this.#tagScanPos = 0
    this.#tagScanState = { quote: 0 }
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
    this.#byteMode = false
    this.#stringMode = false
  }

  /**
   * @param {XmlErrorCode} code
   * @param {string} message
   * @param {string} buf
   * @param {number} relOffset
   * @returns {XmlError}
   */
  #error(code, message, buf, relOffset) {
    return new XmlError(code, message, locAt(buf, relOffset, this.#baseLoc))
  }

  /**
   * Re-throw a `core.js` XmlError with global streaming coordinates.
   *
   * @param {unknown} err
   * @param {string} buf
   * @returns {never}
   */
  #rethrowWithLoc(err, buf) {
    if (err instanceof XmlError) {
      throw new XmlError(err.code, err.message, {
        ...locAt(buf, err.offset, this.#baseLoc),
        cause: err.cause,
      })
    }
    throw err
  }

  /**
   * Decode incoming `Uint8Array` chunk with BOM detection and fatal streaming UTF-8/UTF-16.
   *
   * @param {Uint8Array} chunk
   * @param {boolean} isFinal
   * @returns {string}
   */
  #decodeBytes(chunk, isFinal) {
    if (this.#decoder === undefined) {
      // Buffer up to 3 leading bytes to detect UTF-8 / UTF-16 BOM reliably.
      /** @type {Uint8Array} */
      let data
      if (this.#bomProbe === undefined) {
        data = chunk
      } else {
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
        const b0 = data[0]
        const b1 = data[1]
        if (b0 === 0xfe && b1 === 0xff) {
          enc = 'utf-16be'
        } else if (b0 === 0xff && b1 === 0xfe) {
          enc = 'utf-16le'
        }
      }
      this.#decoder = new TextDecoder(enc, { fatal: true, ignoreBOM: false })
      try {
        return this.#decoder.decode(data, { stream: !isFinal })
      } catch (cause) {
        throw new XmlError(
          enc === 'utf-8' ? 'invalid-utf8' : 'invalid-encoding',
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
      throw new XmlError('invalid-utf8', 'XML input is not valid UTF-8', {
        ...this.#baseLoc,
        cause,
      })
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
        'unexpected-content',
        'Cannot write to XmlScanner after end()',
        this.#baseLoc
      )
    }

    /** @type {string} */
    let str
    if (typeof chunk === 'string') {
      if (this.#byteMode) {
        throw new XmlError(
          'invalid-options',
          'Cannot mix string and Uint8Array chunks in the same XmlScanner stream'
        )
      }
      this.#stringMode = true
      if (chunk.length === 0) return
      if (this.#cfg.maxBytes !== Number.POSITIVE_INFINITY) {
        this.#totalBytes += utf8Length(chunk)
        if (this.#totalBytes > this.#cfg.maxBytes) {
          throw new XmlError(
            'max-bytes',
            'XML input exceeds maximum byte length',
            this.#baseLoc
          )
        }
      }
      str = chunk
      if (
        this.#atDocStart &&
        this.#pending.length === 0 &&
        str.charCodeAt(0) === 0xfeff
      ) {
        str = str.slice(1)
        if (str.length === 0) return
      }
    } else if (chunk instanceof Uint8Array) {
      if (this.#stringMode) {
        throw new XmlError(
          'invalid-options',
          'Cannot mix string and Uint8Array chunks in the same XmlScanner stream'
        )
      }
      this.#byteMode = true
      if (chunk.byteLength === 0) return
      this.#totalBytes += chunk.byteLength
      if (this.#totalBytes > this.#cfg.maxBytes) {
        throw new XmlError(
          'max-bytes',
          'XML input exceeds maximum byte length',
          this.#baseLoc
        )
      }
      str = this.#decodeBytes(chunk, false)
      if (str.length === 0) return
    } else {
      throw new XmlError(
        'invalid-options',
        'XML chunk must be a string or Uint8Array'
      )
    }

    const buf = this.#pending.length === 0 ? str : this.#pending + str
    this.#pending = ''
    this.#process(buf, false)
  }

  /**
   * Finalize the stream, flushing any buffered bytes/tokens and asserting
   * complete XML document well-formedness.
   */
  end() {
    if (this.#ended) return
    this.#ended = true

    let tail = ''
    if (this.#byteMode) {
      tail = this.#decodeBytes(new Uint8Array(0), true)
    }
    const buf = this.#pending.length === 0 ? tail : this.#pending + tail
    this.#pending = ''
    if (buf.length > 0) {
      this.#process(buf, true)
    }

    if (this.#mode === MODE_COMMENT) {
      throw new XmlError(
        'invalid-comment',
        'Unterminated XML comment',
        this.#baseLoc
      )
    }
    if (this.#mode === MODE_CDATA) {
      throw new XmlError(
        'invalid-cdata',
        'Unterminated CDATA section',
        this.#baseLoc
      )
    }
    if (this.#mode === MODE_DOCTYPE) {
      throw new XmlError(
        'unexpected-eof',
        'Unterminated DOCTYPE declaration',
        this.#baseLoc
      )
    }
    if (this.#stack.length > 0) {
      throw new XmlError('unclosed-tag', 'Unclosed XML element', this.#baseLoc)
    }
    if (!this.#seenRoot) {
      throw new XmlError(
        'missing-root',
        'XML document has no root element',
        this.#baseLoc
      )
    }
  }

  /**
   * Core buffer-processing loop. Consumes all complete tokens from `buf` and
   * stores any trailing incomplete token fragment in `this.#pending`.
   *
   * @param {string} buf
   * @param {boolean} eof
   */
  #process(buf, eof) {
    const cfg = this.#cfg
    const handlers = this.#handlers
    const len = buf.length
    let pos = 0

    // Handle optional XML declaration at the very start of the document.
    if (this.#atDocStart) {
      if (len === 0) return
      // Wait for at least 6 chars if buf could still be '<?xml ' or '<?xml?'.
      if (
        !eof &&
        len < 6 &&
        '<?xml'.startsWith(buf.slice(0, Math.min(len, 5)))
      ) {
        this.#pending = buf
        return
      }
      this.#atDocStart = false
      if (
        len >= 6 &&
        buf.charCodeAt(0) === 60 &&
        buf.charCodeAt(1) === 63 &&
        buf.charCodeAt(2) === 120 &&
        buf.charCodeAt(3) === 109 &&
        buf.charCodeAt(4) === 108 &&
        (isXmlWhitespace(buf.charCodeAt(5)) || buf.charCodeAt(5) === 63)
      ) {
        const endDecl = buf.indexOf('?>', Math.max(5, this.#tagScanPos))
        if (endDecl === -1) {
          if (eof) {
            throw this.#error(
              'invalid-xml-decl',
              'Unterminated XML declaration',
              buf,
              0
            )
          }
          // Resume search from the tail of the current buffer next chunk.
          this.#tagScanPos = Math.max(5, len - 1)
          this.#atDocStart = true
          this.#pending = buf
          return
        }
        this.#tagScanPos = 0
        try {
          const res = scanXmlDecl(buf, len)
          handlers.onXmlDecl?.(res.decl)
          pos = res.nextPos
        } catch (err) {
          this.#rethrowWithLoc(err, buf)
        }
      }
    }

    while (pos < len) {
      // --- Streaming COMMENT body ---
      if (this.#mode === MODE_COMMENT) {
        const end = buf.indexOf('-->', pos)
        if (end !== -1) {
          const dd = buf.indexOf('--', pos)
          if (dd !== -1 && dd < end) {
            throw this.#error(
              'invalid-comment',
              'Double hyphen "--" is not permitted inside an XML comment',
              buf,
              dd
            )
          }
          if (cfg.strictChars) {
            try {
              validateXmlChars(buf, pos, end)
            } catch (err) {
              this.#rethrowWithLoc(err, buf)
            }
          }
          if (handlers.onComment !== undefined) {
            const val = normalizeLineEndings(buf.slice(pos, end))
            handlers.onComment(this.#commentBuf + val)
            this.#commentBuf = ''
          }
          this.#mode = MODE_DATA
          pos = end + 3
          continue
        }
        // Check for illegal '--' already completely inside buffer (before last 2 chars).
        const dd = buf.indexOf('--', pos)
        if (dd !== -1 && dd + 2 < len) {
          throw this.#error(
            'invalid-comment',
            'Double hyphen "--" is not permitted inside an XML comment',
            buf,
            dd
          )
        }
        if (eof) {
          throw this.#error(
            'invalid-comment',
            'Unterminated XML comment',
            buf,
            pos
          )
        }
        // Hold back up to 2 trailing chars ('-' / '--' / '\r' / high surrogate).
        let keep = 0
        if (len - pos >= 1 && buf.charCodeAt(len - 1) === 45) {
          keep = len - pos >= 2 && buf.charCodeAt(len - 2) === 45 ? 2 : 1
        } else if (len - pos >= 1 && buf.charCodeAt(len - 1) === 13) {
          keep = 1
        } else if (
          len - pos >= 1 &&
          buf.charCodeAt(len - 1) >= 0xd800 &&
          buf.charCodeAt(len - 1) <= 0xdbff
        ) {
          keep = 1
        }
        const flushEnd = len - keep
        if (flushEnd > pos) {
          if (cfg.strictChars) {
            try {
              validateXmlChars(buf, pos, flushEnd)
            } catch (err) {
              this.#rethrowWithLoc(err, buf)
            }
          }
          if (handlers.onComment !== undefined) {
            this.#commentBuf += normalizeLineEndings(buf.slice(pos, flushEnd))
          }
          pos = flushEnd
        }
        break
      }

      // --- Streaming CDATA body ---
      if (this.#mode === MODE_CDATA) {
        const end = buf.indexOf(']]>', pos)
        if (end !== -1) {
          if (cfg.strictChars) {
            try {
              validateXmlChars(buf, pos, end)
            } catch (err) {
              this.#rethrowWithLoc(err, buf)
            }
          }
          if (handlers.onCdata !== undefined) {
            const val = normalizeLineEndings(buf.slice(pos, end))
            if (val.length > 0 || !this.#cdataEmitted) {
              handlers.onCdata(val)
            }
          }
          this.#cdataEmitted = false
          this.#mode = MODE_DATA
          pos = end + 3
          continue
        }
        if (eof) {
          throw this.#error(
            'invalid-cdata',
            'Unterminated CDATA section',
            buf,
            pos
          )
        }
        let flushEnd = len
        if (flushEnd > pos && buf.charCodeAt(flushEnd - 1) === 93) {
          flushEnd--
          if (flushEnd > pos && buf.charCodeAt(flushEnd - 1) === 93) {
            flushEnd--
          }
        } else if (flushEnd > pos && buf.charCodeAt(flushEnd - 1) === 13) {
          flushEnd--
        } else if (
          flushEnd > pos &&
          buf.charCodeAt(flushEnd - 1) >= 0xd800 &&
          buf.charCodeAt(flushEnd - 1) <= 0xdbff
        ) {
          flushEnd--
        }
        if (flushEnd > pos) {
          if (cfg.strictChars) {
            try {
              validateXmlChars(buf, pos, flushEnd)
            } catch (err) {
              this.#rethrowWithLoc(err, buf)
            }
          }
          if (handlers.onCdata !== undefined) {
            handlers.onCdata(normalizeLineEndings(buf.slice(pos, flushEnd)))
            this.#cdataEmitted = true
          }
          pos = flushEnd
        }
        break
      }

      // --- Streaming DOCTYPE skip (only when allowDoctype: true) ---
      if (this.#mode === MODE_DOCTYPE) {
        let i = pos
        if (this.#doctypeStage === 0) {
          if (i >= len) {
            if (eof) {
              throw this.#error(
                'unexpected-eof',
                'Unterminated DOCTYPE declaration',
                buf,
                i
              )
            }
            break
          }
          if (!isXmlWhitespace(buf.charCodeAt(i))) {
            throw this.#error(
              'unexpected-content',
              'Expected whitespace after DOCTYPE',
              buf,
              i
            )
          }
          this.#doctypeStage = 1
          i++
        }

        if (this.#doctypeStage === 1) {
          i = skipWs(buf, i, len)
          if (i >= len) {
            if (eof) {
              throw this.#error(
                'invalid-name',
                'Missing root name in DOCTYPE declaration',
                buf,
                i
              )
            }
            pos = i
            break
          }
          const nameEnd = scanName(buf, i, len)
          if (nameEnd === i) {
            throw this.#error(
              'invalid-name',
              'Missing root name in DOCTYPE declaration',
              buf,
              i
            )
          }
          if (!eof && nameEnd === len) {
            // Root name may continue in next chunk; keep starting at `i`.
            pos = i
            break
          }
          i = nameEnd
          this.#doctypeStage = 2
        }

        let closed = false
        let holdFrom = -1
        while (i < len) {
          if (this.#doctypeSubMode === 1) {
            // Inside <!-- ... --> comment within internal DTD subset.
            const end = buf.indexOf('-->', i)
            if (end !== -1) {
              i = end + 3
              this.#doctypeSubMode = 0
              continue
            }
            if (eof) {
              throw this.#error(
                'invalid-comment',
                'Unterminated comment in DOCTYPE',
                buf,
                i
              )
            }
            let keep = 0
            if (buf.charCodeAt(len - 1) === 45) {
              keep = len - i >= 2 && buf.charCodeAt(len - 2) === 45 ? 2 : 1
            }
            holdFrom = len - keep
            break
          }
          if (this.#doctypeSubMode === 2) {
            // Inside <? ... ?> processing instruction within internal DTD subset.
            const end = buf.indexOf('?>', i)
            if (end !== -1) {
              i = end + 2
              this.#doctypeSubMode = 0
              continue
            }
            if (eof) {
              throw this.#error(
                'invalid-pi',
                'Unterminated processing instruction in DOCTYPE',
                buf,
                i
              )
            }
            holdFrom = buf.charCodeAt(len - 1) === 63 ? len - 1 : len
            break
          }

          const c = buf.charCodeAt(i)
          if (this.#doctypeQuote !== 0) {
            if (c === this.#doctypeQuote) this.#doctypeQuote = 0
            i++
            continue
          }
          if (c === 34 || c === 39) {
            this.#doctypeQuote = c
            i++
            continue
          }
          if (this.#doctypeInSubset) {
            if (c === 93) {
              this.#doctypeInSubset = false
              i++
              continue
            }
            if (c === 60) {
              const rem = len - i
              if (rem >= 4 && buf.startsWith('<!--', i)) {
                this.#doctypeSubMode = 1
                i += 4
                continue
              }
              if (!eof && rem < 4 && '<!--'.startsWith(buf.slice(i))) {
                holdFrom = i
                break
              }
              if (rem >= 2 && buf.startsWith('<?', i)) {
                this.#doctypeSubMode = 2
                i += 2
                continue
              }
              if (!eof && rem < 2) {
                holdFrom = i
                break
              }
            }
          } else {
            if (c === 91) {
              this.#doctypeInSubset = true
              i++
              continue
            }
            if (c === 62) {
              if (cfg.strictChars) {
                try {
                  validateXmlChars(buf, pos, i + 1)
                } catch (err) {
                  this.#rethrowWithLoc(err, buf)
                }
              }
              this.#mode = MODE_DATA
              this.#seenDoctype = true
              this.#doctypeStage = 0
              this.#doctypeSubMode = 0
              pos = i + 1
              closed = true
              break
            }
          }
          i++
        }
        if (closed) continue
        const endPos = holdFrom === -1 ? len : holdFrom
        if (cfg.strictChars && endPos > pos) {
          try {
            validateXmlChars(buf, pos, endPos)
          } catch (err) {
            this.#rethrowWithLoc(err, buf)
          }
        }
        pos = endPos
        break
      }

      // --- MODE_DATA: scan text up to next '<' ---
      const lt = buf.indexOf('<', pos)
      if (lt === -1) {
        if (this.#stack.length === 0) {
          if (!isAllXmlWhitespace(buf, pos, len)) {
            throw this.#error(
              'unexpected-content',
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
          try {
            if (handlers.onText === undefined) {
              readElementText(buf, pos, flushEnd, cfg, this.#budget)
            } else {
              const text = readElementText(
                buf,
                pos,
                flushEnd,
                cfg,
                this.#budget
              )
              if (text.length > 0) handlers.onText(text)
            }
          } catch (err) {
            this.#rethrowWithLoc(err, buf)
          }
          pos = flushEnd
        }
        break
      }

      // Emit text before '<'.
      if (lt > pos) {
        if (this.#stack.length === 0) {
          if (!isAllXmlWhitespace(buf, pos, lt)) {
            throw this.#error(
              'unexpected-content',
              'Unexpected character data outside root element',
              buf,
              pos
            )
          }
        } else if (
          handlers.onText === undefined &&
          isAllXmlWhitespace(buf, pos, lt)
        ) {
          // Whitespace-only text is valid XML 1.0 and no onText listener exists.
        } else {
          try {
            const text = readElementText(buf, pos, lt, cfg, this.#budget)
            if (text.length > 0) handlers.onText?.(text)
          } catch (err) {
            this.#rethrowWithLoc(err, buf)
          }
        }
        pos = lt
      }

      // Now buf[pos] === '<'. Ensure we have enough bytes to identify the construct.
      if (pos + 1 >= len) {
        if (eof) {
          throw this.#error(
            'unexpected-eof',
            'Unexpected end of XML input',
            buf,
            pos
          )
        }
        break
      }

      const c1 = buf.charCodeAt(pos + 1)

      // 1. Closing tag: </name>
      if (c1 === 47) {
        const gt = buf.indexOf('>', pos + Math.max(2, this.#tagScanPos))
        if (gt === -1) {
          if (eof) {
            throw this.#error(
              'unclosed-tag',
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
          throw this.#error(
            'unexpected-close-tag',
            'Unexpected closing tag',
            buf,
            pos
          )
        }
        const expected = this.#stack[this.#stack.length - 1]
        const nameStart = pos + 2
        const expectedEnd = nameStart + expected.length
        if (
          expectedEnd <= gt &&
          buf.startsWith(expected, nameStart) &&
          (expectedEnd === gt || isXmlWhitespace(buf.charCodeAt(expectedEnd)))
        ) {
          // Matched.
        } else {
          const nameEnd = scanName(buf, nameStart, gt)
          if (nameEnd === nameStart) {
            throw this.#error(
              'invalid-name',
              'Invalid closing tag name',
              buf,
              nameStart
            )
          }
          throw this.#error(
            'mismatched-tag',
            'Mismatched closing tag',
            buf,
            pos
          )
        }
        const afterName = skipWs(buf, expectedEnd, gt)
        if (afterName !== gt) {
          throw this.#error(
            'unclosed-tag',
            'Expected ">" at end of closing tag',
            buf,
            afterName
          )
        }
        this.#stack.pop()
        if (cfg.namespaces) this.#nsStack.pop()
        handlers.onCloseTag?.(expected)
        pos = gt + 1
        continue
      }

      // 2. Markup declaration / comment / CDATA: <! ...
      if (c1 === 33) {
        const rem = len - pos
        // Comment: <!--
        if (rem >= 4 && buf.startsWith('<!--', pos)) {
          this.#nodeCount++
          if (this.#nodeCount > cfg.maxNodes) {
            throw this.#error(
              'max-nodes',
              'XML document exceeds maximum node count',
              buf,
              pos
            )
          }
          this.#commentBuf = ''
          this.#mode = MODE_COMMENT
          pos += 4
          continue
        }
        if (!eof && rem < 4 && '<!--'.startsWith(buf.slice(pos))) {
          break
        }

        // CDATA: <![CDATA[
        if (rem >= 9 && buf.startsWith('<![CDATA[', pos)) {
          if (this.#stack.length === 0) {
            throw this.#error(
              'invalid-cdata',
              'CDATA section is not permitted outside root element',
              buf,
              pos
            )
          }
          this.#nodeCount++
          if (this.#nodeCount > cfg.maxNodes) {
            throw this.#error(
              'max-nodes',
              'XML document exceeds maximum node count',
              buf,
              pos
            )
          }
          this.#cdataEmitted = false
          this.#mode = MODE_CDATA
          pos += 9
          continue
        }
        if (!eof && rem < 9 && '<![CDATA['.startsWith(buf.slice(pos))) {
          break
        }

        // DOCTYPE: <!DOCTYPE
        if (rem >= 9 && buf.startsWith('<!DOCTYPE', pos)) {
          if (!cfg.allowDoctype) {
            throw this.#error(
              'doctype-disallowed',
              'DOCTYPE declarations are not allowed',
              buf,
              pos
            )
          }
          if (this.#stack.length > 0 || this.#seenDoctype || this.#seenRoot) {
            throw this.#error(
              'unexpected-content',
              'Unexpected DOCTYPE declaration',
              buf,
              pos
            )
          }
          this.#mode = MODE_DOCTYPE
          this.#doctypeInSubset = false
          this.#doctypeQuote = 0
          this.#doctypeStage = 0
          this.#doctypeSubMode = 0
          this.#cdataEmitted = false
          this.#commentBuf = ''
          pos += 9
          continue
        }
        if (!eof && rem < 9 && '<!DOCTYPE'.startsWith(buf.slice(pos))) {
          break
        }

        // ENTITY: <!ENTITY
        if (rem >= 8 && buf.startsWith('<!ENTITY', pos)) {
          throw this.#error(
            'doctype-disallowed',
            'ENTITY declarations are not allowed',
            buf,
            pos
          )
        }
        if (!eof && rem < 8 && '<!ENTITY'.startsWith(buf.slice(pos))) {
          break
        }

        throw this.#error(
          'unexpected-content',
          'Invalid markup declaration',
          buf,
          pos
        )
      }

      // 3. Processing instruction: <?target ...?>
      if (c1 === 63) {
        const piEnd = buf.indexOf('?>', pos + Math.max(2, this.#tagScanPos))
        if (piEnd === -1) {
          if (eof) {
            throw this.#error(
              'invalid-pi',
              'Unterminated processing instruction',
              buf,
              pos
            )
          }
          this.#tagScanPos = Math.max(2, len - pos - 1)
          break
        }
        this.#tagScanPos = 0
        const nameStart = pos + 2
        const nameEnd = scanName(buf, nameStart, piEnd)
        if (nameEnd === nameStart) {
          throw this.#error(
            'invalid-pi',
            'Missing processing instruction target name',
            buf,
            nameStart
          )
        }
        const target = buf.slice(nameStart, nameEnd)
        if (target.length === 3 && target.toLowerCase() === 'xml') {
          throw this.#error(
            'invalid-pi',
            'Processing instruction target "xml" is reserved',
            buf,
            nameStart
          )
        }
        let value = ''
        if (nameEnd < piEnd) {
          if (!isXmlWhitespace(buf.charCodeAt(nameEnd))) {
            throw this.#error(
              'invalid-pi',
              'Expected whitespace after processing instruction target',
              buf,
              nameEnd
            )
          }
          const dataStart = skipWs(buf, nameEnd, piEnd)
          if (cfg.strictChars) {
            try {
              validateXmlChars(buf, dataStart, piEnd)
            } catch (err) {
              this.#rethrowWithLoc(err, buf)
            }
          }
          value = normalizeLineEndings(buf.slice(dataStart, piEnd))
        }
        this.#nodeCount++
        if (this.#nodeCount > cfg.maxNodes) {
          throw this.#error(
            'max-nodes',
            'XML document exceeds maximum node count',
            buf,
            pos
          )
        }
        handlers.onProcessingInstruction?.(target, value)
        pos = piEnd + 2
        continue
      }

      // 4. Opening or self-closing element tag: <name ...>
      // Fast path for simple attribute-free tags (`<Tag>` or `<Tag/>`) without findTagEnd pre-scan.
      const nameStart = pos + 1
      let nameEnd = nameStart
      let gt = -1
      let fastSimple = false
      if (this.#tagScanPos === 0) {
        nameEnd = scanName(buf, nameStart, len)
        if (nameEnd > nameStart && nameEnd < len) {
          const afterNameChar = buf.charCodeAt(nameEnd)
          if (afterNameChar === 62) {
            gt = nameEnd
            fastSimple = true
          } else if (
            afterNameChar === 47 &&
            nameEnd + 1 < len &&
            buf.charCodeAt(nameEnd + 1) === 62
          ) {
            gt = nameEnd + 1
            fastSimple = true
          }
        }
      }
      if (!fastSimple) {
        const resumeFrom = pos + Math.max(1, this.#tagScanPos)
        gt = findTagEndResumable(buf, resumeFrom, this.#tagScanState)
        if (gt === -1) {
          if (eof) {
            throw this.#error(
              'unclosed-tag',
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
        throw this.#error(
          'multiple-roots',
          'XML document must not contain multiple root elements',
          buf,
          pos
        )
      }

      if (nameEnd === nameStart) {
        throw this.#error(
          'invalid-name',
          'Invalid element tag name',
          buf,
          nameStart
        )
      }
      const name = buf.slice(nameStart, nameEnd)

      this.#nodeCount++
      if (this.#nodeCount > cfg.maxNodes) {
        throw this.#error(
          'max-nodes',
          'XML document exceeds maximum node count',
          buf,
          pos
        )
      }

      /** @type {Record<string, string>} */
      const attributes = createRecord(false)
      let cur = nameEnd
      let selfClosing = false
      let tagClosed = false

      if (fastSimple) {
        selfClosing = buf.charCodeAt(cur) === 47
        cur = gt + 1
        tagClosed = true
      } else {
        let attrCount = 0
        while (cur <= gt) {
          const ch = buf.charCodeAt(cur)
          if (ch === 62) {
            cur++
            tagClosed = true
            break
          }
          if (ch === 47) {
            if (cur + 1 > gt || buf.charCodeAt(cur + 1) !== 62) {
              throw this.#error(
                'unclosed-tag',
                'Expected ">" after "/" in self-closing tag',
                buf,
                cur
              )
            }
            selfClosing = true
            tagClosed = true
            cur += 2
            break
          }
          if (ch >= 128 || (ASCII_FLAGS[ch] & FLAG_WS) === 0) {
            throw this.#error(
              'invalid-attribute',
              'Expected whitespace before attribute name',
              buf,
              cur
            )
          }
          cur = skipWs(buf, cur + 1, gt + 1)
          if (cur > gt) {
            throw this.#error(
              'unclosed-tag',
              'Unterminated start tag',
              buf,
              pos
            )
          }
          const next = buf.charCodeAt(cur)
          if (next === 62) {
            cur++
            tagClosed = true
            break
          }
          if (next === 47) {
            if (cur + 1 > gt || buf.charCodeAt(cur + 1) !== 62) {
              throw this.#error(
                'unclosed-tag',
                'Expected ">" after "/" in self-closing tag',
                buf,
                cur
              )
            }
            selfClosing = true
            tagClosed = true
            cur += 2
            break
          }

          const attrNameEnd = scanName(buf, cur, gt + 1)
          if (attrNameEnd === cur) {
            throw this.#error(
              'invalid-name',
              'Invalid attribute name',
              buf,
              cur
            )
          }
          const attrName = buf.slice(cur, attrNameEnd)
          if (Object.hasOwn(attributes, attrName)) {
            throw this.#error(
              'duplicate-attribute',
              'Duplicate attribute name',
              buf,
              cur
            )
          }
          attrCount++
          if (attrCount > cfg.maxAttributes) {
            throw this.#error(
              'max-attributes',
              'Element exceeds maximum attribute count',
              buf,
              cur
            )
          }

          cur = skipWs(buf, attrNameEnd, gt + 1)
          if (cur > gt || buf.charCodeAt(cur) !== 61) {
            throw this.#error(
              'invalid-attribute',
              'Expected "=" after attribute name',
              buf,
              cur
            )
          }
          cur = skipWs(buf, cur + 1, gt + 1)
          if (cur > gt) {
            throw this.#error(
              'invalid-attribute',
              'Missing attribute value',
              buf,
              cur
            )
          }
          const quote = buf.charCodeAt(cur)
          if (quote !== 34 && quote !== 39) {
            throw this.#error(
              'invalid-attribute',
              'Attribute value must be quoted',
              buf,
              cur
            )
          }
          try {
            const valRes = readAttributeValue(
              buf,
              cur + 1,
              gt + 1,
              quote,
              cfg,
              this.#budget
            )
            setSafeProp(attributes, attrName, valRes.value)
            cur = valRes.nextPos
          } catch (err) {
            this.#rethrowWithLoc(err, buf)
          }
        }
      }

      if (!tagClosed) {
        throw this.#error('unclosed-tag', 'Unterminated start tag', buf, pos)
      }

      if (cfg.namespaces) {
        try {
          validateAndPushNamespaceScope(
            name,
            attributes,
            this.#nsStack,
            buf,
            pos
          )
        } catch (err) {
          this.#rethrowWithLoc(err, buf)
        }
        if (selfClosing) this.#nsStack.pop()
      }

      if (this.#stack.length + 1 > cfg.maxDepth) {
        throw this.#error(
          'max-depth',
          'XML nesting exceeds maximum depth',
          buf,
          pos
        )
      }

      if (this.#stack.length === 0) {
        this.#seenRoot = true
      }

      if (!selfClosing) {
        this.#stack.push(name)
      }

      handlers.onOpenTag?.(name, attributes, selfClosing)
      if (selfClosing) {
        handlers.onCloseTag?.(name)
      }
      pos = cur
    }

    // Advance base location across all consumed characters and retain remainder.
    if (pos > 0) {
      advanceLocation(buf, 0, pos, this.#baseLoc)
    }
    if (pos < len) {
      this.#pending = buf.slice(pos)
    }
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
 * Synchronously pull XML events from a complete `string | Uint8Array` or a
 * synchronous `Iterable` of chunks.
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
      onXmlDecl(declaration) {
        queue.push({ type: 'xmldecl', declaration })
      },
      onOpenTag(name, attributes, selfClosing) {
        queue.push({ type: 'open', name, attributes, selfClosing })
      },
      onCloseTag(name) {
        queue.push({ type: 'close', name })
      },
      onText(value) {
        queue.push({ type: 'text', value })
      },
      onCdata(value) {
        queue.push({ type: 'cdata', value })
      },
      onComment(value) {
        queue.push({ type: 'comment', value })
      },
      onProcessingInstruction(target, value) {
        queue.push({ type: 'pi', target, value })
      },
    },
    options
  )

  if (typeof input === 'string' || input instanceof Uint8Array) {
    scanner.write(input)
    scanner.end()
    for (let i = 0; i < queue.length; i++) {
      yield queue[i]
    }
    return
  }

  for (const chunk of input) {
    scanner.write(chunk)
    if (queue.length > 0) {
      for (let i = 0; i < queue.length; i++) {
        yield queue[i]
      }
      queue.length = 0
    }
  }
  scanner.end()
  for (let i = 0; i < queue.length; i++) {
    yield queue[i]
  }
}

/**
 * Compile an {@link ElementMatch} into a fast predicate `(path, name) => boolean`.
 *
 * @param {ElementMatch} match
 * @returns {(path: readonly string[], name: string) => boolean}
 */
function compileElementMatcher(match) {
  if (typeof match === 'function') return match
  if (typeof match === 'string') {
    return (_path, name) => name === match
  }
  if (Array.isArray(match)) {
    const targetLen = match.length
    return (path) => {
      if (path.length !== targetLen) return false
      for (let i = 0; i < targetLen; i++) {
        if (path[i] !== match[i]) return false
      }
      return true
    }
  }
  throw new XmlError(
    'invalid-options',
    'match must be a tag name string, path array, or predicate function'
  )
}

/**
 * Create an internal {@link XmlScanner} wired to collect matched subtrees as
 * direct `parseObject`-compatible objects in O(depth + 1 element) memory.
 *
 * @param {StreamElementsOptions} options
 * @param {StreamedElement[]} ready
 * @returns {XmlScanner}
 */
function createElementStreamScanner(options, ready) {
  const cfg = resolveObjectConfig(options)
  const matcher = compileElementMatcher(options.match)

  const stripNs = cfg.stripNamespacePrefix
  const ignoreNsDecls = cfg.ignoreNamespaceDeclarations
  const attrPrefix = cfg.attributePrefix
  const textKey = cfg.textKey
  const trimText = cfg.trimText
  const trimAttrs = cfg.trimAttributes
  const repeatingSet = cfg.repeatingSet
  const repeatingFn = cfg.repeatingFn
  const nullProto = cfg.nullPrototype

  /** @type {string[]} */
  const path = []
  let captureStartDepth = 0 // 0 = not currently capturing; >0 = 1-based depth of matched element
  /** @type {string[]} */
  const capNameStack = []
  /** @type {(Record<string, any> | undefined)[]} */
  const capObjStack = []
  /** @type {string[]} */
  const capTextStack = []

  return new XmlScanner(
    {
      onOpenTag(rawName, attributes, _selfClosing) {
        const outName = stripNs ? stripPrefix(rawName) : rawName
        path.push(outName)
        const depth = path.length

        if (depth === 1 && cfg.onRoot !== undefined) {
          /** @type {Record<string, string>} */
          const namespaces = {}
          /** @type {Record<string, string>} */
          const rootAttrs = {}
          const keys = Object.keys(attributes)
          for (let i = 0; i < keys.length; i++) {
            const k = keys[i]
            const v = attributes[k]
            if (k === 'xmlns') {
              namespaces[''] = v
            } else if (k.startsWith('xmlns:')) {
              setSafeProp(namespaces, k.slice(6), v)
            } else {
              setSafeProp(rootAttrs, k, trimAttrs ? trimXmlWhitespace(v) : v)
            }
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
          let strippedAttrSources
          const keys = Object.keys(attributes)
          for (let i = 0; i < keys.length; i++) {
            const k = keys[i]
            const isNs = k === 'xmlns' || k.startsWith('xmlns:')
            if (ignoreNsDecls && isNs) continue
            if (elemObj === undefined) elemObj = createRecord(nullProto)
            const rawVal = attributes[k]
            const outVal = trimAttrs ? trimXmlWhitespace(rawVal) : rawVal
            strippedAttrSources = setObjectAttribute(
              elemObj,
              k,
              outVal,
              attrPrefix,
              stripNs,
              strippedAttrSources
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
        if (trimText && capTextStack[top].length === 0) {
          if (isAllXmlWhitespace(text, 0, text.length)) return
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

      onCloseTag(_rawName) {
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
            if (finalText.length > 0) {
              setSafeProp(elemObj, textKey, finalText)
            }
            elemValue = elemObj
          }

          capNameStack.pop()
          capObjStack.pop()
          capTextStack.pop()

          if (depth === captureStartDepth) {
            ready.push({
              name: elemKey,
              path: path.slice(),
              value: elemValue,
            })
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
    for (let i = 0; i < ready.length; i++) {
      yield ready[i]
    }
    return
  }

  for (const chunk of source) {
    scanner.write(chunk)
    if (ready.length > 0) {
      for (let i = 0; i < ready.length; i++) {
        yield ready[i]
      }
      ready.length = 0
    }
  }
  scanner.end()
  for (let i = 0; i < ready.length; i++) {
    yield ready[i]
  }
}

/**
 * Asynchronously stream matched XML elements from an `AsyncIterable`,
 * `ReadableStream`, or sync `Iterable` of `string | Uint8Array` chunks in
 * O(depth + single matched element) memory.
 *
 * Ideal for large repeating-record documents such as CAMT.053 (`<Ntry>`) or
 * IBKR Flex (`<CashTransaction>`).
 *
 * @param {AsyncIterable<string | Uint8Array> | ReadableStream<Uint8Array | string> | Iterable<string | Uint8Array>} source
 * @param {StreamElementsOptions} options
 * @returns {AsyncGenerator<StreamedElement, void, void>}
 */
export async function* streamElements(source, options) {
  /** @type {StreamedElement[]} */
  const ready = []
  const scanner = createElementStreamScanner(options, ready)

  // Handle Web ReadableStream via reader fallback if not directly AsyncIterable.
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
          for (let i = 0; i < ready.length; i++) {
            yield ready[i]
          }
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
        for (let i = 0; i < ready.length; i++) {
          yield ready[i]
        }
        ready.length = 0
      }
    }
  } else {
    for (const chunk of /** @type {Iterable<string | Uint8Array>} */ (source)) {
      scanner.write(chunk)
      if (ready.length > 0) {
        for (let i = 0; i < ready.length; i++) {
          yield ready[i]
        }
        ready.length = 0
      }
    }
  }

  scanner.end()
  for (let i = 0; i < ready.length; i++) {
    yield ready[i]
  }
}
