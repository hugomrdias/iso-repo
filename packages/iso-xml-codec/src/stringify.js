/**
 * Iterative XML 1.0 serializer (`stringify`, `stringifyObject`) and streaming
 * imperative builder (`XmlWriter`).
 *
 * Strictly validates XML 1.0 names and characters by default, escapes text and
 * attributes safely, splits `]]>` inside CDATA sections, and never recurses on
 * the JS call stack.
 *
 * @module
 */

import {
  findInvalidXmlChar,
  isValidEncodingName,
  isValidXmlName,
} from './chars.js'
import { DEFAULT_MAX_DEPTH, validateLimit } from './core.js'
import { escapeXml, escapeXmlAttr } from './entities-xml.js'
import { XmlError } from './errors.js'
import { encodeUtf8 } from './utf8.js'

/**
 * @import {
 *   StringifyObjectOptions,
 *   StringifyOptions,
 *   XmlChildNode,
 *   XmlDeclaration,
 *   XmlDocumentNode,
 *   XmlElementNode,
 *   XmlWriterOptions,
 * } from './types.js'
 */

/** @typedef {{ kind: number, node?: XmlChildNode, name?: string, depth: number, inline: boolean }} AstTask */
/** @typedef {{ kind: number, name: string, value?: unknown, depth: number, inline: boolean }} ObjTask */

/**
 * @param {StringifyOptions | XmlWriterOptions | undefined} options
 */
function resolveCommonOptions(options) {
  const rawIndent = options?.indent
  let indent = ''
  if (typeof rawIndent === 'string') {
    indent = rawIndent
  } else if (
    typeof rawIndent === 'number' &&
    Number.isSafeInteger(rawIndent) &&
    rawIndent > 0
  ) {
    indent = ' '.repeat(rawIndent)
  } else if (
    rawIndent !== undefined &&
    rawIndent !== false &&
    rawIndent !== 0
  ) {
    throw new XmlError(
      'ERR_XML_INVALID_OPTIONS',
      'indent must be a string, positive integer, or false'
    )
  }
  return {
    indent,
    newline: options?.newline ?? '\n',
    sortAttributes: options?.sortAttributes ?? false,
    strict: options?.strict ?? true,
    maxDepth: validateLimit(options?.maxDepth, DEFAULT_MAX_DEPTH, 'maxDepth'),
  }
}

/**
 * @param {string} str
 * @param {boolean} strict
 */
function assertValidChars(str, strict) {
  if (!strict) return
  const bad = findInvalidXmlChar(str)
  if (bad !== -1) {
    throw new XmlError(
      'ERR_XML_SERIALIZATION_ERROR',
      'String contains a character disallowed in XML 1.0',
      { offset: bad }
    )
  }
}

/**
 * @param {string} name
 * @param {boolean} strict
 * @param {string} kind
 */
function assertValidName(name, strict, kind) {
  if (strict && !isValidXmlName(name)) {
    throw new XmlError(
      'ERR_XML_SERIALIZATION_ERROR',
      `Invalid XML ${kind} name`
    )
  }
}

/**
 * @param {XmlDeclaration} decl
 * @param {boolean} strict
 * @returns {string}
 */
function formatDeclaration(decl, strict) {
  const version = decl.version ?? '1.0'
  if (strict && version !== '1.0') {
    throw new XmlError(
      'ERR_XML_SERIALIZATION_ERROR',
      'Unsupported XML declaration version'
    )
  }
  let out = `<?xml version="${version}"`
  if (decl.encoding !== undefined) {
    if (strict && !isValidEncodingName(decl.encoding)) {
      throw new XmlError(
        'ERR_XML_SERIALIZATION_ERROR',
        'Invalid encoding name in XML declaration'
      )
    }
    out += ` encoding="${decl.encoding}"`
  }
  if (decl.standalone !== undefined) {
    if (strict && decl.standalone !== 'yes' && decl.standalone !== 'no') {
      throw new XmlError(
        'ERR_XML_SERIALIZATION_ERROR',
        'Invalid standalone value in XML declaration'
      )
    }
    out += ` standalone="${decl.standalone}"`
  }
  return `${out}?>`
}

/**
 * @param {Record<string, string> | undefined} attributes
 * @param {boolean} sortAttributes
 * @param {boolean} strict
 * @returns {string}
 */
function formatAttributes(attributes, sortAttributes, strict) {
  if (attributes === undefined) return ''
  const keys = Object.keys(attributes)
  if (keys.length === 0) return ''
  if (sortAttributes && keys.length > 1) keys.sort()
  let out = ''
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    const v = attributes[k]
    if (v === undefined) continue
    assertValidName(k, strict, 'attribute')
    const strVal = String(v)
    assertValidChars(strVal, strict)
    out += ` ${k}="${escapeXmlAttr(strVal, '"')}"`
  }
  return out
}

/**
 * @param {string} value
 * @param {boolean} strict
 * @returns {string}
 */
function formatCdata(value, strict) {
  assertValidChars(value, strict)
  return value.indexOf(']]>') === -1
    ? `<![CDATA[${value}]]>`
    : `<![CDATA[${value.replaceAll(']]>', ']]]]><![CDATA[>')}]]>`
}

/**
 * @param {string} value
 * @param {boolean} strict
 * @returns {string}
 */
function formatComment(value, strict) {
  assertValidChars(value, strict)
  if (strict && (value.indexOf('--') !== -1 || value.endsWith('-'))) {
    throw new XmlError(
      'ERR_XML_SERIALIZATION_ERROR',
      'XML comment cannot contain "--" or end with "-"'
    )
  }
  return `<!--${value}-->`
}

/**
 * @param {string} target
 * @param {string} value
 * @param {boolean} strict
 * @returns {string}
 */
function formatPI(target, value, strict) {
  assertValidName(target, strict, 'processing instruction target')
  if (strict && target.length === 3 && target.toLowerCase() === 'xml') {
    throw new XmlError(
      'ERR_XML_SERIALIZATION_ERROR',
      'Processing instruction target "xml" is reserved'
    )
  }
  if (value.length === 0) return `<?${target}?>`
  assertValidChars(value, strict)
  if (strict && value.indexOf('?>') !== -1) {
    throw new XmlError(
      'ERR_XML_SERIALIZATION_ERROR',
      'Processing instruction value cannot contain "?>"'
    )
  }
  return `<?${target} ${value}?>`
}

/**
 * Imperative, streaming XML 1.0 writer.
 */
export class XmlWriter {
  /** @type {string} */
  #indent
  /** @type {string} */
  #newline
  /** @type {boolean} */
  #sortAttributes
  /** @type {boolean} */
  #strict
  /** @type {number} */
  #maxDepth
  /** @type {((chunk: string) => void) | undefined} */
  #onChunk

  /** @type {string[]} */
  #chunks = []
  /** @type {string[]} */
  #stack = []
  /** @type {boolean[]} */
  #hasElem = []
  /** @type {boolean[]} */
  #hasText = []
  /** @type {boolean} */
  #hasOutput = false

  /**
   * @param {XmlWriterOptions} [options]
   */
  constructor(options) {
    const cfg = resolveCommonOptions(options)
    this.#indent = cfg.indent
    this.#newline = cfg.newline
    this.#sortAttributes = cfg.sortAttributes
    this.#strict = cfg.strict
    this.#maxDepth = cfg.maxDepth
    this.#onChunk = options?.onChunk
  }

  /** @param {string} str */
  #emit(str) {
    if (str.length === 0) return
    this.#hasOutput = true
    if (this.#onChunk === undefined) this.#chunks.push(str)
    else this.#onChunk(str)
  }

  #emitBlockIndent() {
    if (this.#indent.length === 0) return
    const depth = this.#stack.length
    if (depth > 0) {
      if (!this.#hasText[depth - 1]) {
        this.#emit(this.#newline + this.#indent.repeat(depth))
      }
    } else if (this.#hasOutput) {
      this.#emit(this.#newline)
    }
  }

  /**
   * @param {XmlDeclaration} [decl]
   * @returns {this}
   */
  declaration(decl = { version: '1.0', encoding: 'UTF-8' }) {
    if (this.#hasOutput) {
      throw new XmlError(
        'ERR_XML_SERIALIZATION_ERROR',
        'XML declaration must be written at the start of the document'
      )
    }
    this.#emit(formatDeclaration(decl, this.#strict))
    return this
  }

  /**
   * @param {string} name
   * @param {Record<string, string>} [attributes]
   * @returns {this}
   */
  open(name, attributes) {
    assertValidName(name, this.#strict, 'element')
    if (this.#stack.length + 1 > this.#maxDepth) {
      throw new XmlError(
        'ERR_XML_MAX_DEPTH',
        'XML output exceeds maximum nesting depth'
      )
    }
    if (this.#stack.length > 0) this.#hasElem[this.#stack.length - 1] = true
    this.#emitBlockIndent()
    const attrs = formatAttributes(
      attributes,
      this.#sortAttributes,
      this.#strict
    )
    this.#emit(`<${name}${attrs}>`)
    this.#stack.push(name)
    this.#hasElem.push(false)
    this.#hasText.push(false)
    return this
  }

  /**
   * @param {string} name
   * @param {Record<string, string>} [attributes]
   * @returns {this}
   */
  empty(name, attributes) {
    assertValidName(name, this.#strict, 'element')
    if (this.#stack.length + 1 > this.#maxDepth) {
      throw new XmlError(
        'ERR_XML_MAX_DEPTH',
        'XML output exceeds maximum nesting depth'
      )
    }
    if (this.#stack.length > 0) this.#hasElem[this.#stack.length - 1] = true
    this.#emitBlockIndent()
    const attrs = formatAttributes(
      attributes,
      this.#sortAttributes,
      this.#strict
    )
    this.#emit(`<${name}${attrs}/>`)
    return this
  }

  /** @param {string} value */
  text(value) {
    assertValidChars(value, this.#strict)
    if (this.#stack.length > 0) this.#hasText[this.#stack.length - 1] = true
    this.#emit(escapeXml(value))
    return this
  }

  /** @param {string} value */
  cdata(value) {
    if (this.#stack.length > 0) this.#hasText[this.#stack.length - 1] = true
    this.#emit(formatCdata(value, this.#strict))
    return this
  }

  /** @param {string} value */
  comment(value) {
    if (this.#stack.length > 0) this.#hasElem[this.#stack.length - 1] = true
    this.#emitBlockIndent()
    this.#emit(formatComment(value, this.#strict))
    return this
  }

  /**
   * @param {string} target
   * @param {string} [value='']
   */
  pi(target, value = '') {
    if (this.#stack.length > 0) this.#hasElem[this.#stack.length - 1] = true
    this.#emitBlockIndent()
    this.#emit(formatPI(target, value, this.#strict))
    return this
  }

  close() {
    if (this.#stack.length === 0) {
      throw new XmlError(
        'ERR_XML_SERIALIZATION_ERROR',
        'No open XML element to close'
      )
    }
    const name = /** @type {string} */ (this.#stack.pop())
    const hadElem = /** @type {boolean} */ (this.#hasElem.pop())
    const hadText = /** @type {boolean} */ (this.#hasText.pop())
    if (this.#indent.length > 0 && hadElem && !hadText) {
      this.#emit(this.#newline + this.#indent.repeat(this.#stack.length))
    }
    this.#emit(`</${name}>`)
    return this
  }

  flush() {
    while (this.#stack.length > 0) this.close()
    return this
  }

  toString() {
    return this.#chunks.join('')
  }

  toBytes() {
    return encodeUtf8(this.toString())
  }
}

/**
 * Serialize an XML AST ({@link XmlDocumentNode} or {@link XmlChildNode}) into
 * a well-formed XML 1.0 string iteratively.
 *
 * @param {XmlDocumentNode | XmlChildNode} node
 * @param {StringifyOptions} [options]
 * @returns {string}
 */
export function stringify(node, options) {
  const { indent, newline, sortAttributes, strict, maxDepth } =
    resolveCommonOptions(options)
  const selfCloseEmpty = options?.selfCloseEmpty ?? true

  /** @type {string[]} */
  const parts = []
  /** @type {AstTask[]} */
  const stack = []

  if (node.type === 'document') {
    const optDecl = options?.declaration
    const decl =
      optDecl === true
        ? (node.declaration ?? { version: '1.0', encoding: 'UTF-8' })
        : optDecl === false
          ? undefined
          : (optDecl ?? node.declaration)
    if (decl !== undefined) parts.push(formatDeclaration(decl, strict))
    const topNodes =
      node.children !== undefined && node.children.length > 0
        ? node.children
        : [node.root]
    for (let i = topNodes.length - 1; i >= 0; i--) {
      stack.push({ kind: 0, node: topNodes[i], depth: 0, inline: false })
    }
  } else {
    if (options?.declaration !== undefined && options.declaration !== false) {
      const decl =
        options.declaration === true
          ? { version: '1.0', encoding: 'UTF-8' }
          : options.declaration
      parts.push(formatDeclaration(decl, strict))
    }
    stack.push({ kind: 0, node, depth: 0, inline: false })
  }

  while (stack.length > 0) {
    const task = /** @type {AstTask} */ (stack.pop())
    if (task.kind === 1) {
      if (indent.length > 0 && !task.inline) {
        parts.push(newline + indent.repeat(task.depth))
      }
      parts.push(`</${task.name}>`)
      continue
    }

    const cur = /** @type {XmlChildNode} */ (task.node)
    if (cur.type === 'text') {
      assertValidChars(cur.value, strict)
      parts.push(escapeXml(cur.value))
      continue
    }
    if (cur.type === 'cdata') {
      parts.push(formatCdata(cur.value, strict))
      continue
    }
    if (cur.type === 'comment' || cur.type === 'pi') {
      if (indent.length > 0 && !task.inline && parts.length > 0) {
        parts.push(newline + indent.repeat(task.depth))
      }
      parts.push(
        cur.type === 'comment'
          ? formatComment(cur.value, strict)
          : formatPI(cur.target, cur.value, strict)
      )
      continue
    }

    const elem = /** @type {XmlElementNode} */ (cur)
    if (task.depth + 1 > maxDepth) {
      throw new XmlError(
        'ERR_XML_MAX_DEPTH',
        'XML output exceeds maximum nesting depth'
      )
    }
    assertValidName(elem.name, strict, 'element')
    if (indent.length > 0 && !task.inline && parts.length > 0) {
      parts.push(newline + indent.repeat(task.depth))
    }

    const attrs = formatAttributes(elem.attributes, sortAttributes, strict)
    const children = elem.children
    if (children.length === 0) {
      parts.push(
        selfCloseEmpty
          ? `<${elem.name}${attrs}/>`
          : `<${elem.name}${attrs}></${elem.name}>`
      )
      continue
    }

    parts.push(`<${elem.name}${attrs}>`)
    let childInline = task.inline
    if (!childInline) {
      for (let i = 0; i < children.length; i++) {
        const t = children[i].type
        if (t === 'text' || t === 'cdata') {
          childInline = true
          break
        }
      }
    }
    stack.push({
      kind: 1,
      name: elem.name,
      depth: task.depth,
      inline: childInline,
    })
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({
        kind: 0,
        node: children[i],
        depth: task.depth + 1,
        inline: childInline,
      })
    }
  }

  return parts.join('')
}

/**
 * Serialize a plain JS object (in `parseObject` shape) into a well-formed XML
 * 1.0 string iteratively.
 *
 * @param {Record<string, unknown>} obj
 * @param {StringifyObjectOptions} [options]
 * @returns {string}
 */
export function stringifyObject(obj, options) {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    throw new XmlError(
      'ERR_XML_SERIALIZATION_ERROR',
      'stringifyObject expects a plain object with a single root element key'
    )
  }
  const { indent, newline, sortAttributes, strict, maxDepth } =
    resolveCommonOptions(options)
  const selfCloseEmpty = options?.selfCloseEmpty ?? true
  const attrPrefix = options?.attributePrefix ?? '@_'
  const textKey = options?.textKey ?? '#text'
  const cdataKey = options?.cdataKey ?? '#cdata'
  const commentKey = options?.commentKey ?? '#comment'

  const rootKeys = Object.keys(obj)
  if (rootKeys.length !== 1) {
    throw new XmlError(
      'ERR_XML_SERIALIZATION_ERROR',
      'stringifyObject root object must have exactly one element key'
    )
  }

  /** @type {string[]} */
  const parts = []
  if (options?.declaration !== undefined && options.declaration !== false) {
    const decl =
      options.declaration === true
        ? { version: '1.0', encoding: 'UTF-8' }
        : options.declaration
    parts.push(formatDeclaration(decl, strict))
  }

  /** @type {ObjTask[]} */
  const stack = [
    {
      kind: 0,
      name: rootKeys[0],
      value: obj[rootKeys[0]],
      depth: 0,
      inline: false,
    },
  ]

  while (stack.length > 0) {
    const task = /** @type {ObjTask} */ (stack.pop())
    if (task.kind === 1) {
      if (indent.length > 0 && !task.inline) {
        parts.push(newline + indent.repeat(task.depth))
      }
      parts.push(`</${task.name}>`)
      continue
    }
    if (task.kind === 2) {
      if (task.name === 'comment') {
        if (indent.length > 0 && !task.inline && parts.length > 0) {
          parts.push(newline + indent.repeat(task.depth))
        }
        parts.push(formatComment(String(task.value), strict))
      } else if (task.name === 'cdata') {
        parts.push(formatCdata(String(task.value), strict))
      } else {
        const strVal = String(task.value)
        assertValidChars(strVal, strict)
        parts.push(escapeXml(strVal))
      }
      continue
    }

    const { name, value: val } = task
    if (Array.isArray(val)) {
      if (task.depth === 0) {
        throw new XmlError(
          'ERR_XML_SERIALIZATION_ERROR',
          'Root element cannot be an array'
        )
      }
      for (let i = val.length - 1; i >= 0; i--) {
        stack.push({
          kind: 0,
          name,
          value: val[i],
          depth: task.depth,
          inline: task.inline,
        })
      }
      continue
    }

    if (task.depth + 1 > maxDepth) {
      throw new XmlError(
        'ERR_XML_MAX_DEPTH',
        'XML output exceeds maximum nesting depth'
      )
    }
    assertValidName(name, strict, 'element')
    if (indent.length > 0 && !task.inline && parts.length > 0) {
      parts.push(newline + indent.repeat(task.depth))
    }

    if (val === undefined || val === null || val === '') {
      parts.push(selfCloseEmpty ? `<${name}/>` : `<${name}></${name}>`)
      continue
    }
    if (typeof val !== 'object') {
      const strVal = String(val)
      assertValidChars(strVal, strict)
      parts.push(`<${name}>${escapeXml(strVal)}</${name}>`)
      continue
    }

    const rec = /** @type {Record<string, unknown>} */ (val)
    const keys = Object.keys(rec)
    /** @type {Record<string, string> | undefined} */
    let attrs
    /** @type {{ kind: number, name: string, value: unknown }[]} */
    const childEntries = []
    let hasInlineText = false

    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const v = rec[k]
      if (v === undefined) continue
      if (attrPrefix.length > 0 && k.startsWith(attrPrefix)) {
        if (attrs === undefined) attrs = Object.create(null)
        const attrMap = /** @type {Record<string, string>} */ (attrs)
        attrMap[k.slice(attrPrefix.length)] = String(v)
      } else if (k === textKey) {
        hasInlineText = true
        childEntries.push({ kind: 2, name: 'text', value: v })
      } else if (k === cdataKey) {
        hasInlineText = true
        childEntries.push({ kind: 2, name: 'cdata', value: v })
      } else if (k === commentKey) {
        childEntries.push({ kind: 2, name: 'comment', value: v })
      } else {
        childEntries.push({ kind: 0, name: k, value: v })
      }
    }

    const attrStr = formatAttributes(attrs, sortAttributes, strict)
    if (childEntries.length === 0) {
      parts.push(
        selfCloseEmpty
          ? `<${name}${attrStr}/>`
          : `<${name}${attrStr}></${name}>`
      )
      continue
    }

    parts.push(`<${name}${attrStr}>`)
    const childInline = task.inline || hasInlineText
    stack.push({ kind: 1, name, depth: task.depth, inline: childInline })
    for (let i = childEntries.length - 1; i >= 0; i--) {
      const entry = childEntries[i]
      stack.push({
        kind: entry.kind,
        name: entry.name,
        value: entry.value,
        depth: task.depth + 1,
        inline: childInline,
      })
    }
  }

  return parts.join('')
}
