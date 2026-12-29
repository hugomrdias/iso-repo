/**
 * Type definitions for `iso-csv-codec`.
 *
 * @module
 */

/**
 * Valid CSV input chunk or complete document.
 */
export type CsvInput = string | Uint8Array

/**
 * Structured error codes thrown by {@link CsvError}.
 */
export type CsvErrorCode =
  | 'ERR_CSV_INVALID_UTF8'
  | 'ERR_CSV_MAX_BYTES'
  | 'ERR_CSV_MAX_ROWS'
  | 'ERR_CSV_MAX_COLUMNS'
  | 'ERR_CSV_MAX_CELLS'
  | 'ERR_CSV_MAX_FIELD_LENGTH'
  | 'ERR_CSV_UNCLOSED_QUOTE'
  | 'ERR_CSV_UNEXPECTED_QUOTE'
  | 'ERR_CSV_INVALID_CLOSING_QUOTE'
  | 'ERR_CSV_COLUMN_MISMATCH'
  | 'ERR_CSV_DUPLICATE_HEADER'
  | 'ERR_CSV_INVALID_OPTIONS'
  | 'ERR_CSV_SERIALIZATION_ERROR'

/**
 * Structured location attached to {@link CsvError}.
 */
export interface CsvLocation {
  /** 1-based record/row index. */
  readonly row: number
  /** 1-based column/field index within the row. */
  readonly column: number
  /** 0-based UTF-16 code unit offset in the decoded input (or byte offset for pre-decode errors). */
  readonly offset: number
}

/**
 * Context passed to an opt-in {@link CsvCastFn} callback.
 */
export interface CsvCastContext {
  /** 1-based data record index (header row is not cast). */
  readonly row: number
  /** 0-based column index within the row. */
  readonly column: number
  /** Header name when parsing objects, otherwise `undefined`. */
  readonly header?: string
  /** Whether the source field was enclosed in quotes. */
  readonly quoted: boolean
}

/**
 * Optional value casting function invoked per field when explicitly provided.
 *
 * By default `iso-csv-codec` performs no silent type coercion and preserves exact strings.
 */
export type CsvCastFn<T = unknown> = (
  value: string,
  context: CsvCastContext
) => T

/**
 * Optional header transformation callback.
 */
export type CsvTransformHeaderFn = (header: string, index: number) => string

/**
 * Shared parse options for {@link parse}, {@link CsvScanner}, and {@link streamRows}.
 */
export interface CsvParseOptions<T = string> {
  /**
   * Single-character field delimiter.
   *
   * @default ','
   */
  delimiter?: string
  /**
   * Single-character quote delimiter, or `false` / `''` to disable quoting.
   *
   * @default '"'
   */
  quote?: string | false
  /**
   * Enforce strict RFC 4180 quote validation (reject unclosed quotes, stray
   * quotes inside unquoted fields, and trailing characters after a closing quote).
   *
   * @default true
   */
  strictQuotes?: boolean
  /**
   * Reject rows whose column count differs from the first row (or header count).
   *
   * @default false
   */
  strictColumnCount?: boolean
  /**
   * Strip a leading UTF-8 BOM (`0xEF 0xBB 0xBF` / `U+FEFF`) when present.
   *
   * @default true
   */
  bom?: boolean
  /**
   * Skip empty lines (`true` skips 0-character lines; `'greedy'` also skips
   * whitespace-only unquoted lines).
   *
   * @default false
   */
  skipEmptyLines?: boolean | 'greedy'
  /**
   * Trim ASCII spaces (and tabs when `delimiter !== '\t'`) around unquoted
   * fields and outside quotes.
   *
   * @default false
   */
  trim?: boolean
  /**
   * Single-character comment prefix (e.g. `'#'`). Lines starting with this
   * character at column 0 are skipped. Disabled by default.
   *
   * @default ''
   */
  comment?: string
  /**
   * Maximum input size in UTF-8 bytes (positive safe integer or `Infinity`).
   *
   * @default 67108864 (64 MiB)
   */
  maxBytes?: number
  /**
   * Maximum number of emitted rows (positive safe integer or `Infinity`).
   *
   * @default 1000000
   */
  maxRows?: number
  /**
   * Maximum number of columns per row (positive safe integer or `Infinity`).
   *
   * @default 10000
   */
  maxColumns?: number
  /**
   * Maximum cumulative materialized cells across all rows (positive safe integer
   * or `Infinity`). Guards against amplification from wide headers combined with
   * short ragged rows.
   *
   * @default 10000000
   */
  maxCells?: number
  /**
   * Maximum length of a single field in UTF-16 code units (positive safe integer or `Infinity`).
   *
   * @default 1048576 (1 MiB)
   */
  maxFieldLength?: number
  /**
   * Optional per-field value converter. When omitted, all fields remain exact strings.
   */
  cast?: CsvCastFn<T>
}

/**
 * Options for object-record parsing ({@link parseObjects}, {@link streamObjects}).
 */
export interface CsvParseObjectsOptions<T = string> extends CsvParseOptions<T> {
  /**
   * Header source: `true` reads headers from the first row; a string array
   * supplies explicit column names so row 1 is parsed as data.
   *
   * @default true
   */
  headers?: true | readonly string[]
  /**
   * Reject duplicate header names with `CsvError('ERR_CSV_DUPLICATE_HEADER')`.
   *
   * @default false
   */
  rejectDuplicateHeaders?: boolean
  /**
   * Transform each header name before building record keys.
   */
  transformHeader?: CsvTransformHeaderFn
  /**
   * Create record objects with `Object.create(null)` instead of plain `{}`.
   * Plain objects are already protected against `__proto__`, `constructor`, and
   * `prototype` mutation.
   *
   * @default false
   */
  nullPrototype?: boolean
}

/**
 * Options for {@link createCsvParseStream}.
 */
export interface CsvParseStreamOptions<T = string>
  extends CsvParseObjectsOptions<T> {
  /**
   * Emit keyed record objects instead of string arrays.
   *
   * @default false
   */
  objects?: boolean
}

/**
 * Context passed to {@link CsvFormatValueFn}.
 */
export interface CsvFormatValueContext {
  /** 0-based data row index. */
  readonly row: number
  /** 0-based column index. */
  readonly column: number
  /** Column header name when available. */
  readonly header?: string
}

/**
 * Custom cell value serializer.
 */
export type CsvFormatValueFn = (
  value: unknown,
  context: CsvFormatValueContext
) => string

/**
 * Options for {@link stringify} and {@link CsvWriter}.
 */
export interface CsvStringifyOptions {
  /**
   * Single-character field delimiter.
   *
   * @default ','
   */
  delimiter?: string
  /**
   * Single-character quote delimiter, or `false` / `''` to disable quoting.
   *
   * @default '"'
   */
  quote?: string | false
  /**
   * Line terminator sequence (`'\r\n'` per RFC 4180, or `'\n'`).
   *
   * @default '\r\n'
   */
  newline?: string
  /**
   * Append a trailing newline after the final row.
   *
   * @default true
   */
  trailingNewline?: boolean
  /**
   * Always enclose every field in quotes.
   *
   * @default false
   */
  quoteAll?: boolean
  /**
   * Prepend a UTF-8 BOM (`U+FEFF` / `0xEF 0xBB 0xBF`) to the output.
   *
   * @default false
   */
  bom?: boolean
  /**
   * Neutralize spreadsheet CSV formula injection by prefixing values starting
   * with `=`, `+`, `-`, `@`, `\t`, `\n`, or `\r` (ignoring leading `U+FEFF`)
   * with a single quote (`'`). Native JS `number` and `bigint` values are left
   * unprefixed unless formatted via `formatValue`.
   *
   * @default false
   */
  escapeFormulas?: boolean
  /**
   * Optional explicit column names (written as header row when `header: true`).
   */
  columns?: readonly string[]
  /**
   * Emit a header row (defaults to `true` for {@link stringifyObjects}, `false` for {@link stringify}).
   */
  header?: boolean
  /**
   * Custom cell serializer.
   */
  formatValue?: CsvFormatValueFn
}

/**
 * Options for {@link stringifyObjects}.
 */
export interface CsvStringifyObjectsOptions extends CsvStringifyOptions {
  /**
   * Emit a header row.
   *
   * @default true
   */
  header?: boolean
}

/**
 * Options for {@link createCsvStringifyStream}.
 */
export interface CsvStringifyStreamOptions extends CsvStringifyOptions {
  /**
   * Output chunk format: `'string'` (default) or `'bytes'` (`Uint8Array`).
   *
   * @default 'string'
   */
  output?: 'string' | 'bytes'
}

/**
 * Parsed CSV row of values.
 */
export type CsvRow<T = string> = T[]

/**
 * Parsed CSV record object keyed by header name.
 */
export type CsvRecord<T = string> = Record<string, T>

/**
 * Readable source accepted by {@link streamRows} and {@link streamObjects}.
 */
export type CsvAsyncSource =
  | CsvInput
  | Iterable<CsvInput>
  | AsyncIterable<CsvInput>
  | ReadableStream<CsvInput>

/**
 * Synchronous source accepted by {@link streamRowsSync} and {@link streamObjectsSync}.
 */
export type CsvSyncSource = CsvInput | Iterable<CsvInput>
