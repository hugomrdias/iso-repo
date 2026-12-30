/**
 * Public TypeScript definitions for `iso-xlsx-codec`.
 *
 * @module
 */

import type {
  ZipCodec,
  ZipCompressionMethodInput,
  ZipLimits,
  ZipReadSource,
} from 'iso-zip-codec/types'

/**
 * Structured `ERR_XLSX_*` error codes emitted by {@link XlsxError}.
 */
export type XlsxErrorCode =
  | 'ERR_XLSX_INVALID_ARCHIVE'
  | 'ERR_XLSX_INVALID_ZIP'
  | 'ERR_XLSX_INVALID_XML'
  | 'ERR_XLSX_INVALID_RELATIONSHIP'
  | 'ERR_XLSX_INVALID_CELL_REF'
  | 'ERR_XLSX_INVALID_SHEET_NAME'
  | 'ERR_XLSX_SHEET_NOT_FOUND'
  | 'ERR_XLSX_INVALID_VALUE'
  | 'ERR_XLSX_INVALID_OPTIONS'
  | 'ERR_XLSX_INVALID_STATE'
  | 'ERR_XLSX_LIMIT_EXCEEDED'
  | 'ERR_XLSX_UNSUPPORTED'
  | 'ERR_XLSX_ABORTED'

/**
 * Optional metadata attached to an {@link XlsxError}.
 */
export interface XlsxErrorDetails {
  /** Zero-based sheet index where the error occurred, if applicable. */
  sheetIndex?: number
  /** Zero-based row index where the error occurred, if applicable. */
  row?: number
  /** Zero-based column index where the error occurred, if applicable. */
  column?: number
  /** Name of the configured {@link XlsxLimits} budget that was exceeded. */
  limit?: keyof XlsxLimits
  /** Underlying error cause, if rethrown from ZIP/XML/CSV/stream layers. */
  cause?: unknown
}

/**
 * Security and resource limits enforced by XLSX readers and writers.
 */
export interface XlsxLimits {
  /** Maximum number of sheets in a workbook. Default: `256`. */
  maxSheets: number
  /** Maximum number of rows per sheet (capped at Excel's `1_048_576`). Default: `1_048_576`. */
  maxRows: number
  /** Maximum number of columns per sheet (capped at Excel's `16_384`). Default: `16_384`. */
  maxColumns: number
  /** Maximum cumulative materialized cells across a read/write operation. Default: `10_000_000`. */
  maxCells: number
  /** Maximum number of entries in `sharedStrings.xml`. Default: `2_000_000`. */
  maxSharedStrings: number
  /** Maximum UTF-16 code units in a single cell string (capped at Excel's `32_767`). Default: `32_767`. */
  maxCellChars: number
  /** Maximum number of styles / number formats in `styles.xml`. Default: `65_430`. */
  maxStyles: number
  /** Maximum decompressed XML chunk byte length fed into `XmlScanner` at once. Default: `65_536`. */
  maxXmlChunkBytes: number
  /** Maximum archive bytes buffered when `mode: 'buffered'` is explicitly enabled on a stream. Default: `67_108_864` (64 MiB). */
  maxArchiveBytes: number
}

/**
 * Passthrough XML scanner limits applied to every OOXML XML part.
 */
export interface XlsxXmlLimits {
  /** Maximum XML input size in UTF-8 bytes per part. */
  maxBytes?: number
  /** Maximum XML element nesting depth. Default: `64`. */
  maxDepth?: number
  /** Maximum XML attributes per element. Default: `128`. */
  maxAttributes?: number
  /** Maximum XML nodes per part. */
  maxNodes?: number
}

/**
 * Known Excel error literal values.
 */
export type XlsxExcelErrorLiteral =
  | '#NULL!'
  | '#DIV/0!'
  | '#VALUE!'
  | '#REF!'
  | '#NAME?'
  | '#NUM!'
  | '#N/A'
  | '#GETTING_DATA'
  | '#SPILL!'
  | '#CALC!'
  | (string & {})

/**
 * Excel error cell representation.
 */
export interface XlsxErrorCell {
  /** Excel error string (e.g. `'#DIV/0!'`, `'#N/A'`). */
  error: XlsxExcelErrorLiteral
}

/**
 * Scalar cell value (non-formula).
 */
export type XlsxScalarValue =
  string | number | boolean | Date | XlsxErrorCell | null

/**
 * Explicit formula cell representation preserving both the formula text and its
 * cached value. `iso-xlsx-codec` never evaluates formulas.
 */
export interface XlsxFormulaCell {
  /** Formula expression (without leading `=`, e.g. `'SUM(A1:A10)'`). */
  formula: string
  /** Cached formula result value, or `null` when absent. */
  value: XlsxScalarValue
}

/**
 * Decoded cell value returned by XLSX readers.
 */
export type XlsxCellValue = XlsxScalarValue | XlsxFormulaCell

/**
 * Font style options for buffered `writeXlsx`.
 */
export interface XlsxFontStyle {
  /** Font family name (e.g. `'Calibri'`). */
  name?: string
  /** Font size in points (e.g. `11`). */
  size?: number
  /** Bold weight. */
  bold?: boolean
  /** Italic style. */
  italic?: boolean
  /** Single underline. */
  underline?: boolean
  /** Strikethrough. */
  strike?: boolean
  /** Hex RGB or ARGB color (e.g. `'#1F4E79'` or `'FF1F4E79'`). */
  color?: string
}

/**
 * Solid fill style options for buffered `writeXlsx`.
 */
export interface XlsxFillStyle {
  /** Hex RGB or ARGB fill foreground color (e.g. `'#D9E1F2'`). */
  color: string
}

/**
 * Cell alignment options for buffered `writeXlsx`.
 */
export interface XlsxAlignmentStyle {
  /** Horizontal alignment. */
  horizontal?: 'left' | 'center' | 'right' | 'fill' | 'justify'
  /** Vertical alignment. */
  vertical?: 'top' | 'center' | 'bottom'
  /** Wrap long text within the cell. */
  wrapText?: boolean
}

/**
 * Presentation style for a cell in buffered `writeXlsx`.
 */
export interface XlsxCellStyle {
  /** Built-in Excel `numFmtId` or custom Excel format code string (e.g. `'#,##0.00'`, `'yyyy-mm-dd'`). */
  numFmt?: string | number
  /** Font properties. */
  font?: XlsxFontStyle
  /** Solid background fill. */
  fill?: XlsxFillStyle
  /** Text alignment and wrapping. */
  alignment?: XlsxAlignmentStyle
}

/**
 * Cell wrapper attaching presentation styles to a value in `writeXlsx`.
 */
export interface XlsxStyledCell {
  /** Cell value (ordinary strings always serialize as literal strings, never formulas). */
  value: XlsxCellValue | undefined
  /** Optional cell style. */
  style?: XlsxCellStyle
}

/**
 * Formula cell input accepting an optional cached value and style.
 */
export interface XlsxFormulaCellInput {
  /** Formula expression (leading `=` is stripped if supplied). */
  formula: string
  /** Optional cached value stored alongside `<f>`. */
  value?: XlsxScalarValue
  /** Optional cell style. */
  style?: XlsxCellStyle
}

/**
 * Error cell input accepting an optional style.
 */
export interface XlsxErrorCellInput {
  /** Excel error string (e.g. `'#DIV/0!'`, `'#N/A'`). */
  error: XlsxExcelErrorLiteral
  /** Optional cell style. */
  style?: XlsxCellStyle
}

/**
 * Any cell value accepted by XLSX writers.
 */
export type XlsxCellInput =
  | XlsxScalarValue
  | undefined
  | XlsxFormulaCellInput
  | XlsxErrorCellInput
  | XlsxStyledCell

/**
 * A row of cell inputs accepted by XLSX writers.
 */
export type XlsxRowInput = readonly XlsxCellInput[]

/**
 * Column width/visibility specification for a worksheet.
 */
export interface XlsxColumnSpec {
  /** Column width in Excel character units. */
  width?: number
  /** Hide this column. */
  hidden?: boolean
  /** Optional 0-based start column index (defaults to array index). */
  index?: number
}

/**
 * Freeze pane specification for a worksheet.
 */
export interface XlsxFreezePane {
  /** Number of top rows to freeze (`>= 0`). */
  rows?: number
  /** Number of leftmost columns to freeze (`>= 0`). */
  columns?: number
}

/**
 * Zero-based rectangular merge range.
 */
export interface XlsxMergeRange {
  startRow: number
  startCol: number
  endRow: number
  endCol: number
}

/**
 * Decoded A1 cell coordinate (zero-based).
 */
export interface XlsxCellCoords {
  /** Zero-based row index (`0..1_048_575`). */
  row: number
  /** Zero-based column index (`0..16_383`). */
  col: number
}

/**
 * Semantic classification of an Excel number format.
 * - `'none'`: general, numeric, currency, percent, scientific, or text format.
 * - `'date'`: calendar date without time-of-day components (e.g. `yyyy-mm-dd`, built-in `14–17`).
 * - `'datetime'`: calendar date with time-of-day components (e.g. `yyyy-mm-dd hh:mm:ss`, built-in `22`).
 * - `'time'`: clock time-of-day without calendar date components (e.g. `h:mm`, `mm:ss`, built-in `18–21`, `32–33`, `45`, `47`).
 * - `'duration'`: elapsed duration using `[h]`/`[m]`/`[s]` (e.g. `[h]:mm`, built-in `46`).
 */
export type XlsxFormatKind = 'none' | 'date' | 'datetime' | 'time' | 'duration'

/**
 * Resolved number-format metadata for an `<xf>` entry in `xl/styles.xml`.
 */
export interface XlsxNumberFormat {
  /** Semantic classification of the number format. */
  readonly kind: XlsxFormatKind
  /** Resolved `numFmtId` (`0` for General or when omitted). */
  readonly numFmtId: number
  /** Custom `formatCode` string from `<numFmts>`, when defined in `xl/styles.xml`. */
  readonly formatCode?: string
}

/**
 * Context passed to a custom numeric cell formatter ({@link XlsxFormatNumber}).
 */
export interface XlsxNumberFormatContext {
  /** Zero-based row index. */
  readonly row: number
  /** Zero-based column index. */
  readonly column: number
  /** Zero-based `<cellXfs>` style index from the cell's `s` attribute, or `-1` when absent. */
  readonly styleIndex: number
  /** Whether the workbook uses the 1904 date system. */
  readonly date1904: boolean
}

/**
 * Custom per-cell formatter invoked for numeric cells (`t=""` / `t="n"`).
 * When provided, its return value replaces default date/number conversion
 * (including when `rawDates: true` is set).
 */
export type XlsxFormatNumber = (
  value: number,
  format: XlsxNumberFormat,
  context: XlsxNumberFormatContext
) => XlsxScalarValue

/**
 * Handling policy for out-of-range Excel calendar date serials (`< 0`, or
 * `>= 2_958_466` in 1900 mode / `>= 2_957_004` in 1904 mode, past `9999-12-31`,
 * which Excel displays as `###`).
 * - `'raw'` (default): keep the raw numeric serial without throwing or fabricating bogus dates.
 * - `'null'`: return `null`.
 * - `'error'`: throw `XlsxError('ERR_XLSX_INVALID_VALUE')`.
 */
export type XlsxDateOutOfRangePolicy = 'raw' | 'null' | 'error'

/**
 * Handling policy for Excel's fictitious 1900 serial `60` (`1900-02-29`).
 * - `'error'` (default): throw `XlsxError('ERR_XLSX_INVALID_VALUE')` rather than silently corrupting the date.
 * - `'raw'`: return the raw numeric serial in reader APIs (or `null` in `excelSerialToDate`).
 * - `'null'`: return `null`.
 * - `'feb28'`: clamp to `1900-02-28` (preserving fractional time of day).
 * - `'mar1'`: map to `1900-03-01` (preserving fractional time of day).
 */
export type XlsxSerial60Policy = 'error' | 'raw' | 'null' | 'feb28' | 'mar1'

/**
 * Options for {@link dateToExcelSerial}.
 */
export interface DateToExcelSerialOptions {
  /** Use the 1904 date system instead of 1900. Default: `false`. */
  date1904?: boolean
}

/**
 * Options for {@link excelSerialToDate}.
 */
export interface ExcelSerialToDateOptions {
  /** Use the 1904 date system instead of 1900. Default: `false`. */
  date1904?: boolean
  /** Policy for Excel 1900 fictitious serial `60` (`1900-02-29`). Default: `'error'`. */
  serial60?: Exclude<XlsxSerial60Policy, 'raw'>
}

/**
 * Sheet visibility state from `xl/workbook.xml`.
 */
export type XlsxSheetState = 'visible' | 'hidden' | 'veryHidden'

/**
 * Sheet selector: 0-based sheet index or exact sheet name.
 */
export type XlsxSheetSelector = number | string

/**
 * Materialized worksheet returned by `readXlsx` or `XlsxSheetHandle.read()`.
 */
export interface XlsxSheet {
  /** Worksheet name from `xl/workbook.xml`. */
  readonly name: string
  /** Zero-based worksheet index in workbook order. */
  readonly index: number
  /** Visibility state (`'visible'`, `'hidden'`, or `'veryHidden'`). */
  readonly state: XlsxSheetState
  /** Materialized rows of cell values. */
  readonly rows: XlsxCellValue[][]
  /** Merged cell ranges declared in the worksheet (e.g. `['A1:C1']`). */
  readonly merges: string[]
}

/**
 * Materialized workbook returned by `readXlsx`.
 */
export interface XlsxWorkbook {
  /** Whether the workbook uses the 1904 date system. */
  readonly date1904: boolean
  /** Materialized worksheets (filtered by `options.sheets` when supplied). */
  readonly sheets: XlsxSheet[]
}

/**
 * Single streamed row yielded by `streamXlsxRows` and `XlsxSheetHandle.streamRows()`.
 */
export interface XlsxStreamRow {
  /** Zero-based row index from the worksheet (`<row r="N">` -> `N - 1`). */
  readonly row: number
  /** Cell values reconstructed from cell references (sparse gaps filled with `null`). */
  readonly cells: XlsxCellValue[]
}

/**
 * Input source accepted by XLSX readers (`openXlsx`, `readXlsx`, `streamXlsxRows`).
 */
export type XlsxReadSource = ZipReadSource

/**
 * Shared options for opening and reading XLSX archives.
 */
export interface XlsxOpenOptions {
  /** Partial override of default XLSX security limits. */
  limits?: Partial<XlsxLimits>
  /**
   * Passthrough ZIP reader security limits.
   *
   * Note: `iso-zip-codec` enforces default ZIP-bomb budgets (`maxEntryBytes`
   * = 100 MiB, `maxDecompressedBytes` = 256 MiB). Raise `zipLimits` explicitly
   * when reading trusted workbooks whose individual worksheet XML exceeds
   * 100 MiB uncompressed.
   */
  zipLimits?: Partial<ZipLimits>
  /** Passthrough XML scanner security limits. */
  xmlLimits?: XlsxXmlLimits
  /** Pluggable DEFLATE codec forwarded to `iso-zip-codec`. */
  codec?: ZipCodec
  /** Policy for Excel 1900 fictitious date serial `60`. Default: `'error'`. */
  serial60?: XlsxSerial60Policy
  /**
   * Policy for out-of-range calendar date serials (`< 0`, or past `9999-12-31`,
   * which Excel renders as `###`). Default: `'raw'`.
   */
  dateOutOfRange?: XlsxDateOutOfRangePolicy
  /** Keep date-formatted numbers as raw serial numbers instead of converting to `Date`. Default: `false`. */
  rawDates?: boolean
  /**
   * Optional per-cell numeric formatter receiving each numeric cell's raw value
   * and resolved {@link XlsxNumberFormat} metadata. When supplied, replaces
   * default date/number conversion (even when `rawDates: true`).
   */
  formatNumber?: XlsxFormatNumber
  /** Optional `AbortSignal` to cancel reading. */
  signal?: AbortSignal
}

/**
 * Options for reading or streaming a single worksheet.
 */
export interface XlsxSheetReadOptions {
  /** Partial override of XLSX limits for this sheet read. */
  limits?: Partial<XlsxLimits>
  /** Override `serial60` policy for this read. */
  serial60?: XlsxSerial60Policy
  /** Override `dateOutOfRange` policy for this read. */
  dateOutOfRange?: XlsxDateOutOfRangePolicy
  /** Keep date-formatted numbers as raw serial numbers. */
  rawDates?: boolean
  /** Override `formatNumber` callback for this read. */
  formatNumber?: XlsxFormatNumber
  /**
   * Skip completely empty rows when materializing `sheet.rows` in `read()`.
   * Default: `false` (preserves sparse row positions).
   */
  skipEmptyRows?: boolean
  /** Include empty gap rows in `streamRows()`. Default: `false`. */
  includeEmptyRows?: boolean
  /** Optional `AbortSignal` to cancel this sheet read. */
  signal?: AbortSignal
}

/**
 * Options for {@link readXlsx}.
 */
export interface XlsxReadOptions extends XlsxOpenOptions {
  /**
   * Optional list of sheets (by 0-based index or exact name) to selectively
   * decompress and read. Untouched sheets are never decompressed.
   */
  sheets?: readonly XlsxSheetSelector[]
  /** Skip empty rows when materializing `sheet.rows`. Default: `false`. */
  skipEmptyRows?: boolean
}

/**
 * Options for {@link streamXlsxRows}.
 */
export interface XlsxStreamRowsOptions extends XlsxOpenOptions {
  /** Target sheet by 0-based index or exact name. Default: `0`. */
  sheet?: XlsxSheetSelector
  /** Include empty gap rows between sparse row indices. Default: `false`. */
  includeEmptyRows?: boolean
}

/**
 * Options for header-to-object reading (`readXlsxObjects`, `sheet.readObjects`, `sheet.streamObjects`).
 */
export interface XlsxReadObjectsOptions extends XlsxOpenOptions {
  /** Target sheet by 0-based index or exact name. Default: `0`. */
  sheet?: XlsxSheetSelector
  /**
   * Header source: `true` uses the first non-empty row as column headers;
   * a string array supplies explicit headers so row 0 is treated as data.
   * When duplicate header names appear, the last column wins unless
   * `rejectDuplicateHeaders: true` is set.
   * Default: `true`.
   */
  headers?: true | readonly string[]
  /** Reject duplicate header column names with `ERR_XLSX_INVALID_VALUE`. Default: `false` (last column wins). */
  rejectDuplicateHeaders?: boolean
  /** Optional transform applied to each header string. */
  transformHeader?: (header: string, column: number) => string
  /** Create row objects with `Object.create(null)` instead of plain `{}`. Default: `false`. */
  nullPrototype?: boolean
  /** Skip completely empty data rows. Default: `true`. */
  skipEmptyRows?: boolean
}

/**
 * Handle to a single worksheet inside an {@link XlsxWorkbookHandle}.
 */
export interface XlsxSheetHandle {
  /** Worksheet name. */
  readonly name: string
  /** Zero-based worksheet index. */
  readonly index: number
  /** Visibility state. */
  readonly state: XlsxSheetState
  /** Resolved OOXML ZIP entry path for this worksheet. */
  readonly path: string
  /** Selectively decompress and materialize this worksheet. */
  read: (options?: XlsxSheetReadOptions) => Promise<XlsxSheet>
  /** Stream rows from this worksheet in `O(row)` working memory. */
  streamRows: (
    options?: XlsxSheetReadOptions
  ) => AsyncGenerator<XlsxStreamRow, void, void>
  /** Read this worksheet as header-keyed objects (safe against `__proto__`/`constructor`/`prototype`). */
  readObjects: (
    options?: Omit<XlsxReadObjectsOptions, 'sheet'>
  ) => Promise<Record<string, XlsxCellValue>[]>
  /** Stream this worksheet as header-keyed objects in `O(row)` memory. */
  streamObjects: (
    options?: Omit<XlsxReadObjectsOptions, 'sheet'>
  ) => AsyncGenerator<Record<string, XlsxCellValue>, void, void>
}

/**
 * Central-directory indexed OOXML workbook handle returned by `openXlsx`.
 *
 * Opening a workbook reads only OOXML metadata (`_rels/.rels`, `workbook.xml`,
 * `workbook.xml.rels`, `styles.xml`) without decompressing any worksheet until
 * explicitly requested.
 */
export interface XlsxWorkbookHandle {
  /** Whether the workbook uses the 1904 date system. */
  readonly date1904: boolean
  /** Sheet names in workbook order. */
  readonly sheetNames: readonly string[]
  /** Lazy handles for each sheet in workbook order. */
  readonly sheets: readonly XlsxSheetHandle[]
  /** Resolved number-format metadata for each `<xf>` entry in `xl/styles.xml`. */
  readonly styles: readonly XlsxNumberFormat[]
  /** Look up resolved number-format metadata by 0-based `<cellXfs>` style index. */
  getStyle: (index: number) => XlsxNumberFormat | undefined
  /** Look up a sheet handle by 0-based index or exact name. */
  getSheet: (selector: XlsxSheetSelector) => XlsxSheetHandle | undefined
  /** Selectively read a single worksheet by 0-based index or exact name. */
  readSheet: (
    selector: XlsxSheetSelector,
    options?: XlsxSheetReadOptions
  ) => Promise<XlsxSheet>
  /** Stream rows from a single worksheet (defaults to sheet `0`). */
  streamRows: (
    selector?: XlsxSheetSelector,
    options?: XlsxSheetReadOptions
  ) => AsyncGenerator<XlsxStreamRow, void, void>
  /** Read a single worksheet as header-keyed objects (defaults to sheet `0`). */
  readObjects: (
    selector?: XlsxSheetSelector,
    options?: Omit<XlsxReadObjectsOptions, 'sheet'>
  ) => Promise<Record<string, XlsxCellValue>[]>
  /** Stream a single worksheet as header-keyed objects (defaults to sheet `0`). */
  streamObjects: (
    selector?: XlsxSheetSelector,
    options?: Omit<XlsxReadObjectsOptions, 'sheet'>
  ) => AsyncGenerator<Record<string, XlsxCellValue>, void, void>
}

/**
 * Sheet definition for buffered `writeXlsx`.
 */
export interface XlsxSheetInput {
  /** Valid Excel sheet name (1–31 chars, no `[]:*?/\`, case-insensitive unique). */
  name: string
  /** Rows of cell inputs. */
  rows: Iterable<XlsxRowInput>
  /** Optional column width/visibility definitions. */
  columns?: readonly XlsxColumnSpec[]
  /** Optional frozen top rows / left columns. */
  freeze?: XlsxFreezePane
  /** Optional merged cell ranges (A1 range strings like `'A1:C1'` or coordinate objects). */
  merges?: readonly (string | XlsxMergeRange)[]
  /** Optional AutoFilter range (e.g. `'A1:D10'`). */
  autoFilter?: string
}

/**
 * Workbook input accepted by buffered `writeXlsx`.
 */
export interface XlsxWorkbookInput {
  /** One or more worksheets. */
  sheets: readonly XlsxSheetInput[]
  /** Use the 1904 date system. Default: `false`. */
  date1904?: boolean
}

/**
 * Shared writer options for `writeXlsx`, `streamXlsx`, `createXlsxWriteStream`, and `XlsxStreamWriter`.
 */
export interface XlsxWriteOptions {
  /** ZIP compression method (`'deflate'` or `'store'`). Default: `'deflate'`. */
  method?: ZipCompressionMethodInput
  /** Use the 1904 date system. Default: `false`. */
  date1904?: boolean
  /**
   * Deduplicate repeated string values into `xl/sharedStrings.xml` in buffered
   * `writeXlsx`. Default: `false` (uses `inlineStr` for faster, lower-memory writes).
   */
  sharedStrings?: boolean
  /** Partial override of XLSX limits. */
  limits?: Partial<XlsxLimits>
  /** Pluggable DEFLATE codec forwarded to `iso-zip-codec`. */
  codec?: ZipCodec
  /** Default timestamp for ZIP entries. */
  defaultLastModified?: Date | number
  /** Optional `AbortSignal` to cancel writing. */
  signal?: AbortSignal
}

/**
 * Sheet descriptor for streaming `streamXlsx`.
 */
export interface XlsxStreamSheetInput {
  /** Valid Excel sheet name. */
  name: string
  /** Sync iterable, async iterable, or `ReadableStream` of row arrays. */
  rows:
    | Iterable<XlsxRowInput>
    | AsyncIterable<XlsxRowInput>
    | ReadableStream<XlsxRowInput>
  /** Optional column width/visibility definitions (emitted before `<sheetData>`). */
  columns?: readonly XlsxColumnSpec[]
  /** Optional frozen pane configuration (emitted before `<sheetData>`). */
  freeze?: XlsxFreezePane
}

/**
 * Metadata-only sheet declaration for `XlsxStreamWriter` (names must be known
 * upfront so metadata entries are emitted before worksheet XML).
 */
export interface XlsxStreamSheetSpec {
  /** Valid Excel sheet name. */
  name: string
  /** Optional column definitions. */
  columns?: readonly XlsxColumnSpec[]
  /** Optional frozen pane configuration. */
  freeze?: XlsxFreezePane
}

/**
 * Options for `XlsxStreamWriter`.
 */
export interface XlsxStreamWriterOptions
  extends Omit<XlsxWriteOptions, 'sharedStrings'> {
  /** Predeclared sheet list. Defaults to `[{ name: 'Sheet1' }]`. */
  sheets?: readonly XlsxStreamSheetSpec[]
  /** Flush threshold in characters for worksheet XML chunking. Default: `32_768`. */
  chunkSize?: number
}

/**
 * Options for `createXlsxWriteStream`.
 */
export interface XlsxWriteStreamOptions
  extends Omit<XlsxWriteOptions, 'sharedStrings'> {
  /** Worksheet name. Default: `'Sheet1'`. */
  sheetName?: string
  /** Optional column definitions. */
  columns?: readonly XlsxColumnSpec[]
  /** Optional frozen pane configuration. */
  freeze?: XlsxFreezePane
  /** Flush threshold in characters for worksheet XML chunking. Default: `32_768`. */
  chunkSize?: number
}

/**
 * CSV input source accepted by `csvToXlsx` and `streamCsvToXlsx`.
 */
export type XlsxCsvInputSource =
  | string
  | Uint8Array
  | Iterable<string | Uint8Array>
  | AsyncIterable<string | Uint8Array>
  | ReadableStream<string | Uint8Array>

/**
 * Context passed to a custom CSV → XLSX `cast` callback.
 */
export interface CsvToXlsxCastContext {
  /** Zero-based row index. */
  readonly row: number
  /** Zero-based column index. */
  readonly column: number
}

/**
 * Options for CSV → XLSX transforms (`csvToXlsx`, `streamCsvToXlsx`, `createCsvToXlsxStream`).
 */
export interface CsvToXlsxOptions extends XlsxWriteStreamOptions {
  /** Single-character CSV field delimiter. Default: `','`. */
  delimiter?: string
  /** Single-character quote delimiter, or `false` to disable quoting. Default: `'"'`. */
  quote?: string | false
  /** Enforce strict RFC 4180 quote validation. Default: `true`. */
  strictQuotes?: boolean
  /** Reject rows with mismatched column counts. Default: `false`. */
  strictColumnCount?: boolean
  /** Strip leading UTF-8 BOM. Default: `true`. */
  bom?: boolean
  /** Skip empty CSV lines. Default: `false`. */
  skipEmptyLines?: boolean | 'greedy'
  /** Trim unquoted whitespace. Default: `false`. */
  trim?: boolean
  /** Single-character comment prefix. Default: `''`. */
  comment?: string
  /** Maximum CSV input bytes. Default: `67_108_864` (64 MiB). */
  maxBytes?: number
  /**
   * Opt-in typed coercion of CSV fields (numbers without leading zeros,
   * booleans, ISO `YYYY-MM-DD` dates). Default: `false` (preserves all fields
   * as exact literal strings so leading zeros in IDs/ZIP codes are preserved).
   */
  coerceTypes?: boolean
  /**
   * Keep row 0 as literal strings when `coerceTypes: true`. Default: `true`.
   */
  headerRow?: boolean
  /**
   * Optional custom per-cell converter. Takes precedence over `coerceTypes`.
   */
  cast?: (value: string, context: CsvToXlsxCastContext) => XlsxCellInput
}

/**
 * Streaming layout mode for forward-only XLSX → CSV byte streams.
 * - `'strict'` (default): requires metadata-first known-size ZIP entries for
 *   true `O(row)` streaming; fails fast with `ERR_XLSX_UNSUPPORTED` rather than
 *   silently buffering an incompatible archive.
 * - `'buffered'`: explicitly allows buffering a forward-only byte stream up to
 *   `limits.maxArchiveBytes` before reading via the central directory.
 */
export type XlsxToCsvStreamMode = 'strict' | 'buffered'

/**
 * Source accepted by `streamXlsxToCsv` (either random-access or forward-only byte stream).
 */
export type XlsxToCsvSource =
  XlsxReadSource | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>

/**
 * Options for XLSX → CSV transforms (`xlsxToCsv`, `streamXlsxToCsv`, `createXlsxToCsvStream`).
 */
export interface XlsxToCsvOptions extends XlsxOpenOptions {
  /** Target sheet by 0-based index or exact name. Default: `0`. */
  sheet?: XlsxSheetSelector
  /** Single-character CSV delimiter. Default: `','`. */
  delimiter?: string
  /** Single-character quote delimiter, or `false`. Default: `'"'`. */
  quote?: string | false
  /** CSV line ending. Default: `'\r\n'`. */
  newline?: string
  /** Emit trailing newline after final row. Default: `true`. */
  trailingNewline?: boolean
  /** Always quote every CSV field. Default: `false`. */
  quoteAll?: boolean
  /** Prepend UTF-8 BOM to CSV output. Default: `false`. */
  bom?: boolean
  /**
   * Neutralize spreadsheet CSV formula injection (`=`, `+`, `-`, `@`, `\t`, `\n`, `\r`).
   * Defaults to `true` on XLSX → CSV for spreadsheet safety.
   */
  escapeFormulas?: boolean
  /** Include empty gap rows between sparse worksheet rows. Default: `false`. */
  includeEmptyRows?: boolean
  /**
   * Streaming mode when reading from a forward-only byte stream (`ReadableStream`
   * / `AsyncIterable` / `createXlsxToCsvStream`). Default: `'strict'`.
   */
  mode?: XlsxToCsvStreamMode
  /** Custom formatter for `Date` cells. Default: ISO 8601 (`YYYY-MM-DD` at UTC midnight, else `.toISOString()`). */
  formatDate?: (date: Date) => string
  /** Custom formatter for cell values before CSV stringification. */
  formatValue?: (
    value: XlsxCellValue,
    context: { row: number; column: number }
  ) => string
  /** Output chunk format (`'string'` or `'bytes'`). Defaults to `'string'` for `xlsxToCsv`, `'bytes'` for streaming APIs. */
  output?: 'string' | 'bytes'
}
