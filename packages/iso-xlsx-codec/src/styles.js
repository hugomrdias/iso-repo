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

/** Style index for default General cells in streaming mode. */
export const STREAM_STYLE_GENERAL = 0
/** Style index for `yyyy-mm-dd` date-only cells in streaming mode. */
export const STREAM_STYLE_DATE = 1
/** Style index for `yyyy-mm-dd hh:mm:ss` datetime cells in streaming mode. */
export const STREAM_STYLE_DATETIME = 2

/**
 * Minimal predeclared `xl/styles.xml` emitted first in streaming writer mode.
 *
 * - `xf[0]`: General
 * - `xf[1]`: `yyyy-mm-dd` (`numFmtId="164"`)
 * - `xf[2]`: `yyyy-mm-dd hh:mm:ss` (`numFmtId="165"`)
 */
export const STREAMING_STYLES_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<styleSheet xmlns="${NS_SPREADSHEETML}">` +
  `<numFmts count="2">` +
  `<numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>` +
  `<numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm:ss"/>` +
  `</numFmts>` +
  `<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>` +
  `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
  `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="3">` +
  `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
  `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `</cellXfs>` +
  `</styleSheet>`

/**
 * Normalize a CSS/Excel hex color (`#RRGGBB`, `RRGGBB`, `#AARRGGBB`, `AARRGGBB`)
 * into OOXML 8-digit uppercase `AARRGGBB`.
 *
 * @param {string} color
 * @returns {string}
 */
function normalizeColor(color) {
  if (typeof color !== 'string') {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Color must be a hex string'
    )
  }
  const raw = color.startsWith('#') ? color.slice(1) : color
  if (raw.length !== 6 && raw.length !== 8) {
    throw xlsxError(
      'ERR_XLSX_INVALID_VALUE',
      undefined,
      'Color must be 6-digit RGB or 8-digit ARGB hex'
    )
  }
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i)
    const isHex =
      (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
    if (!isHex) {
      throw xlsxError(
        'ERR_XLSX_INVALID_VALUE',
        undefined,
        'Color contains invalid hex characters'
      )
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
  /** @type {number} */
  #nextNumFmtId = 164

  /** @type {string[]} */
  #fonts = ['<font><sz val="11"/><name val="Calibri"/></font>']
  /** @type {Map<string, number>} */
  #fontByXml = new Map([[this.#fonts[0], 0]])

  /** @type {string[]} */
  #fills = [
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
  ]
  /** @type {Map<string, number>} */
  #fillByXml = new Map([
    [this.#fills[0], 0],
    [this.#fills[1], 1],
  ])

  /** @type {string[]} */
  #xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>']
  /** @type {Map<string, number>} */
  #xfByXml = new Map([[this.#xfs[0], 0]])

  /** @type {number} */
  dateXfIndex
  /** @type {number} */
  dateTimeXfIndex

  /**
   * @param {number} maxStyles
   */
  constructor(maxStyles) {
    this.#maxStyles = Math.min(maxStyles, EXCEL_MAX_STYLES)
    this.dateXfIndex = this.register({ numFmt: 'yyyy-mm-dd' })
    this.dateTimeXfIndex = this.register({ numFmt: 'yyyy-mm-dd hh:mm:ss' })
  }

  /**
   * Register a {@link XlsxCellStyle} and return its 0-based `<cellXfs>` index.
   *
   * @param {XlsxCellStyle} style
   * @param {string} [defaultNumFmt]
   * @returns {number}
   */
  register(style, defaultNumFmt) {
    // 1. Number format
    let numFmtId = 0
    const fmtSpec = style.numFmt ?? defaultNumFmt
    if (typeof fmtSpec === 'number') {
      if (!Number.isInteger(fmtSpec) || fmtSpec < 0 || fmtSpec > 65535) {
        throw xlsxError(
          'ERR_XLSX_INVALID_VALUE',
          undefined,
          'Invalid numeric numFmtId'
        )
      }
      numFmtId = fmtSpec
    } else if (typeof fmtSpec === 'string' && fmtSpec.length > 0) {
      const existing = this.#numFmtByCode.get(fmtSpec)
      if (existing === undefined) {
        if (this.#numFmts.length >= this.#maxStyles) {
          throw xlsxError(
            'ERR_XLSX_LIMIT_EXCEEDED',
            { limit: 'maxStyles' },
            'Custom number format count exceeds maxStyles'
          )
        }
        numFmtId = this.#nextNumFmtId++
        this.#numFmtByCode.set(fmtSpec, numFmtId)
        this.#numFmts.push({ id: numFmtId, code: fmtSpec })
      } else {
        numFmtId = existing
      }
    }

    // 2. Font
    let fontId = 0
    if (style.font !== undefined) {
      const f = style.font
      let fontXml = '<font>'
      if (f.bold) fontXml += '<b/>'
      if (f.italic) fontXml += '<i/>'
      if (f.underline) fontXml += '<u/>'
      if (f.strike) fontXml += '<strike/>'
      const size = f.size ?? 11
      if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
        throw xlsxError(
          'ERR_XLSX_INVALID_VALUE',
          undefined,
          'Font size must be a positive finite number'
        )
      }
      fontXml += `<sz val="${size}"/>`
      if (f.color !== undefined) {
        fontXml += `<color rgb="${normalizeColor(f.color)}"/>`
      }
      const fontName = f.name ?? 'Calibri'
      fontXml += `<name val="${escapeOoxmlAttr(fontName)}"/>`
      fontXml += '</font>'

      const existingFont = this.#fontByXml.get(fontXml)
      if (existingFont === undefined) {
        if (this.#fonts.length >= this.#maxStyles) {
          throw xlsxError(
            'ERR_XLSX_LIMIT_EXCEEDED',
            { limit: 'maxStyles' },
            'Font count exceeds maxStyles'
          )
        }
        fontId = this.#fonts.length
        this.#fonts.push(fontXml)
        this.#fontByXml.set(fontXml, fontId)
      } else {
        fontId = existingFont
      }
    }

    // 3. Fill
    let fillId = 0
    if (style.fill !== undefined) {
      const rgb = normalizeColor(style.fill.color)
      const fillXml = `<fill><patternFill patternType="solid"><fgColor rgb="${rgb}"/><bgColor indexed="64"/></patternFill></fill>`
      const existingFill = this.#fillByXml.get(fillXml)
      if (existingFill === undefined) {
        if (this.#fills.length >= this.#maxStyles) {
          throw xlsxError(
            'ERR_XLSX_LIMIT_EXCEEDED',
            { limit: 'maxStyles' },
            'Fill count exceeds maxStyles'
          )
        }
        fillId = this.#fills.length
        this.#fills.push(fillXml)
        this.#fillByXml.set(fillXml, fillId)
      } else {
        fillId = existingFill
      }
    }

    // 4. Alignment
    let alignXml = ''
    if (style.alignment !== undefined) {
      const a = style.alignment
      let attrs = ''
      if (a.horizontal !== undefined) {
        if (!VALID_HORIZ.has(a.horizontal)) {
          throw xlsxError(
            'ERR_XLSX_INVALID_VALUE',
            undefined,
            'Invalid horizontal alignment'
          )
        }
        attrs += ` horizontal="${a.horizontal}"`
      }
      if (a.vertical !== undefined) {
        if (!VALID_VERT.has(a.vertical)) {
          throw xlsxError(
            'ERR_XLSX_INVALID_VALUE',
            undefined,
            'Invalid vertical alignment'
          )
        }
        attrs += ` vertical="${a.vertical}"`
      }
      if (a.wrapText) attrs += ' wrapText="1"'
      if (attrs.length > 0) alignXml = `<alignment${attrs}/>`
    }

    // 5. XF entry
    let xfAttrs = `numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0"`
    if (numFmtId !== 0) xfAttrs += ' applyNumberFormat="1"'
    if (fontId !== 0) xfAttrs += ' applyFont="1"'
    if (fillId !== 0) xfAttrs += ' applyFill="1"'
    if (alignXml.length > 0) xfAttrs += ' applyAlignment="1"'

    const xfXml =
      alignXml.length > 0
        ? `<xf ${xfAttrs}>${alignXml}</xf>`
        : `<xf ${xfAttrs}/>`

    const existingXf = this.#xfByXml.get(xfXml)
    if (existingXf !== undefined) return existingXf

    if (this.#xfs.length >= this.#maxStyles) {
      throw xlsxError(
        'ERR_XLSX_LIMIT_EXCEEDED',
        { limit: 'maxStyles' },
        'Style count exceeds maxStyles'
      )
    }
    const idx = this.#xfs.length
    this.#xfs.push(xfXml)
    this.#xfByXml.set(xfXml, idx)
    return idx
  }

  /**
   * Serialize the accumulated styles into `xl/styles.xml`.
   *
   * @returns {string}
   */
  toXml() {
    let xml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<styleSheet xmlns="${NS_SPREADSHEETML}">`
    if (this.#numFmts.length > 0) {
      xml += `<numFmts count="${this.#numFmts.length}">`
      for (const nf of this.#numFmts) {
        xml += `<numFmt numFmtId="${nf.id}" formatCode="${escapeOoxmlAttr(nf.code)}"/>`
      }
      xml += '</numFmts>'
    }
    xml += `<fonts count="${this.#fonts.length}">${this.#fonts.join('')}</fonts>`
    xml += `<fills count="${this.#fills.length}">${this.#fills.join('')}</fills>`
    xml +=
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    xml +=
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    xml += `<cellXfs count="${this.#xfs.length}">${this.#xfs.join('')}</cellXfs>`
    xml += '</styleSheet>'
    return xml
  }
}
