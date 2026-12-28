/**
 * `iso-yaml-codec`: Fast, strict, zero-dependency isomorphic YAML 1.2 codec.
 *
 * @module
 */

export { YamlError } from './errors.js'
export { parse, parseAll } from './parse.js'
export { stringify, stringifyAll } from './stringify.js'
export { YamlTag } from './values.js'

/**
 * @import { ParseOptions, StringifyOptions } from './types.js'
 */

/**
 * Strict YAML 1.2 Core Schema parse options (default security profile).
 *
 * Enforces duplicate key rejection, bounded alias expansion (`maxAliasCount: 100`,
 * `maxAliasDepth: 16`), iterative `maxDepth: 128`, strict UTF-8, and rejects
 * unknown tags.
 *
 * @type {Readonly<ParseOptions>}
 */
export const strictParseOptions = Object.freeze({
  schema: 'core',
  useMaps: false,
  nullPrototype: false,
  rejectDuplicateKeys: true,
  maxDepth: 128,
  maxAliasCount: 100,
  maxAliasDepth: 16,
  maxDocuments: 1024,
  intAsBigInt: false,
  mergeKeys: false,
  unknownTags: 'reject',
  rejectInvalidUtf8: true,
})

/**
 * YAML 1.2 JSON Schema parse options (YAML 1.2.2 §10.2).
 *
 * Only accepts JSON-compatible plain scalars (`null`, `true`, `false`, JSON
 * numbers); all other string scalars must be quoted.
 *
 * @type {Readonly<ParseOptions>}
 */
export const jsonParseOptions = Object.freeze({
  schema: 'json',
  rejectDuplicateKeys: true,
  unknownTags: 'reject',
  rejectInvalidUtf8: true,
})

/**
 * YAML 1.2 Failsafe Schema parse options (YAML 1.2.2 §10.1).
 *
 * Leaves every scalar as a raw `string` with no implicit type coercion.
 *
 * @type {Readonly<ParseOptions>}
 */
export const failsafeParseOptions = Object.freeze({
  schema: 'failsafe',
  rejectDuplicateKeys: true,
  unknownTags: 'reject',
  rejectInvalidUtf8: true,
})

/**
 * Permissive YAML 1.2 parse options allowing duplicate keys (last wins),
 * ignoring unknown tags, enabling `<<` merge keys, and using `Map` for complex
 * keys while still retaining `maxDepth` and `maxAliasCount` DoS guards.
 *
 * @type {Readonly<ParseOptions>}
 */
export const permissiveParseOptions = Object.freeze({
  schema: 'core',
  useMaps: false,
  rejectDuplicateKeys: false,
  mergeKeys: true,
  unknownTags: 'ignore',
  rejectInvalidUtf8: false,
})

/**
 * Deterministic canonical YAML 1.2 stringify options (sorted keys, 2-space
 * indentation, JSON-safe numbers).
 *
 * @type {Readonly<StringifyOptions>}
 */
export const canonicalStringifyOptions = Object.freeze({
  schema: 'core',
  indent: 2,
  sortKeys: true,
  skipUndefined: true,
  allowNaN: false,
  allowInfinity: false,
  trailingNewline: true,
})
