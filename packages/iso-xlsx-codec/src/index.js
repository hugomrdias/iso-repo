/**
 * Fast, strict, streaming, isomorphic OOXML `.xlsx` spreadsheet codec
 * composing `iso-zip-codec` and `iso-xml-codec`.
 *
 * For optional streaming CSV ↔ XLSX transforms (via optional peer
 * `iso-csv-codec`), import from `iso-xlsx-codec/csv`.
 *
 * @module
 */

export {
  DEFAULT_XLSX_LIMITS,
  EXCEL_MAX_CELL_CHARS,
  EXCEL_MAX_COLUMNS,
  EXCEL_MAX_ROWS,
  EXCEL_MAX_SHEET_NAME_CHARS,
} from './constants.js'
export { decodeCellRef, encodeCellRef } from './coords.js'
export {
  classifyFormatCode,
  classifyNumFmtId,
  dateToExcelSerial,
  excelSerialToDate,
} from './dates.js'
export { XlsxError } from './errors.js'
export {
  openXlsx,
  readXlsx,
  readXlsxObjects,
  streamXlsxRows,
  XlsxSheetHandle,
  XlsxWorkbookHandle,
} from './read.js'
export {
  createXlsxWriteStream,
  streamXlsx,
  writeXlsx,
  XlsxStreamWriter,
} from './write.js'
