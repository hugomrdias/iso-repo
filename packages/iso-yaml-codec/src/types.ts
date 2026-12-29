/**
 * Type definitions for `iso-yaml-codec`.
 *
 * @module
 */

/**
 * YAML 1.2 schema mode.
 *
 * - `'core'` — YAML 1.2.2 §10.3 Core Schema (default).
 * - `'json'` — YAML 1.2.2 §10.2 JSON Schema.
 * - `'failsafe'` — YAML 1.2.2 §10.1 Failsafe Schema (all scalars remain strings).
 */
export type YamlSchema = 'core' | 'json' | 'failsafe'

/**
 * Structured error codes thrown by {@link YamlError}.
 */
export type YamlErrorCode =
  | 'ERR_YAML_SYNTAX'
  | 'ERR_YAML_DUPLICATE_KEY'
  | 'ERR_YAML_COMPLEX_KEY'
  | 'ERR_YAML_MAX_DEPTH'
  | 'ERR_YAML_MAX_BYTES'
  | 'ERR_YAML_MAX_ALIASES'
  | 'ERR_YAML_MAX_DOCUMENTS'
  | 'ERR_YAML_CIRCULAR_ALIAS'
  | 'ERR_YAML_UNDEFINED_ALIAS'
  | 'ERR_YAML_MULTIPLE_DOCUMENTS'
  | 'ERR_YAML_INVALID_UTF8'
  | 'ERR_YAML_INVALID_CHARACTER'
  | 'ERR_YAML_INVALID_ESCAPE'
  | 'ERR_YAML_INVALID_DIRECTIVE'
  | 'ERR_YAML_INVALID_TAG'
  | 'ERR_YAML_INVALID_SCALAR'
  | 'ERR_YAML_UNSUPPORTED_TYPE'
  | 'ERR_YAML_CIRCULAR_REFERENCE'

/**
 * Handling mode for unknown (unregistered) YAML tags.
 *
 * - `'reject'` — Throw `YamlError('ERR_YAML_INVALID_TAG')` (strict default).
 * - `'ignore'` — Ignore the tag and return the underlying value.
 * - `'preserve'` — Wrap the decoded value in a `YamlTag` instance.
 */
export type UnknownTagMode = 'reject' | 'ignore' | 'preserve'

/**
 * Integer-to-BigInt decoding strategy.
 *
 * - `false` — Always decode integers as JS `number` (default).
 * - `'overflow'` — Decode safe integers as `number`, and integers outside
 *   `Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER` as `bigint`.
 * - `true` — Decode all YAML integers as `bigint`.
 */
export type IntAsBigIntMode = false | 'overflow' | true

/**
 * Custom tag decoder callback invoked for tags registered in `ParseOptions.tags`.
 */
export type TagResolver<T = unknown> = (value: unknown, tag: string) => T

/**
 * Custom tag encoder callback returning a `{ tag, value }` pair or `undefined`
 * to fall through to default serialization.
 */
export type TagEncoder = (
  value: unknown
) => { tag: string; value: unknown } | undefined

/**
 * Options controlling YAML 1.2 parsing (`parse` and `parseAll`).
 */
export interface ParseOptions {
  /**
   * YAML 1.2 schema used for scalar resolution.
   *
   * @default 'core'
   */
  schema?: YamlSchema
  /**
   * Decode YAML mappings as JS `Map` instances instead of plain objects.
   * Enables lossless non-string and complex (object/array) mapping keys.
   *
   * @default false
   */
  useMaps?: boolean
  /**
   * Create null-prototype objects (`Object.create(null)`) for mappings when
   * `useMaps` is `false`.
   *
   * @default false
   */
  nullPrototype?: boolean
  /**
   * Reject duplicate keys in YAML mappings. Error messages never include the
   * untrusted key contents.
   *
   * @default true
   */
  rejectDuplicateKeys?: boolean
  /**
   * Maximum container nesting depth before throwing `ERR_YAML_MAX_DEPTH`.
   *
   * @default 128
   */
  maxDepth?: number
  /**
   * Maximum UTF-8 byte length of the input before throwing `ERR_YAML_MAX_BYTES`.
   *
   * @default Infinity
   */
  maxBytes?: number
  /**
   * Maximum cumulative expanded alias weight per document before throwing
   * `ERR_YAML_MAX_ALIASES` (defends against Billion Laughs / exponential alias bombs).
   *
   * @default 100
   */
  maxAliasCount?: number
  /**
   * Maximum alias-to-alias nesting depth before throwing `ERR_YAML_MAX_ALIASES`.
   *
   * @default 16
   */
  maxAliasDepth?: number
  /**
   * Maximum number of documents accepted by `parseAll`.
   *
   * @default 1024
   */
  maxDocuments?: number
  /**
   * Control whether YAML integers decode as JS `number` or `bigint`.
   *
   * @default false
   */
  intAsBigInt?: IntAsBigIntMode
  /**
   * Enable opt-in YAML 1.1 merge key (`<<`) expansion. Merge expansion counts
   * against `maxAliasCount` and `maxAliasDepth`.
   *
   * @default false
   */
  mergeKeys?: boolean
  /**
   * How to handle unknown YAML tags (tags not in the active schema or `tags`).
   *
   * @default 'reject'
   */
  unknownTags?: UnknownTagMode
  /**
   * Custom decoders keyed by resolved tag URI (e.g. `'!env'`,
   * `'tag:yaml.org,2002:binary'`).
   */
  tags?: Record<string, TagResolver>
  /**
   * Reject invalid UTF-8 byte sequences when decoding `Uint8Array` input.
   *
   * @default true
   */
  rejectInvalidUtf8?: boolean
}

/**
 * Options controlling YAML 1.2 stringification (`stringify` and `stringifyAll`).
 */
export interface StringifyOptions {
  /**
   * Target YAML 1.2 schema for quoting decisions.
   *
   * @default 'core'
   */
  schema?: YamlSchema
  /**
   * Spaces per indentation level (1..16).
   *
   * @default 2
   */
  indent?: number
  /**
   * Preferred maximum line width (`0` disables wrapping).
   *
   * @default 80
   */
  lineWidth?: number
  /**
   * Sort mapping keys deterministically (`true` uses UTF-16 code-unit order,
   * or provide a comparator).
   *
   * @default false
   */
  sortKeys?: boolean | ((a: string, b: string) => number)
  /**
   * Force quoting on all string scalars.
   *
   * @default false
   */
  forceQuotes?: boolean
  /**
   * Preferred quote character when quoting printable strings.
   *
   * @default 'single'
   */
  defaultQuote?: 'single' | 'double'
  /**
   * Nesting level at which collections switch to flow style (`-1` means block
   * style everywhere, `0` forces flow at the root).
   *
   * @default -1
   */
  flowLevel?: number
  /**
   * Omit object properties whose value is `undefined` (when `false`, throws
   * `YamlError('ERR_YAML_UNSUPPORTED_TYPE')`).
   *
   * @default true
   */
  skipUndefined?: boolean
  /**
   * Allow serializing `NaN` as `.nan`.
   *
   * @default true
   */
  allowNaN?: boolean
  /**
   * Allow serializing `Infinity` / `-Infinity` as `.inf` / `-.inf`.
   *
   * @default true
   */
  allowInfinity?: boolean
  /**
   * Maximum nesting depth allowed when stringifying.
   *
   * @default 128
   */
  maxDepth?: number
  /**
   * Append a trailing newline (`\n`) to the serialized YAML output.
   *
   * @default true
   */
  trailingNewline?: boolean
  /**
   * Custom encoder hook for user-defined types.
   */
  encodeTag?: TagEncoder
}

/**
 * Options for {@link YamlScanner} and {@link scanDocumentEnd}.
 */
export interface ScannerOptions {
  /**
   * Maximum nesting depth for flow collections while scanning.
   *
   * @default 128
   */
  maxDepth?: number
  /**
   * Maximum UTF-8 byte length of any single document before throwing `ERR_YAML_MAX_BYTES`.
   *
   * @default Infinity
   */
  maxBytes?: number
  /**
   * Maximum number of documents emitted by {@link YamlScanner}.
   *
   * @default 1024
   */
  maxDocuments?: number
  /**
   * Reject invalid UTF-8 byte sequences when scanning `Uint8Array` chunks.
   *
   * @default true
   */
  rejectInvalidUtf8?: boolean
}
