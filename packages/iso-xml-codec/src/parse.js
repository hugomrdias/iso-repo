/**
 * Fast, iterative, strict XML 1.0 (Fifth Edition) lossless AST/DOM parser.
 *
 * Uses `indexOf('<')` bulk-skip scanning and an explicit heap stack (immune to
 * JS call-stack overflow), returning JSON-serializable discriminated-union nodes.
 *
 * @module
 */

import {
  isAllXmlWhitespace,
  isXmlDeclStart,
  readElementText,
  resolveInputConfig,
  scanCdata,
  scanCloseTag,
  scanComment,
  scanName,
  scanPI,
  scanTagAttributes,
  scanXmlDecl,
  skipDoctype,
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
  /** @type {ResolvedParseConfig} */
  const cfg = {
    ...resolveInputConfig(options),
    preserveComments: options.preserveComments ?? true,
    preserveProcessingInstructions:
      options.preserveProcessingInstructions ?? true,
    preserveCdata: options.preserveCdata ?? true,
    ignoreWhitespaceText: options.ignoreWhitespaceText ?? false,
    includeLocations: options.includeLocations ?? false,
    nullPrototype: options.nullPrototype ?? false,
  }
  if (isFrozen) parseConfigCache.set(options, cfg)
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

  /**
   * @param {number} offset
   */
  function bumpNodes(offset) {
    nodeCount++
    if (nodeCount > cfg.maxNodes) {
      throw xmlErrorAt(
        'ERR_XML_MAX_NODES',
        'XML document exceeds maximum node count',
        xml,
        offset
      )
    }
  }

  /**
   * @param {XmlElementNode} parent
   * @param {string} value
   * @param {number} offset
   */
  function appendText(parent, value, offset) {
    const children = parent.children
    const prev = children.length > 0 ? children[children.length - 1] : undefined
    if (prev !== undefined && prev.type === 'text' && !cfg.includeLocations) {
      prev.value += value
    } else {
      bumpNodes(offset)
      /** @type {XmlChildNode} */
      const node = cfg.includeLocations
        ? {
            type: 'text',
            value,
            loc: advanceLocationCursor(xml, offset, locCursor),
          }
        : { type: 'text', value }
      children.push(node)
    }
  }

  if (isXmlDeclStart(xml, len)) {
    const res = scanXmlDecl(xml, len)
    declaration = res.decl
    pos = res.nextPos
  }

  while (pos < len) {
    const lt = xml.indexOf('<', pos)
    if (lt === -1) {
      if (stack.length > 0) {
        throw xmlErrorAt(
          'ERR_XML_UNCLOSED_TAG',
          'Unclosed XML element',
          xml,
          pos
        )
      }
      if (!isAllXmlWhitespace(xml, pos, len)) {
        throw xmlErrorAt(
          'ERR_XML_UNEXPECTED_CONTENT',
          'Unexpected character data outside root element',
          xml,
          pos
        )
      }
      break
    }

    if (lt > pos) {
      if (stack.length === 0) {
        if (!isAllXmlWhitespace(xml, pos, lt)) {
          throw xmlErrorAt(
            'ERR_XML_UNEXPECTED_CONTENT',
            'Unexpected character data outside root element',
            xml,
            pos
          )
        }
      } else if (
        !(cfg.ignoreWhitespaceText && isAllXmlWhitespace(xml, pos, lt))
      ) {
        appendText(
          stack[stack.length - 1],
          readElementText(xml, pos, lt, cfg, budget),
          pos
        )
      }
    }

    const nextIdx = lt + 1
    if (nextIdx >= len) {
      throw xmlErrorAt(
        'ERR_XML_UNEXPECTED_EOF',
        'Unexpected end of XML input',
        xml,
        lt
      )
    }
    const c1 = xml.charCodeAt(nextIdx)

    // 1. Closing tag
    if (c1 === 47) {
      if (stack.length === 0) {
        throw xmlErrorAt(
          'ERR_XML_UNEXPECTED_CLOSE_TAG',
          'Unexpected closing tag',
          xml,
          lt
        )
      }
      pos = scanCloseTag(xml, lt, len, stack[stack.length - 1].name)
      stack.pop()
      if (cfg.namespaces) nsStack.pop()
      continue
    }

    // 2. Comment / CDATA / DOCTYPE / ENTITY
    if (c1 === 33) {
      if (xml.startsWith('<!--', lt)) {
        const res = scanComment(
          xml,
          lt + 4,
          cfg.strictChars,
          cfg.preserveComments
        )
        if (cfg.preserveComments) {
          bumpNodes(lt)
          /** @type {XmlCommentNode} */
          const comment = cfg.includeLocations
            ? {
                type: 'comment',
                value: res.value,
                loc: advanceLocationCursor(xml, lt, locCursor),
              }
            : { type: 'comment', value: res.value }
          if (stack.length > 0) stack[stack.length - 1].children.push(comment)
          else docChildren.push(comment)
        }
        pos = res.nextPos
        continue
      }

      if (xml.startsWith('<![CDATA[', lt)) {
        if (stack.length === 0) {
          throw xmlErrorAt(
            'ERR_XML_INVALID_CDATA',
            'CDATA section is not permitted outside root element',
            xml,
            lt
          )
        }
        const res = scanCdata(xml, lt + 9, cfg.strictChars)
        const parent = stack[stack.length - 1]
        if (cfg.preserveCdata) {
          bumpNodes(lt)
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
          appendText(parent, res.value, lt)
        }
        pos = res.nextPos
        continue
      }

      if (xml.startsWith('<!DOCTYPE', lt)) {
        if (stack.length > 0) {
          throw xmlErrorAt(
            cfg.allowDoctype
              ? 'ERR_XML_UNEXPECTED_CONTENT'
              : 'ERR_XML_DOCTYPE_DISALLOWED',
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
          'ERR_XML_DOCTYPE_DISALLOWED',
          'ENTITY declarations are not allowed',
          xml,
          lt
        )
      }

      throw xmlErrorAt(
        'ERR_XML_UNEXPECTED_CONTENT',
        'Invalid markup declaration',
        xml,
        lt
      )
    }

    // 3. Processing instruction
    if (c1 === 63) {
      const res = scanPI(
        xml,
        lt + 2,
        len,
        cfg.strictChars,
        cfg.preserveProcessingInstructions
      )
      if (cfg.preserveProcessingInstructions) {
        bumpNodes(lt)
        /** @type {XmlProcessingInstructionNode} */
        const pi = cfg.includeLocations
          ? {
              type: 'pi',
              target: res.target,
              value: res.value,
              loc: advanceLocationCursor(xml, lt, locCursor),
            }
          : { type: 'pi', target: res.target, value: res.value }
        if (stack.length > 0) stack[stack.length - 1].children.push(pi)
        else docChildren.push(pi)
      }
      pos = res.nextPos
      continue
    }

    // 4. Opening or self-closing tag
    if (stack.length === 0 && root !== undefined) {
      throw xmlErrorAt(
        'ERR_XML_MULTIPLE_ROOTS',
        'XML document must not contain multiple root elements',
        xml,
        lt
      )
    }
    const nameEnd = scanName(xml, nextIdx, len)
    if (nameEnd === nextIdx) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_NAME',
        'Invalid element tag name',
        xml,
        nextIdx
      )
    }
    const name = xml.slice(nextIdx, nameEnd)
    bumpNodes(lt)

    const { attributes, selfClosing, nextPos } = scanTagAttributes(
      xml,
      lt,
      nameEnd,
      len,
      cfg,
      budget,
      cfg.nullPrototype
    )

    /** @type {XmlElementNode} */
    const elem = { type: 'element', name, attributes, children: [] }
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
      if (nsInfo.namespaceUri !== undefined)
        elem.namespaceUri = nsInfo.namespaceUri
      if (selfClosing) nsStack.pop()
    }

    if (stack.length + 1 > cfg.maxDepth) {
      throw xmlErrorAt(
        'ERR_XML_MAX_DEPTH',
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
    if (!selfClosing) stack.push(elem)

    pos = nextPos
  }

  if (stack.length > 0) {
    throw xmlErrorAt('ERR_XML_UNCLOSED_TAG', 'Unclosed XML element', xml, len)
  }
  if (root === undefined) {
    throw xmlErrorAt(
      'ERR_XML_MISSING_ROOT',
      'XML document has no root element',
      xml,
      0
    )
  }

  /** @type {XmlDocumentNode} */
  const doc = { type: 'document', root, children: docChildren }
  if (declaration !== undefined) doc.declaration = declaration
  return doc
}
