/**
 * Structured, privacy-safe YAML error class.
 *
 * @module
 */

/**
 * @import { YamlErrorCode } from './types.js'
 */

const symbol = Symbol.for('iso-repo/yaml-error')

/**
 * Error thrown on malformed, disallowed, or resource-exceeding YAML input/output.
 *
 * Error messages intentionally never interpolate untrusted YAML document keys,
 * values, anchor names, or source snippets so logs cannot leak secrets or
 * inject attacker-controlled text.
 */
export class YamlError extends Error {
  /** @type {YamlErrorCode} */
  code
  /** @type {number} */
  line
  /** @type {number} */
  column
  /** @type {number} */
  offset

  /**
   * @param {YamlErrorCode} code
   * @param {string} message
   * @param {{ line?: number, column?: number, offset?: number, cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    const line = details?.line ?? 0
    const column = details?.column ?? 0
    const offset = details?.offset ?? -1
    const loc = line > 0 ? ` (line ${line}, column ${column})` : ''
    super(
      `${message}${loc}`,
      details?.cause === undefined ? undefined : { cause: details.cause }
    )
    this.name = 'YamlError'
    this.code = code
    this.line = line
    this.column = column
    this.offset = offset
  }

  /**
   * Cross-realm and dual-package-safe check for {@link YamlError} instances.
   *
   * @param {unknown} value
   * @returns {value is YamlError}
   */
  static is(value) {
    return (
      value instanceof YamlError ||
      (typeof value === 'object' && value !== null && symbol in value)
    )
  }
}

Object.defineProperty(YamlError.prototype, symbol, { value: true })

/**
 * Compute 1-based `{ line, column }` for `offset` in `src`.
 * Only called on the error path so normal parsing pays zero line-tracking cost.
 *
 * @param {string} src
 * @param {number} offset
 * @returns {{ line: number, column: number }}
 */
export function computeLineCol(src, offset) {
  const limit = offset < 0 ? 0 : Math.min(offset, src.length)
  let line = 1
  let lineStart = 0
  for (let i = 0; i < limit; i++) {
    const c = src.charCodeAt(i)
    if (c === 0x0a) {
      line++
      lineStart = i + 1
    } else if (c === 0x0d) {
      if (i + 1 < limit && src.charCodeAt(i + 1) === 0x0a) {
        i++
      }
      line++
      lineStart = i + 1
    }
  }
  return { line, column: limit - lineStart + 1 }
}

/**
 * Create a {@link YamlError} with lazily computed 1-based line and column.
 *
 * @param {YamlErrorCode} code
 * @param {string} message
 * @param {string} src
 * @param {number} offset
 * @returns {YamlError}
 */
export function yamlErrorAt(code, message, src, offset) {
  const { line, column } = computeLineCol(src, offset)
  return new YamlError(code, message, { line, column, offset })
}
