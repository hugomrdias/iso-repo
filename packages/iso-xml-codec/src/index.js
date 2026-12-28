/**
 * `iso-xml-codec`: Fast, strict, zero-dependency isomorphic XML 1.0 codec, streaming
 * scanner, direct-to-object parser, serializer, and XML/HTML entities utility.
 *
 * @module
 */

export { XmlError } from './errors.js'
export { parse } from './parse.js'
export { parseObject } from './parse-object.js'
export { stringify, stringifyObject } from './stringify.js'

/**
 * @import { ParseObjectOptions, ParseOptions } from './types.js'
 */

/**
 * Strict XML 1.0 + Namespaces parse options for {@link parse}.
 *
 * Rejects DOCTYPE/ENTITY declarations, validates XML 1.0 characters and
 * Namespaces in XML 1.0, and enforces bounded depth and attribute counts.
 *
 * @type {Readonly<ParseOptions>}
 */
export const strictParseOptions = Object.freeze({
  allowDoctype: false,
  strictChars: true,
  namespaces: true,
  maxDepth: 128,
  maxAttributes: 1024,
  preserveComments: true,
  preserveProcessingInstructions: true,
  preserveCdata: true,
})

/**
 * Clean data-extraction defaults for {@link parseObject}.
 *
 * Strips namespace prefixes, omits `xmlns*` declarations, trims text and
 * attributes, preserves exact strings, and rejects DOCTYPE/ENTITY declarations.
 *
 * @type {Readonly<ParseObjectOptions>}
 */
export const objectParseOptions = Object.freeze({
  allowDoctype: false,
  strictChars: true,
  stripNamespacePrefix: true,
  ignoreNamespaceDeclarations: true,
  attributePrefix: '@_',
  textKey: '#text',
  trimText: true,
  trimAttributes: true,
  maxDepth: 128,
  maxAttributes: 1024,
})

/**
 * Permissive XML parse options allowing `<!DOCTYPE>` skipping (never fetching
 * external resources or expanding DTD entities) and non-strict character checks
 * while retaining depth/attribute DoS protection.
 *
 * @type {Readonly<ParseOptions>}
 */
export const permissiveParseOptions = Object.freeze({
  allowDoctype: true,
  strictChars: false,
  namespaces: false,
  maxDepth: 256,
  maxAttributes: 4096,
})
