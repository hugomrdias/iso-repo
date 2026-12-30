/**
 * OOXML constants, Excel hard limits, and default security budgets.
 *
 * @module
 */

/**
 * @import { XlsxLimits, XlsxXmlLimits } from './types.js'
 */

/** Excel maximum rows per worksheet (`2^20`). */
export const EXCEL_MAX_ROWS = 1_048_576

/** Excel maximum columns per worksheet (`2^14`, column `XFD`). */
export const EXCEL_MAX_COLUMNS = 16_384

/** Excel maximum characters per cell (`2^15 - 1`). */
export const EXCEL_MAX_CELL_CHARS = 32_767

/** Excel maximum characters per worksheet name. */
export const EXCEL_MAX_SHEET_NAME_CHARS = 31

/** Excel maximum cell style (`xf`) count. */
export const EXCEL_MAX_STYLES = 65_430

/**
 * Default security and resource limits enforced by `iso-xlsx-codec`.
 *
 * @type {Readonly<XlsxLimits>}
 */
export const DEFAULT_XLSX_LIMITS = Object.freeze({
  maxSheets: 256,
  maxRows: EXCEL_MAX_ROWS,
  maxColumns: EXCEL_MAX_COLUMNS,
  maxCells: 10_000_000,
  maxSharedStrings: 2_000_000,
  maxCellChars: EXCEL_MAX_CELL_CHARS,
  maxStyles: EXCEL_MAX_STYLES,
  maxXmlChunkBytes: 65_536,
  maxArchiveBytes: 67_108_864,
})

/**
 * Default XML scanner limits applied to every OOXML XML part.
 *
 * @type {Readonly<Required<Pick<XlsxXmlLimits, 'maxDepth' | 'maxAttributes'>>>}
 */
export const DEFAULT_XML_LIMITS = Object.freeze({
  maxDepth: 64,
  maxAttributes: 128,
})

// OOXML namespaces
export const NS_CONTENT_TYPES =
  'http://schemas.openxmlformats.org/package/2006/content-types'
export const NS_PACKAGE_RELS =
  'http://schemas.openxmlformats.org/package/2006/relationships'
export const NS_SPREADSHEETML =
  'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
export const NS_OFFICE_RELS =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

// Relationship types (standard ECMA-376 + strict OOXML)
export const REL_OFFICE_DOC =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument'
export const REL_OFFICE_DOC_STRICT =
  'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument'

export const REL_WORKSHEET =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet'
export const REL_WORKSHEET_STRICT =
  'http://purl.oclc.org/ooxml/officeDocument/relationships/worksheet'

export const REL_STYLES =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles'
export const REL_STYLES_STRICT =
  'http://purl.oclc.org/ooxml/officeDocument/relationships/styles'

export const REL_SHARED_STRINGS =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings'
export const REL_SHARED_STRINGS_STRICT =
  'http://purl.oclc.org/ooxml/officeDocument/relationships/sharedStrings'

// Content types
export const CT_RELS =
  'application/vnd.openxmlformats-package.relationships+xml'
export const CT_WORKBOOK =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'
export const CT_WORKSHEET =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'
export const CT_STYLES =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml'
export const CT_SHARED_STRINGS =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml'

/**
 * Standard Excel error literals recognized by OOXML `t="e"` cells.
 */
export const EXCEL_ERROR_LITERALS = new Set([
  '#NULL!',
  '#DIV/0!',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#NUM!',
  '#N/A',
  '#GETTING_DATA',
  '#SPILL!',
  '#CALC!',
])

/**
 * Shared UTF-8 TextEncoder instance.
 */
export const UTF8_ENCODER = new TextEncoder()
