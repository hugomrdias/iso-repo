/**
 * Fast, iterative, strict XML 1.0 (Fifth Edition) lossless AST/DOM parser.
 *
 * Uses `indexOf('<')` bulk-skip scanning and an explicit heap stack (immune to
 * JS call-stack overflow), returning JSON-serializable discriminated-union nodes.
 *
 * @module
 */

import { ASCII_FLAGS, FLAG_WS, isXmlWhitespace } from './chars.js'
import {
  createRecord,
  isAllXmlWhitespace,
  readAttributeValue,
  readElementText,
  resolveInputConfig,
  scanCdata,
  scanComment,
  scanName,
  scanPI,
  scanXmlDecl,
  setSafeProp,
  skipDoctype,
  skipWs,
  validateAndPushNamespaceScope,
} from './core.js'
import { advanceLocationCursor, xmlErrorAt } from './errors.js'
import { decodeXmlInput } from './utf8.js'

/**
 * @import {
 *   ParseOptions,
 *   XmlChildNode,
 *   XmlCommentNode,
 *   XmlDeclaration,
 *   XmlDocumentNode,
 *   XmlElementNode,
 *   XmlProcessingInstructionNode,
 * } from './types.js'
 * @import { EntityBudget, ResolvedInputConfig } from './core.js'
 */

/**
 * @typedef {ResolvedInputConfig & {
 *   preserveComments: boolean,
 *   preserveProcessingInstructions: boolean,
 *   preserveCdata: boolean,
 *   ignoreWhitespaceText: boolean,
 *   includeLocations: boolean,
 *   nullPrototype: boolean,
 * }} ResolvedParseConfig
 */

/** @type {ResolvedParseConfig} */
const DEFAULT_PARSE_CONFIG = {
  ...resolveInputConfig(undefined),
  preserveComments: true,
  preserveProcessingInstructions: true,
  preserveCdata: true,
  ignoreWhitespaceText: false,
  includeLocations: false,
  nullPrototype: false,
}

/** @type {WeakMap<ParseOptions, ResolvedParseConfig>} */
const parseConfigCache = new WeakMap()

/**
 * @param {ParseOptions | undefined} options
 * @returns {ResolvedParseConfig}
 */
function resolveParseConfig(options) {
  if (options === undefined) return DEFAULT_PARSE_CONFIG
  const isFrozen = Object.isFrozen(options)
  if (isFrozen) {
    const cached = parseConfigCache.get(options)
    if (cached !== undefined) return cached
  }
  const base = resolveInputConfig(options)
  /** @type {ResolvedParseConfig} */
  const cfg = {
    ...base,
    preserveComments: options.preserveComments ?? true,
    preserveProcessingInstructions:
      options.preserveProcessingInstructions ?? true,
    preserveCdata: options.preserveCdata ?? true,
    ignoreWhitespaceText: options.ignoreWhitespaceText ?? false,
    includeLocations: options.includeLocations ?? false,
    nullPrototype: options.nullPrototype ?? false,
  }
  if (isFrozen) {
    parseConfigCache.set(options, cfg)
  }
  return cfg
}

/**
 * Parse an XML 1.0 document (`string` or UTF-8/UTF-16 `Uint8Array`) into a
 * lossless AST ({@link XmlDocumentNode}).
 *
 * @param {string | Uint8Array} input
 * @param {ParseOptions} [options]
 * @returns {XmlDocumentNode}
 */
export function parse(input, options) {
  const cfg = resolveParseConfig(options)
  const { xml } = decodeXmlInput(input, cfg.maxBytes)
  const len = xml.length

  /** @type {EntityBudget} */
  const budget = { expansions: 0, expandedChars: 0 }

  /** @type {XmlDeclaration | undefined} */
  let declaration
  /** @type {XmlElementNode | undefined} */
  let root
  /** @type {(XmlElementNode | XmlCommentNode | XmlProcessingInstructionNode)[]} */
  const docChildren = []

  /** @type {XmlElementNode[]} */
  const stack = []
  /** @type {Map<string, string>[]} */
  const nsStack = []

  let pos = 0
  let seenDoctype = false
  let nodeCount = 0
  const locCursor = { offset: 0, line: 1, column: 1 }

  // Optional XML declaration at offset 0 (after BOM).
  if (
    len >= 6 &&
    xml.charCodeAt(0) === 60 &&
    xml.charCodeAt(1) === 63 &&
    xml.charCodeAt(2) === 120 &&
    xml.charCodeAt(3) === 109 &&
    xml.charCodeAt(4) === 108 &&
    (isXmlWhitespace(xml.charCodeAt(5)) || xml.charCodeAt(5) === 63)
  ) {
    const res = scanXmlDecl(xml, len)
    declaration = res.decl
    pos = res.nextPos
  }

  while (pos < len) {
    const lt = xml.indexOf('<', pos)
    if (lt === -1) {
      // Trailing content after last tag: must be whitespace only and outside elements.
      if (stack.length > 0) {
        throw xmlErrorAt('unclosed-tag', 'Unclosed XML element', xml, pos)
      }
      if (!isAllXmlWhitespace(xml, pos, len)) {
        throw xmlErrorAt(
          'unexpected-content',
          'Unexpected character data outside root element',
          xml,
          pos
        )
      }
      break
    }

    // Handle text between pos and lt.
    if (lt > pos) {
      if (stack.length === 0) {
        if (!isAllXmlWhitespace(xml, pos, lt)) {
          throw xmlErrorAt(
            'unexpected-content',
            'Unexpected character data outside root element',
            xml,
            pos
          )
        }
      } else if (
        !(cfg.ignoreWhitespaceText && isAllXmlWhitespace(xml, pos, lt))
      ) {
        const textVal = readElementText(xml, pos, lt, cfg, budget)
        const parent = stack[stack.length - 1]
        const children = parent.children
        const prev =
          children.length > 0 ? children[children.length - 1] : undefined
        if (
          prev !== undefined &&
          prev.type === 'text' &&
          !cfg.includeLocations
        ) {
          prev.value += textVal
        } else {
          nodeCount++
          if (nodeCount > cfg.maxNodes) {
            throw xmlErrorAt(
              'max-nodes',
              'XML document exceeds maximum node count',
              xml,
              pos
            )
          }
          /** @type {XmlChildNode} */
          const node = cfg.includeLocations
            ? {
                type: 'text',
                value: textVal,
                loc: advanceLocationCursor(xml, pos, locCursor),
              }
            : { type: 'text', value: textVal }
          children.push(node)
        }
      }
    }

    // Now at '<' (index lt).
    const nextIdx = lt + 1
    if (nextIdx >= len) {
      throw xmlErrorAt('unexpected-eof', 'Unexpected end of XML input', xml, lt)
    }
    const c1 = xml.charCodeAt(nextIdx)

    // 1. Closing tag: </name>
    if (c1 === 47) {
      if (stack.length === 0) {
        throw xmlErrorAt(
          'unexpected-close-tag',
          'Unexpected closing tag',
          xml,
          lt
        )
      }
      const expected = stack[stack.length - 1].name
      const nameStart = lt + 2
      const expectedEnd = nameStart + expected.length

      // Fast path: match expected tag name directly without slicing.
      let afterName = expectedEnd
      if (
        expectedEnd <= len &&
        xml.startsWith(expected, nameStart) &&
        (expectedEnd === len ||
          xml.charCodeAt(expectedEnd) === 62 ||
          isXmlWhitespace(xml.charCodeAt(expectedEnd)))
      ) {
        // Matched expected tag name.
      } else {
        const nameEnd = scanName(xml, nameStart, len)
        if (nameEnd === nameStart) {
          throw xmlErrorAt(
            'invalid-name',
            'Invalid closing tag name',
            xml,
            nameStart
          )
        }
        throw xmlErrorAt('mismatched-tag', 'Mismatched closing tag', xml, lt)
      }

      afterName = skipWs(xml, afterName, len)
      if (afterName >= len || xml.charCodeAt(afterName) !== 62) {
        throw xmlErrorAt(
          'unclosed-tag',
          'Expected ">" at end of closing tag',
          xml,
          afterName
        )
      }

      stack.pop()
      if (cfg.namespaces) nsStack.pop()
      pos = afterName + 1
      continue
    }

    // 2. Markup declaration / comment / CDATA: <! ...
    if (c1 === 33) {
      if (xml.startsWith('<!--', lt)) {
        const res = scanComment(
          xml,
          lt + 4,
          cfg.strictChars,
          cfg.preserveComments
        )
        if (cfg.preserveComments) {
          nodeCount++
          if (nodeCount > cfg.maxNodes) {
            throw xmlErrorAt(
              'max-nodes',
              'XML document exceeds maximum node count',
              xml,
              lt
            )
          }
          /** @type {XmlCommentNode} */
          const comment = cfg.includeLocations
            ? {
                type: 'comment',
                value: res.value,
                loc: advanceLocationCursor(xml, lt, locCursor),
              }
            : { type: 'comment', value: res.value }
          if (stack.length > 0) {
            stack[stack.length - 1].children.push(comment)
          } else {
            docChildren.push(comment)
          }
        }
        pos = res.nextPos
        continue
      }

      if (xml.startsWith('<![CDATA[', lt)) {
        if (stack.length === 0) {
          throw xmlErrorAt(
            'invalid-cdata',
            'CDATA section is not permitted outside root element',
            xml,
            lt
          )
        }
        const res = scanCdata(xml, lt + 9, cfg.strictChars)
        const parent = stack[stack.length - 1]
        if (cfg.preserveCdata) {
          nodeCount++
          if (nodeCount > cfg.maxNodes) {
            throw xmlErrorAt(
              'max-nodes',
              'XML document exceeds maximum node count',
              xml,
              lt
            )
          }
          parent.children.push(
            cfg.includeLocations
              ? {
                  type: 'cdata',
                  value: res.value,
                  loc: advanceLocationCursor(xml, lt, locCursor),
                }
              : { type: 'cdata', value: res.value }
          )
        } else {
          const children = parent.children
          const prev =
            children.length > 0 ? children[children.length - 1] : undefined
          if (
            prev !== undefined &&
            prev.type === 'text' &&
            !cfg.includeLocations
          ) {
            prev.value += res.value
          } else {
            nodeCount++
            if (nodeCount > cfg.maxNodes) {
              throw xmlErrorAt(
                'max-nodes',
                'XML document exceeds maximum node count',
                xml,
                lt
              )
            }
            children.push(
              cfg.includeLocations
                ? {
                    type: 'text',
                    value: res.value,
                    loc: advanceLocationCursor(xml, lt, locCursor),
                  }
                : { type: 'text', value: res.value }
            )
          }
        }
        pos = res.nextPos
        continue
      }

      if (xml.startsWith('<!DOCTYPE', lt)) {
        if (stack.length > 0) {
          throw xmlErrorAt(
            cfg.allowDoctype ? 'unexpected-content' : 'doctype-disallowed',
            cfg.allowDoctype
              ? 'DOCTYPE declaration is not permitted inside an element'
              : 'DOCTYPE declarations are not allowed',
            xml,
            lt
          )
        }
        pos = skipDoctype(
          xml,
          lt,
          len,
          cfg.allowDoctype,
          seenDoctype,
          root !== undefined,
          cfg.strictChars
        )
        seenDoctype = true
        continue
      }

      if (xml.startsWith('<!ENTITY', lt)) {
        throw xmlErrorAt(
          'doctype-disallowed',
          'ENTITY declarations are not allowed',
          xml,
          lt
        )
      }

      throw xmlErrorAt(
        'unexpected-content',
        'Invalid markup declaration',
        xml,
        lt
      )
    }

    // 3. Processing instruction: <?target ...?>
    if (c1 === 63) {
      const res = scanPI(
        xml,
        lt + 2,
        len,
        cfg.strictChars,
        cfg.preserveProcessingInstructions
      )
      if (cfg.preserveProcessingInstructions) {
        nodeCount++
        if (nodeCount > cfg.maxNodes) {
          throw xmlErrorAt(
            'max-nodes',
            'XML document exceeds maximum node count',
            xml,
            lt
          )
        }
        /** @type {XmlProcessingInstructionNode} */
        const pi = cfg.includeLocations
          ? {
              type: 'pi',
              target: res.target,
              value: res.value,
              loc: advanceLocationCursor(xml, lt, locCursor),
            }
          : { type: 'pi', target: res.target, value: res.value }
        if (stack.length > 0) {
          stack[stack.length - 1].children.push(pi)
        } else {
          docChildren.push(pi)
        }
      }
      pos = res.nextPos
      continue
    }

    // 4. Opening or self-closing element tag: <name ...> or <name .../>
    if (stack.length === 0 && root !== undefined) {
      throw xmlErrorAt(
        'multiple-roots',
        'XML document must not contain multiple root elements',
        xml,
        lt
      )
    }

    const nameEnd = scanName(xml, nextIdx, len)
    if (nameEnd === nextIdx) {
      throw xmlErrorAt('invalid-name', 'Invalid element tag name', xml, nextIdx)
    }
    const name = xml.slice(nextIdx, nameEnd)

    nodeCount++
    if (nodeCount > cfg.maxNodes) {
      throw xmlErrorAt(
        'max-nodes',
        'XML document exceeds maximum node count',
        xml,
        lt
      )
    }

    /** @type {Record<string, string>} */
    const attributes = createRecord(cfg.nullPrototype)
    let attrCount = 0
    let cur = nameEnd
    let selfClosing = false
    let tagClosed = false

    while (cur < len) {
      const ch = xml.charCodeAt(cur)
      if (ch === 62) {
        cur++
        tagClosed = true
        break
      }
      if (ch === 47) {
        if (cur + 1 >= len || xml.charCodeAt(cur + 1) !== 62) {
          throw xmlErrorAt(
            'unclosed-tag',
            'Expected ">" after "/" in self-closing tag',
            xml,
            cur
          )
        }
        selfClosing = true
        tagClosed = true
        cur += 2
        break
      }
      if (ch >= 128 || (ASCII_FLAGS[ch] & FLAG_WS) === 0) {
        throw xmlErrorAt(
          'invalid-attribute',
          'Expected whitespace before attribute name',
          xml,
          cur
        )
      }

      cur = skipWs(xml, cur + 1, len)
      if (cur >= len) {
        throw xmlErrorAt('unclosed-tag', 'Unterminated start tag', xml, lt)
      }
      const next = xml.charCodeAt(cur)
      if (next === 62) {
        cur++
        tagClosed = true
        break
      }
      if (next === 47) {
        if (cur + 1 >= len || xml.charCodeAt(cur + 1) !== 62) {
          throw xmlErrorAt(
            'unclosed-tag',
            'Expected ">" after "/" in self-closing tag',
            xml,
            cur
          )
        }
        selfClosing = true
        tagClosed = true
        cur += 2
        break
      }

      const attrNameEnd = scanName(xml, cur, len)
      if (attrNameEnd === cur) {
        throw xmlErrorAt('invalid-name', 'Invalid attribute name', xml, cur)
      }
      const attrName = xml.slice(cur, attrNameEnd)
      if (Object.hasOwn(attributes, attrName)) {
        throw xmlErrorAt(
          'duplicate-attribute',
          'Duplicate attribute name',
          xml,
          cur
        )
      }
      attrCount++
      if (attrCount > cfg.maxAttributes) {
        throw xmlErrorAt(
          'max-attributes',
          'Element exceeds maximum attribute count',
          xml,
          cur
        )
      }

      cur = skipWs(xml, attrNameEnd, len)
      if (cur >= len || xml.charCodeAt(cur) !== 61) {
        throw xmlErrorAt(
          'invalid-attribute',
          'Expected "=" after attribute name',
          xml,
          cur
        )
      }
      cur = skipWs(xml, cur + 1, len)
      if (cur >= len) {
        throw xmlErrorAt(
          'invalid-attribute',
          'Missing attribute value',
          xml,
          cur
        )
      }
      const quote = xml.charCodeAt(cur)
      if (quote !== 34 && quote !== 39) {
        throw xmlErrorAt(
          'invalid-attribute',
          'Attribute value must be quoted',
          xml,
          cur
        )
      }
      const attrVal = readAttributeValue(xml, cur + 1, len, quote, cfg, budget)
      setSafeProp(attributes, attrName, attrVal.value)
      cur = attrVal.nextPos
    }

    if (!tagClosed) {
      throw xmlErrorAt('unclosed-tag', 'Unterminated start tag', xml, lt)
    }

    /** @type {XmlElementNode} */
    const elem = {
      type: 'element',
      name,
      attributes,
      children: [],
    }
    if (cfg.includeLocations) {
      elem.loc = advanceLocationCursor(xml, lt, locCursor)
    }

    if (cfg.namespaces) {
      const nsInfo = validateAndPushNamespaceScope(
        name,
        attributes,
        nsStack,
        xml,
        lt
      )
      if (nsInfo.prefix !== '') elem.prefix = nsInfo.prefix
      elem.localName = nsInfo.localName
      if (nsInfo.namespaceUri !== undefined) {
        elem.namespaceUri = nsInfo.namespaceUri
      }
      if (selfClosing) nsStack.pop()
    }

    if (stack.length + 1 > cfg.maxDepth) {
      throw xmlErrorAt(
        'max-depth',
        'XML nesting exceeds maximum depth',
        xml,
        lt
      )
    }

    if (stack.length === 0) {
      root = elem
      docChildren.push(elem)
    } else {
      stack[stack.length - 1].children.push(elem)
    }

    if (!selfClosing) {
      stack.push(elem)
    }

    pos = cur
  }

  if (stack.length > 0) {
    throw xmlErrorAt('unclosed-tag', 'Unclosed XML element', xml, len)
  }
  if (root === undefined) {
    throw xmlErrorAt('missing-root', 'XML document has no root element', xml, 0)
  }

  /** @type {XmlDocumentNode} */
  const doc = {
    type: 'document',
    root,
    children: docChildren,
  }
  if (declaration !== undefined) {
    doc.declaration = declaration
  }
  return doc
}
