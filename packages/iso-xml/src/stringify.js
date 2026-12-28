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

/**
 * @param {string | number | false | undefined} indent
 * @returns {string}
 */
function resolveIndent(indent) {
  if (
    indent === undefined ||
    indent === false ||
    indent === '' ||
    indent === 0
  ) {
    return ''
  }
  if (typeof indent === 'string') return indent
  if (
    typeof indent === 'number' &&
    Number.isSafeInteger(indent) &&
    indent > 0
  ) {
    return ' '.repeat(indent)
  }
  throw new XmlError(
    'invalid-options',
    'indent must be a string, positive integer, or false'
  )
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
      'serialization-error',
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
  if (!strict) return
  if (!isValidXmlName(name)) {
    throw new XmlError('serialization-error', `Invalid XML ${kind} name`)
  }
}

/**
 * Format an XML declaration (`<?xml version="1.0"...?>`).
 *
 * @param {XmlDeclaration} decl
 * @param {boolean} strict
 * @returns {string}
 */
function formatDeclaration(decl, strict) {
  const version = decl.version ?? '1.0'
  if (strict && version !== '1.0') {
    throw new XmlError(
      'serialization-error',
      'Unsupported XML declaration version'
    )
  }
  let out = `<?xml version="${version}"`
  if (decl.encoding !== undefined) {
    if (strict && !isValidEncodingName(decl.encoding)) {
      throw new XmlError(
        'serialization-error',
        'Invalid encoding name in XML declaration'
      )
    }
    out += ` encoding="${decl.encoding}"`
  }
  if (decl.standalone !== undefined) {
    if (strict && decl.standalone !== 'yes' && decl.standalone !== 'no') {
      throw new XmlError(
        'serialization-error',
        'Invalid standalone value in XML declaration'
      )
    }
    out += ` standalone="${decl.standalone}"`
  }
  return `${out}?>`
}

/**
 * Format element attributes into ` k="v" ...`.
 *
 * @param {Record<string, string> | undefined} attributes
 * @param {boolean} sortAttributes
 * @param {boolean} strict
 * @returns {string}
 */
function formatAttributes(attributes, sortAttributes, strict) {
  if (attributes === undefined) return ''
  const keys = Object.keys(attributes)
  if (keys.length === 0) return ''
  if (sortAttributes && keys.length > 1) {
    keys.sort()
  }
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
 * Format a CDATA section, safely splitting any embedded `]]>` sequence into
 * `]]]]><![CDATA[>`.
 *
 * @param {string} value
 * @param {boolean} strict
 * @returns {string}
 */
function formatCdata(value, strict) {
  assertValidChars(value, strict)
  if (value.indexOf(']]>') === -1) {
    return `<![CDATA[${value}]]>`
  }
  return `<![CDATA[${value.replaceAll(']]>', ']]]]><![CDATA[>')}]]>`
}

/**
 * Format an XML comment, rejecting `--` and trailing `-` in strict mode.
 *
 * @param {string} value
 * @param {boolean} strict
 * @returns {string}
 */
function formatComment(value, strict) {
  assertValidChars(value, strict)
  if (strict && (value.indexOf('--') !== -1 || value.endsWith('-'))) {
    throw new XmlError(
      'serialization-error',
      'XML comment cannot contain "--" or end with "-"'
    )
  }
  return `<!--${value}-->`
}

/**
 * Format a processing instruction (`<?target data?>`).
 *
 * @param {string} target
 * @param {string} value
 * @param {boolean} strict
 * @returns {string}
 */
function formatPI(target, value, strict) {
  assertValidName(target, strict, 'processing instruction target')
  if (strict && target.length === 3 && target.toLowerCase() === 'xml') {
    throw new XmlError(
      'serialization-error',
      'Processing instruction target "xml" is reserved'
    )
  }
  if (value.length === 0) {
    return `<?${target}?>`
  }
  assertValidChars(value, strict)
  if (strict && value.indexOf('?>') !== -1) {
    throw new XmlError(
      'serialization-error',
      'Processing instruction value cannot contain "?>"'
    )
  }
  return `<?${target} ${value}?>`
}

/**
 * Imperative, streaming XML 1.0 writer.
 *
 * Supports optional indentation, deterministic attribute sorting, strict XML
 * 1.0 validation, and chunked streaming via `options.onChunk`.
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
  #hasContent = []
  /** @type {boolean[]} */
  #hasElementChild = []
  /** @type {boolean[]} */
  #hasTextChild = []
  /** @type {boolean} */
  #hasOutput = false

  /**
   * @param {XmlWriterOptions} [options]
   */
  constructor(options) {
    this.#indent = resolveIndent(options?.indent)
    this.#newline = options?.newline ?? '\n'
    this.#sortAttributes = options?.sortAttributes ?? false
    this.#strict = options?.strict ?? true
    this.#maxDepth = validateLimit(
      options?.maxDepth,
      DEFAULT_MAX_DEPTH,
      'maxDepth'
    )
    this.#onChunk = options?.onChunk
  }

  /**
   * @param {string} str
   */
  #emit(str) {
    if (str.length === 0) return
    this.#hasOutput = true
    if (this.#onChunk === undefined) {
      this.#chunks.push(str)
    } else {
      this.#onChunk(str)
    }
  }

  #emitBlockIndent() {
    if (this.#indent.length === 0) return
    const depth = this.#stack.length
    if (depth > 0) {
      if (!this.#hasTextChild[depth - 1]) {
        this.#emit(this.#newline + this.#indent.repeat(depth))
      }
    } else if (this.#hasOutput) {
      this.#emit(this.#newline)
    }
  }

  /**
   * Write an XML declaration (`<?xml version="1.0" encoding="UTF-8"?>`).
   *
   * @param {XmlDeclaration} [decl]
   * @returns {this}
   */
  declaration(decl = { version: '1.0', encoding: 'UTF-8' }) {
    if (this.#hasOutput) {
      throw new XmlError(
        'serialization-error',
        'XML declaration must be written at the start of the document'
      )
    }
    this.#emit(formatDeclaration(decl, this.#strict))
    return this
  }

  /**
   * Write an opening element tag (`<name ...>`).
   *
   * @param {string} name
   * @param {Record<string, string>} [attributes]
   * @returns {this}
   */
  open(name, attributes) {
    assertValidName(name, this.#strict, 'element')
    if (this.#stack.length + 1 > this.#maxDepth) {
      throw new XmlError(
        'max-depth',
        'XML output exceeds maximum nesting depth'
      )
    }
    const parentIdx = this.#stack.length - 1
    if (parentIdx >= 0) {
      this.#hasContent[parentIdx] = true
      this.#hasElementChild[parentIdx] = true
    }
    this.#emitBlockIndent()
    const attrs = formatAttributes(
      attributes,
      this.#sortAttributes,
      this.#strict
    )
    this.#emit(`<${name}${attrs}>`)
    this.#stack.push(name)
    this.#hasContent.push(false)
    this.#hasElementChild.push(false)
    this.#hasTextChild.push(false)
    return this
  }

  /**
   * Write a self-closing empty element tag (`<name .../>`).
   *
   * @param {string} name
   * @param {Record<string, string>} [attributes]
   * @returns {this}
   */
  empty(name, attributes) {
    assertValidName(name, this.#strict, 'element')
    if (this.#stack.length + 1 > this.#maxDepth) {
      throw new XmlError(
        'max-depth',
        'XML output exceeds maximum nesting depth'
      )
    }
    const parentIdx = this.#stack.length - 1
    if (parentIdx >= 0) {
      this.#hasContent[parentIdx] = true
      this.#hasElementChild[parentIdx] = true
    }
    this.#emitBlockIndent()
    const attrs = formatAttributes(
      attributes,
      this.#sortAttributes,
      this.#strict
    )
    this.#emit(`<${name}${attrs}/>`)
    return this
  }

  /**
   * Write escaped text content inside the current element.
   *
   * @param {string} value
   * @returns {this}
   */
  text(value) {
    assertValidChars(value, this.#strict)
    const parentIdx = this.#stack.length - 1
    if (parentIdx >= 0) {
      this.#hasContent[parentIdx] = true
      this.#hasTextChild[parentIdx] = true
    }
    this.#emit(escapeXml(value))
    return this
  }

  /**
   * Write a CDATA section (`<![CDATA[...]]>`).
   *
   * @param {string} value
   * @returns {this}
   */
  cdata(value) {
    const parentIdx = this.#stack.length - 1
    if (parentIdx >= 0) {
      this.#hasContent[parentIdx] = true
      this.#hasTextChild[parentIdx] = true
    }
    this.#emit(formatCdata(value, this.#strict))
    return this
  }

  /**
   * Write an XML comment (`<!--...-->`).
   *
   * @param {string} value
   * @returns {this}
   */
  comment(value) {
    const parentIdx = this.#stack.length - 1
    if (parentIdx >= 0) {
      this.#hasContent[parentIdx] = true
      this.#hasElementChild[parentIdx] = true
    }
    this.#emitBlockIndent()
    this.#emit(formatComment(value, this.#strict))
    return this
  }

  /**
   * Write a processing instruction (`<?target value?>`).
   *
   * @param {string} target
   * @param {string} [value='']
   * @returns {this}
   */
  pi(target, value = '') {
    const parentIdx = this.#stack.length - 1
    if (parentIdx >= 0) {
      this.#hasContent[parentIdx] = true
      this.#hasElementChild[parentIdx] = true
    }
    this.#emitBlockIndent()
    this.#emit(formatPI(target, value, this.#strict))
    return this
  }

  /**
   * Close the innermost open element (`</name>`).
   *
   * @returns {this}
   */
  close() {
    if (this.#stack.length === 0) {
      throw new XmlError('serialization-error', 'No open XML element to close')
    }
    const name = /** @type {string} */ (this.#stack.pop())
    this.#hasContent.pop()
    const hadElem = /** @type {boolean} */ (this.#hasElementChild.pop())
    const hadText = /** @type {boolean} */ (this.#hasTextChild.pop())
    if (this.#indent.length > 0 && hadElem && !hadText) {
      this.#emit(this.#newline + this.#indent.repeat(this.#stack.length))
    }
    this.#emit(`</${name}>`)
    return this
  }

  /**
   * Close all remaining open elements.
   *
   * @returns {this}
   */
  flush() {
    while (this.#stack.length > 0) {
      this.close()
    }
    return this
  }

  /**
   * Return the accumulated XML string (when not using `onChunk`).
   *
   * @returns {string}
   */
  toString() {
    return this.#chunks.join('')
  }

  /**
   * Encode the accumulated XML string to UTF-8 bytes.
   *
   * @returns {Uint8Array}
   */
  toBytes() {
    return encodeUtf8(this.toString())
  }
}

/**
 * Determine whether an element has mixed text/CDATA children (disabling
 * pretty-print whitespace insertion inside that element).
 *
 * @param {XmlChildNode[]} children
 * @returns {boolean}
 */
function hasTextOrCdataChild(children) {
  for (let i = 0; i < children.length; i++) {
    const t = children[i].type
    if (t === 'text' || t === 'cdata') return true
  }
  return false
}

/**
 * Serialize an XML AST ({@link XmlDocumentNode} or {@link XmlChildNode}) into
 * a well-formed XML 1.0 string iteratively (zero JS recursion).
 *
 * @param {XmlDocumentNode | XmlChildNode} node
 * @param {StringifyOptions} [options]
 * @returns {string}
 */
export function stringify(node, options) {
  const indent = resolveIndent(options?.indent)
  const newline = options?.newline ?? '\n'
  const selfCloseEmpty = options?.selfCloseEmpty ?? true
  const sortAttributes = options?.sortAttributes ?? false
  const strict = options?.strict ?? true
  const maxDepth = validateLimit(
    options?.maxDepth,
    DEFAULT_MAX_DEPTH,
    'maxDepth'
  )

  /** @type {string[]} */
  const parts = []

  // Iterative work stack:
  //   kind 0 = emit node
  //   kind 1 = emit closing tag
  /** @type {{ kind: number, node?: XmlChildNode, name?: string, depth: number, inline: boolean }[]} */
  const stack = []

  if (node.type === 'document') {
    const optDecl = options?.declaration
    const decl =
      optDecl === true
        ? (node.declaration ?? { version: '1.0', encoding: 'UTF-8' })
        : optDecl === false
          ? undefined
          : (optDecl ?? node.declaration)
    if (decl !== undefined) {
      parts.push(formatDeclaration(decl, strict))
    }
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
    const task =
      /** @type {{ kind: number, node?: XmlChildNode, name?: string, depth: number, inline: boolean }} */ (
        stack.pop()
      )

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
    if (cur.type === 'comment') {
      if (indent.length > 0 && !task.inline && parts.length > 0) {
        parts.push(newline + indent.repeat(task.depth))
      }
      parts.push(formatComment(cur.value, strict))
      continue
    }
    if (cur.type === 'pi') {
      if (indent.length > 0 && !task.inline && parts.length > 0) {
        parts.push(newline + indent.repeat(task.depth))
      }
      parts.push(formatPI(cur.target, cur.value, strict))
      continue
    }

    // Element node
    const elem = /** @type {XmlElementNode} */ (cur)
    if (task.depth + 1 > maxDepth) {
      throw new XmlError(
        'max-depth',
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
      if (selfCloseEmpty) {
        parts.push(`<${elem.name}${attrs}/>`)
      } else {
        parts.push(`<${elem.name}${attrs}></${elem.name}>`)
      }
      continue
    }

    parts.push(`<${elem.name}${attrs}>`)
    const childInline = task.inline || hasTextOrCdataChild(children)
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
 * 1.0 string iteratively (zero JS recursion).
 *
 * @param {Record<string, unknown>} obj
 * @param {StringifyObjectOptions} [options]
 * @returns {string}
 */
export function stringifyObject(obj, options) {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    throw new XmlError(
      'serialization-error',
      'stringifyObject expects a plain object with a single root element key'
    )
  }

  const indent = resolveIndent(options?.indent)
  const newline = options?.newline ?? '\n'
  const selfCloseEmpty = options?.selfCloseEmpty ?? true
  const sortAttributes = options?.sortAttributes ?? false
  const strict = options?.strict ?? true
  const maxDepth = validateLimit(
    options?.maxDepth,
    DEFAULT_MAX_DEPTH,
    'maxDepth'
  )
  const attrPrefix = options?.attributePrefix ?? '@_'
  const textKey = options?.textKey ?? '#text'
  const cdataKey = options?.cdataKey ?? '#cdata'
  const commentKey = options?.commentKey ?? '#comment'

  const rootKeys = Object.keys(obj)
  if (rootKeys.length !== 1) {
    throw new XmlError(
      'serialization-error',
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

  // Iterative stack:
  //   kind 0 = emit element (name, value)
  //   kind 1 = emit closing tag
  //   kind 2 = emit raw pre-formatted fragment (text/cdata/comment)
  /** @type {{ kind: number, name: string, value?: unknown, depth: number, inline: boolean }[]} */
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
    const task =
      /** @type {{ kind: number, name: string, value?: unknown, depth: number, inline: boolean }} */ (
        stack.pop()
      )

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

    // Element
    const name = task.name
    const val = task.value

    if (Array.isArray(val)) {
      if (task.depth === 0) {
        throw new XmlError(
          'serialization-error',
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
        'max-depth',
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

    // Plain object value: separate attributes from child entries.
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
        const attrName = k.slice(attrPrefix.length)
        if (attrs === undefined) {
          attrs = Object.create(null)
        }
        const attrMap = /** @type {Record<string, string>} */ (attrs)
        attrMap[attrName] = String(v)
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
