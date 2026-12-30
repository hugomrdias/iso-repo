/**
 * OOXML package relationship resolution, workbook/styles metadata parsing,
 * and sharedStrings streaming parser.
 *
 * @module
 */

import { XmlScanner } from 'iso-xml-codec/scanner'
import {
  DEFAULT_XML_LIMITS,
  EXCEL_MAX_STYLES,
  REL_OFFICE_DOC,
  REL_OFFICE_DOC_STRICT,
  REL_SHARED_STRINGS,
  REL_SHARED_STRINGS_STRICT,
  REL_STYLES,
  REL_STYLES_STRICT,
  REL_WORKSHEET,
  REL_WORKSHEET_STRICT,
} from './constants.js'
import { unescapeOoxmlString } from './coords.js'
import { isDateFormatCode, isDateNumFmtId } from './dates.js'
import { wrapCodecError, xlsxError } from './errors.js'
import { readBoundedBytes } from './stream.js'

/**
 * @import { XmlScannerHandlers } from 'iso-xml-codec/types'
 * @import { XlsxLimits, XlsxSheetState, XlsxXmlLimits } from './types.js'
 */

/**
 * @typedef {{ id: string, type: string, target: string, targetMode: string }} OoxmlRelationship
 * @typedef {{ name: string, sheetId: number, rId: string, state: XlsxSheetState }} WorkbookSheetEntry
 * @typedef {{ date1904: boolean, sheets: WorkbookSheetEntry[] }} ParsedWorkbookMeta
 * @typedef {{ name: string, index: number, state: XlsxSheetState, path: string }} ResolvedSheetPart
 * @typedef {{ sheets: ResolvedSheetPart[], stylesPath: string | null, sharedStringsPath: string | null }} ResolvedWorkbookParts
 */

/** @param {string} name */
export function localName(name) {
  const idx = name.indexOf(':')
  return idx === -1 ? name : name.slice(idx + 1)
}

/** @param {XlsxXmlLimits | undefined} xmlLimits */
export function xmlScannerOptions(xmlLimits) {
  return {
    allowDoctype: false,
    strictChars: true,
    maxDepth: xmlLimits?.maxDepth ?? DEFAULT_XML_LIMITS.maxDepth,
    maxAttributes: xmlLimits?.maxAttributes ?? DEFAULT_XML_LIMITS.maxAttributes,
    maxBytes: xmlLimits?.maxBytes,
    maxNodes: xmlLimits?.maxNodes,
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {XmlScannerHandlers} handlers
 * @param {XlsxXmlLimits | undefined} xmlLimits
 */
function scanXmlBytes(bytes, handlers, xmlLimits) {
  const scanner = new XmlScanner(handlers, xmlScannerOptions(xmlLimits))
  try {
    scanner.write(bytes)
    scanner.end()
  } catch (err) {
    throw wrapCodecError(err)
  }
}

/**
 * Parse `xl/styles.xml` into a compact `xfIsDate` table indexed by cell `s`.
 *
 * @param {Uint8Array} bytes
 * @param {XlsxLimits} limits
 * @param {XlsxXmlLimits | undefined} xmlLimits
 * @returns {{ xfIsDate: Uint8Array<ArrayBuffer> }}
 */
export function parseStylesXml(bytes, limits, xmlLimits) {
  /** @type {Map<number, boolean>} */
  const customFmtIsDate = new Map()
  /** @type {number[]} */
  const xfNumFmtIds = []
  let inNumFmts = false
  let inCellXfs = false
  let numFmtCount = 0
  const maxStyles = Math.min(limits.maxStyles, EXCEL_MAX_STYLES)

  scanXmlBytes(
    bytes,
    {
      onOpenTag(name, attrs, selfClosing) {
        const local = localName(name)
        if (local === 'numFmts') {
          if (!selfClosing) inNumFmts = true
        } else if (local === 'cellXfs') {
          if (!selfClosing) inCellXfs = true
        } else if (inNumFmts && local === 'numFmt') {
          if (++numFmtCount > maxStyles) {
            throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxStyles' })
          }
          const id = Number.parseInt(attrs.numFmtId ?? '', 10)
          if (
            attrs.formatCode !== undefined &&
            Number.isInteger(id) &&
            id >= 0
          ) {
            customFmtIsDate.set(id, isDateFormatCode(attrs.formatCode))
          }
        } else if (inCellXfs && local === 'xf') {
          if (xfNumFmtIds.length >= maxStyles) {
            throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxStyles' })
          }
          const id =
            attrs.numFmtId === undefined
              ? 0
              : Number.parseInt(attrs.numFmtId, 10)
          xfNumFmtIds.push(Number.isInteger(id) && id >= 0 ? id : 0)
        }
      },
      onCloseTag(name) {
        const local = localName(name)
        if (local === 'numFmts') inNumFmts = false
        else if (local === 'cellXfs') inCellXfs = false
      },
    },
    xmlLimits
  )

  const xfIsDate = new Uint8Array(xfNumFmtIds.length)
  for (let i = 0; i < xfNumFmtIds.length; i++) {
    const id = xfNumFmtIds[i]
    const custom = customFmtIsDate.get(id)
    xfIsDate[i] = (custom === undefined ? isDateNumFmtId(id) : custom) ? 1 : 0
  }
  return { xfIsDate }
}

/** @param {string} partPath */
export function relsPathForPart(partPath) {
  if (partPath === '') return '_rels/.rels'
  const slash = partPath.lastIndexOf('/')
  return slash === -1
    ? `_rels/${partPath}.rels`
    : `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`
}

/**
 * Resolve an OPC relationship `Target` relative to `sourcePartPath`, rejecting
 * external relationships, URI schemes, backslashes, control chars, and `..` escapes.
 *
 * @param {string} sourcePartPath
 * @param {string} target
 * @param {string} [targetMode]
 * @returns {string}
 */
export function resolveOoxmlTarget(sourcePartPath, target, targetMode) {
  if (
    (targetMode !== undefined &&
      targetMode !== '' &&
      targetMode.toLowerCase() !== 'internal') ||
    typeof target !== 'string' ||
    target.length === 0
  ) {
    throw xlsxError('ERR_XLSX_INVALID_RELATIONSHIP')
  }
  for (let i = 0; i < target.length; i++) {
    const c = target.charCodeAt(i)
    if (c < 0x20 || c === 92 || c === 58) {
      throw xlsxError('ERR_XLSX_INVALID_RELATIONSHIP')
    }
  }

  /** @type {string[]} */
  const segments = []
  let rawPath = target
  if (target.startsWith('/')) {
    rawPath = target.slice(1)
  } else if (sourcePartPath.length > 0) {
    const slash = sourcePartPath.lastIndexOf('/')
    if (slash > 0) {
      for (const seg of sourcePartPath.slice(0, slash).split('/')) {
        if (seg.length > 0) segments.push(seg)
      }
    }
  }

  for (const seg of rawPath.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (segments.length === 0)
        throw xlsxError('ERR_XLSX_INVALID_RELATIONSHIP')
      segments.pop()
    } else {
      segments.push(seg)
    }
  }
  if (segments.length === 0) throw xlsxError('ERR_XLSX_INVALID_RELATIONSHIP')
  return segments.join('/')
}

/**
 * Parse an OPC `.rels` XML document.
 *
 * @param {Uint8Array} bytes
 * @param {XlsxXmlLimits | undefined} xmlLimits
 * @returns {{ byId: Map<string, OoxmlRelationship>, list: OoxmlRelationship[] }}
 */
export function parseRelationshipsXml(bytes, xmlLimits) {
  /** @type {Map<string, OoxmlRelationship>} */
  const byId = new Map()
  /** @type {OoxmlRelationship[]} */
  const list = []

  scanXmlBytes(
    bytes,
    {
      onOpenTag(name, attrs) {
        if (localName(name) !== 'Relationship') return
        if (
          attrs.Id === undefined ||
          attrs.Type === undefined ||
          attrs.Target === undefined
        ) {
          throw xlsxError('ERR_XLSX_INVALID_RELATIONSHIP')
        }
        const rel = {
          id: attrs.Id,
          type: attrs.Type,
          target: attrs.Target,
          targetMode: attrs.TargetMode ?? '',
        }
        byId.set(rel.id, rel)
        list.push(rel)
      },
    },
    xmlLimits
  )
  return { byId, list }
}

/**
 * Find the workbook target path from root `_rels/.rels`.
 *
 * @param {OoxmlRelationship[]} rels
 * @returns {string}
 */
export function findWorkbookTarget(rels) {
  for (const rel of rels) {
    if (rel.type === REL_OFFICE_DOC || rel.type === REL_OFFICE_DOC_STRICT) {
      return resolveOoxmlTarget('', rel.target, rel.targetMode)
    }
  }
  throw xlsxError('ERR_XLSX_INVALID_ARCHIVE')
}

/**
 * Resolve ordered worksheet targets plus optional `styles` and `sharedStrings`
 * targets strictly through `workbook.xml` + `workbook.xml.rels`.
 *
 * @param {ParsedWorkbookMeta} wbMeta
 * @param {{ byId: Map<string, OoxmlRelationship>, list: OoxmlRelationship[] }} wbRels
 * @param {string} workbookPath
 * @returns {ResolvedWorkbookParts}
 */
export function resolveWorkbookParts(wbMeta, wbRels, workbookPath) {
  /** @type {ResolvedSheetPart[]} */
  const sheets = []
  for (let i = 0; i < wbMeta.sheets.length; i++) {
    const s = wbMeta.sheets[i]
    const rel = wbRels.byId.get(s.rId)
    if (rel === undefined) {
      throw xlsxError('ERR_XLSX_INVALID_RELATIONSHIP', { sheetIndex: i })
    }
    const targetPath = resolveOoxmlTarget(
      workbookPath,
      rel.target,
      rel.targetMode
    )
    if (rel.type !== REL_WORKSHEET && rel.type !== REL_WORKSHEET_STRICT) {
      // Skip non-worksheet tabs (e.g. chartsheets) after validating their target path
      continue
    }
    sheets.push({
      name: s.name,
      index: sheets.length,
      state: s.state,
      path: targetPath,
    })
  }

  /** @type {string | null} */
  let stylesPath = null
  /** @type {string | null} */
  let sharedStringsPath = null
  for (const rel of wbRels.list) {
    if (
      stylesPath === null &&
      (rel.type === REL_STYLES || rel.type === REL_STYLES_STRICT)
    ) {
      stylesPath = resolveOoxmlTarget(workbookPath, rel.target, rel.targetMode)
    } else if (
      sharedStringsPath === null &&
      (rel.type === REL_SHARED_STRINGS ||
        rel.type === REL_SHARED_STRINGS_STRICT)
    ) {
      sharedStringsPath = resolveOoxmlTarget(
        workbookPath,
        rel.target,
        rel.targetMode
      )
    }
  }
  return { sheets, stylesPath, sharedStringsPath }
}

/**
 * Parse `xl/workbook.xml` for `date1904` and ordered worksheet declarations.
 *
 * @param {Uint8Array} bytes
 * @param {XlsxLimits} limits
 * @param {XlsxXmlLimits | undefined} xmlLimits
 * @returns {ParsedWorkbookMeta}
 */
export function parseWorkbookXml(bytes, limits, xmlLimits) {
  let date1904 = false
  /** @type {WorkbookSheetEntry[]} */
  const sheets = []
  let inSheets = false

  scanXmlBytes(
    bytes,
    {
      onOpenTag(name, attrs, selfClosing) {
        const local = localName(name)
        if (local === 'workbookPr') {
          if (attrs.date1904 === '1' || attrs.date1904 === 'true') {
            date1904 = true
          }
        } else if (local === 'sheets') {
          if (!selfClosing) inSheets = true
        } else if (inSheets && local === 'sheet') {
          if (sheets.length >= limits.maxSheets) {
            throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxSheets' })
          }
          let rId = attrs['r:id']
          if (rId === undefined) {
            for (const key of Object.keys(attrs)) {
              if (key === 'id' || key.endsWith(':id')) {
                rId = attrs[key]
                break
              }
            }
          }
          if (!attrs.name || !rId) throw xlsxError('ERR_XLSX_INVALID_XML')
          /** @type {XlsxSheetState} */
          const state =
            attrs.state === 'hidden' || attrs.state === 'veryHidden'
              ? attrs.state
              : 'visible'
          const id = Number.parseInt(attrs.sheetId ?? '', 10)
          sheets.push({
            name: attrs.name,
            sheetId: Number.isInteger(id) ? id : sheets.length + 1,
            rId,
            state,
          })
        }
      },
      onCloseTag(name) {
        if (localName(name) === 'sheets') inSheets = false
      },
    },
    xmlLimits
  )

  return { date1904, sheets }
}

/**
 * Stream and parse `xl/sharedStrings.xml` into a bounded `{ strings, maxCharLen }`.
 *
 * @param {ReadableStream<Uint8Array>} stream
 * @param {XlsxLimits} limits
 * @param {XlsxXmlLimits | undefined} xmlLimits
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{ strings: string[], maxCharLen: number }>}
 */
export async function parseSharedStringsStream(
  stream,
  limits,
  xmlLimits,
  signal
) {
  /** @type {string[]} */
  const strings = []
  let maxCharLen = 0
  let inSi = false
  let inText = false
  let phoneticDepth = 0
  let current = ''
  const maxStrings = limits.maxSharedStrings
  const maxChars = limits.maxCellChars
  const maxRaw = maxChars * 7

  /** @param {string} value */
  const append = (value) => {
    if (!inText) return
    current += value
    if (current.length > maxRaw) {
      throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxCellChars' })
    }
  }

  const scanner = new XmlScanner(
    {
      onOpenTag(name, _attrs, selfClosing) {
        const local = localName(name)
        if (local === 'si') {
          if (strings.length >= maxStrings) {
            throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
              limit: 'maxSharedStrings',
            })
          }
          if (selfClosing) strings.push('')
          else {
            inSi = true
            current = ''
          }
        } else if (inSi) {
          if (local === 'rPh') {
            if (!selfClosing) phoneticDepth++
          } else if (local === 't' && phoneticDepth === 0 && !selfClosing) {
            inText = true
          }
        }
      },
      onText: append,
      onCdata: append,
      onCloseTag(name) {
        const local = localName(name)
        if (local === 't') inText = false
        else if (local === 'rPh' && phoneticDepth > 0) phoneticDepth--
        else if (local === 'si' && inSi) {
          inSi = false
          inText = false
          phoneticDepth = 0
          const decoded = unescapeOoxmlString(current)
          if (decoded.length > maxChars) {
            throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', {
              limit: 'maxCellChars',
            })
          }
          if (decoded.length > maxCharLen) maxCharLen = decoded.length
          strings.push(decoded)
          current = ''
        }
      },
    },
    xmlScannerOptions(xmlLimits)
  )

  await readBoundedBytes(stream, limits.maxXmlChunkBytes, signal, (slice) =>
    scanner.write(slice)
  )
  try {
    scanner.end()
  } catch (err) {
    throw wrapCodecError(err)
  }
  return { strings, maxCharLen }
}
