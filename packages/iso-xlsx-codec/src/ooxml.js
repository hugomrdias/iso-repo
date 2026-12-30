/**
 * OOXML package relationship resolution, workbook metadata parsing,
 * styles date-format parsing, and sharedStrings streaming parser.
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
import {
  checkAborted,
  raceAbort,
  wrapCodecError,
  XlsxError,
  xlsxError,
} from './errors.js'

/**
 * @import {
 *   XlsxLimits,
 *   XlsxSheetState,
 *   XlsxXmlLimits,
 * } from './types.js'
 */

/**
 * @typedef {{ id: string, type: string, target: string, targetMode: string }} OoxmlRelationship
 * @typedef {{ name: string, sheetId: number, rId: string, state: XlsxSheetState }} WorkbookSheetEntry
 * @typedef {{ date1904: boolean, sheets: WorkbookSheetEntry[] }} ParsedWorkbookMeta
 */

/**
 * Strip optional namespace prefix from an XML name (`x:sheet` -> `sheet`).
 *
 * @param {string} name
 * @returns {string}
 */
export function localName(name) {
  const idx = name.indexOf(':')
  return idx === -1 ? name : name.slice(idx + 1)
}

/**
 * Parse `xl/styles.xml` and produce a compact `Uint8Array` lookup table
 * mapping each `<cellXfs>` index (`s="..."`) to `1` if it formats a date/time
 * or `0` otherwise.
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

  const scanner = new XmlScanner(
    {
      onOpenTag(name, attrs, selfClosing) {
        const local = localName(name)
        if (local === 'numFmts') {
          if (!selfClosing) inNumFmts = true
          return
        }
        if (local === 'cellXfs') {
          if (!selfClosing) inCellXfs = true
          return
        }
        if (inNumFmts && local === 'numFmt') {
          numFmtCount++
          if (numFmtCount > maxStyles) {
            throw xlsxError(
              'ERR_XLSX_LIMIT_EXCEEDED',
              { limit: 'maxStyles' },
              'Number format count exceeds maxStyles'
            )
          }
          const idStr = attrs.numFmtId
          const code = attrs.formatCode
          if (idStr !== undefined && code !== undefined) {
            const id = Number.parseInt(idStr, 10)
            if (Number.isInteger(id) && id >= 0) {
              customFmtIsDate.set(id, isDateFormatCode(code))
            }
          }
          return
        }
        if (inCellXfs && local === 'xf') {
          if (xfNumFmtIds.length >= maxStyles) {
            throw xlsxError(
              'ERR_XLSX_LIMIT_EXCEEDED',
              { limit: 'maxStyles' },
              'Cell style count exceeds maxStyles'
            )
          }
          const idStr = attrs.numFmtId
          const id = idStr === undefined ? 0 : Number.parseInt(idStr, 10)
          xfNumFmtIds.push(Number.isInteger(id) && id >= 0 ? id : 0)
        }
      },
      onCloseTag(name) {
        const local = localName(name)
        if (local === 'numFmts') inNumFmts = false
        else if (local === 'cellXfs') inCellXfs = false
      },
    },
    {
      allowDoctype: false,
      strictChars: true,
      maxDepth: xmlLimits?.maxDepth ?? DEFAULT_XML_LIMITS.maxDepth,
      maxAttributes:
        xmlLimits?.maxAttributes ?? DEFAULT_XML_LIMITS.maxAttributes,
      maxBytes: xmlLimits?.maxBytes,
      maxNodes: xmlLimits?.maxNodes,
    }
  )

  try {
    scanner.write(bytes)
    scanner.end()
  } catch (err) {
    if (XlsxError.is(err)) throw err
    throw xlsxError(
      'ERR_XLSX_INVALID_XML',
      { cause: err },
      'Malformed styles.xml'
    )
  }

  const xfIsDate = new Uint8Array(xfNumFmtIds.length)
  for (let i = 0; i < xfNumFmtIds.length; i++) {
    const id = xfNumFmtIds[i]
    const custom = customFmtIsDate.get(id)
    xfIsDate[i] = (custom === undefined ? isDateNumFmtId(id) : custom) ? 1 : 0
  }
  return { xfIsDate }
}

/**
 * Compute the OPC relationships part path for a given package part path.
 * - `''` (package root) -> `'_rels/.rels'`
 * - `'xl/workbook.xml'` -> `'xl/_rels/workbook.xml.rels'`
 *
 * @param {string} partPath
 * @returns {string}
 */
export function relsPathForPart(partPath) {
  if (partPath === '') return '_rels/.rels'
  const slash = partPath.lastIndexOf('/')
  if (slash === -1) return `_rels/${partPath}.rels`
  return `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`
}

/**
 * Resolve an OPC relationship `Target` relative to `sourcePartPath`, rejecting:
 * - External relationships (`TargetMode="External"`)
 * - URI schemes (`http:`, `https:`, `file:`, etc.)
 * - Backslashes, NUL bytes, empty targets, or `..` escaping above package root
 *
 * @param {string} sourcePartPath - e.g. `''` for root `_rels/.rels`, or `'xl/workbook.xml'`.
 * @param {string} target
 * @param {string} [targetMode]
 * @returns {string} Normalized archive entry path without leading `/`.
 */
export function resolveOoxmlTarget(sourcePartPath, target, targetMode) {
  if (
    targetMode !== undefined &&
    targetMode !== '' &&
    targetMode.toLowerCase() !== 'internal'
  ) {
    throw xlsxError(
      'ERR_XLSX_INVALID_RELATIONSHIP',
      undefined,
      'External OOXML relationships are not allowed'
    )
  }
  if (typeof target !== 'string' || target.length === 0) {
    throw xlsxError(
      'ERR_XLSX_INVALID_RELATIONSHIP',
      undefined,
      'Empty OOXML relationship target'
    )
  }
  // Reject backslashes, control chars, NUL, or URI schemes (e.g. http:, file:)
  for (let i = 0; i < target.length; i++) {
    const c = target.charCodeAt(i)
    if (c < 0x20 || c === 92 || c === 58) {
      throw xlsxError(
        'ERR_XLSX_INVALID_RELATIONSHIP',
        undefined,
        'Unsafe characters in OOXML relationship target'
      )
    }
  }

  /** @type {string[]} */
  const baseSegments = []
  let rawPath = target
  if (target.startsWith('/')) {
    rawPath = target.slice(1)
  } else if (sourcePartPath.length > 0) {
    const slash = sourcePartPath.lastIndexOf('/')
    if (slash > 0) {
      const dir = sourcePartPath.slice(0, slash)
      for (const seg of dir.split('/')) {
        if (seg.length > 0) baseSegments.push(seg)
      }
    }
  }

  for (const seg of rawPath.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (baseSegments.length === 0) {
        throw xlsxError(
          'ERR_XLSX_INVALID_RELATIONSHIP',
          undefined,
          'Relationship target escapes package root'
        )
      }
      baseSegments.pop()
    } else {
      baseSegments.push(seg)
    }
  }

  if (baseSegments.length === 0) {
    throw xlsxError(
      'ERR_XLSX_INVALID_RELATIONSHIP',
      undefined,
      'Relationship target resolves to empty path'
    )
  }
  return baseSegments.join('/')
}

/**
 * Parse an OPC `.rels` XML document into a map keyed by relationship `Id`.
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

  const scanner = new XmlScanner(
    {
      onOpenTag(name, attrs) {
        if (localName(name) !== 'Relationship') return
        const id = attrs.Id
        const type = attrs.Type
        const target = attrs.Target
        const targetMode = attrs.TargetMode ?? ''
        if (id === undefined || type === undefined || target === undefined) {
          throw xlsxError(
            'ERR_XLSX_INVALID_RELATIONSHIP',
            undefined,
            'Relationship element missing Id, Type, or Target'
          )
        }
        const rel = { id, type, target, targetMode }
        byId.set(id, rel)
        list.push(rel)
      },
    },
    {
      allowDoctype: false,
      strictChars: true,
      maxDepth: xmlLimits?.maxDepth ?? DEFAULT_XML_LIMITS.maxDepth,
      maxAttributes:
        xmlLimits?.maxAttributes ?? DEFAULT_XML_LIMITS.maxAttributes,
      maxBytes: xmlLimits?.maxBytes,
      maxNodes: xmlLimits?.maxNodes,
    }
  )

  try {
    scanner.write(bytes)
    scanner.end()
  } catch (err) {
    throw wrapCodecError(err)
  }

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
  throw xlsxError(
    'ERR_XLSX_INVALID_ARCHIVE',
    undefined,
    'Missing officeDocument relationship in _rels/.rels'
  )
}

/**
 * Check if a relationship type is a worksheet relationship.
 *
 * @param {string} type
 * @returns {boolean}
 */
export function isWorksheetRelType(type) {
  return type === REL_WORKSHEET || type === REL_WORKSHEET_STRICT
}

/**
 * Check if a relationship type is a styles relationship.
 *
 * @param {string} type
 * @returns {boolean}
 */
export function isStylesRelType(type) {
  return type === REL_STYLES || type === REL_STYLES_STRICT
}

/**
 * Check if a relationship type is a sharedStrings relationship.
 *
 * @param {string} type
 * @returns {boolean}
 */
export function isSharedStringsRelType(type) {
  return type === REL_SHARED_STRINGS || type === REL_SHARED_STRINGS_STRICT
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

  const scanner = new XmlScanner(
    {
      onOpenTag(name, attrs, selfClosing) {
        const local = localName(name)
        if (local === 'workbookPr') {
          const d = attrs.date1904
          if (d === '1' || d === 'true') date1904 = true
          return
        }
        if (local === 'sheets') {
          if (!selfClosing) inSheets = true
          return
        }
        if (inSheets && local === 'sheet') {
          if (sheets.length >= limits.maxSheets) {
            throw xlsxError(
              'ERR_XLSX_LIMIT_EXCEEDED',
              { limit: 'maxSheets' },
              'Worksheet count exceeds maxSheets'
            )
          }
          const sheetName = attrs.name
          const sheetIdStr = attrs.sheetId
          // Find relationship ID attribute (`r:id`, `ns:id`, or `id`)
          let rId = attrs['r:id']
          if (rId === undefined) {
            for (const key of Object.keys(attrs)) {
              if (key === 'id' || key.endsWith(':id')) {
                rId = attrs[key]
                break
              }
            }
          }
          if (
            sheetName === undefined ||
            sheetName.length === 0 ||
            rId === undefined ||
            rId.length === 0
          ) {
            throw xlsxError(
              'ERR_XLSX_INVALID_XML',
              undefined,
              'Worksheet declaration missing name or relationship id'
            )
          }
          const stateRaw = attrs.state
          /** @type {XlsxSheetState} */
          const state =
            stateRaw === 'hidden' || stateRaw === 'veryHidden'
              ? stateRaw
              : 'visible'
          const sheetId =
            sheetIdStr === undefined
              ? sheets.length + 1
              : Number.parseInt(sheetIdStr, 10)
          sheets.push({
            name: sheetName,
            sheetId: Number.isInteger(sheetId) ? sheetId : sheets.length + 1,
            rId,
            state,
          })
        }
      },
      onCloseTag(name) {
        if (localName(name) === 'sheets') inSheets = false
      },
    },
    {
      allowDoctype: false,
      strictChars: true,
      maxDepth: xmlLimits?.maxDepth ?? DEFAULT_XML_LIMITS.maxDepth,
      maxAttributes:
        xmlLimits?.maxAttributes ?? DEFAULT_XML_LIMITS.maxAttributes,
      maxBytes: xmlLimits?.maxBytes,
      maxNodes: xmlLimits?.maxNodes,
    }
  )

  try {
    scanner.write(bytes)
    scanner.end()
  } catch (err) {
    throw wrapCodecError(err)
  }

  return { date1904, sheets }
}

/**
 * Stream and parse `xl/sharedStrings.xml` into a bounded string array.
 *
 * Flattens rich-text runs (`<si><r><t>...</t></r></si>`), preserves whitespace,
 * skips `<rPh>` phonetic runs, unescapes OOXML `_xHHHH_` sequences, and
 * enforces `maxSharedStrings`, `maxCellChars`, and `maxXmlChunkBytes`.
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
  const maxChunk = limits.maxXmlChunkBytes

  const scanner = new XmlScanner(
    {
      onOpenTag(name, _attrs, selfClosing) {
        const local = localName(name)
        if (local === 'si') {
          if (strings.length >= maxStrings) {
            throw xlsxError(
              'ERR_XLSX_LIMIT_EXCEEDED',
              { limit: 'maxSharedStrings' },
              'Shared strings count exceeds maxSharedStrings'
            )
          }
          if (selfClosing) {
            strings.push('')
          } else {
            inSi = true
            current = ''
          }
          return
        }
        if (!inSi) return
        if (local === 'rPh') {
          if (!selfClosing) phoneticDepth++
          return
        }
        if (local === 't' && phoneticDepth === 0) {
          if (!selfClosing) inText = true
        }
      },
      onText(value) {
        if (!inText) return
        current += value
        if (current.length > maxChars * 7) {
          throw xlsxError(
            'ERR_XLSX_LIMIT_EXCEEDED',
            { limit: 'maxCellChars' },
            'Shared string length exceeds maxCellChars'
          )
        }
      },
      onCdata(value) {
        if (!inText) return
        current += value
        if (current.length > maxChars * 7) {
          throw xlsxError(
            'ERR_XLSX_LIMIT_EXCEEDED',
            { limit: 'maxCellChars' },
            'Shared string length exceeds maxCellChars'
          )
        }
      },
      onCloseTag(name) {
        const local = localName(name)
        if (local === 't') {
          inText = false
        } else if (local === 'rPh' && phoneticDepth > 0) {
          phoneticDepth--
        } else if (local === 'si' && inSi) {
          inSi = false
          inText = false
          phoneticDepth = 0
          const decoded = unescapeOoxmlString(current)
          if (decoded.length > maxChars) {
            throw xlsxError(
              'ERR_XLSX_LIMIT_EXCEEDED',
              { limit: 'maxCellChars' },
              'Shared string length exceeds maxCellChars'
            )
          }
          if (decoded.length > maxCharLen) maxCharLen = decoded.length
          strings.push(decoded)
          current = ''
        }
      },
    },
    {
      allowDoctype: false,
      strictChars: true,
      maxDepth: xmlLimits?.maxDepth ?? DEFAULT_XML_LIMITS.maxDepth,
      maxAttributes:
        xmlLimits?.maxAttributes ?? DEFAULT_XML_LIMITS.maxAttributes,
      maxBytes: xmlLimits?.maxBytes,
      maxNodes: xmlLimits?.maxNodes,
    }
  )

  const reader = stream.getReader()
  let completed = false
  try {
    while (true) {
      checkAborted(signal)
      const { done, value } = await raceAbort(reader.read(), signal)
      if (done) {
        completed = true
        break
      }
      if (!value || value.byteLength === 0) continue
      for (let off = 0; off < value.byteLength; off += maxChunk) {
        checkAborted(signal)
        const slice =
          off === 0 && value.byteLength <= maxChunk
            ? value
            : value.subarray(off, Math.min(off + maxChunk, value.byteLength))
        scanner.write(slice)
      }
    }
    scanner.end()
  } catch (err) {
    throw wrapCodecError(err)
  } finally {
    if (!completed) {
      try {
        await reader.cancel()
      } catch {
        // Ignore cancellation errors on errored streams
      }
    }
    reader.releaseLock()
  }

  return { strings, maxCharLen }
}
