/**
 * OOXML `xl/styles.xml` deduplicating style registry and streaming defaults
 * for buffered and streaming writers (zero XML parser dependency).
 *
 * @module
 */

import { EXCEL_MAX_STYLES, NS_SPREADSHEETML } from './constants.js'
import { escapeOoxmlAttr } from './coords.js'
import { xlsxError } from './errors.js'

/**
 * @import { XlsxCellStyle } from './types.js'
 */

export const STREAM_STYLE_DATE = 1
export const STREAM_STYLE_DATETIME = 2

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const DEFAULT_BORDERS =
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
const DEFAULT_STYLE_XFS =
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'

/** Minimal predeclared `xl/styles.xml` emitted first in streaming writer mode. */
export const STREAMING_STYLES_XML =
  `${XML_DECL}<styleSheet xmlns="${NS_SPREADSHEETML}">` +
  '<numFmts count="2">' +
  '<numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>' +
  '<numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm:ss"/>' +
  '</numFmts>' +
  '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
  `${DEFAULT_BORDERS}${DEFAULT_STYLE_XFS}` +
  '<cellXfs count="3">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '</cellXfs></styleSheet>'

/** @param {string} color */
function normalizeColor(color) {
  if (typeof color !== 'string') throw xlsxError('ERR_XLSX_INVALID_VALUE')
  const raw = color.startsWith('#') ? color.slice(1) : color
  if (raw.length !== 6 && raw.length !== 8) {
    throw xlsxError('ERR_XLSX_INVALID_VALUE')
  }
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i)
    if (
      !((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102))
    ) {
      throw xlsxError('ERR_XLSX_INVALID_VALUE')
    }
  }
  return (raw.length === 6 ? `FF${raw}` : raw).toUpperCase()
}

const VALID_HORIZ = new Set(['left', 'center', 'right', 'fill', 'justify'])
const VALID_VERT = new Set(['top', 'center', 'bottom'])

/**
 * Deduplicating OOXML style registry used by buffered `writeXlsx`.
 */
export class StyleRegistry {
  /** @type {number} */
  #maxStyles
  /** @type {Array<{ id: number, code: string }>} */
  #numFmts = []
  /** @type {Map<string, number>} */
  #numFmtByCode = new Map()
  #nextNumFmtId = 164

  #fonts = ['<font><sz val="11"/><name val="Calibri"/></font>']
  #fontByXml = new Map([[this.#fonts[0], 0]])

  #fills = [
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
  ]
  #fillByXml = new Map([
    [this.#fills[0], 0],
    [this.#fills[1], 1],
  ])

  #xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>']
  #xfByXml = new Map([[this.#xfs[0], 0]])

  /** @type {number} */
  dateXfIndex
  /** @type {number} */
  dateTimeXfIndex

  /** @param {number} maxStyles */
  constructor(maxStyles) {
    this.#maxStyles = Math.min(maxStyles, EXCEL_MAX_STYLES)
    this.dateXfIndex = this.register({ numFmt: 'yyyy-mm-dd' })
    this.dateTimeXfIndex = this.register({ numFmt: 'yyyy-mm-dd hh:mm:ss' })
  }

  /**
   * @param {string[]} list
   * @param {Map<string, number>} map
   * @param {string} xml
   */
  #intern(list, map, xml) {
    const existing = map.get(xml)
    if (existing !== undefined) return existing
    if (list.length >= this.#maxStyles) {
      throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxStyles' })
    }
    const idx = list.length
    list.push(xml)
    map.set(xml, idx)
    return idx
  }

  /**
   * Register a {@link XlsxCellStyle} and return its 0-based `<cellXfs>` index.
   *
   * @param {XlsxCellStyle} style
   * @param {string} [defaultNumFmt]
   * @returns {number}
   */
  register(style, defaultNumFmt) {
    let numFmtId = 0
    const fmtSpec = style.numFmt ?? defaultNumFmt
    if (typeof fmtSpec === 'number') {
      if (!Number.isInteger(fmtSpec) || fmtSpec < 0 || fmtSpec > 65535) {
        throw xlsxError('ERR_XLSX_INVALID_VALUE')
      }
      numFmtId = fmtSpec
    } else if (typeof fmtSpec === 'string' && fmtSpec.length > 0) {
      const existing = this.#numFmtByCode.get(fmtSpec)
      if (existing === undefined) {
        if (this.#numFmts.length >= this.#maxStyles) {
          throw xlsxError('ERR_XLSX_LIMIT_EXCEEDED', { limit: 'maxStyles' })
        }
        numFmtId = this.#nextNumFmtId++
        this.#numFmtByCode.set(fmtSpec, numFmtId)
        this.#numFmts.push({ id: numFmtId, code: fmtSpec })
      } else {
        numFmtId = existing
      }
    }

    let fontId = 0
    if (style.font !== undefined) {
      const f = style.font
      const size = f.size ?? 11
      if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
        throw xlsxError('ERR_XLSX_INVALID_VALUE')
      }
      const xml =
        '<font>' +
        (f.bold ? '<b/>' : '') +
        (f.italic ? '<i/>' : '') +
        (f.underline ? '<u/>' : '') +
        (f.strike ? '<strike/>' : '') +
        `<sz val="${size}"/>` +
        (f.color === undefined
          ? ''
          : `<color rgb="${normalizeColor(f.color)}"/>`) +
        `<name val="${escapeOoxmlAttr(f.name ?? 'Calibri')}"/></font>`
      fontId = this.#intern(this.#fonts, this.#fontByXml, xml)
    }

    let fillId = 0
    if (style.fill !== undefined) {
      const xml = `<fill><patternFill patternType="solid"><fgColor rgb="${normalizeColor(style.fill.color)}"/><bgColor indexed="64"/></patternFill></fill>`
      fillId = this.#intern(this.#fills, this.#fillByXml, xml)
    }

    let alignXml = ''
    if (style.alignment !== undefined) {
      const a = style.alignment
      let attrs = ''
      if (a.horizontal !== undefined) {
        if (!VALID_HORIZ.has(a.horizontal)) {
          throw xlsxError('ERR_XLSX_INVALID_VALUE')
        }
        attrs += ` horizontal="${a.horizontal}"`
      }
      if (a.vertical !== undefined) {
        if (!VALID_VERT.has(a.vertical)) {
          throw xlsxError('ERR_XLSX_INVALID_VALUE')
        }
        attrs += ` vertical="${a.vertical}"`
      }
      if (a.wrapText) attrs += ' wrapText="1"'
      if (attrs.length > 0) alignXml = `<alignment${attrs}/>`
    }

    const xfAttrs =
      `numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0"` +
      (numFmtId === 0 ? '' : ' applyNumberFormat="1"') +
      (fontId === 0 ? '' : ' applyFont="1"') +
      (fillId === 0 ? '' : ' applyFill="1"') +
      (alignXml.length > 0 ? ' applyAlignment="1"' : '')
    return this.#intern(
      this.#xfs,
      this.#xfByXml,
      alignXml.length > 0
        ? `<xf ${xfAttrs}>${alignXml}</xf>`
        : `<xf ${xfAttrs}/>`
    )
  }

  /** @returns {string} */
  toXml() {
    let xml = `${XML_DECL}<styleSheet xmlns="${NS_SPREADSHEETML}">`
    if (this.#numFmts.length > 0) {
      xml += `<numFmts count="${this.#numFmts.length}">`
      for (const nf of this.#numFmts) {
        xml += `<numFmt numFmtId="${nf.id}" formatCode="${escapeOoxmlAttr(nf.code)}"/>`
      }
      xml += '</numFmts>'
    }
    return (
      xml +
      `<fonts count="${this.#fonts.length}">${this.#fonts.join('')}</fonts>` +
      `<fills count="${this.#fills.length}">${this.#fills.join('')}</fills>` +
      `${DEFAULT_BORDERS}${DEFAULT_STYLE_XFS}` +
      `<cellXfs count="${this.#xfs.length}">${this.#xfs.join('')}</cellXfs>` +
      '</styleSheet>'
    )
  }
}
