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
import {
  classifyNumFmtIdCode,
  FMT_MULTI,
  FMT_NONE,
  FORMAT_KINDS,
  parseFormatCodeRule,
  resolveFormatRule,
} from './dates.js'
import { wrapCodecError, xlsxError } from './errors.js'
import { readBoundedBytes } from './stream.js'

/**
 * @import { XmlScannerHandlers } from 'iso-xml-codec/types'
 * @import { MultiSectionFormatRule } from './dates.js'
 * @import {
 *   XlsxLimits,
 *   XlsxNumberFormat,
 *   XlsxSheetState,
 *   XlsxXmlLimits,
 * } from './types.js'
 */

/**
 * @typedef {{ id: string, type: string, target: string, targetMode: string }} OoxmlRelationship
 * @typedef {{ name: string, sheetId: number, rId: string, state: XlsxSheetState }} WorkbookSheetEntry
 * @typedef {{ date1904: boolean, sheets: WorkbookSheetEntry[] }} ParsedWorkbookMeta
 * @typedef {{ name: string, index: number, state: XlsxSheetState, path: string }} ResolvedSheetPart
 * @typedef {{ sheets: ResolvedSheetPart[], stylesPath: string | null, sharedStringsPath: string | null }} ResolvedWorkbookParts
 * @typedef {{
 *   xfKind: Uint8Array<ArrayBuffer>
 *   xfNumFmtId: Uint32Array<ArrayBuffer>
 *   customNumFmts: Map<number, string>
 *   resolveKind: (xfIndex: number, value: number) => number
 *   getFormat: (xfIndex: number) => XlsxNumberFormat | undefined
 *   getFormatForValue: (xfIndex: number, value: number) => XlsxNumberFormat
 *   getAllFormats: () => readonly XlsxNumberFormat[]
 * }} ParsedStyles
 */

/**
 * Default number-format metadata for unstyled cells or out-of-range style indices.
 *
 * @type {Readonly<XlsxNumberFormat>}
 */
export const DEFAULT_NUMBER_FORMAT = Object.freeze({
  kind: /** @type {'none'} */ ('none'),
  numFmtId: 0,
})

/**
 * Build a {@link ParsedStyles} table with lazy per-`xf` {@link XlsxNumberFormat}
 * caching so the default numeric hot path allocates zero style objects.
 *
 * @param {Uint8Array<ArrayBuffer>} xfKind
 * @param {Uint32Array<ArrayBuffer>} xfNumFmtId
 * @param {Map<number, string>} customNumFmts
 * @param {Map<number, MultiSectionFormatRule> | null} xfRules
 * @returns {ParsedStyles}
 */
function createParsedStyles(xfKind, xfNumFmtId, customNumFmts, xfRules) {
  /** @type {Array<XlsxNumberFormat | undefined> | null} */
  let cache = null
  /** @type {Map<number, Array<XlsxNumberFormat | undefined>> | null} */
  let multiCache = null
  /** @type {readonly XlsxNumberFormat[] | null} */
  let all = null

  /**
   * Resolve the effective `FMT_*` kind for a heterogeneous multi-section `xf`.
   *
   * @param {number} xfIndex
   * @param {number} value
   * @returns {number}
   */
  const resolveKind = (xfIndex, value) => {
    const rule = xfRules?.get(xfIndex)
    return rule === undefined ? FMT_NONE : resolveFormatRule(rule, value)
  }

  /** @param {number} xfIndex @returns {XlsxNumberFormat | undefined} */
  const getFormat = (xfIndex) => {
    if (!Number.isInteger(xfIndex) || xfIndex < 0 || xfIndex >= xfKind.length) {
      return undefined
    }
    if (cache === null) cache = new Array(xfKind.length)
    let entry = cache[xfIndex]
    if (entry === undefined) {
      const numFmtId = xfNumFmtId[xfIndex]
      const rawKind = xfKind[xfIndex]
      const staticKindCode =
        rawKind === FMT_MULTI
          ? (xfRules?.get(xfIndex)?.sections[0].kind ?? FMT_NONE)
          : rawKind
      const kind = FORMAT_KINDS[staticKindCode]
      const formatCode = customNumFmts.get(numFmtId)
      entry = Object.freeze(
        formatCode === undefined
          ? { kind, numFmtId }
          : { kind, numFmtId, formatCode }
      )
      cache[xfIndex] = entry
    }
    return entry
  }

  /**
   * Return the cached frozen {@link XlsxNumberFormat} for `(xfIndex, value)`,
   * resolving heterogeneous multi-section / conditional formats per value.
   *
   * @param {number} xfIndex
   * @param {number} value
   * @returns {XlsxNumberFormat}
   */
  const getFormatForValue = (xfIndex, value) => {
    if (xfIndex < 0 || xfIndex >= xfKind.length) return DEFAULT_NUMBER_FORMAT
    if (xfKind[xfIndex] !== FMT_MULTI) {
      return getFormat(xfIndex) ?? DEFAULT_NUMBER_FORMAT
    }
    const kindCode = resolveKind(xfIndex, value)
    if (multiCache === null) multiCache = new Map()
    let slots = multiCache.get(xfIndex)
    if (slots === undefined) {
      slots = new Array(5)
      multiCache.set(xfIndex, slots)
    }
    let entry = slots[kindCode]
    if (entry === undefined) {
      const numFmtId = xfNumFmtId[xfIndex]
      const formatCode = customNumFmts.get(numFmtId)
      const kind = FORMAT_KINDS[kindCode]
      entry = Object.freeze(
        formatCode === undefined
          ? { kind, numFmtId }
          : { kind, numFmtId, formatCode }
      )
      slots[kindCode] = entry
    }
    return entry
  }

  /** @returns {readonly XlsxNumberFormat[]} */
  const getAllFormats = () => {
    if (all === null) {
      const list = new Array(xfKind.length)
      for (let i = 0; i < xfKind.length; i++) {
        list[i] = /** @type {XlsxNumberFormat} */ (getFormat(i))
      }
      all = Object.freeze(list)
    }
    return all
  }

  return {
    xfKind,
    xfNumFmtId,
    customNumFmts,
    resolveKind,
    getFormat,
    getFormatForValue,
    getAllFormats,
  }
}

/** Shared empty {@link ParsedStyles} singleton when `xl/styles.xml` is absent. */
export const EMPTY_STYLES = createParsedStyles(
  new Uint8Array(0),
  new Uint32Array(0),
  new Map(),
  null
)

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
 * Parse `xl/styles.xml` into a compact per-`xf` format-kind table and lazy
 * {@link XlsxNumberFormat} metadata lookup indexed by cell `s`.
 *
 * @param {Uint8Array} bytes
 * @param {XlsxLimits} limits
 * @param {XlsxXmlLimits | undefined} xmlLimits
 * @returns {ParsedStyles}
 */
export function parseStylesXml(bytes, limits, xmlLimits) {
  /** @type {Map<number, { kind: number, rule: MultiSectionFormatRule | null }>} */
  const customFmtParsed = new Map()
  /** @type {Map<number, string>} */
  const customNumFmts = new Map()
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
            id >= 0 &&
            id <= 0xffff_ffff
          ) {
            customNumFmts.set(id, attrs.formatCode)
            customFmtParsed.set(id, parseFormatCodeRule(attrs.formatCode))
          }
        } else if (inCellXfs && local === 'xf') {
          if (xfNumFmtIds.length >= maxStyles) {
            throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxStyles' })
          }
          const id =
            attrs.numFmtId === undefined
              ? 0
              : Number.parseInt(attrs.numFmtId, 10)
          xfNumFmtIds.push(
            Number.isInteger(id) && id >= 0 && id <= 0xffff_ffff ? id : 0
          )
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

  const count = xfNumFmtIds.length
  const xfKind = new Uint8Array(count)
  const xfNumFmtId = new Uint32Array(count)
  /** @type {Map<number, MultiSectionFormatRule> | null} */
  let xfRules = null
  for (let i = 0; i < count; i++) {
    const id = xfNumFmtIds[i]
    xfNumFmtId[i] = id
    const custom = customFmtParsed.get(id)
    if (custom === undefined) {
      xfKind[i] = classifyNumFmtIdCode(id)
    } else if (custom.rule === null) {
      xfKind[i] = custom.kind
    } else {
      xfKind[i] = FMT_MULTI
      if (xfRules === null) xfRules = new Map()
      xfRules.set(i, custom.rule)
    }
  }
  return createParsedStyles(xfKind, xfNumFmtId, customNumFmts, xfRules)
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
