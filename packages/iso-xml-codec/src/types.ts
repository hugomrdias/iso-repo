/**
 * Type definitions for `iso-xml-codec`.
 *
 * @module
 */

/**
 * Structured error codes thrown by {@link XmlError}.
 */
export type XmlErrorCode =
  | 'ERR_XML_INVALID_UTF8'
  | 'ERR_XML_INVALID_ENCODING'
  | 'ERR_XML_INVALID_CHAR'
  | 'ERR_XML_INVALID_NAME'
  | 'ERR_XML_INVALID_XML_DECL'
  | 'ERR_XML_INVALID_PI'
  | 'ERR_XML_INVALID_COMMENT'
  | 'ERR_XML_INVALID_CDATA'
  | 'ERR_XML_INVALID_ATTRIBUTE'
  | 'ERR_XML_DUPLICATE_ATTRIBUTE'
  | 'ERR_XML_INVALID_ENTITY'
  | 'ERR_XML_UNKNOWN_ENTITY'
  | 'ERR_XML_UNCLOSED_TAG'
  | 'ERR_XML_MISMATCHED_TAG'
  | 'ERR_XML_UNEXPECTED_CLOSE_TAG'
  | 'ERR_XML_UNEXPECTED_EOF'
  | 'ERR_XML_UNEXPECTED_CONTENT'
  | 'ERR_XML_MISSING_ROOT'
  | 'ERR_XML_MULTIPLE_ROOTS'
  | 'ERR_XML_INVALID_NAMESPACE'
  | 'ERR_XML_DOCTYPE_DISALLOWED'
  | 'ERR_XML_ENTITY_EXPANSION_LIMIT'
  | 'ERR_XML_MAX_BYTES'
  | 'ERR_XML_MAX_DEPTH'
  | 'ERR_XML_MAX_NODES'
  | 'ERR_XML_MAX_ATTRIBUTES'
  | 'ERR_XML_INVALID_OPTIONS'
  | 'ERR_XML_SERIALIZATION_ERROR'

/**
 * Source location within an XML document.
 */
export interface XmlLocation {
  /** 0-based offset (UTF-16 code units in decoded string). */
  readonly offset: number
  /** 1-based line number. */
  readonly line: number
  /** 1-based column number. */
  readonly column: number
}

/**
 * Parsed XML declaration (`<?xml version="1.0" ...?>`).
 */
export interface XmlDeclaration {
  version: string
  encoding?: string
  standalone?: 'yes' | 'no'
}

/**
 * Text node in an XML AST.
 */
export interface XmlTextNode {
  type: 'text'
  value: string
  loc?: XmlLocation
}

/**
 * CDATA section node in an XML AST.
 */
export interface XmlCdataNode {
  type: 'cdata'
  value: string
  loc?: XmlLocation
}

/**
 * Comment node in an XML AST.
 */
export interface XmlCommentNode {
  type: 'comment'
  value: string
  loc?: XmlLocation
}

/**
 * Processing instruction node in an XML AST.
 */
export interface XmlProcessingInstructionNode {
  type: 'pi'
  target: string
  value: string
  loc?: XmlLocation
}

/**
 * Element node in an XML AST.
 */
export interface XmlElementNode {
  type: 'element'
  name: string
  /** Namespace prefix when `namespaces: true` and element is prefixed. */
  prefix?: string
  /** Local name when `namespaces: true`. */
  localName?: string
  /** Resolved namespace URI when `namespaces: true` and element is in a namespace. */
  namespaceUri?: string
  attributes: Record<string, string>
  children: XmlChildNode[]
  loc?: XmlLocation
}

/**
 * Any child node permitted inside an {@link XmlElementNode}.
 */
export type XmlChildNode =
  | XmlElementNode
  | XmlTextNode
  | XmlCdataNode
  | XmlCommentNode
  | XmlProcessingInstructionNode

/**
 * Top-level XML document node returned by `parse`.
 */
export interface XmlDocumentNode {
  type: 'document'
  declaration?: XmlDeclaration
  root: XmlElementNode
  children: (XmlElementNode | XmlCommentNode | XmlProcessingInstructionNode)[]
}

/**
 * Root element metadata delivered to the `onRoot` hook.
 */
export interface XmlRootInfo {
  readonly name: string
  readonly localName: string
  /** Non-namespace attributes on the root element. */
  readonly attributes: Readonly<Record<string, string>>
  /** Namespace bindings declared on the root element (`''` for default `xmlns`). */
  readonly namespaces: Readonly<Record<string, string>>
}

/**
 * Shared input, security, and strictness options for all XML parsers and scanners.
 */
export interface XmlInputOptions {
  /**
   * Maximum input size in UTF-8 bytes. Checked before decoding `Uint8Array`,
   * and via O(1) bounds / zero-allocation UTF-8 length counting on `string`.
   *
   * @default Infinity
   */
  maxBytes?: number
  /**
   * Maximum element nesting depth before throwing `ERR_XML_MAX_DEPTH`.
   *
   * @default 128
   */
  maxDepth?: number
  /**
   * Maximum total nodes/elements processed before throwing `ERR_XML_MAX_NODES`.
   *
   * @default Infinity
   */
  maxNodes?: number
  /**
   * Maximum number of attributes allowed on a single element.
   *
   * @default 1024
   */
  maxAttributes?: number
  /**
   * Allow `<!DOCTYPE ...>` declarations (parsed and skipped without ever
   * fetching external resources or expanding DTD entities).
   *
   * @default false
   */
  allowDoctype?: boolean
  /**
   * Enforce strict XML 1.0 §2.2 `Char` validation (rejecting illegal control
   * characters, `U+FFFE`, `U+FFFF`, and lone surrogates).
   *
   * @default true
   */
  strictChars?: boolean
  /**
   * Validate Namespaces in XML 1.0 (QName syntax, bound prefixes, reserved
   * `xml`/`xmlns` rules, and duplicate expanded attribute names).
   *
   * @default false
   */
  namespaces?: boolean
  /**
   * Optional custom named entity lookup map (strictly bounded by
   * `maxEntityExpansions` and `maxExpandedChars`; never re-expanded recursively).
   */
  entities?: Readonly<Record<string, string>>
  /**
   * Maximum total entity expansions when `entities` is provided.
   *
   * @default 10000
   */
  maxEntityExpansions?: number
  /**
   * Maximum total expanded UTF-16 code units across custom entity expansions.
   *
   * @default 1048576
   */
  maxExpandedChars?: number
}

/**
 * Options for the lossless XML AST parser (`parse`).
 */
export interface ParseOptions extends XmlInputOptions {
  /**
   * Preserve XML comments as `{ type: 'comment' }` nodes.
   *
   * @default true
   */
  preserveComments?: boolean
  /**
   * Preserve processing instructions as `{ type: 'pi' }` nodes.
   *
   * @default true
   */
  preserveProcessingInstructions?: boolean
  /**
   * Preserve CDATA sections as `{ type: 'cdata' }` nodes instead of merging
   * them into text nodes.
   *
   * @default true
   */
  preserveCdata?: boolean
  /**
   * Drop whitespace-only text nodes between elements.
   *
   * @default false
   */
  ignoreWhitespaceText?: boolean
  /**
   * Attach `{ offset, line, column }` location metadata to parsed nodes.
   *
   * @default false
   */
  includeLocations?: boolean
  /**
   * Create attribute objects with `Object.create(null)` instead of `{}`.
   *
   * @default false
   */
  nullPrototype?: boolean
}

/**
 * Matcher selecting element names that should always be wrapped in arrays
 * during direct-to-object parsing.
 */
export type RepeatingTagMatcher =
  | ReadonlySet<string>
  | readonly string[]
  | ((name: string, path: readonly string[]) => boolean)

/**
 * Options for the single-pass direct-to-object parser (`parseObject`).
 */
export interface ParseObjectOptions extends XmlInputOptions {
  /**
   * Drop namespace prefixes from element and attribute names (`ns:Tag` -> `Tag`).
   *
   * When stripping prefixes would collide two distinct attributes on the same
   * element (e.g. `type="x"` and `xsi:type="y"`), the unprefixed attribute keeps
   * the bare key (`@_type`) and colliding prefixed attributes preserve their
   * prefix (`@_xsi:type`) so no attribute is silently dropped.
   *
   * @default false
   */
  stripNamespacePrefix?: boolean
  /**
   * Omit `xmlns` and `xmlns:*` attributes from emitted objects.
   *
   * @default false
   */
  ignoreNamespaceDeclarations?: boolean
  /**
   * Key prefix for element attributes (e.g. `'@_'` -> `'@_Ccy'`).
   *
   * @default '@_'
   */
  attributePrefix?: string
  /**
   * Key used for element text when an element also has attributes or children.
   *
   * @default '#text'
   */
  textKey?: string
  /**
   * Trim element text values and skip whitespace-only indentation text.
   *
   * @default true
   */
  trimText?: boolean
  /**
   * Trim attribute values.
   *
   * @default false
   */
  trimAttributes?: boolean
  /**
   * Element names (after optional `stripNamespacePrefix`) that always parse as arrays.
   */
  repeatingTags?: RepeatingTagMatcher
  /**
   * Create objects with `Object.create(null)` instead of plain `{}` objects.
   *
   * @default false
   */
  nullPrototype?: boolean
  /**
   * Optional hook invoked once when the root element start tag finishes,
   * before any child nodes are scanned. Throwing inside `onRoot` aborts
   * parsing immediately (fail-fast).
   */
  onRoot?: (root: XmlRootInfo) => void
}

/**
 * SAX callback handlers for {@link XmlScanner} and `scanXml`.
 */
export interface XmlScannerHandlers {
  onXmlDecl?: (decl: XmlDeclaration) => void
  onOpenTag?: (
    name: string,
    attributes: Record<string, string>,
    selfClosing: boolean
  ) => void
  onCloseTag?: (name: string) => void
  onText?: (value: string) => void
  onCdata?: (value: string) => void
  onComment?: (value: string) => void
  onProcessingInstruction?: (target: string, value: string) => void
}

/**
 * Event union yielded by `pullXml`.
 */
export type XmlEvent =
  | { type: 'xmldecl'; declaration: XmlDeclaration }
  | {
      type: 'open'
      name: string
      attributes: Record<string, string>
      selfClosing: boolean
    }
  | { type: 'close'; name: string }
  | { type: 'text'; value: string }
  | { type: 'cdata'; value: string }
  | { type: 'comment'; value: string }
  | { type: 'pi'; target: string; value: string }

/**
 * Matcher selecting elements to materialize in `streamElements` / `streamElementsSync`.
 *
 * - `string`: matches any element whose name (post `stripNamespacePrefix`) equals the string.
 * - `readonly string[]`: matches an exact path from the root (e.g. `['Document', 'BkToCstmrStmt', 'Stmt', 'Ntry']`).
 * - function: predicate receiving `(path, name)` where `path` includes `name` as its last item.
 */
export type ElementMatch =
  | string
  | readonly string[]
  | ((path: readonly string[], name: string) => boolean)

/**
 * Options for `streamElements` and `streamElementsSync`.
 */
export interface StreamElementsOptions extends ParseObjectOptions {
  /** Which elements to materialize and yield as plain objects/strings. */
  match: ElementMatch
}

/**
 * One materialized element yielded by `streamElements` / `streamElementsSync`.
 */
export interface StreamedElement {
  /** Element name (after optional `stripNamespacePrefix`). */
  readonly name: string
  /** Path from document root to this element (inclusive). */
  readonly path: readonly string[]
  /** Parsed element value matching `parseObject` semantics. */
  readonly value: Record<string, unknown> | string
}

/**
 * Options for `stringify` and `XmlWriter`.
 */
export interface StringifyOptions {
  /**
   * Emit an XML declaration (`true` emits `<?xml version="1.0" encoding="UTF-8"?>`).
   *
   * @default false
   */
  declaration?: boolean | XmlDeclaration
  /**
   * Indentation string (e.g. `'  '`, `'\t'`) or number of spaces. Omit or
   * `false` for compact output without added whitespace.
   */
  indent?: string | number | false
  /**
   * Line separator used when `indent` is enabled.
   *
   * @default '\n'
   */
  newline?: '\n' | '\r\n'
  /**
   * Emit `<tag/>` for empty elements instead of `<tag></tag>`.
   *
   * @default true
   */
  selfCloseEmpty?: boolean
  /**
   * Sort attributes lexicographically for deterministic XML output.
   *
   * @default false
   */
  sortAttributes?: boolean
  /**
   * Validate XML 1.0 names and characters, throwing `XmlError('ERR_XML_SERIALIZATION_ERROR')`
   * if input cannot be represented as well-formed XML 1.0.
   *
   * @default true
   */
  strict?: boolean
  /**
   * Maximum element nesting depth allowed during serialization.
   *
   * @default 128
   */
  maxDepth?: number
}

/**
 * Options for `stringifyObject`.
 */
export interface StringifyObjectOptions extends StringifyOptions {
  /**
   * Key prefix identifying element attributes.
   *
   * @default '@_'
   */
  attributePrefix?: string
  /**
   * Key identifying element text content.
   *
   * @default '#text'
   */
  textKey?: string
  /**
   * Key identifying CDATA content.
   *
   * @default '#cdata'
   */
  cdataKey?: string
  /**
   * Key identifying comment content.
   *
   * @default '#comment'
   */
  commentKey?: string
}

/**
 * Options for {@link XmlWriter}.
 *
 * Use {@link XmlWriter.declaration} for XML declarations and
 * {@link XmlWriter.empty} / {@link XmlWriter.open} for empty elements.
 */
export interface XmlWriterOptions
  extends Omit<StringifyOptions, 'declaration' | 'selfCloseEmpty'> {
  /**
   * Optional streaming sink receiving output chunks as they are written.
   */
  onChunk?: (chunk: string) => void
}

/**
 * Options for `unescapeXml` and `decodeXmlEntity`.
 */
export interface UnescapeXmlOptions {
  /**
   * Reject malformed or unknown entities instead of leaving them literal.
   *
   * @default true
   */
  strict?: boolean
  /**
   * Reject numeric character references resolving to disallowed XML 1.0 chars.
   *
   * @default true
   */
  strictChars?: boolean
  /**
   * Optional custom named entity map.
   */
  entities?: Readonly<Record<string, string>>
  /**
   * Maximum custom entity expansions.
   *
   * @default 10000
   */
  maxEntityExpansions?: number
  /**
   * Maximum total expanded code units from custom entities.
   *
   * @default 1048576
   */
  maxExpandedChars?: number
}

/**
 * Options for `unescapeHtml`.
 */
export interface UnescapeHtmlOptions {
  /**
   * Require trailing semicolons on all named character references (disable
   * HTML5 legacy semicolon-less references like `&copy` or `&nbsp`).
   *
   * @default false
   */
  strict?: boolean
}
