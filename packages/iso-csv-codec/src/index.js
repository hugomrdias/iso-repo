/**
 * `iso-csv-codec`: Fast, strict, zero-dependency isomorphic RFC 4180 CSV & TSV
 * parser, serializer, and Web Streams / async-iterable streaming codec.
 *
 * @module
 */

export { CsvError } from './errors.js'
export {
  semicolonCsvOptions,
  strictCsvOptions,
  tsvOptions,
} from './options.js'
export { parse, parseObjects } from './parse.js'
export { stringify, stringifyObjects } from './stringify.js'
